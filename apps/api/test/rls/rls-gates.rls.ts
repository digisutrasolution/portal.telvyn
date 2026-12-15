/**
 * Step 13 — DB-level RLS gates (ADR-0030 §7 gates 1-3, the DB side of gate 5, plus
 * rollback, connection reuse, worker isolation, platform authorization, the financial
 * trust boundary (ADR-0023) and the A1 ownership model). VERIFICATION ONLY.
 *
 * Runs only through vitest.rls.config.ts against the ephemeral `ci-rls` database of
 * .github/workflows/rls-verification.yml, after Gate A + Gate B (+ ci-rls checks) and the
 * exclusive run lease. Every session below is a REAL login of its role over TCP with a
 * per-run password — never a superuser role switch (GOV-AUTH-001) — and the A1 gate asserts
 * session_user = current_user for each.
 *
 * What this does NOT prove (recorded as BLOCKED, not faked): gate 7.4 (full application E2E
 * with RLS on) and the HTTP part of gate 7.5 — main has no RLS data path (the prototype's
 * R-1 refactor is not on main and is itself an unaccepted architecture change).
 */
import { E2E_TARGET } from "../e2e-guard";
import { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pinnedSessionUrl } from "../e2e-run-lease";
import { RLS_PROTECTED_TABLES } from "../e2e-target-guard";
import { CARRIER, NO_SUCH_TENANT, TENANT_A, TENANT_B, TENANT_P, USER_A, USER_P, rowId } from "./rls-fixture-ids";

void E2E_TARGET;

const url = (k: "DATABASE_URL" | "E2E_FIXTURE_DATABASE_URL" | "AUTHN_DATABASE_URL" | "FINANCE_DATABASE_URL") => process.env[k] as string;
const app = new PrismaClient({ datasources: { db: { url: url("DATABASE_URL") } } });
const fixture = new PrismaClient({ datasources: { db: { url: url("E2E_FIXTURE_DATABASE_URL") } } });
const authn = new PrismaClient({ datasources: { db: { url: url("AUTHN_DATABASE_URL") } } });
const finance = new PrismaClient({ datasources: { db: { url: url("FINANCE_DATABASE_URL") } } });
/** One pinned telvyn_app backend: every transaction below reuses the same connection. */
const pinnedApp = new PrismaClient({ datasources: { db: { url: pinnedSessionUrl(url("DATABASE_URL"), "telvyn-rls-reuse") } } });

type Tx = Prisma.TransactionClient;
type Db = PrismaClient | Tx;

/** ADR draft A-R1: the context is the FIRST statement of the transaction, transaction-local. */
async function inContext<T>(db: PrismaClient, tenant: string | null, user: string | null, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(
      `SELECT set_config('app.tenant_id', $1, true) AS t, set_config('app.user_id', $2, true) AS u`,
      tenant ?? "",
      user ?? "",
    );
    return fn(tx);
  });
}
async function count(db: Db, sql: string, ...params: unknown[]): Promise<number> {
  const rows = await db.$queryRawUnsafe<{ n: number }[]>(sql, ...params);
  return Number(rows[0]?.n);
}
async function pgCode(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (e: unknown) {
    const err = e as { code?: string; meta?: { code?: string }; message?: string };
    if (err.meta?.code) return err.meta.code;
    const m = /\b(42501|22P02|22023|23\d{3})\b/.exec(err.message ?? "");
    return m ? m[1] : `NO_META_CODE(${err.code ?? "?"})`;
  }
  return "NO_ERROR";
}

// ------------------------------------------------------------ protected tables --

interface TableSpec {
  name: string;
  group: number;
  /** telvyn_app holds UPDATE/DELETE (FraudEvent is append-only: SELECT + INSERT). */
  mutable: boolean;
  insert(id: string, tenant: string): [string, unknown[]];
}
const tag = (id: string) => `rls-${id.slice(-8)}`;
const TABLES: TableSpec[] = [
  {
    name: "SipTrunk", group: 1, mutable: true,
    insert: (id, t) => [`INSERT INTO "SipTrunk" ("id","tenantId","name","carrierId","updatedAt") VALUES ($1::uuid,$2::uuid,$3,$4::uuid,now())`, [id, t, tag(id), CARRIER]],
  },
  {
    name: "RoutingProfile", group: 2, mutable: true,
    insert: (id, t) => [`INSERT INTO "RoutingProfile" ("id","tenantId","name","updatedAt") VALUES ($1::uuid,$2::uuid,$3,now())`, [id, t, tag(id)]],
  },
  {
    name: "LcrPolicy", group: 3, mutable: true,
    insert: (id, t) => [`INSERT INTO "LcrPolicy" ("id","tenantId","name","updatedAt") VALUES ($1::uuid,$2::uuid,$3,now())`, [id, t, tag(id)]],
  },
  {
    name: "SpendLimit", group: 4, mutable: true,
    insert: (id, t) => [`INSERT INTO "SpendLimit" ("id","tenantId","period","amountMicros","updatedAt") VALUES ($1::uuid,$2::uuid,(enum_range(NULL::"SpendLimitPeriod"))[1],1000,now())`, [id, t]],
  },
  {
    name: "VelocityLimit", group: 5, mutable: true,
    insert: (id, t) => [`INSERT INTO "VelocityLimit" ("id","tenantId","metric","limit","updatedAt") VALUES ($1::uuid,$2::uuid,(enum_range(NULL::"VelocityMetric"))[1],10,now())`, [id, t]],
  },
  {
    name: "DestinationRule", group: 6, mutable: true,
    insert: (id, t) => [
      `INSERT INTO "DestinationRule" ("id","tenantId","matchType","matchValue","action","updatedAt") VALUES ($1::uuid,$2::uuid,(enum_range(NULL::"DestinationMatchType"))[1],$3,(enum_range(NULL::"DestinationAction"))[1],now())`,
      [id, t, tag(id)],
    ],
  },
  {
    name: "SpendReservation", group: 7, mutable: true,
    insert: (id, t) => [
      `INSERT INTO "SpendReservation" ("id","tenantId","idempotencyKey","amountMicros","expiresAt","updatedAt") VALUES ($1::uuid,$2::uuid,$3,1000,now()+interval '1 hour',now())`,
      [id, t, tag(id)],
    ],
  },
  {
    name: "FraudEvent", group: 8, mutable: false,
    insert: (id, t) => [`INSERT INTO "FraudEvent" ("id","tenantId","type","source","code") VALUES ($1::uuid,$2::uuid,(enum_range(NULL::"FraudEventType"))[1],'rls-gate',$3)`, [id, t, tag(id)]],
  },
];
/** Seed rows (written by the fixture role under each tenant's own context). */
const A0 = (s: TableSpec) => rowId(s.group, 0);
const B0 = (s: TableSpec) => rowId(s.group, 1);
let seq = 100;
const nextId = (s: TableSpec) => rowId(s.group, seq++);
const insertAs = (tx: Tx, s: TableSpec, id: string, tenant: string) => {
  const [sql, params] = s.insert(id, tenant);
  return tx.$executeRawUnsafe(sql, ...params);
};
const q = (t: string) => `"${t}"`;

// Worker-sweep holds already past their TTL (group 9).
const HOLD_A = rowId(9, 0);
const HOLD_B = rowId(9, 1);
const insertExpiredHold = (tx: Tx, id: string, tenant: string) =>
  tx.$executeRawUnsafe(
    `INSERT INTO "SpendReservation" ("id","tenantId","idempotencyKey","amountMicros","expiresAt","updatedAt") VALUES ($1::uuid,$2::uuid,$3,2000,now()-interval '1 minute',now())`,
    id,
    tenant,
    tag(id),
  );

beforeAll(async () => {
  // Parent rows exist (seeded by ci-rls-fixtures.sql); telvyn_app may read Tenant.
  expect(await count(app, `SELECT count(*)::int AS n FROM "Tenant" WHERE "id" IN ($1::uuid,$2::uuid,$3::uuid)`, TENANT_P, TENANT_A, TENANT_B)).toBe(3);
  // A1.4: every protected row is written by the NON-OWNER fixture role, under its own tenant's context.
  await inContext(fixture, TENANT_A, null, async (tx) => {
    for (const s of TABLES) expect(await insertAs(tx, s, A0(s), TENANT_A)).toBe(1);
    expect(await insertExpiredHold(tx, HOLD_A, TENANT_A)).toBe(1);
  });
  await inContext(fixture, TENANT_B, null, async (tx) => {
    for (const s of TABLES) expect(await insertAs(tx, s, B0(s), TENANT_B)).toBe(1);
    expect(await insertExpiredHold(tx, HOLD_B, TENANT_B)).toBe(1);
  });
});

afterAll(async () => {
  await Promise.allSettled([app.$disconnect(), fixture.$disconnect(), authn.$disconnect(), finance.$disconnect(), pinnedApp.$disconnect()]);
});

// ------------------------------------------------------------------- gates --

describe("[A1] ownership model and real LOGIN sessions", () => {
  it("every session is a real login of its own role (session_user = current_user; no role switch)", async () => {
    for (const [db, role] of [
      [app, "telvyn_app"],
      [fixture, "telvyn_fixture"],
      [authn, "telvyn_authn"],
      [finance, "telvyn_finance"],
    ] as const) {
      const r = await db.$queryRawUnsafe<{ s: string; c: string }[]>(`SELECT session_user::text AS s, current_user::text AS c`);
      expect(r[0]).toEqual({ s: role, c: role });
    }
  });

  it("protected tables are owned by NOLOGIN telvyn_schema_owner with ENABLE + FORCE; no window is open", async () => {
    const rows = await app.$queryRawUnsafe<{ relname: string; owner: string; rls: boolean; force: boolean; login: boolean }[]>(
      `SELECT c.relname::text AS relname, r.rolname::text AS owner, c.relrowsecurity AS rls, c.relforcerowsecurity AS force, r.rolcanlogin AS login
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_roles r ON r.oid = c.relowner
        WHERE n.nspname = 'public' AND c.relname = ANY ($1::text[]) ORDER BY 1`,
      [...RLS_PROTECTED_TABLES],
    );
    expect(rows).toHaveLength(RLS_PROTECTED_TABLES.length);
    for (const r of rows) expect(r).toMatchObject({ owner: "telvyn_schema_owner", rls: true, force: true, login: false });
    const m = await app.$queryRawUnsafe<{ mig: boolean; fix: boolean; app: boolean }[]>(
      `SELECT pg_has_role('telvyn_migrator', 'telvyn_schema_owner', 'MEMBER') AS mig,
              pg_has_role('telvyn_fixture', 'telvyn_schema_owner', 'MEMBER') AS fix,
              pg_has_role('telvyn_app', 'telvyn_schema_owner', 'MEMBER') AS app`,
    );
    expect(m[0]).toEqual({ mig: false, fix: false, app: false });
  });

  it("FORCE + non-owner policies bind the fixture role: no context sees nothing and cannot write; A context cannot write B", async () => {
    const s = TABLES[0];
    expect(await count(fixture, `SELECT count(*)::int AS n FROM "SipTrunk"`)).toBe(0);
    expect(await pgCode(() => inContext(fixture, null, null, (tx) => insertAs(tx, s, nextId(s), TENANT_A)))).toBe("42501");
    expect(await pgCode(() => inContext(fixture, TENANT_A, null, (tx) => insertAs(tx, s, nextId(s), TENANT_B)))).toBe("42501");
    expect(await inContext(fixture, TENANT_A, null, (tx) => count(tx, `SELECT count(*)::int AS n FROM "SipTrunk" WHERE "tenantId" <> $1::uuid`, TENANT_A))).toBe(0);
  });
});

describe("[7.1] missing context is denied (fail closed)", () => {
  it.each(TABLES.map((s) => [s.name, s] as const))("%s: never-set and empty context read 0 rows and every write is refused", async (_n, s) => {
    // Never set: no transaction, no set_config on this session at all.
    expect(await count(app, `SELECT count(*)::int AS n FROM ${q(s.name)}`)).toBe(0);
    // Set to '' (transaction-local).
    await inContext(app, null, null, async (tx) => {
      expect(await count(tx, `SELECT count(*)::int AS n FROM ${q(s.name)}`)).toBe(0);
      if (s.mutable) {
        expect(await tx.$executeRawUnsafe(`UPDATE ${q(s.name)} SET "updatedAt" = now() WHERE "id" IN ($1::uuid, $2::uuid)`, A0(s), B0(s))).toBe(0);
        expect(await tx.$executeRawUnsafe(`DELETE FROM ${q(s.name)} WHERE "id" IN ($1::uuid, $2::uuid)`, A0(s), B0(s))).toBe(0);
      }
    });
    expect(await pgCode(() => inContext(app, null, null, (tx) => insertAs(tx, s, nextId(s), TENANT_A)))).toBe("42501");
  });
});

describe("[7.2] invalid context is denied", () => {
  it.each(TABLES.map((s) => [s.name, s] as const))("%s: set-then-reset reads 0 rows without error; malformed context errors; unknown tenant reads 0", async (_n, s) => {
    await inContext(app, TENANT_A, null, async (tx) => {
      expect(await count(tx, `SELECT count(*)::int AS n FROM ${q(s.name)} WHERE "id" = $1::uuid`, A0(s))).toBe(1);
      await tx.$queryRawUnsafe(`SELECT set_config('app.tenant_id', '', true) AS t`);
      expect(await count(tx, `SELECT count(*)::int AS n FROM ${q(s.name)}`)).toBe(0);
    });
    expect(await pgCode(() => inContext(app, "not-a-uuid", null, (tx) => count(tx, `SELECT count(*)::int AS n FROM ${q(s.name)}`)))).toBe("22P02");
    expect(await pgCode(() => inContext(app, "' OR true --", null, (tx) => count(tx, `SELECT count(*)::int AS n FROM ${q(s.name)}`)))).toBe("22P02");
    expect(await inContext(app, NO_SUCH_TENANT, null, (tx) => count(tx, `SELECT count(*)::int AS n FROM ${q(s.name)}`))).toBe(0);
  });
});

describe("[7.3] cross-tenant reads and writes are denied", () => {
  it.each(TABLES.map((s) => [s.name, s] as const))("%s: tenant A sees only A, cannot insert/update/delete B or move a row to B", async (_n, s) => {
    await inContext(app, TENANT_A, null, async (tx) => {
      expect(await count(tx, `SELECT count(*)::int AS n FROM ${q(s.name)} WHERE "tenantId" <> $1::uuid`, TENANT_A)).toBe(0);
      expect(await count(tx, `SELECT count(*)::int AS n FROM ${q(s.name)} WHERE "id" = $1::uuid`, B0(s))).toBe(0);
      expect(await count(tx, `SELECT count(*)::int AS n FROM ${q(s.name)} WHERE "id" = $1::uuid`, A0(s))).toBe(1);
      if (s.mutable) {
        expect(await tx.$executeRawUnsafe(`UPDATE ${q(s.name)} SET "updatedAt" = now() WHERE "id" = $1::uuid`, B0(s))).toBe(0);
        expect(await tx.$executeRawUnsafe(`DELETE FROM ${q(s.name)} WHERE "id" = $1::uuid`, B0(s))).toBe(0);
        expect(await tx.$executeRawUnsafe(`UPDATE ${q(s.name)} SET "updatedAt" = now() WHERE "id" = $1::uuid`, A0(s))).toBe(1);
      }
    });
    expect(await pgCode(() => inContext(app, TENANT_A, null, (tx) => insertAs(tx, s, nextId(s), TENANT_B)))).toBe("42501");
    expect(await inContext(app, TENANT_A, null, (tx) => insertAs(tx, s, nextId(s), TENANT_A))).toBe(1);
    if (s.mutable) {
      expect(await pgCode(() => inContext(app, TENANT_A, null, (tx) => tx.$executeRawUnsafe(`UPDATE ${q(s.name)} SET "tenantId" = $1::uuid WHERE "id" = $2::uuid`, TENANT_B, A0(s))))).toBe("42501");
    } else {
      // Append-only: no UPDATE / DELETE grant at all, independent of RLS.
      expect(await pgCode(() => inContext(app, TENANT_A, null, (tx) => tx.$executeRawUnsafe(`UPDATE ${q(s.name)} SET "code" = 'x' WHERE "id" = $1::uuid`, A0(s))))).toBe("42501");
      expect(await pgCode(() => inContext(app, TENANT_A, null, (tx) => tx.$executeRawUnsafe(`DELETE FROM ${q(s.name)} WHERE "id" = $1::uuid`, A0(s))))).toBe("42501");
    }
    // B's row is untouched and still visible to B.
    expect(await inContext(app, TENANT_B, null, (tx) => count(tx, `SELECT count(*)::int AS n FROM ${q(s.name)} WHERE "id" = $1::uuid AND "tenantId" = $2::uuid`, B0(s), TENANT_B))).toBe(1);
  });
});

describe("[ROLLBACK] a rolled-back transaction leaves neither rows nor context behind", () => {
  it("an insert under A is gone after rollback, and the pinned session has no context afterwards", async () => {
    const s = TABLES[0];
    const id = nextId(s);
    class Rollback extends Error {}
    const before = await pinnedApp.$queryRawUnsafe<{ pid: number }[]>(`SELECT pg_backend_pid() AS pid`);
    await expect(
      inContext(pinnedApp, TENANT_A, USER_A, async (tx) => {
        expect(await insertAs(tx, s, id, TENANT_A)).toBe(1);
        expect(await count(tx, `SELECT count(*)::int AS n FROM "SipTrunk" WHERE "id" = $1::uuid`, id)).toBe(1);
        throw new Rollback("rollback");
      }),
    ).rejects.toBeInstanceOf(Rollback);
    const after = await pinnedApp.$queryRawUnsafe<{ pid: number; t: string | null; u: string | null; n: number }[]>(
      `SELECT pg_backend_pid() AS pid, current_setting('app.tenant_id', true) AS t, current_setting('app.user_id', true) AS u,
              (SELECT count(*)::int FROM "SipTrunk") AS n`,
    );
    expect(after[0].pid).toBe(before[0].pid);
    expect(after[0].t ?? "").toBe("");
    expect(after[0].u ?? "").toBe("");
    expect(after[0].n).toBe(0);
    expect(await inContext(app, TENANT_A, null, (tx) => count(tx, `SELECT count(*)::int AS n FROM "SipTrunk" WHERE "id" = $1::uuid`, id))).toBe(0);
  });
});

describe("[REUSE] connection reuse does not leak context", () => {
  it("20 alternating A/B transactions on ONE backend: each sees only its tenant, and nothing survives between them", async () => {
    const s = TABLES[0];
    const pids = new Set<number>();
    for (let i = 0; i < 20; i++) {
      const tenant = i % 2 === 0 ? TENANT_A : TENANT_B;
      const r = await inContext(pinnedApp, tenant, null, async (tx) => {
        const rows = await tx.$queryRawUnsafe<{ pid: number; own: number; other: number }[]>(
          `SELECT pg_backend_pid() AS pid,
                  (SELECT count(*)::int FROM "SipTrunk" WHERE "tenantId" = $1::uuid) AS own,
                  (SELECT count(*)::int FROM "SipTrunk" WHERE "tenantId" <> $1::uuid) AS other`,
          tenant,
        );
        return rows[0];
      });
      pids.add(r.pid);
      expect(r.own).toBeGreaterThanOrEqual(1);
      expect(r.other).toBe(0);
      const between = await pinnedApp.$queryRawUnsafe<{ pid: number; t: string | null; n: number }[]>(
        `SELECT pg_backend_pid() AS pid, current_setting('app.tenant_id', true) AS t, (SELECT count(*)::int FROM ${q(s.name)}) AS n`,
      );
      pids.add(between[0].pid);
      expect(between[0].t ?? "").toBe("");
      expect(between[0].n).toBe(0);
    }
    expect(pids.size).toBe(1);
  });

  it("negative control: a session-level set_config(..., false) DOES leak to the next statement (why it is banned, ADR draft A-R3)", async () => {
    try {
      await pinnedApp.$queryRawUnsafe(`SELECT set_config('app.tenant_id', $1, false) AS t`, TENANT_A);
      expect(await count(pinnedApp, `SELECT count(*)::int AS n FROM "SipTrunk"`)).toBeGreaterThanOrEqual(1);
    } finally {
      await pinnedApp.$queryRawUnsafe(`SELECT set_config('app.tenant_id', '', false) AS t`);
    }
    expect(await count(pinnedApp, `SELECT count(*)::int AS n FROM "SipTrunk"`)).toBe(0);
  });
});

describe("[7.5-DB worker] per-tenant worker isolation", () => {
  it("the platform enumerator lists due holds across tenants; each expiry is writable only under its own tenant's context", async () => {
    const due = await inContext(app, TENANT_P, USER_P, (tx) =>
      tx.$queryRawUnsafe<{ id: string; tenantId: string }[]>(`SELECT "id"::text AS id, "tenantId"::text AS "tenantId" FROM telvyn_rls.spend_reservations_due(now()::timestamp, 1000)`),
    );
    const mine = due.filter((d) => d.id === HOLD_A || d.id === HOLD_B);
    expect(mine.map((d) => d.tenantId).sort()).toEqual([TENANT_A, TENANT_B].sort());
    // Platform context grants no blanket read of the table itself.
    expect(await inContext(app, TENANT_P, USER_P, (tx) => count(tx, `SELECT count(*)::int AS n FROM "SpendReservation"`))).toBe(0);
    // Per-tenant write: A's context cannot expire B's hold; B's context can.
    const expire = `UPDATE "SpendReservation" SET "status" = 'EXPIRED', "updatedAt" = now() WHERE "id" = $1::uuid AND "status" = 'ACTIVE'`;
    expect(await inContext(app, TENANT_A, null, (tx) => tx.$executeRawUnsafe(expire, HOLD_B))).toBe(0);
    expect(await inContext(app, TENANT_B, null, (tx) => tx.$executeRawUnsafe(expire, HOLD_B))).toBe(1);
    expect(await inContext(app, TENANT_A, null, (tx) => tx.$executeRawUnsafe(expire, HOLD_A))).toBe(1);
  });

  it("a worker without a genuine platform actor cannot enumerate, and the limit is bounded", async () => {
    const sweep = (tx: Tx, limit: number) => tx.$queryRawUnsafe(`SELECT * FROM telvyn_rls.spend_reservations_due(now()::timestamp, $1::int)`, limit);
    expect(await pgCode(() => inContext(app, null, null, (tx) => sweep(tx, 10)))).toBe("42501");
    expect(await pgCode(() => inContext(app, TENANT_A, USER_A, (tx) => sweep(tx, 10)))).toBe("42501");
    expect(await pgCode(() => inContext(app, TENANT_P, USER_A, (tx) => sweep(tx, 10)))).toBe("42501");
    expect(await pgCode(() => inContext(app, TENANT_P, USER_P, (tx) => sweep(tx, 0)))).toBe("22023");
    expect(await pgCode(() => inContext(app, TENANT_P, USER_P, (tx) => sweep(tx, 1001)))).toBe("22023");
  });
});

describe("[7.5-DB platform] platform authorization (membership level; no permission check)", () => {
  const trunks = () => [A0(TABLES[0]), B0(TABLES[0])];
  const profiles = () => [A0(TABLES[1]), B0(TABLES[1])];
  const readers = [
    (tx: Tx) => tx.$queryRawUnsafe(`SELECT * FROM telvyn_rls.platform_sip_trunks($1::uuid[])`, trunks()),
    (tx: Tx) => tx.$queryRawUnsafe(`SELECT * FROM telvyn_rls.platform_routing_profiles($1::uuid[])`, profiles()),
    (tx: Tx) => tx.$queryRawUnsafe(`SELECT * FROM telvyn_rls.spend_reservations_due(now()::timestamp, 10)`),
  ];

  it("every reader refuses: no context, a customer actor, a forged non-member pair, a platform tenant without a user", async () => {
    for (const read of readers) {
      expect(await pgCode(() => inContext(app, null, null, read))).toBe("42501");
      expect(await pgCode(() => inContext(app, TENANT_A, USER_A, read))).toBe("42501");
      expect(await pgCode(() => inContext(app, TENANT_P, USER_A, read))).toBe("42501");
      expect(await pgCode(() => inContext(app, TENANT_P, null, read))).toBe("42501");
    }
  });

  it("the internal helper is not callable by the runtime role", async () => {
    expect(await pgCode(() => inContext(app, TENANT_P, USER_P, (tx) => tx.$queryRawUnsafe(`SELECT telvyn_rls.is_platform_actor() AS ok`)))).toBe("42501");
  });

  it("a genuine platform actor reads both tenants ONLY through the readers", async () => {
    await inContext(app, TENANT_P, USER_P, async (tx) => {
      const t = await tx.$queryRawUnsafe<{ tenantId: string }[]>(`SELECT "tenantId"::text AS "tenantId" FROM telvyn_rls.platform_sip_trunks($1::uuid[])`, trunks());
      expect(t.map((r) => r.tenantId).sort()).toEqual([TENANT_A, TENANT_B].sort());
      const p = await tx.$queryRawUnsafe<{ tenantId: string }[]>(`SELECT "tenantId"::text AS "tenantId" FROM telvyn_rls.platform_routing_profiles($1::uuid[])`, profiles());
      expect(p.map((r) => r.tenantId).sort()).toEqual([TENANT_A, TENANT_B].sort());
      expect(await count(tx, `SELECT count(*)::int AS n FROM "SipTrunk" WHERE "id" = ANY ($1::uuid[])`, trunks())).toBe(0);
      expect(await count(tx, `SELECT count(*)::int AS n FROM "RoutingProfile" WHERE "id" = ANY ($1::uuid[])`, profiles())).toBe(0);
    });
  });
});

describe("[FIN-TB] financial trust boundary (ADR-0023) is unchanged by RLS", () => {
  it.each([
    ["telvyn_finance", finance],
    ["telvyn_authn", authn],
  ] as const)("%s holds no access to the protected set or the RLS functions", async (_role, db) => {
    for (const s of TABLES) expect(await pgCode(() => db.$queryRawUnsafe(`SELECT 1 FROM ${q(s.name)} LIMIT 1`))).toBe("42501");
    expect(
      await count(db, `SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace WHERE s.nspname = 'telvyn_rls' AND has_function_privilege(p.oid, 'EXECUTE')`),
    ).toBe(0);
  });

  it("RLS touches no financial table and no finance definer: every billing definer stays NOLOGIN-owned with a pinned search_path", async () => {
    expect(
      await count(finance, `SELECT count(*)::int AS n FROM pg_class c WHERE c.relrowsecurity AND NOT (c.relname = ANY ($1::text[]))`, [...RLS_PROTECTED_TABLES]),
    ).toBe(0);
    const d = await finance.$queryRawUnsafe<{ total: number; bad: number }[]>(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE r.rolcanlogin OR NOT EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%'))::int AS bad
         FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace JOIN pg_roles r ON r.oid = p.proowner
        WHERE s.nspname = 'billing' AND p.prosecdef`,
    );
    expect(d[0].total).toBeGreaterThan(0);
    expect(d[0].bad).toBe(0);
    // No billing definer is owned by an RLS-verification role.
    expect(
      await count(finance, `SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace WHERE s.nspname = 'billing' AND pg_get_userbyid(p.proowner) IN ('telvyn_schema_owner','telvyn_rls_definer','telvyn_fixture')`),
    ).toBe(0);
  });
});

describe("[B-0] scope pin: RLS covers application query bugs only (ADR-0030 A1.1)", () => {
  it("a runtime session can switch its own context mid-transaction — documented, NOT mitigated (trusted-context ADR Part B)", async () => {
    // If this ever stops holding (e.g. a signed context setter lands), the A1.1 wording and the
    // draft ADR must be updated in the same change.
    await inContext(app, TENANT_A, null, async (tx) => {
      expect(await count(tx, `SELECT count(*)::int AS n FROM "SipTrunk" WHERE "id" = $1::uuid`, B0(TABLES[0]))).toBe(0);
      await tx.$queryRawUnsafe(`SELECT set_config('app.tenant_id', $1, true) AS t`, TENANT_B);
      expect(await count(tx, `SELECT count(*)::int AS n FROM "SipTrunk" WHERE "id" = $1::uuid`, B0(TABLES[0]))).toBe(1);
    });
  });
});
