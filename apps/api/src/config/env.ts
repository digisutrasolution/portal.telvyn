import { parseApiEnv, type ApiEnv } from "./api-env";

/**
 * The GENERAL API process environment (ADR-0025 I2). Validated once per process
 * from `process.env` (secrets may come from `<NAME>_FILE`); fails fast at boot on
 * any missing secret or on a secret that belongs to the authentication or
 * financial service. The authn and finance processes never call this: they
 * receive their own config objects through Nest DI (config/authn-env.ts,
 * config/finance-env.ts).
 */
export type Env = ApiEnv;

let cached: Env | null = null;

export function loadEnv(): Env {
  if (!cached) cached = parseApiEnv(process.env);
  return cached;
}
