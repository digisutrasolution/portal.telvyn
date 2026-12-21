import type { KeyObject } from "node:crypto";
import { z } from "zod";
import { parseEd25519PrivateKey } from "@/common/internal/keys";
import { parseTrustedProxies, TRUST_NONE_LITERAL, TrustedProxyConfigError } from "@/common/client-ip";
import { ConfigError, assertNoForeignSecrets, resolveSecrets, type EnvSource } from "./secrets";
import { API_FOREIGN_SECRETS, API_SECRET_NAMES } from "./service-secrets";
import { RatingAdmissionEnvShape } from "./rating-admission-config";

/**
 * General API configuration (ADR-0025 I1/I2). Holds the telvyn_app database URL,
 * Redis, the JWT secret, APP_ENCRYPTION_KEY (telecom credentials only) and the
 * internal-call signing key. It never holds the authn/finance database
 * credentials, the TOTP key or the attestation signing key — their presence is
 * a boot failure.
 */
const PoolSize = z.coerce.number().int().min(1).max(50);
const PoolTimeout = z.coerce.number().int().min(1).max(30);

export const ApiEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3311),
  WEB_ORIGIN: z.string().url().default("http://localhost:3211"),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  JWT_ACCESS_SECRET: z.string().min(32, "JWT_ACCESS_SECRET must be at least 32 chars"),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
  REFRESH_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  APP_ENCRYPTION_KEY: z
    .string()
    .refine((v) => Buffer.from(v, "base64").length === 32, "APP_ENCRYPTION_KEY must be 32 bytes base64"),
  COOKIE_SECURE: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  // OPS-POOL-001: bounded pool for the telvyn_app client.
  DB_POOL_SIZE: PoolSize.default(10),
  DB_POOL_TIMEOUT_SECONDS: PoolTimeout.default(5),
  // F-07: reverse-proxy networks whose X-Forwarded-For is honoured (comma-separated IPs/CIDRs).
  // Empty (default) or `none` = trust nobody; X-Forwarded-For is then ignored. /0 and anything
  // wider than IPv4 /8 or IPv6 /32 are refused. Production must state it (see parseApiEnv).
  TRUSTED_PROXY_CIDRS: z
    .string()
    .default("")
    .transform((v, ctx) => {
      try {
        return parseTrustedProxies(v);
      } catch (e) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: e instanceof TrustedProxyConfigError ? e.message : "invalid TRUSTED_PROXY_CIDRS" });
        return z.NEVER;
      }
    }),
  // Step 14 slice 4: server-computed admission estimate rollout switch (default off; an unknown
  // mode fails the boot). See rating-admission-config.ts.
  ...RatingAdmissionEnvShape,
});

export type ApiEnv = z.infer<typeof ApiEnvSchema>;

/**
 * The in-process test topology (E2E harness only): authn and finance run inside
 * the test process with their own config objects, built from the E2E env, so
 * the shared E2E environment legitimately contains their variables. Requires
 * BOTH NODE_ENV=test and TELVYN_INPROCESS_SERVICES=1; the flag outside test mode
 * is a boot failure.
 */
export function isInProcessTestTopology(source: EnvSource): boolean {
  if (source.TELVYN_INPROCESS_SERVICES === undefined || source.TELVYN_INPROCESS_SERVICES === "") return false;
  if (source.NODE_ENV !== "test" || source.TELVYN_INPROCESS_SERVICES !== "1") {
    throw new ConfigError("TELVYN_INPROCESS_SERVICES is a test-harness setting and is refused outside NODE_ENV=test");
  }
  return true;
}

/**
 * F-07: in production the proxy boundary must be stated, never defaulted — a CIDR list or the
 * literal `none` (directly exposed). Absent or blank is a boot failure naming the variable.
 */
export function assertTrustedProxiesDeclared(source: EnvSource): void {
  if (source.NODE_ENV !== "production") return;
  if ((source.TRUSTED_PROXY_CIDRS ?? "").trim() === "") {
    throw new ConfigError(
      `TRUSTED_PROXY_CIDRS is required when NODE_ENV=production: set the proxy CIDR list, or "${TRUST_NONE_LITERAL}" if the API is directly exposed`,
    );
  }
}

export function parseApiEnv(source: EnvSource): ApiEnv {
  if (!isInProcessTestTopology(source)) assertNoForeignSecrets("api", source, API_FOREIGN_SECRETS);
  assertTrustedProxiesDeclared(source);
  const secrets = resolveSecrets(source, API_SECRET_NAMES);
  return ApiEnvSchema.parse({ ...pick(source, Object.keys(ApiEnvSchema.shape)), ...secrets });
}

// ---- internal links (api -> authn / finance) ----------------------------------------

/** DI token for the api's internal-link configuration. */
export const API_INTERNAL_CONFIG = Symbol("API_INTERNAL_CONFIG");

/** ADR-0025 I9 internal call budgets (see ApiInternalConfig). */
export const AUTHN_CALL_TIMEOUT_MS = 5_000;
export const FINANCE_CALL_TIMEOUT_MS = 15_000;

export interface ApiInternalConfig {
  authnUrl: string;
  financeUrl: string;
  /** Ed25519 private key the api signs caller assertions with (iss = "api"). */
  callerSigningKey: KeyObject;
  /**
   * Per-callee timeouts (ADR-0025 I9). authn: 5 s. finance: 15 s — strictly above the financial
   * service's own bounded transaction budget (lifecycle: 4 attempts x 2 s lock_timeout plus backoff),
   * so the api never answers 503 for an operation the financial service then commits.
   */
  authnTimeoutMs: number;
  financeTimeoutMs: number;
}

const ServiceUrl = z
  .string()
  .url()
  .refine((v) => /^https?:\/\//.test(v), "must be an http(s) URL")
  .transform((v) => v.replace(/\/+$/, ""));

const ApiInternalSchema = z.object({
  AUTHN_SERVICE_URL: ServiceUrl,
  FINANCE_SERVICE_URL: ServiceUrl,
  API_CALLER_SIGNING_KEY: z.string().min(1),
});

export function parseApiInternalConfig(source: EnvSource): ApiInternalConfig {
  const secrets = resolveSecrets(source, ["API_CALLER_SIGNING_KEY"]);
  const parsed = ApiInternalSchema.parse({
    AUTHN_SERVICE_URL: source.AUTHN_SERVICE_URL,
    FINANCE_SERVICE_URL: source.FINANCE_SERVICE_URL,
    ...secrets,
  });
  return {
    authnUrl: parsed.AUTHN_SERVICE_URL,
    financeUrl: parsed.FINANCE_SERVICE_URL,
    callerSigningKey: parseEd25519PrivateKey(parsed.API_CALLER_SIGNING_KEY, "API_CALLER_SIGNING_KEY"),
    authnTimeoutMs: AUTHN_CALL_TIMEOUT_MS,
    financeTimeoutMs: FINANCE_CALL_TIMEOUT_MS,
  };
}

function pick(source: EnvSource, keys: string[]): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const k of keys) if (source[k] !== undefined && source[k] !== "") out[k] = source[k];
  return out;
}
