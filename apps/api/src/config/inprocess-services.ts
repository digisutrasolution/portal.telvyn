import { generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { createAuthnApp } from "@/authn/main";
import { createFinanceApp } from "@/finance/main";
import { AUTHN_CALL_TIMEOUT_MS, FINANCE_CALL_TIMEOUT_MS, type ApiInternalConfig } from "./api-env";
import type { AuthnConfig } from "./authn-env";
import type { FinanceConfig } from "./finance-env";
import { ConfigError, withPool, type EnvSource } from "./secrets";

/**
 * In-process service topology for the E2E harness ONLY (ADR-0025 §test wiring).
 *
 * Reached only when `isInProcessTestTopology()` holds (NODE_ENV=test AND
 * TELVYN_INPROCESS_SERVICES=1). authn and finance are started inside the test
 * process on 127.0.0.1 ephemeral ports, each with its OWN config object and its
 * own database identity (AUTHN_DATABASE_URL / FINANCE_DATABASE_URL from the E2E
 * environment), and the general API reaches them over real HTTP with real caller
 * assertions — the same protocol as production, only co-hosted.
 *
 * Key material is generated at runtime, once per test process, and never
 * written anywhere: the api caller key pair, the attestation key pair and a
 * 32-byte TOTP key. The legacy TOTP decryption key is the test environment's
 * APP_ENCRYPTION_KEY, so fixtures that stored `encryptSecret()` ciphertext keep
 * working through the documented migration-window path.
 */
export const TEST_ATTESTATION_KEY_ID = "e2e-attestation";

export interface InProcessTestKeys {
  callerSigningKey: KeyObject;
  callerPublicKey: KeyObject;
  attestationSigningKey: KeyObject;
  attestationPublicKey: KeyObject;
  attestationKeyId: string;
  mfaEncryptionKey: string;
}

let keys: InProcessTestKeys | null = null;

/** The per-process generated keys (test harness only; refused outside NODE_ENV=test). */
export function inProcessTestKeys(): InProcessTestKeys {
  if (process.env.NODE_ENV !== "test") throw new ConfigError("in-process test keys are available only under NODE_ENV=test");
  if (!keys) {
    const caller = generateKeyPairSync("ed25519");
    const attestation = generateKeyPairSync("ed25519");
    keys = {
      callerSigningKey: caller.privateKey,
      callerPublicKey: caller.publicKey,
      attestationSigningKey: attestation.privateKey,
      attestationPublicKey: attestation.publicKey,
      attestationKeyId: TEST_ATTESTATION_KEY_ID,
      mfaEncryptionKey: randomBytes(32).toString("base64"),
    };
  }
  return keys;
}

export interface InProcessServices {
  internal: ApiInternalConfig;
  close(): Promise<void>;
}

function required(source: EnvSource, name: string): string {
  const v = source[name];
  if (!v) throw new ConfigError(`${name} is required for the in-process test topology`);
  return v;
}

function baseUrl(app: INestApplication): string {
  const address = app.getHttpServer().address() as { port: number } | string | null;
  if (!address || typeof address === "string") throw new ConfigError("in-process service did not bind a TCP port");
  return `http://127.0.0.1:${address.port}`;
}

/** Start authn + finance in this (test) process and return the api's internal-link config. */
export async function startInProcessServices(source: EnvSource): Promise<InProcessServices> {
  const k = inProcessTestKeys();
  const authnConfig: AuthnConfig = {
    nodeEnv: "test",
    port: 0,
    bindHost: "127.0.0.1",
    databaseUrl: withPool(required(source, "AUTHN_DATABASE_URL"), 4, 5),
    mfaEncryptionKey: k.mfaEncryptionKey,
    mfaLegacyDecryptionKey: required(source, "APP_ENCRYPTION_KEY"),
    mfaIssuer: "Telvyn",
    attestationSigningKey: k.attestationSigningKey,
    attestationKeyId: k.attestationKeyId,
    apiCallerPublicKey: k.callerPublicKey,
    // Delivery stays disabled and the background loop off: E2E drives the delivery worker
    // explicitly (as telvyn_authn, with a capture transport) so no timer races a test.
    mailTransport: "disabled",
    outboxIntervalSeconds: 0,
  };
  const financeConfig: FinanceConfig = {
    nodeEnv: "test",
    port: 0,
    bindHost: "127.0.0.1",
    databaseUrl: withPool(required(source, "FINANCE_DATABASE_URL"), 6, 5),
    attestationPublicKeys: new Map([[k.attestationKeyId, k.attestationPublicKey]]),
    apiCallerPublicKey: k.callerPublicKey,
  };

  const authn = await createAuthnApp(authnConfig);
  await authn.listen(0, "127.0.0.1");
  let finance: INestApplication;
  try {
    finance = await createFinanceApp(financeConfig);
    await finance.listen(0, "127.0.0.1");
  } catch (e) {
    await authn.close();
    throw e;
  }
  return {
    internal: {
      authnUrl: baseUrl(authn),
      financeUrl: baseUrl(finance),
      callerSigningKey: k.callerSigningKey,
      authnTimeoutMs: AUTHN_CALL_TIMEOUT_MS,
      financeTimeoutMs: FINANCE_CALL_TIMEOUT_MS,
    },
    async close() {
      await Promise.allSettled([authn.close(), finance.close()]);
    },
  };
}
