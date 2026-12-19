/**
 * Step 13 (ADR-0030 A1 verification) — unit tests for the additive `ci-rls` profile of
 * the E2E target guard. Pure: Gate A on synthetic env objects, Gate B on mocked probes.
 * Nothing here opens a socket; the URLs below are never connected to.
 *
 * Part 1 pins the five pre-existing profiles to their exact main (81a0ec6) definitions,
 * so any change to them fails here — the ci-rls addition must not loosen them.
 */
import { describe, expect, it, vi } from "vitest";
import {
  E2E_PROFILES,
  E2eTargetError,
  MIGRATION_CHECKSUM_SQL,
  PROTECTED_PG_PORTS,
  PROTECTED_REDIS_PORTS,
  RLS_PROTECTED_TABLES,
  RLS_VERIFICATION_PROFILES,
  type GateBProbes,
  type MigrationChecksumRow,
  type PgIdentityRow,
  type RlsStateRow,
  rlsStateSql,
  validateGateA,
  verifyGateB,
} from "./e2e-target-guard";

const pg = (user: string, hostPort: string, db: string) => `postgresql://${user}:pw@${hostPort}/${db}`;
const RLS = {
  TELVYN_E2E_PROFILE: "ci-rls",
  GITHUB_ACTIONS: "true",
  CI: "true",
  TELVYN_RLS_VERIFICATION: "1",
  DATABASE_URL: pg("telvyn_app", "localhost:55433", "telvyn_rls_verify"),
  E2E_FIXTURE_DATABASE_URL: pg("telvyn_fixture", "localhost:55433", "telvyn_rls_verify"),
  AUTHN_DATABASE_URL: pg("telvyn_authn", "localhost:55433", "telvyn_rls_verify"),
  FINANCE_DATABASE_URL: pg("telvyn_finance", "localhost:55433", "telvyn_rls_verify"),
  REDIS_URL: "redis://localhost:56380/0",
} as Record<string, string | undefined>;
const CI_EPHEMERAL = {
  TELVYN_E2E_PROFILE: "ci-ephemeral",
  GITHUB_ACTIONS: "true",
  CI: "true",
  DATABASE_URL: pg("telvyn_app", "localhost:55432", "telvyn"),
  E2E_FIXTURE_DATABASE_URL: pg("telvyn_migrator", "localhost:55432", "telvyn"),
  AUTHN_DATABASE_URL: pg("telvyn_authn", "localhost:55432", "telvyn"),
  FINANCE_DATABASE_URL: pg("telvyn_finance", "localhost:55432", "telvyn"),
  REDIS_URL: "redis://localhost:56379",
} as Record<string, string | undefined>;

function codeA(env: Record<string, string | undefined>): string {
  try {
    validateGateA(env);
  } catch (e) {
    expect(e).toBeInstanceOf(E2eTargetError);
    expect((e as E2eTargetError).gate).toBe("A");
    expect((e as Error).message).not.toContain("pw");
    expect((e as Error).message).not.toMatch(/postgres(ql)?:\/\/|redis:\/\//);
    return (e as E2eTargetError).code;
  }
  return "PASSED";
}

// ---------------------------------------------------- existing profiles pinned --

const RUNTIME = { appUser: "telvyn_app", fixtureUser: "telvyn_migrator", authnUser: "telvyn_authn", financeUser: "telvyn_finance" };
/** Exact copy of E2E_PROFILES at main 81a0ec6 (before the ci-rls addition). */
const MAIN_PROFILES = {
  "local-verify": {
    name: "local-verify",
    pg: { hosts: ["127.0.0.1"], port: 5435, database: "telvyn_safety_verify", ...RUNTIME },
    redis: { hosts: ["127.0.0.1"], port: 6382, db: 0 },
    dbMarker: "telvyn-inc-db-001b-local-verify",
    redisMarker: "telvyn-inc-db-001b-local-verify",
    requireEnv: {},
  },
  "verify-clean": {
    name: "verify-clean",
    pg: { hosts: ["127.0.0.1"], port: 5436, database: "telvyn_clean_verify", ...RUNTIME },
    redis: { hosts: ["127.0.0.1"], port: 6383, db: 0 },
    dbMarker: "telvyn-verify-clean",
    redisMarker: "telvyn-verify-clean",
    requireEnv: {},
  },
  "ws-a": {
    name: "ws-a",
    pg: { hosts: ["127.0.0.1"], port: 5437, database: "telvyn_ws_a", ...RUNTIME },
    redis: { hosts: ["127.0.0.1"], port: 6384, db: 0 },
    dbMarker: "telvyn-launch/ws-a",
    redisMarker: "telvyn-launch/ws-a",
    requireEnv: {},
  },
  "ws-e": {
    name: "ws-e",
    pg: { hosts: ["127.0.0.1"], port: 5438, database: "telvyn_ws_e", ...RUNTIME },
    redis: { hosts: ["127.0.0.1"], port: 6385, db: 0 },
    dbMarker: "telvyn-launch/ws-e",
    redisMarker: "telvyn-launch/ws-e",
    requireEnv: {},
  },
  "ci-ephemeral": {
    name: "ci-ephemeral",
    pg: { hosts: ["localhost", "127.0.0.1"], port: 55432, database: "telvyn", ...RUNTIME },
    redis: { hosts: ["localhost", "127.0.0.1"], port: 56379, db: 0 },
    dbMarker: "telvyn-e2e/ci-ephemeral",
    redisMarker: "telvyn-e2e/ci-ephemeral",
    requireEnv: { GITHUB_ACTIONS: "true", CI: "true" },
  },
};

describe("Step 13 — the five existing profiles are unchanged", () => {
  it("E2E_PROFILES equals its main definition exactly (no rls block, no new profile)", () => {
    expect(E2E_PROFILES).toStrictEqual(MAIN_PROFILES);
    expect(Object.keys(E2E_PROFILES).sort()).toEqual(["ci-ephemeral", "local-verify", "verify-clean", "ws-a", "ws-e"]);
    for (const p of Object.values(E2E_PROFILES)) expect(p.rls).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(E2E_PROFILES, "ci-rls")).toBe(false);
  });

  it("protected ports are unchanged", () => {
    expect([...PROTECTED_PG_PORTS].sort()).toEqual([5432, 5433, 5434]);
    expect([...PROTECTED_REDIS_PORTS].sort()).toEqual([6379, 6380, 6381]);
  });

  it("ci-ephemeral still accepts only its own targets and refuses every ci-rls target", () => {
    expect(codeA(CI_EPHEMERAL)).toBe("PASSED");
    expect(codeA({ ...CI_EPHEMERAL, DATABASE_URL: RLS.DATABASE_URL })).toBe("PORT_NOT_ALLOWED");
    expect(codeA({ ...CI_EPHEMERAL, E2E_FIXTURE_DATABASE_URL: pg("telvyn_fixture", "localhost:55432", "telvyn") })).toBe("ROLE_NOT_ALLOWED");
    expect(codeA({ ...CI_EPHEMERAL, REDIS_URL: RLS.REDIS_URL })).toBe("PORT_NOT_ALLOWED");
    // Naming ci-rls with the ci-ephemeral targets is refused (no automatic profile selection).
    expect(codeA({ ...CI_EPHEMERAL, TELVYN_RLS_VERIFICATION: "1", TELVYN_E2E_PROFILE: "ci-rls" })).toBe("PORT_NOT_ALLOWED");
  });
});

// ------------------------------------------------------------- ci-rls Gate A --

describe("Step 13 — ci-rls Gate A (pure)", () => {
  it("accepts exactly its fixed targets", () => {
    const a = validateGateA(RLS);
    expect(a.profile.name).toBe("ci-rls");
    expect(a.fixture.user).toBe("telvyn_fixture");
    expect(a.app.database).toBe("telvyn_rls_verify");
    expect(a.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(a.fingerprint).not.toBe(validateGateA(CI_EPHEMERAL).fingerprint);
    const loopback = (role: string) => pg(role, "127.0.0.1:55433", "telvyn_rls_verify");
    expect(
      codeA({
        ...RLS,
        DATABASE_URL: loopback("telvyn_app"),
        E2E_FIXTURE_DATABASE_URL: loopback("telvyn_fixture"),
        AUTHN_DATABASE_URL: loopback("telvyn_authn"),
        FINANCE_DATABASE_URL: loopback("telvyn_finance"),
      }),
    ).toBe("PASSED");
    // A split host across the four identities is refused.
    expect(codeA({ ...RLS, DATABASE_URL: loopback("telvyn_app") })).toBe("SPLIT_TARGET");
  });

  it.each([
    ["without GITHUB_ACTIONS", { GITHUB_ACTIONS: undefined }, "PROFILE_PRECONDITION"],
    ["without CI", { CI: undefined }, "PROFILE_PRECONDITION"],
    ["without TELVYN_RLS_VERIFICATION", { TELVYN_RLS_VERIFICATION: undefined }, "PROFILE_PRECONDITION"],
    ["with TELVYN_RLS_VERIFICATION=0", { TELVYN_RLS_VERIFICATION: "0" }, "PROFILE_PRECONDITION"],
    ["the table-owning deploy role as fixture", { E2E_FIXTURE_DATABASE_URL: pg("telvyn_migrator", "localhost:55433", "telvyn_rls_verify") }, "ROLE_NOT_ALLOWED"],
    ["the bootstrap admin as runtime", { DATABASE_URL: pg("telvyn", "localhost:55433", "telvyn_rls_verify") }, "ROLE_NOT_ALLOWED"],
    ["the owner role as fixture", { E2E_FIXTURE_DATABASE_URL: pg("telvyn_schema_owner", "localhost:55433", "telvyn_rls_verify") }, "ROLE_NOT_ALLOWED"],
    ["app as finance", { FINANCE_DATABASE_URL: pg("telvyn_app", "localhost:55433", "telvyn_rls_verify") }, "ROLE_NOT_ALLOWED"],
    ["the ci-ephemeral port", { DATABASE_URL: pg("telvyn_app", "localhost:55432", "telvyn_rls_verify") }, "PORT_NOT_ALLOWED"],
    ["the ci-ephemeral database", { DATABASE_URL: pg("telvyn_app", "localhost:55433", "telvyn") }, "DATABASE_NOT_ALLOWED"],
    ["a prefix database", { AUTHN_DATABASE_URL: pg("telvyn_authn", "localhost:55433", "telvyn_rls_verify2") }, "DATABASE_NOT_ALLOWED"],
    ["the ci-ephemeral Redis", { REDIS_URL: "redis://localhost:56379/0" }, "PORT_NOT_ALLOWED"],
    ["Redis DB 1", { REDIS_URL: "redis://localhost:56380/1" }, "REDIS_DB_NOT_ALLOWED"],
    ["a remote host", { DATABASE_URL: pg("telvyn_app", "db.example.com:55433", "telvyn_rls_verify") }, "HOST_NOT_ALLOWED"],
    ["a workstream port", { DATABASE_URL: pg("telvyn_app", "localhost:5438", "telvyn_rls_verify") }, "PORT_NOT_ALLOWED"],
    ["a non-public schema", { DATABASE_URL: `${pg("telvyn_app", "localhost:55433", "telvyn_rls_verify")}?schema=telvyn_rls` }, "BAD_QUERY"],
    ["an extra query parameter", { E2E_FIXTURE_DATABASE_URL: `${pg("telvyn_fixture", "localhost:55433", "telvyn_rls_verify")}?host=/tmp` }, "BAD_QUERY"],
    ["a missing fixture URL", { E2E_FIXTURE_DATABASE_URL: undefined }, "MISSING_URL"],
    ["the retired override", { TELVYN_E2E_ALLOW_TARGET: "1" }, "RETIRED_OVERRIDE"],
  ])("refuses %s", (_l, over, expected) => {
    expect(codeA({ ...RLS, ...over })).toBe(expected);
  });

  it("refuses every protected port on every URL", () => {
    for (const port of PROTECTED_PG_PORTS) {
      for (const [key, user] of [
        ["DATABASE_URL", "telvyn_app"],
        ["E2E_FIXTURE_DATABASE_URL", "telvyn_fixture"],
        ["AUTHN_DATABASE_URL", "telvyn_authn"],
        ["FINANCE_DATABASE_URL", "telvyn_finance"],
      ] as const) {
        expect(codeA({ ...RLS, [key]: pg(user, `localhost:${port}`, "telvyn_rls_verify") })).toBe("PROTECTED_PORT");
      }
    }
    for (const port of PROTECTED_REDIS_PORTS) expect(codeA({ ...RLS, REDIS_URL: `redis://localhost:${port}/0` })).toBe("PROTECTED_PORT");
  });

  it("ci-rls is unique in every target dimension and is not a protected target", () => {
    const r = RLS_VERIFICATION_PROFILES["ci-rls"];
    const all = Object.values(E2E_PROFILES);
    expect(all.map((p) => p.pg.port)).not.toContain(r.pg.port);
    expect(all.map((p) => p.redis.port)).not.toContain(r.redis.port);
    expect(all.map((p) => p.pg.database)).not.toContain(r.pg.database);
    expect(all.map((p) => p.dbMarker)).not.toContain(r.dbMarker);
    expect(all.map((p) => p.redisMarker)).not.toContain(r.redisMarker);
    expect(PROTECTED_PG_PORTS).not.toContain(r.pg.port);
    expect(PROTECTED_REDIS_PORTS).not.toContain(r.redis.port);
    expect(r.pg.fixtureUser).toBe("telvyn_fixture");
    expect(r.rls).toEqual({ serverPort: 5432, ownerRole: "telvyn_schema_owner", protectedTables: RLS_PROTECTED_TABLES });
    expect([...RLS_PROTECTED_TABLES].sort()).toEqual(
      ["DestinationRule", "FraudEvent", "LcrPolicy", "RoutingProfile", "SipTrunk", "SpendLimit", "SpendReservation", "VelocityLimit"],
    );
  });
});

// ------------------------------------------------------------- ci-rls Gate B --

const RP = RLS_VERIFICATION_PROFILES["ci-rls"];
const MIGRATIONS = ["20260101000000_init", "20261214090000_fraud_hold_currency_fingerprint"];
const SUMS = new Map(MIGRATIONS.map((m, i) => [m, String(i).repeat(64)] as [string, string]));
const row = (over: Partial<PgIdentityRow> = {}): PgIdentityRow => ({
  database: "telvyn_rls_verify",
  user: "telvyn_app",
  serverVersionNum: 180001,
  serverPort: 5432,
  postmasterStart: "2026-12-15 10:00:00+00",
  marker: RP.dbMarker,
  dbMarker: RP.dbMarker,
  markerOverride: false,
  dbOwner: "telvyn",
  ownerMember: false,
  isSuperuser: false,
  canCreateRole: false,
  canCreateDb: false,
  bypassRls: false,
  canCreateInDatabase: false,
  memberOfPrivileged: false,
  ...over,
});
const goodState = (): RlsStateRow => ({
  ownerRestricted: true,
  ownerMembers: 0,
  protectedForced: RLS_PROTECTED_TABLES.length,
  rlsOutsideScope: 0,
  testRoleOwned: 0,
  loginBypass: 0,
  memberOfOwner: false,
});
type Over = {
  app?: Partial<PgIdentityRow>;
  fix?: Partial<PgIdentityRow>;
  state?: Partial<RlsStateRow>;
  sums?: MigrationChecksumRow[];
  redis?: { marker: string | null; db: number };
  noState?: boolean;
  noSums?: boolean;
};
function probes(o: Over = {}) {
  const rlsState = vi.fn(async (): Promise<RlsStateRow> => ({ ...goodState(), ...o.state }));
  const migrationChecksums = vi.fn(
    async (): Promise<MigrationChecksumRow[]> => o.sums ?? [...SUMS].map(([name, checksum]) => ({ name, checksum })),
  );
  const p: GateBProbes = {
    appIdentity: vi.fn(async () => row(o.app)),
    fixtureIdentity: vi.fn(async () => row({ user: "telvyn_fixture", ...o.fix })),
    authnIdentity: vi.fn(async () => row({ user: "telvyn_authn" })),
    financeIdentity: vi.fn(async () => row({ user: "telvyn_finance" })),
    migrationState: vi.fn(async () => ({ applied: [...MIGRATIONS], unfinished: 0 })),
    redisIdentity: vi.fn(async () => o.redis ?? { marker: RP.redisMarker, db: 0 }),
    ...(o.noState ? {} : { rlsState }),
    ...(o.noSums ? {} : { migrationChecksums }),
  };
  return { p, rlsState, migrationChecksums };
}
// `sums: null` = no repository checksums supplied (a default parameter would swallow `undefined`).
async function codeB(p: GateBProbes, sums: ReadonlyMap<string, string> | null = SUMS): Promise<string> {
  try {
    await verifyGateB(validateGateA(RLS), p, MIGRATIONS, sums ?? undefined);
  } catch (e) {
    expect(e).toBeInstanceOf(E2eTargetError);
    expect((e as E2eTargetError).gate).toBe("B");
    return (e as E2eTargetError).code;
  }
  return "PASSED";
}

describe("Step 13 — ci-rls Gate B (mocked probes)", () => {
  it("passes on the marked, owner-moved, forced instance with matching checksums", async () => {
    const { p, rlsState, migrationChecksums } = probes();
    await expect(verifyGateB(validateGateA(RLS), p, MIGRATIONS, SUMS)).resolves.toEqual({ serverPort: 5432, migrations: 2 });
    expect(rlsState).toHaveBeenCalledTimes(1);
    expect(migrationChecksums).toHaveBeenCalledTimes(1);
  });

  it("fails closed without the RLS evidence (the ordinary E2E lane cannot use ci-rls)", async () => {
    expect(await codeB(probes().p, null)).toBe("RLS_PROFILE_INCOMPLETE");
    expect(await codeB(probes({ noState: true }).p)).toBe("RLS_PROFILE_INCOMPLETE");
    expect(await codeB(probes({ noSums: true }).p)).toBe("RLS_PROFILE_INCOMPLETE");
    expect(await codeB(probes().p, new Map([[MIGRATIONS[0], "0".repeat(64)]]))).toBe("RLS_PROFILE_INCOMPLETE");
  });

  it("refuses the wrong server port, marker, database and fixture identity", async () => {
    expect(await codeB(probes({ app: { serverPort: 5433 } }).p)).toBe("SPLIT_SERVER");
    expect(await codeB(probes({ app: { serverPort: 5433 }, fix: { serverPort: 5433 } }).p)).toBe("SPLIT_SERVER");
    const allPort = (port: number) => {
      const { p } = probes({ app: { serverPort: port }, fix: { serverPort: port } });
      p.authnIdentity = vi.fn(async () => row({ user: "telvyn_authn", serverPort: port }));
      p.financeIdentity = vi.fn(async () => row({ user: "telvyn_finance", serverPort: port }));
      return p;
    };
    expect(await codeB(allPort(5439))).toBe("WRONG_SERVER_PORT");
    expect(await codeB(probes({ app: { marker: "telvyn-e2e/ci-ephemeral", dbMarker: "telvyn-e2e/ci-ephemeral" } }).p)).toBe("WRONG_DB_MARKER");
    expect(await codeB(probes({ redis: { marker: "telvyn-e2e/ci-ephemeral", db: 0 } }).p)).toBe("WRONG_REDIS_MARKER");
    expect(await codeB(probes({ app: { database: "telvyn" } }).p)).toBe("WRONG_DATABASE");
    expect(await codeB(probes({ fix: { user: "telvyn_migrator" } }).p)).toBe("WRONG_ROLE");
    expect(await codeB(probes({ fix: { isSuperuser: true } }).p)).toBe("PRIVILEGED_ROLE");
  });

  it.each(["canCreateRole", "canCreateDb", "bypassRls", "canCreateInDatabase", "memberOfPrivileged"] as const)(
    "refuses a fixture role holding %s",
    async (k) => {
      expect(await codeB(probes({ fix: { [k]: true } }).p)).toBe("FIXTURE_ROLE_NOT_RESTRICTED");
    },
  );

  it("refuses a checksum mismatch, a duplicate and an unexpected applied migration", async () => {
    const sums = [...SUMS].map(([name, checksum]) => ({ name, checksum }));
    expect(await codeB(probes({ sums: [sums[0], { name: MIGRATIONS[1], checksum: "f".repeat(64) }] }).p)).toBe("MIGRATION_CHECKSUM_MISMATCH");
    expect(await codeB(probes({ sums: [sums[0]] }).p)).toBe("MIGRATION_CHECKSUM_MISMATCH");
    expect(await codeB(probes({ sums: [...sums, sums[0]] }).p)).toBe("MIGRATION_CHECKSUM_MISMATCH");
    expect(await codeB(probes({ sums: [...sums, { name: "20991231000000_foreign", checksum: "a".repeat(64) }] }).p)).toBe("MIGRATION_UNEXPECTED");
  });

  it.each([
    ["owner can log in / missing", { ownerRestricted: false }, "RLS_OWNER_NOT_RESTRICTED"],
    ["open deployment window (owner has a member)", { ownerMembers: 1 }, "RLS_OWNER_HAS_MEMBERS"],
    ["a test or deploy login is a member of the owner", { memberOfOwner: true }, "RLS_OWNER_HAS_MEMBERS"],
    ["a protected table not forced / not owner-moved", { protectedForced: RLS_PROTECTED_TABLES.length - 1 }, "RLS_PROTECTED_TABLE_STATE"],
    ["RLS outside the protected set", { rlsOutsideScope: 1 }, "RLS_SCOPE_EXCEEDED"],
    ["a test LOGIN role owns an object", { testRoleOwned: 1 }, "TEST_ROLE_OWNS_OBJECTS"],
    ["a LOGIN role with BYPASSRLS / SUPERUSER", { loginBypass: 1 }, "LOGIN_BYPASS_ROLE"],
  ])("refuses: %s", async (_l, state, expected) => {
    expect(await codeB(probes({ state }).p)).toBe(expected);
  });

  it("a failed RLS probe is refused without echoing the error", async () => {
    const { p, rlsState } = probes();
    rlsState.mockRejectedValueOnce(new Error("password=hunter2 host=secret-host"));
    let msg = "";
    try {
      await verifyGateB(validateGateA(RLS), p, MIGRATIONS, SUMS);
    } catch (e) {
      msg = (e as Error).message;
      expect((e as E2eTargetError).code).toBe("IDENTITY_QUERY_FAILED");
    }
    expect(msg).not.toMatch(/hunter2|secret-host/);
  });

  it("existing profiles never run the RLS checks, with or without checksums", async () => {
    const ci = E2E_PROFILES["ci-ephemeral"];
    const crow = (o: Partial<PgIdentityRow> = {}) => row({ database: "telvyn", marker: ci.dbMarker, dbMarker: ci.dbMarker, serverPort: 5432, ...o });
    const { p: base, rlsState, migrationChecksums } = probes();
    const p: GateBProbes = {
      ...base,
      appIdentity: vi.fn(async () => crow()),
      fixtureIdentity: vi.fn(async () => crow({ user: "telvyn_migrator" })),
      authnIdentity: vi.fn(async () => crow({ user: "telvyn_authn" })),
      financeIdentity: vi.fn(async () => crow({ user: "telvyn_finance" })),
      redisIdentity: vi.fn(async () => ({ marker: ci.redisMarker, db: 0 })),
    };
    await expect(verifyGateB(validateGateA(CI_EPHEMERAL), p, MIGRATIONS)).resolves.toEqual({ serverPort: 5432, migrations: 2 });
    await expect(verifyGateB(validateGateA(CI_EPHEMERAL), p, MIGRATIONS, new Map())).resolves.toEqual({ serverPort: 5432, migrations: 2 });
    expect(rlsState).not.toHaveBeenCalled();
    expect(migrationChecksums).not.toHaveBeenCalled();
  });

  it("probe SQL is read-only and built only from the fixed profile", () => {
    const sql = rlsStateSql(RP);
    for (const s of [sql, MIGRATION_CHECKSUM_SQL]) {
      expect(s.trim()).toMatch(/^SELECT\b/i);
      const code = s.replace(/'[^']*'/g, "''");
      expect(code).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|CREATE|DROP|GRANT|REVOKE|SET\s+ROLE|COPY|set_config)\b/i);
    }
    for (const t of RLS_PROTECTED_TABLES) expect(sql).toContain(`'${t}'`);
    expect(sql).toContain("'telvyn_schema_owner'");
    expect(sql).toContain("relforcerowsecurity");
    expect(() => rlsStateSql(E2E_PROFILES["ci-ephemeral"])).toThrow();
    expect(() => rlsStateSql({ ...RP, rls: { ...RP.rls!, ownerRole: "x'; DROP ROLE y; --" } })).toThrow();
  });
});
