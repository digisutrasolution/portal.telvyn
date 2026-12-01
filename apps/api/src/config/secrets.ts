import { readFileSync } from "node:fs";

/**
 * Per-process secret injection (ADR-0025 I2).
 *
 * A secret is read from `<NAME>_FILE` (a mounted file — the container-secret
 * convention) or, for local development only, from `<NAME>` itself. Supplying
 * both is refused (ambiguous injection). Values are never logged; errors name
 * the variable, never its content.
 */
export type EnvSource = Readonly<Record<string, string | undefined>>;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** Resolve `<NAME>` / `<NAME>_FILE` into a plain value map for schema parsing. */
export function resolveSecrets(source: EnvSource, names: readonly string[]): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const name of names) {
    const direct = source[name];
    const file = source[`${name}_FILE`];
    if (direct !== undefined && direct !== "" && file !== undefined && file !== "") {
      throw new ConfigError(`${name} and ${name}_FILE are both set; inject the secret one way only`);
    }
    if (file !== undefined && file !== "") {
      let content: string;
      try {
        content = readFileSync(file, "utf8");
      } catch {
        throw new ConfigError(`${name}_FILE could not be read`);
      }
      out[name] = content.replace(/\r?\n$/, "");
    } else {
      out[name] = direct === "" ? undefined : direct;
    }
  }
  return out;
}

/**
 * Fail closed on mis-injection: a secret that belongs to another process must
 * not be present in this process's environment, neither directly nor as a file
 * reference. Returns the offending names (empty when clean).
 */
export function foreignSecretsPresent(source: EnvSource, foreign: readonly string[]): string[] {
  return foreign.filter((n) => isSet(source[n]) || isSet(source[`${n}_FILE`]));
}

export function assertNoForeignSecrets(service: string, source: EnvSource, foreign: readonly string[]): void {
  const present = foreignSecretsPresent(source, foreign);
  if (present.length > 0) {
    throw new ConfigError(`${service}: refusing to start, secrets of another service are present: ${present.join(", ")}`);
  }
}

/**
 * Bounded connection pool (OPS-POOL-001): sets Prisma's `connection_limit` and
 * `pool_timeout` on the datasource URL. Existing parameters are preserved and
 * these two are overridden. The URL is never logged.
 */
export function withPool(databaseUrl: string, size: number, timeoutSeconds: number): string {
  let u: URL;
  try {
    u = new URL(databaseUrl);
  } catch {
    throw new ConfigError("a database URL is malformed");
  }
  u.searchParams.set("connection_limit", String(size));
  u.searchParams.set("pool_timeout", String(timeoutSeconds));
  return u.toString();
}

function isSet(v: string | undefined): boolean {
  return v !== undefined && v !== "";
}
