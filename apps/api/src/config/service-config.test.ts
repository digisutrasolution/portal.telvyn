import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseAuthnConfig } from "./authn-env";
import { parseFinanceConfig } from "./finance-env";
import { isInProcessTestTopology, parseApiEnv, parseApiInternalConfig } from "./api-env";
import { ConfigError, resolveSecrets, withPool } from "./secrets";
import { loadServiceEnvFile } from "./env-file";

/**
 * ADR-0025 I1/I2 — per-process configuration. All key material is generated at
 * runtime; the database URLs are syntactic placeholders that are never
 * connected to (parsing only).
 */
const caller = generateKeyPairSync("ed25519");
const attestation = generateKeyPairSync("ed25519");
const pem = (k: import("node:crypto").KeyObject) => k.export({ format: "pem", type: k.type === "private" ? "pkcs8" : "spki" }).toString();
const key32 = () => randomBytes(32).toString("base64");
const AUTHN_URL = "postgresql://authn-user:unit-pw@127.0.0.1:1/unit";
const FINANCE_URL = "postgresql://finance-user:unit-pw@127.0.0.1:1/unit";

const authnSource = (): Record<string, string> => ({
  AUTHN_DATABASE_URL: AUTHN_URL,
  MFA_ENCRYPTION_KEY: key32(),
  ATTESTATION_SIGNING_KEY: pem(attestation.privateKey),
  ATTESTATION_KEY_ID: "unit-1",
  API_CALLER_PUBLIC_KEY: pem(caller.publicKey),
});
const financeSource = (): Record<string, string> => ({
  FINANCE_DATABASE_URL: FINANCE_URL,
  ATTESTATION_PUBLIC_KEY: pem(attestation.publicKey),
  ATTESTATION_KEY_ID: "unit-1",
  API_CALLER_PUBLIC_KEY: pem(caller.publicKey),
});
const apiSource = (): Record<string, string> => ({
  DATABASE_URL: "postgresql://app-user:unit-pw@127.0.0.1:1/unit",
  REDIS_URL: "redis://127.0.0.1:1",
  JWT_ACCESS_SECRET: "u".repeat(40),
  APP_ENCRYPTION_KEY: key32(),
  AUTHN_SERVICE_URL: "http://127.0.0.1:3312/",
  FINANCE_SERVICE_URL: "http://127.0.0.1:3313",
  API_CALLER_SIGNING_KEY: Buffer.from(pem(caller.privateKey)).toString("base64"),
});

function message(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  return "ACCEPTED";
}

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "telvyn-config-unit-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("per-process secrets (ADR-0025 I2)", () => {
  it("each process parses its own configuration", () => {
    const a = parseAuthnConfig(authnSource());
    expect(a.attestationKeyId).toBe("unit-1");
    expect(a.mfaLegacyDecryptionKey).toBeNull();
    const f = parseFinanceConfig(financeSource());
    expect([...f.attestationPublicKeys.keys()]).toEqual(["unit-1"]);
    const i = parseApiInternalConfig(apiSource());
    expect(i).toMatchObject({ authnUrl: "http://127.0.0.1:3312", financeUrl: "http://127.0.0.1:3313", authnTimeoutMs: 5_000, financeTimeoutMs: 15_000 });
    expect(parseApiEnv(apiSource()).DB_POOL_SIZE).toBe(10);
  });

  it("authn refuses the general and financial secrets, naming the variable but never its value", () => {
    for (const foreign of ["DATABASE_URL", "FINANCE_DATABASE_URL", "REDIS_URL", "JWT_ACCESS_SECRET", "APP_ENCRYPTION_KEY", "API_CALLER_SIGNING_KEY"]) {
      const m = message(() => parseAuthnConfig({ ...authnSource(), [foreign]: "unit-secret-value-xyz" }));
      expect(m, foreign).toContain(foreign);
      expect(m).not.toContain("unit-secret-value-xyz");
    }
    // A file reference to a foreign secret is refused the same way.
    expect(message(() => parseAuthnConfig({ ...authnSource(), FINANCE_DATABASE_URL_FILE: "/run/secrets/x" }))).toContain("FINANCE_DATABASE_URL");
  });

  it("finance refuses every secret that is not its own, including the TOTP and attestation SIGNING keys", () => {
    for (const foreign of ["DATABASE_URL", "AUTHN_DATABASE_URL", "MFA_ENCRYPTION_KEY", "MFA_LEGACY_DECRYPTION_KEY", "ATTESTATION_SIGNING_KEY", "JWT_ACCESS_SECRET", "APP_ENCRYPTION_KEY"]) {
      expect(message(() => parseFinanceConfig({ ...financeSource(), [foreign]: "v" })), foreign).toContain(foreign);
    }
  });

  it("the api refuses the authn/finance credentials and the TOTP/attestation keys", () => {
    for (const foreign of ["AUTHN_DATABASE_URL", "FINANCE_DATABASE_URL", "MFA_ENCRYPTION_KEY", "MFA_LEGACY_DECRYPTION_KEY", "ATTESTATION_SIGNING_KEY"]) {
      expect(message(() => parseApiEnv({ ...apiSource(), [foreign]: "v" })), foreign).toContain(foreign);
    }
  });

  it("no runtime accepts the migrator or fixture-owner credential, directly or as a file reference", () => {
    for (const name of ["MIGRATOR_DATABASE_URL", "E2E_FIXTURE_DATABASE_URL"]) {
      const v = "postgresql://owner:unit-pw@127.0.0.1:1/unit";
      expect(() => parseApiEnv({ ...apiSource(), [name]: v })).toThrow(new RegExp(name));
      expect(() => parseAuthnConfig({ ...authnSource(), [name]: v })).toThrow(new RegExp(name));
      expect(() => parseFinanceConfig({ ...financeSource(), [`${name}_FILE`]: "/run/secrets/x" })).toThrow(new RegExp(name));
      try {
        parseAuthnConfig({ ...authnSource(), [name]: v });
      } catch (e) {
        expect(String(e)).not.toContain("unit-pw");
      }
    }
  });

  it("reads <NAME>_FILE (trailing newline stripped) and refuses both forms at once", () => {
    const file = path.join(dir, "finance-db-url");
    writeFileSync(file, `${FINANCE_URL}\n`, { mode: 0o600 });
    const { FINANCE_DATABASE_URL: _direct, ...rest } = financeSource();
    const f = parseFinanceConfig({ ...rest, FINANCE_DATABASE_URL_FILE: file });
    expect(new URL(f.databaseUrl).username).toBe("finance-user");
    expect(message(() => parseFinanceConfig({ ...financeSource(), FINANCE_DATABASE_URL_FILE: file }))).toContain("both set");
    const missing = message(() => resolveSecrets({ X_FILE: path.join(dir, "absent") }, ["X"]));
    expect(missing).toBe("X_FILE could not be read");
  });

  it("refuses an attestation key that is not Ed25519 and a missing key id", () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 1024 });
    expect(message(() => parseFinanceConfig({ ...financeSource(), ATTESTATION_PUBLIC_KEY: pem(rsa.publicKey) }))).toContain("not a valid Ed25519 key");
    const { ATTESTATION_KEY_ID: _k, ...noKid } = financeSource();
    expect(() => parseFinanceConfig(noKid)).toThrow(ConfigError);
  });

  it("finance accepts a rotation list of attestation keys and refuses duplicates or both forms", () => {
    const next = generateKeyPairSync("ed25519");
    const { ATTESTATION_PUBLIC_KEY: _p, ATTESTATION_KEY_ID: _k, ...base } = financeSource();
    const list = JSON.stringify([
      { kid: "unit-1", key: pem(attestation.publicKey) },
      { kid: "unit-2", key: pem(next.publicKey) },
    ]);
    expect([...parseFinanceConfig({ ...base, ATTESTATION_PUBLIC_KEYS: list }).attestationPublicKeys.keys()]).toEqual(["unit-1", "unit-2"]);
    const dup = JSON.stringify([
      { kid: "unit-1", key: pem(attestation.publicKey) },
      { kid: "unit-1", key: pem(next.publicKey) },
    ]);
    expect(message(() => parseFinanceConfig({ ...base, ATTESTATION_PUBLIC_KEYS: dup }))).toContain("duplicate kid");
    expect(message(() => parseFinanceConfig({ ...financeSource(), ATTESTATION_PUBLIC_KEYS: list }))).toContain("not both");
  });
});

describe("authentication message delivery (TXSIG-DELIVERY-001)", () => {
  it("defaults to the disabled transport and a 15 s outbox loop", () => {
    const a = parseAuthnConfig(authnSource());
    expect(a.mailTransport).toBe("disabled");
    expect(a.outboxIntervalSeconds).toBe(15);
  });

  it("accepts no unapproved transport and refuses intervals outside 5..300 s", () => {
    for (const t of ["smtp", "ses", "log", "console"]) {
      expect(() => parseAuthnConfig({ ...authnSource(), AUTHN_MAIL_TRANSPORT: t }), t).toThrow();
    }
    expect(() => parseAuthnConfig({ ...authnSource(), AUTHN_OUTBOX_INTERVAL_SECONDS: "1" })).toThrow();
    expect(() => parseAuthnConfig({ ...authnSource(), AUTHN_OUTBOX_INTERVAL_SECONDS: "301" })).toThrow();
    expect(parseAuthnConfig({ ...authnSource(), AUTHN_OUTBOX_INTERVAL_SECONDS: "30" }).outboxIntervalSeconds).toBe(30);
  });
});

describe("in-process test topology flag", () => {
  it("is honoured only with NODE_ENV=test and the exact value 1", () => {
    expect(isInProcessTestTopology({})).toBe(false);
    expect(isInProcessTestTopology({ NODE_ENV: "test", TELVYN_INPROCESS_SERVICES: "1" })).toBe(true);
    expect(() => isInProcessTestTopology({ NODE_ENV: "production", TELVYN_INPROCESS_SERVICES: "1" })).toThrow(ConfigError);
    expect(() => isInProcessTestTopology({ NODE_ENV: "development", TELVYN_INPROCESS_SERVICES: "1" })).toThrow(ConfigError);
    expect(() => isInProcessTestTopology({ NODE_ENV: "test", TELVYN_INPROCESS_SERVICES: "true" })).toThrow(ConfigError);
  });
});

describe("bounded pools (OPS-POOL-001)", () => {
  it("applies the per-process defaults: api 10/5, authn 4/5, finance 6/5", () => {
    const a = new URL(parseAuthnConfig(authnSource()).databaseUrl);
    expect([a.searchParams.get("connection_limit"), a.searchParams.get("pool_timeout")]).toEqual(["4", "5"]);
    const f = new URL(parseFinanceConfig(financeSource()).databaseUrl);
    expect([f.searchParams.get("connection_limit"), f.searchParams.get("pool_timeout")]).toEqual(["6", "5"]);
    const api = parseApiEnv(apiSource());
    expect([api.DB_POOL_SIZE, api.DB_POOL_TIMEOUT_SECONDS]).toEqual([10, 5]);
  });

  it("refuses pool sizes outside 1..50 and timeouts outside 1..30", () => {
    expect(() => parseAuthnConfig({ ...authnSource(), DB_POOL_SIZE: "0" })).toThrow();
    expect(() => parseFinanceConfig({ ...financeSource(), DB_POOL_SIZE: "51" })).toThrow();
    expect(() => parseApiEnv({ ...apiSource(), DB_POOL_TIMEOUT_SECONDS: "31" })).toThrow();
  });

  it("withPool overrides the two parameters and keeps the others", () => {
    const u = new URL(withPool("postgresql://u:p@h:1/d?schema=public&connection_limit=99", 3, 7));
    expect(u.searchParams.get("schema")).toBe("public");
    expect(u.searchParams.get("connection_limit")).toBe("3");
    expect(u.searchParams.get("pool_timeout")).toBe("7");
    expect(() => withPool("not a url", 1, 1)).toThrow("a database URL is malformed");
  });
});

describe("TELVYN_ENV_FILE (local development only)", () => {
  it("is refused when the file itself would switch the process to production", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "telvyn-envfile-"));
    const file = path.join(dir, "svc.env");
    writeFileSync(file, "NODE_ENV=production");
    const saved = { NODE_ENV: process.env.NODE_ENV, TELVYN_ENV_FILE: process.env.TELVYN_ENV_FILE };
    try {
      delete process.env.NODE_ENV;
      process.env.TELVYN_ENV_FILE = file;
      expect(() => loadServiceEnvFile()).toThrow("refused in production");
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
