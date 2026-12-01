import type { KeyObject } from "node:crypto";
import { z } from "zod";
import { KEY_ID_PATTERN, parseEd25519PublicKey } from "@/common/internal/keys";
import { ConfigError, assertNoForeignSecrets, resolveSecrets, withPool, type EnvSource } from "./secrets";
import { FINANCE_FOREIGN_SECRETS, FINANCE_SECRET_NAMES } from "./service-secrets";

/**
 * Financial service configuration (ADR-0025 I1/I2/I4). Holds the telvyn_finance
 * database URL, the authn attestation PUBLIC key(s) and the api caller PUBLIC
 * key — no private key, no TOTP key, no other database credential. Provided
 * through the FINANCE_CONFIG DI token.
 *
 * Attestation keys: either ATTESTATION_PUBLIC_KEY + ATTESTATION_KEY_ID (one
 * key), or ATTESTATION_PUBLIC_KEYS — a JSON array `[{"kid": "...", "key": "<PEM
 * or base64 PEM>"}]` (rotation: the old and the new key verify during overlap).
 */
export const FINANCE_CONFIG = Symbol("FINANCE_CONFIG");

const FinanceEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  FINANCE_PORT: z.coerce.number().int().min(1).max(65535).default(3313),
  FINANCE_BIND_HOST: z.string().min(1).default("127.0.0.1"),
  FINANCE_DATABASE_URL: z.string().min(1),
  API_CALLER_PUBLIC_KEY: z.string().min(1),
  DB_POOL_SIZE: z.coerce.number().int().min(1).max(50).default(6),
  DB_POOL_TIMEOUT_SECONDS: z.coerce.number().int().min(1).max(30).default(5),
});

const KeyListSchema = z
  .array(z.object({ kid: z.string().regex(KEY_ID_PATTERN), key: z.string().min(1) }).strict())
  .min(1)
  .max(4);

export interface FinanceConfig {
  nodeEnv: "development" | "test" | "production";
  port: number;
  bindHost: string;
  /** telvyn_finance URL with the bounded pool applied. Never logged. */
  databaseUrl: string;
  /** Pinned authn attestation verification keys by key id. */
  attestationPublicKeys: ReadonlyMap<string, KeyObject>;
  apiCallerPublicKey: KeyObject;
}

export function parseFinanceConfig(source: EnvSource): FinanceConfig {
  assertNoForeignSecrets("finance", source, FINANCE_FOREIGN_SECRETS);
  const secrets = resolveSecrets(source, [...FINANCE_SECRET_NAMES, "API_CALLER_PUBLIC_KEY", "ATTESTATION_PUBLIC_KEY", "ATTESTATION_PUBLIC_KEYS"]);
  const e = FinanceEnvSchema.parse({
    NODE_ENV: source.NODE_ENV || undefined,
    FINANCE_PORT: source.FINANCE_PORT || undefined,
    FINANCE_BIND_HOST: source.FINANCE_BIND_HOST || undefined,
    DB_POOL_SIZE: source.DB_POOL_SIZE || undefined,
    DB_POOL_TIMEOUT_SECONDS: source.DB_POOL_TIMEOUT_SECONDS || undefined,
    FINANCE_DATABASE_URL: secrets.FINANCE_DATABASE_URL,
    API_CALLER_PUBLIC_KEY: secrets.API_CALLER_PUBLIC_KEY,
  });

  const keys = new Map<string, KeyObject>();
  if (secrets.ATTESTATION_PUBLIC_KEYS) {
    if (secrets.ATTESTATION_PUBLIC_KEY) throw new ConfigError("set ATTESTATION_PUBLIC_KEYS or ATTESTATION_PUBLIC_KEY, not both");
    let list: z.infer<typeof KeyListSchema>;
    try {
      list = KeyListSchema.parse(JSON.parse(secrets.ATTESTATION_PUBLIC_KEYS));
    } catch {
      throw new ConfigError("ATTESTATION_PUBLIC_KEYS must be a JSON array of 1-4 {kid, key} entries");
    }
    for (const k of list) {
      if (keys.has(k.kid)) throw new ConfigError("ATTESTATION_PUBLIC_KEYS has a duplicate kid");
      keys.set(k.kid, parseEd25519PublicKey(k.key, `ATTESTATION_PUBLIC_KEYS[${k.kid}]`));
    }
  } else {
    const kid = source.ATTESTATION_KEY_ID;
    if (!secrets.ATTESTATION_PUBLIC_KEY || !kid || !KEY_ID_PATTERN.test(kid)) {
      throw new ConfigError("ATTESTATION_PUBLIC_KEY and ATTESTATION_KEY_ID (or ATTESTATION_PUBLIC_KEYS) are required");
    }
    keys.set(kid, parseEd25519PublicKey(secrets.ATTESTATION_PUBLIC_KEY, "ATTESTATION_PUBLIC_KEY"));
  }

  return {
    nodeEnv: e.NODE_ENV,
    port: e.FINANCE_PORT,
    bindHost: e.FINANCE_BIND_HOST,
    databaseUrl: withPool(e.FINANCE_DATABASE_URL, e.DB_POOL_SIZE, e.DB_POOL_TIMEOUT_SECONDS),
    attestationPublicKeys: keys,
    apiCallerPublicKey: parseEd25519PublicKey(e.API_CALLER_PUBLIC_KEY, "API_CALLER_PUBLIC_KEY"),
  };
}
