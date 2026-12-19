/**
 * Fail-closed E2E target guard — INC-DB-001B.
 *
 * Two stages, both mandatory, both fail closed:
 *
 *   Gate A (PRE-connection, pure): validates the explicitly supplied
 *   environment — profile, URL syntax, protocol, host, EXTERNAL (published)
 *   port, database name, Redis logical DB, and expected role names. It opens
 *   no socket. Nothing in Gate A can prove *which* server answers; it only
 *   refuses configurations that are not on the profile's allowlist and every
 *   configuration that names a protected port.
 *
 *   Gate B (POST-connection identity): after Gate A passes, read-only probes
 *   connect and verify the server actually answering is the marked disposable
 *   test instance: current_database(), current_user, restricted runtime-role
 *   attributes (application, authentication-trust and financial identities -
 *   Phase 13-3A, ADR-0023), fixture role, PostgreSQL major version, both connections on
 *   the same server, all repository migrations applied, the per-database test
 *   instance marker, and the Redis instance marker + logical DB. Gate B is
 *   necessarily post-connection: markers live on the server, so verifying them
 *   requires a connection. It issues reads only; on any failure the run aborts
 *   before any test file (and therefore any fixture write or cleanup) executes.
 *
 * Docker port mapping: the published HOST port (e.g. 127.0.0.1:5437) is checked
 * in Gate A from the URL. The server-side port (inet_server_port(), normally
 * 5432 inside a container) is reported by Gate B but deliberately NOT required
 * to equal the host port.
 *
 * Profiles (TELVYN_E2E_PROFILE, required — there is no default):
 *   local-isolated  RETIRED (launch C0, 2026-12-04): its targets (127.0.0.1:5434 /
 *                   6381, Compose project `telvyn-ledger-dev`) are PROTECTED and refused
 *                   in every profile; naming the profile is refused (RETIRED_PROFILE).
 *   local-verify    the dedicated disposable safety-verification environment,
 *                   Compose project `telvyn-inc-db-001b-verify` (PG 127.0.0.1:5435,
 *                   DB telvyn_safety_verify; Redis 127.0.0.1:6382 db 0).
 *   verify-clean    the clean disposable verification environment migrated from an
 *                   empty database (Phase 13-2B S5), Compose project
 *                   `telvyn-verify-clean` (PG 127.0.0.1:5436, DB telvyn_clean_verify;
 *                   Redis 127.0.0.1:6383 db 0).
 *   ws-a / ws-e     launch workstream environments (launch C0): Compose projects
 *                   `telvyn-ws-a` (PG 127.0.0.1:5437, DB telvyn_ws_a; Redis 127.0.0.1:6384
 *                   db 0) and `telvyn-ws-e` (PG 127.0.0.1:5438, DB telvyn_ws_e; Redis
 *                   127.0.0.1:6385 db 0). One environment per workstream, never shared.
 *   ci-ephemeral    the GitHub Actions service containers (PG published on
 *                   55432, DB telvyn; Redis published on 56379 db 0). Requires
 *                   the GitHub Actions runtime variables AND the CI-bootstrap
 *                   markers verified in Gate B — the profile name alone, CI=true,
 *                   NODE_ENV=test or a database name never authorize a target.
 *   ci-rls          Step 13 (ADR-0030 A1, verification only): the GitHub Actions service
 *                   containers of .github/workflows/rls-verification.yml (PG published on
 *                   55433, DB telvyn_rls_verify; Redis published on 56380 db 0). Kept in
 *                   a SEPARATE registry (RLS_VERIFICATION_PROFILES) so the five profiles
 *                   above are byte-for-byte unchanged. Requires the GitHub Actions runtime
 *                   variables plus TELVYN_RLS_VERIFICATION=1, the non-owner fixture role
 *                   telvyn_fixture, and in Gate B additionally: server port 5432, every
 *                   migration's checksum equal to the repository file, a NOLOGIN table
 *                   owner with no member, FORCE RLS on exactly the protected set, no
 *                   object owned by any test LOGIN role, and a restricted fixture role.
 *                   Only test/rls/rls-global-setup.ts supplies that evidence; the ordinary
 *                   E2E lane cannot use this profile (Gate B fails closed without it).
 *
 * This is a safety interlock against operator/config mistakes. It is not a
 * security boundary against a privileged or malicious operator, who can always
 * forge markers on a server they control.
 *
 * Diagnostics never include credentials or raw URLs.
 */
import { createHash } from "node:crypto";

export type E2eProfileName = "local-verify" | "verify-clean" | "ws-a" | "ws-e" | "ci-ephemeral";
/** Step 13: RLS verification profiles (separate registry; see RLS_VERIFICATION_PROFILES). */
export type RlsProfileName = "ci-rls";
export type AnyProfileName = E2eProfileName | RlsProfileName;

interface PgExpectation {
  hosts: readonly string[];
  port: number;
  database: string;
  appUser: string;
  fixtureUser: string;
  /** Phase 13-3A (ADR-0023 TB-R1): MFA state + step-up issuance identity. */
  authnUser: string;
  /** Phase 13-3A (ADR-0023 TB-R1): financial execution identity. */
  financeUser: string;
}
interface RedisExpectation {
  hosts: readonly string[];
  port: number;
  db: number;
}
export interface E2eProfile {
  name: AnyProfileName;
  pg: PgExpectation;
  redis: RedisExpectation;
  /** Value of the DB-level setting `telvyn.e2e_instance` on the target database. */
  dbMarker: string;
  /** Value of the Redis key REDIS_MARKER_KEY on the target logical DB. */
  redisMarker: string;
  /** Extra environment preconditions (beyond the profile variable). */
  requireEnv: Readonly<Record<string, string>>;
  /** Step 13: present only on RLS verification profiles; adds Gate B checks (verifyRlsProfile). */
  rls?: RlsExpectation;
}

/** Step 13 (ADR-0030 A1): extra Gate B expectations of an RLS verification profile. */
export interface RlsExpectation {
  /** Server-side port (inet_server_port()) of the service container. */
  serverPort: number;
  /** The NOLOGIN owner of every protected table (ADR-0030 §11 A1.2). */
  ownerRole: string;
  /** Exactly the tables that carry ENABLE + FORCE ROW LEVEL SECURITY. */
  protectedTables: readonly string[];
}

/** Ports that are never a valid E2E target in ANY profile: native/legacy (5432/6379),
 *  FMC (5433/6380) and the telvyn-ledger-dev data plane (5434/6381, protected since
 *  launch C0 — owner decision D9, 2026-12-04). */
export const PROTECTED_PG_PORTS: readonly number[] = [5432, 5433, 5434];
export const PROTECTED_REDIS_PORTS: readonly number[] = [6379, 6380, 6381];
const ALL_PROTECTED_PORTS = new Set<number>([...PROTECTED_PG_PORTS, ...PROTECTED_REDIS_PORTS]);

export const DB_MARKER_SETTING = "telvyn.e2e_instance";
export const REDIS_MARKER_KEY = "telvyn:e2e:instance-marker";
export const MIN_SERVER_VERSION_NUM = 180000;

const RUNTIME_USERS = {
  appUser: "telvyn_app",
  fixtureUser: "telvyn_migrator",
  authnUser: "telvyn_authn",
  financeUser: "telvyn_finance",
} as const;

export const E2E_PROFILES: Readonly<Record<E2eProfileName, E2eProfile>> = {
  // INC-DB-001B-PRE2: the dedicated disposable safety-verification environment
  // (Compose project `telvyn-inc-db-001b-verify`, docker-compose.local-verify.yml).
  // Exact targets only — no host/port/database override exists.
  "local-verify": {
    name: "local-verify",
    pg: { hosts: ["127.0.0.1"], port: 5435, database: "telvyn_safety_verify", ...RUNTIME_USERS },
    redis: { hosts: ["127.0.0.1"], port: 6382, db: 0 },
    dbMarker: "telvyn-inc-db-001b-local-verify",
    redisMarker: "telvyn-inc-db-001b-local-verify",
    requireEnv: {},
  },
  // Phase 13-2B S5: the CLEAN disposable verification environment (Compose project
  // `telvyn-verify-clean`, docker-compose.verify-clean.yml), migrated from an empty
  // database. Exact targets only — no host/port/database override exists.
  "verify-clean": {
    name: "verify-clean",
    pg: { hosts: ["127.0.0.1"], port: 5436, database: "telvyn_clean_verify", ...RUNTIME_USERS },
    redis: { hosts: ["127.0.0.1"], port: 6383, db: 0 },
    dbMarker: "telvyn-verify-clean",
    redisMarker: "telvyn-verify-clean",
    requireEnv: {},
  },
  // Launch C0: one disposable environment per workstream (docker-compose.ws-a.yml /
  // docker-compose.ws-e.yml). Exact targets only — no host/port/database override exists,
  // and each profile refuses the other's targets.
  "ws-a": {
    name: "ws-a",
    pg: { hosts: ["127.0.0.1"], port: 5437, database: "telvyn_ws_a", ...RUNTIME_USERS },
    redis: { hosts: ["127.0.0.1"], port: 6384, db: 0 },
    dbMarker: "telvyn-launch/ws-a",
    redisMarker: "telvyn-launch/ws-a",
    requireEnv: {},
  },
  "ws-e": {
    name: "ws-e",
    pg: { hosts: ["127.0.0.1"], port: 5438, database: "telvyn_ws_e", ...RUNTIME_USERS },
    redis: { hosts: ["127.0.0.1"], port: 6385, db: 0 },
    dbMarker: "telvyn-launch/ws-e",
    redisMarker: "telvyn-launch/ws-e",
    requireEnv: {},
  },
  "ci-ephemeral": {
    name: "ci-ephemeral",
    pg: { hosts: ["localhost", "127.0.0.1"], port: 55432, database: "telvyn", ...RUNTIME_USERS },
    redis: { hosts: ["localhost", "127.0.0.1"], port: 56379, db: 0 },
    dbMarker: "telvyn-e2e/ci-ephemeral",
    redisMarker: "telvyn-e2e/ci-ephemeral",
    requireEnv: { GITHUB_ACTIONS: "true", CI: "true" },
  },
};

/** Step 13 (ADR-0030 A1 verification): the step-1 protected set of the RLS verification lane. */
export const RLS_PROTECTED_TABLES: readonly string[] = [
  "SipTrunk",
  "RoutingProfile",
  "LcrPolicy",
  "SpendLimit",
  "VelocityLimit",
  "DestinationRule",
  "SpendReservation",
  "FraudEvent",
];

/**
 * Step 13: RLS verification profiles. A SEPARATE registry, so E2E_PROFILES (and every
 * check that iterates it) is unchanged. ci-rls differs from ci-ephemeral in every
 * target dimension (ports, database, markers) and in its fixture identity: the A1.4
 * non-owner role telvyn_fixture, never the table-owning deploy role.
 */
export const RLS_VERIFICATION_PROFILES: Readonly<Record<RlsProfileName, E2eProfile>> = {
  "ci-rls": {
    name: "ci-rls",
    pg: {
      hosts: ["localhost", "127.0.0.1"],
      port: 55433,
      database: "telvyn_rls_verify",
      appUser: "telvyn_app",
      fixtureUser: "telvyn_fixture",
      authnUser: "telvyn_authn",
      financeUser: "telvyn_finance",
    },
    redis: { hosts: ["localhost", "127.0.0.1"], port: 56380, db: 0 },
    dbMarker: "telvyn-e2e/ci-rls",
    redisMarker: "telvyn-e2e/ci-rls",
    requireEnv: { GITHUB_ACTIONS: "true", CI: "true", TELVYN_RLS_VERIFICATION: "1" },
    rls: { serverPort: 5432, ownerRole: "telvyn_schema_owner", protectedTables: RLS_PROTECTED_TABLES },
  },
};

/** Variables that once (or elsewhere) bypassed host/DB checks — refused outright. */
const RETIRED_OVERRIDES = ["TELVYN_E2E_ALLOW_TARGET"] as const;
/** Profiles that once existed; naming one is refused explicitly, before any URL is read. */
export const RETIRED_PROFILES: readonly string[] = ["local-isolated"];

export class E2eTargetError extends Error {
  constructor(
    readonly gate: "A" | "B",
    readonly code: string,
    message: string,
  ) {
    super(`[e2e-target-guard] Gate ${gate} ${code}: ${message}`);
    this.name = "E2eTargetError";
  }
}
const failA = (code: string, msg: string): never => {
  throw new E2eTargetError("A", code, msg);
};
const failB = (code: string, msg: string): never => {
  throw new E2eTargetError("B", code, msg);
};

export interface PgTarget {
  host: string;
  port: number;
  database: string;
  user: string;
}
export interface RedisTarget {
  host: string;
  port: number;
  db: number;
}
export interface GateAResult {
  profile: E2eProfile;
  app: PgTarget;
  fixture: PgTarget;
  authn: PgTarget;
  finance: PgTarget;
  redis: RedisTarget;
  /** Credential-free identity of the validated targets (stable across processes). */
  fingerprint: string;
}

type Env = Readonly<Record<string, string | undefined>>;

function parseUrl(label: string, raw: string | undefined): URL {
  if (raw === undefined || raw.trim() === "") failA("MISSING_URL", `${label} must be explicitly set (no fallback, no .env).`);
  try {
    return new URL(raw as string);
  } catch {
    return failA("MALFORMED_URL", `${label} is not a valid URL.`);
  }
}

function parsePort(label: string, u: URL): number {
  if (u.port === "") failA("MISSING_PORT", `${label} must state an explicit port.`);
  const port = Number(u.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) failA("BAD_PORT", `${label} has an invalid port.`);
  return port;
}

function parsePg(label: string, raw: string | undefined, exp: PgExpectation, expectedUser: string): PgTarget {
  const u = parseUrl(label, raw);
  if (u.protocol !== "postgresql:" && u.protocol !== "postgres:") failA("BAD_PROTOCOL", `${label} must use the postgresql scheme.`);
  const port = parsePort(label, u);
  if (ALL_PROTECTED_PORTS.has(port)) failA("PROTECTED_PORT", `${label} names protected port ${port}; refusing.`);
  const host = u.hostname.toLowerCase();
  if (!exp.hosts.includes(host)) failA("HOST_NOT_ALLOWED", `${label} host is not on the profile allowlist.`);
  if (port !== exp.port) failA("PORT_NOT_ALLOWED", `${label} port ${port} is not the profile's published port ${exp.port}.`);
  const database = decodeURIComponent(u.pathname.replace(/^\//, ""));
  if (database !== exp.database) failA("DATABASE_NOT_ALLOWED", `${label} database is not the profile's database.`);
  const user = decodeURIComponent(u.username);
  if (user !== expectedUser) failA("ROLE_NOT_ALLOWED", `${label} role is not the expected ${expectedUser}.`);
  // L1: a URL fragment is never meaningful for a database target, and a repeated
  // parameter is ambiguous (drivers may honour a different occurrence than this check).
  if (u.hash !== "") failA("BAD_QUERY", `${label} must not carry a URL fragment.`);
  for (const key of u.searchParams.keys()) {
    if (key !== "schema") failA("BAD_QUERY", `${label} carries an unsupported query parameter.`);
    if (u.searchParams.getAll(key).length > 1) failA("BAD_QUERY", `${label} repeats a query parameter.`);
  }
  const schema = u.searchParams.get("schema");
  if (schema !== null && schema !== "public") failA("BAD_QUERY", `${label} schema must be public.`);
  return { host, port, database, user };
}

function parseRedis(raw: string | undefined, exp: RedisExpectation): RedisTarget {
  const u = parseUrl("REDIS_URL", raw);
  if (u.protocol !== "redis:") failA("BAD_PROTOCOL", "REDIS_URL must use the plain redis scheme.");
  const port = parsePort("REDIS_URL", u);
  if (ALL_PROTECTED_PORTS.has(port)) failA("PROTECTED_PORT", `REDIS_URL names protected port ${port}; refusing.`);
  const host = u.hostname.toLowerCase();
  if (!exp.hosts.includes(host)) failA("HOST_NOT_ALLOWED", "REDIS_URL host is not on the profile allowlist.");
  if (port !== exp.port) failA("PORT_NOT_ALLOWED", `REDIS_URL port ${port} is not the profile's published port ${exp.port}.`);
  const path = u.pathname.replace(/^\//, "");
  if (path !== "" && !/^\d+$/.test(path)) failA("BAD_REDIS_DB", "REDIS_URL logical DB must be a number.");
  const db = path === "" ? 0 : Number(path);
  if (db !== exp.db) failA("REDIS_DB_NOT_ALLOWED", `REDIS_URL logical DB ${db} is not the profile's DB ${exp.db}.`);
  if (u.search !== "") failA("BAD_QUERY", "REDIS_URL must not carry query parameters.");
  if (u.hash !== "") failA("BAD_QUERY", "REDIS_URL must not carry a URL fragment.");
  return { host, port, db };
}

export function fingerprintOf(
  profile: AnyProfileName,
  app: PgTarget,
  fixture: PgTarget,
  redis: RedisTarget,
  trust: readonly PgTarget[] = [],
): string {
  const pgId = (t: PgTarget) => `${t.host}:${t.port}/${t.database}@${t.user}`;
  const id = [profile, pgId(app), pgId(fixture), `${redis.host}:${redis.port}/${redis.db}`, ...trust.map(pgId)].join("|");
  return createHash("sha256").update(id).digest("hex");
}

/** Gate A — pure, pre-connection. Throws E2eTargetError, else returns the validated targets. */
export function validateGateA(env: Env): GateAResult {
  for (const k of RETIRED_OVERRIDES) {
    if (env[k] !== undefined) failA("RETIRED_OVERRIDE", `${k} is retired and no longer authorizes any target; remove it and set TELVYN_E2E_PROFILE.`);
  }
  const name = env.TELVYN_E2E_PROFILE;
  if (name === undefined || name === "") failA("MISSING_PROFILE", "TELVYN_E2E_PROFILE must be set (local-verify | verify-clean | ws-a | ws-e | ci-ephemeral; RLS verification lane: ci-rls).");
  if (RETIRED_PROFILES.includes(name as string)) failA("RETIRED_PROFILE", `profile ${name as string} is retired; its targets are protected.`);
  // Step 13: an RLS verification profile is looked up in its own registry; every other
  // name follows the unchanged E2E_PROFILES path.
  const isRlsProfile = Object.prototype.hasOwnProperty.call(RLS_VERIFICATION_PROFILES, name as string);
  if (!isRlsProfile && !Object.prototype.hasOwnProperty.call(E2E_PROFILES, name as string)) failA("INVALID_PROFILE", "TELVYN_E2E_PROFILE is not a known profile.");
  const profile = isRlsProfile ? RLS_VERIFICATION_PROFILES[name as RlsProfileName] : E2E_PROFILES[name as E2eProfileName];
  for (const [k, v] of Object.entries(profile.requireEnv)) {
    if (env[k] !== v) failA("PROFILE_PRECONDITION", `profile ${profile.name} requires ${k}=${v}.`);
  }
  const app = parsePg("DATABASE_URL", env.DATABASE_URL, profile.pg, profile.pg.appUser);
  const fixture = parsePg("E2E_FIXTURE_DATABASE_URL", env.E2E_FIXTURE_DATABASE_URL, profile.pg, profile.pg.fixtureUser);
  if (app.host !== fixture.host) failA("SPLIT_TARGET", "DATABASE_URL and E2E_FIXTURE_DATABASE_URL must name the same host.");
  // Phase 13-3A (ADR-0023 TB-R1): the application process also opens the
  // authentication-trust and financial identities; both are validated exactly
  // like the runtime URL (same profile target, their own expected role).
  const authn = parsePg("AUTHN_DATABASE_URL", env.AUTHN_DATABASE_URL, profile.pg, profile.pg.authnUser);
  const finance = parsePg("FINANCE_DATABASE_URL", env.FINANCE_DATABASE_URL, profile.pg, profile.pg.financeUser);
  if (authn.host !== app.host || finance.host !== app.host) {
    failA("SPLIT_TARGET", "AUTHN_DATABASE_URL and FINANCE_DATABASE_URL must name the same host as DATABASE_URL.");
  }
  const redis = parseRedis(env.REDIS_URL, profile.redis);
  return { profile, app, fixture, authn, finance, redis, fingerprint: fingerprintOf(profile.name, app, fixture, redis, [authn, finance]) };
}

// ---------------------------------------------------------------- Gate B ----

export interface PgIdentityRow {
  database: string;
  user: string;
  serverVersionNum: number;
  serverPort: number | null;
  postmasterStart: string;
  /** Effective value of the marker setting in this session (current_setting). */
  marker: string | null;
  /** Value stored at DATABASE level only (pg_db_role_setting, setrole = 0, this database). */
  dbMarker: string | null;
  /** True if the marker is also set anywhere other than this database's own default
   *  (a role-level, role-in-database, or cluster-wide default) — refused (M2). */
  markerOverride: boolean;
  /** Owner of the current database. */
  dbOwner: string;
  /** N1: the connected role is a member (direct or indirect, any option) of the
   *  database owner role, so it could act as the owner and write the marker. */
  ownerMember: boolean;
  isSuperuser: boolean;
  canCreateRole: boolean;
  canCreateDb: boolean;
  bypassRls: boolean;
  canCreateInDatabase: boolean;
  memberOfPrivileged: boolean;
}
export interface MigrationState {
  applied: string[];
  unfinished: number;
}
export interface RedisIdentity {
  marker: string | null;
  db: number;
}
/** Read-only probes. Implementations MUST NOT write. */
export interface GateBProbes {
  appIdentity(): Promise<PgIdentityRow>;
  fixtureIdentity(): Promise<PgIdentityRow>;
  authnIdentity(): Promise<PgIdentityRow>;
  financeIdentity(): Promise<PgIdentityRow>;
  migrationState(): Promise<MigrationState>;
  redisIdentity(): Promise<RedisIdentity>;
  /** Step 13, RLS verification profiles only (read-only; RLS_STATE_SQL). */
  rlsState?(): Promise<RlsStateRow>;
  /** Step 13, RLS verification profiles only (read-only; MIGRATION_CHECKSUM_SQL). */
  migrationChecksums?(): Promise<MigrationChecksumRow[]>;
}
/** Step 13: catalog state read by RLS_STATE_SQL (counts are plain numbers). */
export interface RlsStateRow {
  /** The owner role exists, is NOLOGIN and holds no elevated attribute. */
  ownerRestricted: boolean;
  /** Members of the owner role (any option) — 0 at rest. */
  ownerMembers: number;
  /** Protected tables owned by the owner role with ENABLE + FORCE RLS. */
  protectedForced: number;
  /** Relations with RLS enabled outside the protected set (any schema). */
  rlsOutsideScope: number;
  /** Relations, functions and schemas owned by any of the four test LOGIN roles. */
  testRoleOwned: number;
  /** LOGIN roles with BYPASSRLS or SUPERUSER other than the database owner (bootstrap admin). */
  loginBypass: number;
  /** A test LOGIN role (or the deploy role) is a member of the owner role. */
  memberOfOwner: boolean;
}
export interface MigrationChecksumRow {
  name: string;
  checksum: string;
}
export interface GateBResult {
  serverPort: number | null;
  migrations: number;
}

async function probe<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch {
    return failB("IDENTITY_QUERY_FAILED", `${what} identity probe failed; refusing (no detail is echoed).`);
  }
}

/** The SQL the PostgreSQL probe runs (exported so tests can assert it is read-only). */
export const PG_IDENTITY_SQL = `SELECT current_database() AS database,
  current_user AS "user",
  current_setting('server_version_num')::int AS "serverVersionNum",
  inet_server_port() AS "serverPort",
  pg_postmaster_start_time()::text AS "postmasterStart",
  current_setting('${DB_MARKER_SETTING}', true) AS marker,
  (SELECT substr(c, strpos(c, '=') + 1)
     FROM pg_db_role_setting s CROSS JOIN LATERAL unnest(s.setconfig) AS c
    WHERE s.setrole = 0 AND s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND split_part(c, '=', 1) = '${DB_MARKER_SETTING}') AS "dbMarker",
  (EXISTS (SELECT 1 FROM pg_db_role_setting s CROSS JOIN LATERAL unnest(s.setconfig) AS c
            WHERE split_part(c, '=', 1) = '${DB_MARKER_SETTING}'
              AND NOT (s.setrole = 0 AND s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())))) AS "markerOverride",
  (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = current_database()) AS "dbOwner",
  (SELECT pg_has_role(current_user, datdba, 'MEMBER') FROM pg_database WHERE datname = current_database()) AS "ownerMember",
  r.rolsuper AS "isSuperuser", r.rolcreaterole AS "canCreateRole", r.rolcreatedb AS "canCreateDb",
  r.rolbypassrls AS "bypassRls",
  has_database_privilege(current_database(), 'CREATE') AS "canCreateInDatabase",
  (EXISTS (SELECT 1 FROM pg_roles p WHERE p.rolname IN ('telvyn_migrator','telvyn_ledger_fn','telvyn_recon_fn','telvyn_identity_fn','telvyn_fin_gov','telvyn_ledger_admin','telvyn')
           AND p.rolname <> current_user AND pg_has_role(current_user, p.oid, 'MEMBER'))) AS "memberOfPrivileged"
FROM pg_roles r WHERE r.rolname = current_user`;

export const MIGRATION_STATE_SQL = `SELECT migration_name AS name, (finished_at IS NOT NULL AND rolled_back_at IS NULL) AS ok
FROM "_prisma_migrations"`;

/** Step 13: applied migrations and their checksums (read-only; RLS verification profiles only). */
export const MIGRATION_CHECKSUM_SQL = `SELECT migration_name AS name, checksum
FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`;

const SQL_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const sqlList = (names: readonly string[]): string => {
  for (const n of names) if (!SQL_IDENT.test(n)) throw new Error("rlsStateSql: unexpected identifier");
  return names.map((n) => `'${n}'`).join(", ");
};

/**
 * Step 13: read-only catalog probe for an RLS verification profile. The identifiers come
 * only from the fixed profile definition (validated as plain identifiers), never from the
 * environment.
 */
export function rlsStateSql(profile: E2eProfile): string {
  const rls = profile.rls;
  if (!rls) throw new Error("rlsStateSql: not an RLS verification profile");
  const owner = sqlList([rls.ownerRole]);
  const tables = sqlList(rls.protectedTables);
  const users = sqlList([profile.pg.appUser, profile.pg.fixtureUser, profile.pg.authnUser, profile.pg.financeUser]);
  return `SELECT
  EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${owner} AND NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls
            AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication) AS "ownerRestricted",
  (SELECT count(*)::int FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid WHERE g.rolname = ${owner}) AS "ownerMembers",
  (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relname IN (${tables})
       AND pg_get_userbyid(c.relowner) = ${owner} AND c.relrowsecurity AND c.relforcerowsecurity) AS "protectedForced",
  (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relrowsecurity AND NOT (n.nspname = 'public' AND c.relname IN (${tables}))) AS "rlsOutsideScope",
  ((SELECT count(*) FROM pg_class WHERE pg_get_userbyid(relowner) IN (${users}))
   + (SELECT count(*) FROM pg_proc WHERE pg_get_userbyid(proowner) IN (${users}))
   + (SELECT count(*) FROM pg_namespace WHERE pg_get_userbyid(nspowner) IN (${users})))::int AS "testRoleOwned",
  (SELECT count(*)::int FROM pg_roles r WHERE r.rolcanlogin AND (r.rolbypassrls OR r.rolsuper)
     AND r.oid <> (SELECT datdba FROM pg_database WHERE datname = current_database())) AS "loginBypass",
  EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname IN (${users}, 'telvyn_migrator')
            AND pg_has_role(r.oid, (SELECT oid FROM pg_roles WHERE rolname = ${owner}), 'MEMBER')) AS "memberOfOwner"`;
}

/**
 * Step 13 — the additional Gate B checks of an RLS verification profile (ADR-0030 A1).
 * Runs only when the profile carries `rls`; no existing profile does.
 */
async function verifyRlsProfile(
  p: E2eProfile,
  app: PgIdentityRow,
  fix: PgIdentityRow,
  probes: GateBProbes,
  expectedMigrations: readonly string[],
  expectedChecksums: ReadonlyMap<string, string> | undefined,
): Promise<void> {
  const rls = p.rls as RlsExpectation;
  const stateProbe = probes.rlsState;
  const checksumProbe = probes.migrationChecksums;
  if (!stateProbe || !checksumProbe || !expectedChecksums) {
    failB("RLS_PROFILE_INCOMPLETE", `profile ${p.name} requires the RLS state probe, the checksum probe and the repository checksums; refusing (use the RLS verification lane).`);
  }
  if (app.serverPort !== rls.serverPort) failB("WRONG_SERVER_PORT", `server port is not the ${p.name} service port ${rls.serverPort}.`);
  if (fix.canCreateRole || fix.canCreateDb || fix.bypassRls || fix.canCreateInDatabase || fix.memberOfPrivileged) {
    failB("FIXTURE_ROLE_NOT_RESTRICTED", "the fixture role holds privileges a non-owner fixture identity must not have.");
  }

  const expected = expectedChecksums as ReadonlyMap<string, string>;
  if (expected.size !== expectedMigrations.length || expectedMigrations.some((m) => !expected.has(m))) {
    failB("RLS_PROFILE_INCOMPLETE", "repository checksums do not cover exactly the repository migrations.");
  }
  const rows = await probe("migration checksum", () => (checksumProbe as NonNullable<GateBProbes["migrationChecksums"]>)());
  const applied = new Map<string, string>(rows.map((r) => [r.name, r.checksum] as [string, string]));
  if (applied.size !== rows.length) failB("MIGRATION_CHECKSUM_MISMATCH", "a migration is recorded more than once.");
  for (const name of applied.keys()) {
    if (!expected.has(name)) failB("MIGRATION_UNEXPECTED", "the target has an applied migration that is not in the repository.");
  }
  for (const [name, sum] of expected) {
    if (applied.get(name) !== sum) failB("MIGRATION_CHECKSUM_MISMATCH", "an applied migration's checksum differs from the repository file.");
  }

  const s = await probe("RLS state", () => (stateProbe as NonNullable<GateBProbes["rlsState"]>)());
  if (!s.ownerRestricted) failB("RLS_OWNER_NOT_RESTRICTED", `the table owner role ${rls.ownerRole} is missing, can log in, or holds an elevated attribute.`);
  if (s.ownerMembers !== 0) failB("RLS_OWNER_HAS_MEMBERS", `the table owner role has ${s.ownerMembers} member(s); a deployment window is open.`);
  if (s.memberOfOwner) failB("RLS_OWNER_HAS_MEMBERS", "a test or deploy LOGIN role is a member of the table owner role.");
  if (s.protectedForced !== rls.protectedTables.length) {
    failB("RLS_PROTECTED_TABLE_STATE", `${s.protectedForced} of ${rls.protectedTables.length} protected tables are owner-moved with ENABLE + FORCE RLS.`);
  }
  if (s.rlsOutsideScope !== 0) failB("RLS_SCOPE_EXCEEDED", `RLS is enabled on ${s.rlsOutsideScope} relation(s) outside the protected set.`);
  if (s.testRoleOwned !== 0) failB("TEST_ROLE_OWNS_OBJECTS", `test LOGIN roles own ${s.testRoleOwned} object(s).`);
  if (s.loginBypass !== 0) failB("LOGIN_BYPASS_ROLE", `${s.loginBypass} LOGIN role(s) other than the bootstrap administrator hold BYPASSRLS or SUPERUSER.`);
}

/**
 * Gate B — post-connection identity. `expectedMigrations` are the migration
 * directory names in the repository; every one must be applied and finished.
 * Step 13: `expectedChecksums` (migration name → sha256 of its migration.sql) is
 * required — together with the optional RLS probes — only by RLS verification
 * profiles; every existing profile ignores it.
 */
export async function verifyGateB(
  a: GateAResult,
  probes: GateBProbes,
  expectedMigrations: readonly string[],
  expectedChecksums?: ReadonlyMap<string, string>,
): Promise<GateBResult> {
  const p = a.profile;
  const app = await probe("application database", () => probes.appIdentity());
  const fix = await probe("fixture database", () => probes.fixtureIdentity());
  const authn = await probe("authentication-trust database", () => probes.authnIdentity());
  const finance = await probe("financial database", () => probes.financeIdentity());

  for (const [label, row, user] of [
    ["application", app, p.pg.appUser],
    ["fixture", fix, p.pg.fixtureUser],
    ["authentication-trust", authn, p.pg.authnUser],
    ["financial", finance, p.pg.financeUser],
  ] as const) {
    if (row.database !== p.pg.database) failB("WRONG_DATABASE", `${label} connection reports an unexpected current_database().`);
    if (row.user !== user) failB("WRONG_ROLE", `${label} connection reports an unexpected current_user.`);
    if (!(row.serverVersionNum >= MIN_SERVER_VERSION_NUM)) failB("WRONG_SERVER", `${label} server is older than PostgreSQL 18.`);
    // M2: the marker must be a DATABASE-level default (settable only by the database
    // owner or a superuser), must not also exist at role / role-in-database / cluster
    // level (a role can set its own defaults), and the session's effective value must
    // equal it (no session/startup override).
    if (row.dbMarker !== p.dbMarker) failB(row.dbMarker ? "WRONG_DB_MARKER" : "MISSING_DB_MARKER", `${label} database does not carry the ${p.name} test-instance marker at database level.`);
    if (row.markerOverride) failB("MARKER_OVERRIDE", `the test-instance marker is also set at role or cluster level; refusing.`);
    if (row.marker !== row.dbMarker) failB("MARKER_OVERRIDE", `${label} session's effective marker differs from the database-level marker; refusing.`);
    if (row.dbOwner === p.pg.appUser || row.dbOwner === p.pg.fixtureUser) failB("MARKER_WRITABLE_BY_TEST_ROLE", "the target database is owned by a test role, which could write the marker; refusing.");
    // N1: membership in the owner role (SET/INHERIT, direct or indirect) is equivalent to ownership here.
    if (row.ownerMember) failB("MARKER_WRITABLE_BY_TEST_ROLE", `${label} role is a member of the database owner role, which could write the marker; refusing.`);
    if (row.isSuperuser) failB("PRIVILEGED_ROLE", `${label} role is a superuser.`);
  }
  for (const other of [fix, authn, finance]) {
    if (app.postmasterStart !== other.postmasterStart || app.serverPort !== other.serverPort) {
      failB("SPLIT_SERVER", "application, fixture and trust connections reached different servers.");
    }
  }
  for (const [label, row] of [
    ["application", app],
    ["authentication-trust", authn],
    ["financial", finance],
  ] as const) {
    if (row.canCreateRole || row.canCreateDb || row.bypassRls || row.canCreateInDatabase || row.memberOfPrivileged) {
      failB("RUNTIME_ROLE_NOT_RESTRICTED", `the ${label} runtime role holds privileges a restricted runtime identity must not have.`);
    }
  }

  const mig = await probe("migration state", () => probes.migrationState());
  if (mig.unfinished > 0) failB("MIGRATION_INCOMPLETE", "a migration is failed, rolled back or unfinished.");
  const applied = new Set(mig.applied);
  const missing = expectedMigrations.filter((m) => !applied.has(m));
  if (missing.length > 0) failB("MIGRATION_MISSING", `${missing.length} repository migration(s) are not applied on the target.`);

  const r = await probe("redis", () => probes.redisIdentity());
  if (r.db !== p.redis.db) failB("WRONG_REDIS_DB", "Redis connection is on an unexpected logical DB.");
  if (r.marker !== p.redisMarker) failB(r.marker ? "WRONG_REDIS_MARKER" : "MISSING_REDIS_MARKER", `Redis does not carry the ${p.name} test-instance marker.`);

  // Step 13: additional checks for RLS verification profiles only.
  if (p.rls) await verifyRlsProfile(p, app, fix, probes, expectedMigrations, expectedChecksums);

  return { serverPort: app.serverPort, migrations: mig.applied.length };
}
