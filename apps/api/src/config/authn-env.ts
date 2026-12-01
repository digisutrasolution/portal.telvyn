import type { KeyObject } from "node:crypto";
import { z } from "zod";
import { KEY_ID_PATTERN, parseEd25519PrivateKey, parseEd25519PublicKey } from "@/common/internal/keys";
import { assertNoForeignSecrets, resolveSecrets, withPool, type EnvSource } from "./secrets";
import { AUTHN_FOREIGN_SECRETS, AUTHN_SECRET_NAMES } from "./service-secrets";

/**
 * Authentication service configuration (ADR-0025 I1/I2/I5). Holds the
 * telvyn_authn database URL, the TOTP key (MFA_ENCRYPTION_KEY), an optional
 * legacy decryption key for the bounded migration window, the attestation
 * signing key and the api caller PUBLIC key. Provided through the AUTHN_CONFIG DI
 * token — never a global — so a test process can host several services.
 */
export const AUTHN_CONFIG = Symbol("AUTHN_CONFIG");

const Key32 = z.string().refine((v) => Buffer.from(v, "base64").length === 32, "must be 32 bytes base64");

const AuthnEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  AUTHN_PORT: z.coerce.number().int().min(1).max(65535).default(3312),
  AUTHN_BIND_HOST: z.string().min(1).default("127.0.0.1"),
  AUTHN_DATABASE_URL: z.string().min(1),
  MFA_ENCRYPTION_KEY: Key32,
  MFA_LEGACY_DECRYPTION_KEY: Key32.optional(),
  MFA_ISSUER: z.string().min(1).max(64).default("Telvyn"),
  ATTESTATION_SIGNING_KEY: z.string().min(1),
  ATTESTATION_KEY_ID: z.string().regex(KEY_ID_PATTERN),
  API_CALLER_PUBLIC_KEY: z.string().min(1),
  DB_POOL_SIZE: z.coerce.number().int().min(1).max(50).default(4),
  DB_POOL_TIMEOUT_SECONDS: z.coerce.number().int().min(1).max(30).default(5),
  // TXSIG-DELIVERY-001: no production transport is approved yet, so "disabled" is the only
  // value — confirmations stay undeliverable (fail closed) while the retention sweep runs.
  AUTHN_MAIL_TRANSPORT: z.enum(["disabled"]).default("disabled"),
  AUTHN_OUTBOX_INTERVAL_SECONDS: z.coerce.number().int().min(5).max(300).default(15),
});

export interface AuthnConfig {
  nodeEnv: "development" | "test" | "production";
  port: number;
  bindHost: string;
  /** telvyn_authn URL with the bounded pool applied. Never logged. */
  databaseUrl: string;
  /** base64 32-byte AES-256-GCM key for `m1:` TOTP ciphertext. */
  mfaEncryptionKey: string;
  /** base64 legacy key (previous APP_ENCRYPTION_KEY) — migration window only. */
  mfaLegacyDecryptionKey: string | null;
  mfaIssuer: string;
  attestationSigningKey: KeyObject;
  attestationKeyId: string;
  apiCallerPublicKey: KeyObject;
  /** Outbox delivery transport (TXSIG-DELIVERY-001); "disabled" = nothing is sent. */
  mailTransport: "disabled";
  /** Background outbox loop interval; 0 = no loop (the E2E harness drives it explicitly). */
  outboxIntervalSeconds: number;
}

export function parseAuthnConfig(source: EnvSource): AuthnConfig {
  assertNoForeignSecrets("authn", source, AUTHN_FOREIGN_SECRETS);
  const secrets = resolveSecrets(source, [...AUTHN_SECRET_NAMES, "API_CALLER_PUBLIC_KEY"]);
  const e = AuthnEnvSchema.parse({
    NODE_ENV: source.NODE_ENV || undefined,
    AUTHN_PORT: source.AUTHN_PORT || undefined,
    AUTHN_BIND_HOST: source.AUTHN_BIND_HOST || undefined,
    MFA_ISSUER: source.MFA_ISSUER || undefined,
    ATTESTATION_KEY_ID: source.ATTESTATION_KEY_ID || undefined,
    DB_POOL_SIZE: source.DB_POOL_SIZE || undefined,
    DB_POOL_TIMEOUT_SECONDS: source.DB_POOL_TIMEOUT_SECONDS || undefined,
    AUTHN_MAIL_TRANSPORT: source.AUTHN_MAIL_TRANSPORT || undefined,
    AUTHN_OUTBOX_INTERVAL_SECONDS: source.AUTHN_OUTBOX_INTERVAL_SECONDS || undefined,
    ...secrets,
  });
  return {
    nodeEnv: e.NODE_ENV,
    port: e.AUTHN_PORT,
    bindHost: e.AUTHN_BIND_HOST,
    databaseUrl: withPool(e.AUTHN_DATABASE_URL, e.DB_POOL_SIZE, e.DB_POOL_TIMEOUT_SECONDS),
    mfaEncryptionKey: e.MFA_ENCRYPTION_KEY,
    mfaLegacyDecryptionKey: e.MFA_LEGACY_DECRYPTION_KEY ?? null,
    mfaIssuer: e.MFA_ISSUER,
    attestationSigningKey: parseEd25519PrivateKey(e.ATTESTATION_SIGNING_KEY, "ATTESTATION_SIGNING_KEY"),
    attestationKeyId: e.ATTESTATION_KEY_ID,
    apiCallerPublicKey: parseEd25519PublicKey(e.API_CALLER_PUBLIC_KEY, "API_CALLER_PUBLIC_KEY"),
    mailTransport: e.AUTHN_MAIL_TRANSPORT,
    outboxIntervalSeconds: e.AUTHN_OUTBOX_INTERVAL_SECONDS,
  };
}
