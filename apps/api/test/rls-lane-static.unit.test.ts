/**
 * Step 13 — static guard over the RLS verification lane: it stays guarded, separate from the
 * unit and E2E lanes, verification-only, and scoped to the ephemeral ci-rls database.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import unitConfig from "../vitest.config";
import e2eConfig from "../vitest.e2e.config";
import rlsConfig from "../vitest.rls.config";

const API = path.resolve(__dirname, "..");
const ROOT = path.resolve(API, "../..");
const RLS_TEST_DIR = path.join(API, "test/rls");
const SQL_DIR = path.join(ROOT, "scripts/db/rls-verification");
const read = (p: string) => readFileSync(p, "utf8");
const laneFiles = readdirSync(RLS_TEST_DIR).filter((f) => f.endsWith(".rls.ts"));
const sqlFiles = readdirSync(SQL_DIR).filter((f) => f.endsWith(".sql"));

describe("RLS lane configuration", () => {
  it("runs only test/rls/*.rls.ts, behind the ci-rls global setup and the E2E worker guard + fence", () => {
    const t = rlsConfig.test!;
    expect(t.include).toEqual(["test/rls/*.rls.ts"]);
    expect(t.globalSetup).toEqual(["./test/rls/rls-global-setup.ts"]);
    expect(t.setupFiles).toEqual(["./test/setup-e2e.ts"]);
    expect(t.fileParallelism).toBe(false);
  });

  it("is not part of the unit or E2E lanes", () => {
    for (const g of [...(unitConfig.test!.include ?? []), ...(e2eConfig.test!.include ?? [])]) {
      expect(g).not.toMatch(/rls/);
      expect(g.endsWith(".rls.ts")).toBe(false);
    }
    expect(laneFiles.length).toBeGreaterThanOrEqual(1);
  });

  it("the global setup refuses every profile but ci-rls and supplies the RLS evidence to Gate B", () => {
    const src = read(path.join(RLS_TEST_DIR, "rls-global-setup.ts"));
    expect(src).toMatch(/profile\.name !== "ci-rls"/);
    expect(src).toMatch(/verifyGateB\(gateA, probes, \[\.\.\.checksums\.keys\(\)\], checksums\)/);
    expect(src).toMatch(/rlsState:/);
    expect(src).toMatch(/migrationChecksums:/);
    expect(src).toMatch(/acquireRunLease\(driver\)/);
  });
});

describe("RLS lane sources", () => {
  it.each(laneFiles)("%s: the worker guard is imported before any client, no fallback, no protected target", (f) => {
    const src = read(path.join(RLS_TEST_DIR, f));
    const guardAt = src.indexOf('import { E2E_TARGET } from "../e2e-guard"');
    expect(guardAt).toBeGreaterThan(-1);
    const firstClient = src.search(/new (PrismaClient|PrismaService|Redis)\(|createApp\(/);
    if (firstClient > -1) expect(guardAt).toBeLessThan(firstClient);
    expect(src).not.toMatch(/process\.env\.\w+\s*\?\?=/);
    expect(src).not.toMatch(/(localhost|127\.0\.0\.1):(543[2-6]|638[0-3])\b/);
    expect(src).not.toMatch(/TELVYN_E2E_ALLOW_TARGET|session_replication_role|createApp\(/i);
    // Every statement runs as the session's own login: no role switching in code.
    expect(src).not.toMatch(/["'`][^"'`]*\bSET\s+(LOCAL\s+)?ROLE\b/i);
    expect(src).not.toMatch(/\b(TRUNCATE|DROP\s+(TABLE|POLICY|ROLE)|DISABLE\s+ROW\s+LEVEL|NO\s+FORCE)\b/i);
  });
});

describe("RLS verification SQL", () => {
  it("found the scripts", () => {
    expect(sqlFiles.sort()).toEqual([
      "ci-rls-apply.sql",
      "ci-rls-checks.sql",
      "ci-rls-fixtures.sql",
      "ci-rls-mark-instance.sql",
      "ci-rls-roles.sql",
      "ci-rls-window-post.sql",
      "ci-rls-window-pre.sql",
    ]);
  });

  it.each(sqlFiles)("%s: refuses any database but the marked ephemeral telvyn_rls_verify", (f) => {
    const src = read(path.join(SQL_DIR, f));
    expect(src).toMatch(/\\set ON_ERROR_STOP on/);
    expect(src).toMatch(/current_database\(\) <> 'telvyn_rls_verify'/);
    if (f !== "ci-rls-mark-instance.sql") expect(src).toMatch(/current_setting\('telvyn\.e2e_instance', true\) IS DISTINCT FROM 'telvyn-e2e\/ci-rls'/);
    // Never a bypass role, never a password or credential in the file.
    expect(src).not.toMatch(/\bBYPASSRLS\b|\bSUPERUSER\b/);
    expect(src).not.toMatch(/PASSWORD\s+'/i);
  });

  // Review M-1: roles and memberships are cluster-wide, so every script also refuses any
  // cluster but the dedicated ephemeral service of rls-verification.yml.
  const DEDICATED_PGDATA = "/var/lib/postgresql/telvyn-ci-rls-ephemeral";
  const DB_SET_GUARD = /FROM pg_database\s+WHERE datname NOT IN \('postgres', 'template0', 'template1', 'telvyn_rls_verify'\)\) THEN\s+RAISE EXCEPTION/;

  it.each(sqlFiles)("%s: refuses any cluster holding another database", (f) => {
    expect(read(path.join(SQL_DIR, f))).toMatch(DB_SET_GUARD);
  });

  it.each(sqlFiles.filter((f) => f !== "ci-rls-apply.sql"))("%s: refuses any cluster but the dedicated data directory", (f) => {
    const src = read(path.join(SQL_DIR, f));
    expect(src).toContain(`IF current_setting('data_directory') IS DISTINCT FROM '${DEDICATED_PGDATA}' THEN`);
  });

  const firstClusterChange: [string, RegExp][] = [
    ["ci-rls-mark-instance.sql", /EXECUTE format\('ALTER DATABASE/],
    ["ci-rls-roles.sql", /^\s*CREATE ROLE /m],
    ["ci-rls-window-pre.sql", /^GRANT /m],
  ];
  it.each(firstClusterChange)("%s: the cluster guards run before the first cluster or database change", (f, firstChange) => {
    const src = read(path.join(SQL_DIR, f));
    const change = src.search(firstChange);
    expect(change).toBeGreaterThan(-1);
    expect(src.indexOf("current_setting('data_directory')")).toBeGreaterThan(-1);
    expect(src.indexOf("current_setting('data_directory')")).toBeLessThan(change);
    expect(src.search(DB_SET_GUARD)).toBeLessThan(change);
  });

  // PR #74 follow-up: a marker set by hand on a cluster with another server port is refused by
  // every script, not only by the mark script.
  const PORT_GUARD = "IF current_setting('port') IS DISTINCT FROM '5432' THEN";
  it.each(sqlFiles.filter((f) => f !== "ci-rls-mark-instance.sql"))("%s: refuses any server port but the designated 5432", (f) => {
    const src = read(path.join(SQL_DIR, f));
    expect(src).toContain(PORT_GUARD);
    // Inside the first guard block, right after the database / marker check.
    expect(src.indexOf(PORT_GUARD)).toBeGreaterThan(src.indexOf("IS DISTINCT FROM 'telvyn-e2e/ci-rls'"));
    expect(src.indexOf(PORT_GUARD)).toBeLessThan(src.indexOf("END $$;"));
  });

  it("the rls-gates service has no trust rule and asserts it before any role login", () => {
    const wf = read(path.join(ROOT, ".github/workflows/rls-verification.yml"));
    const gates = wf.slice(wf.indexOf("\n  rls-gates:\n"), wf.indexOf("\n  guard-negative:\n"));
    expect(gates).toContain('POSTGRES_INITDB_ARGS: "--auth-local=scram-sha-256 --auth-host=scram-sha-256"');
    expect(gates).not.toMatch(/POSTGRES_HOST_AUTH_METHOD/);
    const assertAt = gates.indexOf("- name: Assert test-environment authentication");
    expect(assertAt).toBeGreaterThan(-1);
    expect(gates.indexOf("FILTER (WHERE auth_method = 'trust')")).toBeGreaterThan(assertAt);
    expect(gates.indexOf("inet_client_addr()")).toBeGreaterThan(assertAt);
    // Before the bootstrap, the password step and the first per-role login (migrate deploy).
    expect(assertAt).toBeLessThan(gates.indexOf("-f scripts/db/ci-bootstrap-roles.sql"));
    expect(assertAt).toBeLessThan(gates.indexOf("- name: Per-run login passwords"));
    expect(assertAt).toBeLessThan(gates.indexOf("prisma migrate deploy"));
  });

  it("the shared ci-bootstrap-roles.sql refuses a cluster holding a non-Telvyn database before any role change", () => {
    const src = read(path.join(ROOT, "scripts/db/ci-bootstrap-roles.sql"));
    const guard = src.search(/AND left\(datname, 6\) <> 'telvyn'\) THEN\s+RAISE EXCEPTION 'ABORT: the cluster holds a non-Telvyn database/);
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(src.search(/^\s*CREATE ROLE /m));
    expect(guard).toBeLessThan(src.search(/^REVOKE ALL ON DATABASE/m));
  });

  // S13 bootstrap identity: both role bootstraps carry the same server-identity guard, before any
  // cluster-wide role change, and every caller in the repository passes the declaration.
  const GUARD_BEGIN = "-- BEGIN SERVER-IDENTITY GUARD";
  const GUARD_END = "-- END SERVER-IDENTITY GUARD";
  const BOOTSTRAPS = ["scripts/db/ci-bootstrap-roles.sql", "scripts/db/trust-roles-bootstrap.sql"];
  const guardOf = (raw: string) => {
    const src = raw.replace(/\r\n/g, "\n");
    return src.slice(src.indexOf(GUARD_BEGIN), src.indexOf(GUARD_END));
  };

  it("both role bootstraps carry the identical server-identity guard before any role change", () => {
    const [a, b] = BOOTSTRAPS.map((f) => read(path.join(ROOT, f)));
    expect(guardOf(a).length).toBeGreaterThan(500);
    expect(guardOf(a)).toBe(guardOf(b));
    for (const src of [a, b]) {
      const end = src.indexOf(GUARD_END);
      expect(src.indexOf(GUARD_BEGIN)).toBeGreaterThan(-1);
      for (const change of [/^\s*(EXECUTE format\('|)CREATE ROLE /m, /^\s*(EXECUTE format\('|)ALTER ROLE /m, /^GRANT /m, /^REVOKE /m]) {
        const at = src.search(change);
        if (at > -1) expect(end).toBeLessThan(at);
      }
      const g = guardOf(src);
      expect(g).toContain("(rolsuper OR rolcreaterole)");
      expect(g).toContain("current_setting('port') IS DISTINCT FROM v_port");
      expect(g).toContain("split_part(c, '=', 1) = 'telvyn.env_identity'");
      expect(g).toContain("FROM pg_control_system()");
      expect(g).toMatch(/v_ident LIKE 'env\/%' AND v_sysid = ''/);
    }
  });

  it("every repository caller of the role bootstraps passes the server-identity declaration", () => {
    const callers = [
      ".github/workflows/ci.yml",
      ".github/workflows/web-acceptance.yml",
      ".github/workflows/rls-verification.yml",
      "scripts/launch/ws-env.ps1",
    ];
    for (const f of callers) {
      const src = read(path.join(ROOT, f)).replace(/\r\n/g, "\n");
      for (const m of src.matchAll(/(ci-bootstrap-roles|trust-roles-bootstrap)\.sql/g)) {
        // Path filters and comments name the files without running them.
        const line = src.slice(src.lastIndexOf("\n", m.index) + 1, src.indexOf("\n", m.index));
        if (!/-f |-File /.test(line)) continue;
        const call = src.slice(Math.max(0, m.index! - 400), m.index! + 40);
        expect(call, `${f}: ${line.trim()}`).toMatch(/env_identity=/);
        expect(call, `${f}: ${line.trim()}`).toMatch(/server_port=/);
      }
      expect(src).toMatch(/SET telvyn\.env_identity = '/);
    }
  });

  it("the workflow runs the ephemeral service on the dedicated data directory and checks it before any bootstrap", () => {
    const wf = read(path.join(ROOT, ".github/workflows/rls-verification.yml"));
    expect(wf).toContain(`PGDATA: ${DEDICATED_PGDATA}`);
    const verify = wf.indexOf(`IF current_setting('data_directory') <> '${DEDICATED_PGDATA}' THEN`);
    expect(verify).toBeGreaterThan(-1);
    expect(verify).toBeLessThan(wf.indexOf("-f scripts/db/ci-bootstrap-roles.sql"));
    // Launch Control / local clusters use the image default; the dedicated path must differ.
    expect(DEDICATED_PGDATA).not.toBe("/var/lib/postgresql/18/docker");
  });

  it("the apply runs as the telvyn_migrator login inside the window, moves ownership, forces RLS and grants no USING (true) to a LOGIN role", () => {
    const src = read(path.join(SQL_DIR, "ci-rls-apply.sql"));
    expect(src).toMatch(/session_user <> 'telvyn_migrator'/);
    expect(src.match(/OWNER TO telvyn_schema_owner;/g)?.length).toBe(8);
    expect(src).toMatch(/FORCE ROW LEVEL SECURITY/);
    for (const m of src.matchAll(/CREATE POLICY [^;]*USING \(true\)/g)) expect(m[0]).toMatch(/FOR SELECT TO telvyn_rls_definer USING \(true\)$/);
    expect(src).not.toMatch(/FOR ALL\b/i);
    expect(src).not.toMatch(/TO (PUBLIC|telvyn_migrator|telvyn_authn|telvyn_finance)\b[^;]*USING/);
  });

  // Review M-1 / L-1: the executable negative tests run only on the GitHub runner, against
  // their own throwaway clusters on unprotected ports.
  it("the guard-negative harness runs only on GitHub Actions, on throwaway clusters, never on a protected port", () => {
    const sh = read(path.join(SQL_DIR, "guard-negative.sh"));
    const wf = read(path.join(ROOT, ".github/workflows/rls-verification.yml"));
    expect(sh.indexOf('if [ "${GITHUB_ACTIONS:-}" != "true" ]')).toBeGreaterThan(-1);
    expect(sh.indexOf('if [ "${GITHUB_ACTIONS:-}" != "true" ]')).toBeLessThan(sh.indexOf("docker run"));
    expect(sh).not.toMatch(/(localhost|127\.0\.0\.1):(543[2-6]|638[0-3])\b/);
    expect(sh).not.toMatch(/port=(543[2-4]|638[01])\b/);
    expect([...sh.matchAll(/\b(5544\d)\b/g)].map((m) => m[1]).every((p) => /^5544[1-5]$/.test(p))).toBe(true);
    // Never trust auth as a login shortcut: no POSTGRES_HOST_AUTH_METHOD and no trust rule written.
    expect(sh).not.toMatch(/POSTGRES_HOST_AUTH_METHOD|pg_hba\.conf/);
    expect(wf).toContain("\n  guard-negative:\n");
    expect(wf).toContain("bash \"$GN\" positive");
    // PR #74 follow-up cases and the pinned total (review L3).
    expect(wf).toContain("bash \"$GN\" case-wrong-port");
    expect(wf).toContain("bash \"$GN\" case-bootstrap-server");
    expect(wf).toContain("bash \"$GN\" case-bootstrap-identity");
    expect(sh).toContain('"${EXPECTED_PASS:-199}"');
  });

  it("no RLS migration is added to prisma/migrations", () => {
    for (const d of readdirSync(path.join(API, "prisma/migrations"))) expect(d).not.toMatch(/rls/i);
  });
});
