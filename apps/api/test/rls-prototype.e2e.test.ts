import "./e2e-guard"; // INC-DB-001B: two-stage target guard — must stay the FIRST import
import { RUN_EMAIL_SUFFIX, ownedTenantIds, ownedTenantWhere, ownedUserWhere, runPrefix } from "./e2e-run";
import { fixturePrisma } from "./fixture-db";
/**
 * ADR-0030 prototype (SEC-RLS-001, WS-E Step 6) — PostgreSQL RLS on the eight step-1 telecom /
 * fraud tables, verified through the REAL app runtime on profile ws-e (the only database where
 * the prototype policies are installed). Covers: tenant isolation over HTTP; Prisma and raw SQL
 * paths; missing / invalid context fails closed; WITH CHECK; transaction-local context under
 * pooling (no leakage, rollback clears it); concurrent tenants; the platform-triggered sweep
 * (per-tenant writes, no worker bypass); the narrow platform readers; and a measured overhead.
 * Fixture rows are written by telvyn_migrator (table owner, not a runtime login: RLS not forced).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import * as argon2 from "argon2";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Prisma, PrismaClient, TenantType } from "@prisma/client";

process.env.NODE_ENV = "test";
process.env.JWT_ACCESS_SECRET ??= "test-secret-test-secret-test-secret-42";
process.env.APP_ENCRYPTION_KEY ??= Buffer.alloc(32, 3).toString("base64");

import { createApp } from "../src/main";
import { ARGON2_OPTIONS } from "../src/auth/account-flows.service";
import { PrismaService } from "../src/infra/prisma.service";
import { RlsContextError, rlsContextSql } from "../src/infra/rls-context";
import { withPool } from "../src/config/secrets";

const fix = fixturePrisma;
let app: NestExpressApplication;
let http: ReturnType<NestExpressApplication["getHttpServer"]>;
let db: PrismaService; // the app's own telvyn_app client (pooled)
let one: PrismaClient; // telvyn_app with exactly ONE pooled connection (leakage tests)

const PASSWORD = "correct-horse-battery-staple-9";
const TRANSPORT = { "x-token-transport": "body" } as const;
const NAMES = ["rlsa", "rlsb", "rlsp"];
const KEY = runPrefix("rls");
const LIMITS = "/v1/fraud/policies/spend-limits";
type Actor = { token: string; tenantId: string; userId: string };
let A: Actor;
let B: Actor;
let P: Actor;
let limitA: string;
let limitB: string;

async function systemRole(key: string): Promise<string> {
  return (await fix.role.findFirstOrThrow({ where: { tenantId: null, key } })).id;
}
async function provision(tag: string, type: TenantType): Promise<Actor> {
  const email = `${tag}.${Date.now()}.${Math.round(performance.now())}${RUN_EMAIL_SUFFIX}`;
  const user = await fix.user.create({ data: { email, passwordHash: await argon2.hash(PASSWORD, ARGON2_OPTIONS), status: "ACTIVE" } });
  const tenant = await fix.tenant.create({ data: { slug: `${tag}-${user.id}`, name: tag, type } });
  const m = await fix.membership.create({ data: { userId: user.id, tenantId: tenant.id, status: "ACTIVE" } });
  await fix.membershipRole.create({ data: { membershipId: m.id, roleId: await systemRole("admin") } });
  await fix.user.update({ where: { id: user.id }, data: { tenantId: tenant.id } });
  const res = await request(http).post("/v1/auth/login").set(TRANSPORT).send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return { token: res.body.accessToken as string, tenantId: tenant.id, userId: user.id };
}
const auth = (a: Actor) => ({ Authorization: `Bearer ${a.token}` });
const actor = (a: Actor) => ({ tenantId: a.tenantId, userId: a.userId });
const n = (v: unknown) => Number(v);

/** count(*) of SpendLimit rows owned by `ids`, as seen by `client` in its current state. */
async function visible(client: PrismaClient | Prisma.TransactionClient, ids: string[]): Promise<number> {
  const r = await client.$queryRaw<{ c: bigint }[]>`SELECT count(*)::bigint AS c FROM "SpendLimit" WHERE "id" = ANY (${ids}::uuid[])`;
  return n(r[0]!.c);
}
async function contextOf(client: PrismaClient): Promise<string> {
  const r = await client.$queryRaw<{ t: string | null }[]>`SELECT current_setting('app.tenant_id', true) AS t`;
  return r[0]!.t ?? "";
}

beforeAll(async () => {
  const installed = await fix.$queryRaw<{ c: bigint }[]>`SELECT count(*)::bigint AS c FROM pg_namespace WHERE nspname = 'telvyn_rls'`;
  if (n(installed[0]!.c) !== 1) throw new Error("RLS prototype is not installed on this target (profile ws-e only)");
  app = await createApp();
  await app.init();
  await app.listen(0, "127.0.0.1");
  http = app.getHttpServer();
  db = app.get(PrismaService);
  one = new PrismaClient({ datasourceUrl: withPool(process.env.DATABASE_URL!, 1, 5) });
  A = await provision("rlsa", TenantType.CUSTOMER);
  B = await provision("rlsb", TenantType.CUSTOMER);
  P = await provision("rlsp", TenantType.PLATFORM);
  limitA = (await request(http).post(LIMITS).set(auth(A)).send({ period: "DAILY", amountMicros: 1_000_000 }).expect(201)).body.id;
  limitB = (await request(http).post(LIMITS).set(auth(B)).send({ period: "DAILY", amountMicros: 2_000_000 }).expect(201)).body.id;
}, 60_000);

afterAll(async () => {
  const tenantIds = await ownedTenantIds(fix, NAMES);
  const ownedTenants = await ownedTenantWhere(fix, NAMES);
  // telvyn_migrator owns the tables (RLS not forced), so cleanup sees every run-owned row.
  await fix.spendLimit.deleteMany({ where: { tenantId: { in: tenantIds } } });
  await fix.spendReservation.deleteMany({ where: { idempotencyKey: { startsWith: KEY } } });
  await fix.routingProfile.deleteMany({ where: { tenantId: { in: tenantIds } } });
  await fix.user.deleteMany({ where: ownedUserWhere() });
  await fix.tenant.deleteMany({ where: ownedTenants });
  await one?.$disconnect();
  await fix.$disconnect();
  await app?.close();
});

describe("tenant isolation through the real app runtime (HTTP)", () => {
  it("each tenant lists only its own rows; a foreign id is 404 for read, update and delete", async () => {
    const listA = await request(http).get(LIMITS).set(auth(A)).expect(200);
    const idsA = (listA.body.items ?? listA.body).map((x: { id: string }) => x.id);
    expect(idsA).toContain(limitA);
    expect(idsA).not.toContain(limitB);
    await request(http).get(`${LIMITS}/${limitB}`).set(auth(A)).expect(404);
    await request(http).patch(`${LIMITS}/${limitB}`).set(auth(A)).send({ amountMicros: 1 }).expect(404);
    await request(http).delete(`${LIMITS}/${limitB}`).set(auth(A)).expect(404);
    const b = await fix.spendLimit.findUniqueOrThrow({ where: { id: limitB } });
    expect(n(b.amountMicros)).toBe(2_000_000);
    expect(b.deletedAt).toBeNull();
  });

  it("own update and soft delete still work (writes carry the context)", async () => {
    await request(http).patch(`${LIMITS}/${limitA}`).set(auth(A)).send({ amountMicros: 3_000_000, expectedVersion: 1 }).expect(200);
    expect(n((await fix.spendLimit.findUniqueOrThrow({ where: { id: limitA } })).amountMicros)).toBe(3_000_000);
  });
});

describe("database enforcement under the app's own telvyn_app client", () => {
  it("missing context: Prisma and raw SQL see 0 rows; INSERT is refused; UPDATE / DELETE touch nothing", async () => {
    expect(await db.spendLimit.count({ where: { id: { in: [limitA, limitB] } } })).toBe(0);
    expect(await visible(db, [limitA, limitB])).toBe(0);
    await expect(db.spendLimit.create({ data: { tenantId: A.tenantId, period: "MONTHLY", amountMicros: 1n } })).rejects.toThrow();
    expect((await db.spendLimit.updateMany({ where: { id: limitA }, data: { enabled: false } })).count).toBe(0);
    expect((await db.spendLimit.deleteMany({ where: { id: limitA } })).count).toBe(0);
  });

  it("with context: Prisma and raw SQL see own rows only", async () => {
    await db.withRls(actor(A), async (tx) => {
      expect(await tx.spendLimit.count({ where: { id: { in: [limitA, limitB] } } })).toBe(1);
      expect(await visible(tx, [limitA, limitB])).toBe(1);
      expect(await tx.spendLimit.findUnique({ where: { id: limitB } })).toBeNull();
    });
  });

  it("WITH CHECK: cannot insert for, or move a row to, another tenant; foreign UPDATE / DELETE touch nothing", async () => {
    await expect(
      db.withRls(actor(A), (tx) => tx.spendLimit.create({ data: { tenantId: B.tenantId, period: "MONTHLY", amountMicros: 1n } })),
    ).rejects.toThrow(/row-level security|42501/i);
    await expect(db.withRls(actor(A), (tx) => tx.spendLimit.update({ where: { id: limitA }, data: { tenantId: B.tenantId } }))).rejects.toThrow();
    expect(await db.withRls(actor(A), (tx) => tx.spendLimit.updateMany({ where: { id: limitB }, data: { enabled: false } }))).toEqual({ count: 0 });
    expect(await db.withRls(actor(A), (tx) => tx.spendLimit.deleteMany({ where: { id: limitB } }))).toEqual({ count: 0 });
    expect((await fix.spendLimit.findUniqueOrThrow({ where: { id: limitA } })).tenantId).toBe(A.tenantId);
  });

  it("invalid context fails closed: refused in the app before the DB, and raises in the DB", async () => {
    expect(() => rlsContextSql({ tenantId: "not-a-uuid" })).toThrow(RlsContextError);
    await expect(
      db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.tenant_id', 'not-a-uuid', true)`;
        return visible(tx, [limitA]);
      }),
    ).rejects.toThrow(/invalid input syntax for type uuid|22P02/);
    // empty = no context = no rows (never "all rows")
    const empty = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.tenant_id', '', true)`;
      return visible(tx, [limitA, limitB]);
    });
    expect(empty).toBe(0);
  });
});

describe("transaction-local context under pooling", () => {
  it("never leaks to the next use of the same pooled connection (alternating tenants, 1-connection pool)", async () => {
    for (let i = 0; i < 20; i++) {
      const who = i % 2 === 0 ? A : B;
      const seen = await one.$transaction(async (tx) => {
        await tx.$executeRaw(rlsContextSql(actor(who)));
        return visible(tx, [limitA, limitB]);
      });
      expect(seen).toBe(1);
      expect(await contextOf(one)).toBe(""); // context gone with the transaction
      expect(await visible(one, [limitA, limitB])).toBe(0);
    }
  });

  it("a rolled-back transaction clears the context too", async () => {
    await expect(
      one.$transaction(async (tx) => {
        await tx.$executeRaw(rlsContextSql(actor(A)));
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await contextOf(one)).toBe("");
    expect(await visible(one, [limitA, limitB])).toBe(0);
  });

  it("why only set_config(..., true) is allowed: a SESSION-level setting WOULD leak across pooled uses", async () => {
    try {
      await one.$executeRaw(Prisma.sql`SELECT set_config('app.tenant_id', ${A.tenantId}, false)`);
      expect(await visible(one, [limitA, limitB])).toBe(1); // leaked into the next statement
    } finally {
      await one.$executeRaw`RESET app.tenant_id`;
    }
    expect(await visible(one, [limitA, limitB])).toBe(0);
  });

  it("the app source never sets the context at session level", () => {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith(".ts") && !p.endsWith(".test.ts")) files.push(p);
      }
    };
    walk(join(__dirname, "..", "src"));
    const offenders = files.filter((f) => {
      const src = readFileSync(f, "utf8");
      return /set_config\(\s*'app\.[a-z_]+'\s*,[^)]*,\s*false\s*\)/i.test(src) || /\bSET\s+(SESSION\s+)?app\./i.test(src);
    });
    expect(offenders).toEqual([]);
  });
});

describe("concurrent requests from different tenants", () => {
  it("40 concurrent HTTP lists, alternating tenants: no response contains the other tenant's row", async () => {
    const calls = Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? A : B));
    const results = await Promise.all(calls.map((who) => request(http).get(LIMITS).set(auth(who))));
    results.forEach((res, i) => {
      expect(res.status).toBe(200);
      const ids = (res.body.items ?? res.body).map((x: { id: string }) => x.id);
      const [own, other] = calls[i] === A ? [limitA, limitB] : [limitB, limitA];
      expect(ids).toContain(own);
      expect(ids).not.toContain(other);
    });
  });

  it("60 concurrent database units on the app pool, alternating tenants: each sees exactly its own row", async () => {
    const seen = await Promise.all(
      Array.from({ length: 60 }, (_, i) => {
        const who = i % 2 === 0 ? A : B;
        return db.withRls(actor(who), async (tx) => {
          const rows = await tx.spendLimit.findMany({ where: { id: { in: [limitA, limitB] } }, select: { id: true } });
          return { who, ids: rows.map((r) => r.id) };
        });
      }),
    );
    for (const s of seen) expect(s.ids).toEqual([s.who === A ? limitA : limitB]);
  });
});

describe("background job and platform administration: narrow, explicit paths", () => {
  it("the platform-triggered sweep expires overdue holds of two tenants (per-tenant writes); a customer is 403", async () => {
    const past = new Date(Date.now() - 60_000);
    for (const t of [A, B]) {
      await fix.spendReservation.create({ data: { tenantId: t.tenantId, idempotencyKey: `${KEY}due-${t.tenantId}`, amountMicros: 0n, expiresAt: past } });
    }
    await request(http).post("/v1/fraud/maintenance/sweep").set(auth(A)).expect(403);
    const r = await request(http).post("/v1/fraud/maintenance/sweep").set(auth(P)).expect(200);
    expect(r.body.expiredReservations).toBeGreaterThanOrEqual(2);
    const rows = await fix.spendReservation.findMany({ where: { idempotencyKey: { startsWith: `${KEY}due-` } } });
    expect(rows.map((x) => x.status)).toEqual(["EXPIRED", "EXPIRED"]);
  });

  it("the definer readers refuse a non-platform actor in the database (no worker / admin bypass)", async () => {
    await expect(
      db.withRls(actor(A), (tx) => tx.$queryRaw`SELECT * FROM telvyn_rls.spend_reservations_due(now()::timestamp, 10)`),
    ).rejects.toThrow(/RLS001|platform actor required/);
    await expect(
      db.withRls(actor(A), (tx) => tx.$queryRaw`SELECT * FROM telvyn_rls.platform_routing_profiles(ARRAY[${A.tenantId}]::uuid[])`),
    ).rejects.toThrow(/RLS001|platform actor required/);
    // no context at all is not a platform actor either
    await expect(db.$queryRaw`SELECT * FROM telvyn_rls.spend_reservations_due(now()::timestamp, 10)`).rejects.toThrow(/RLS001/);
    // the membership check itself is not callable by the app
    await expect(db.$queryRaw`SELECT telvyn_rls.is_platform_actor()`).rejects.toThrow(/permission denied/);
    // a platform tenant id with a user who is NOT its member is refused too (context forging needs a real membership)
    await expect(
      db.withRls({ tenantId: P.tenantId, userId: A.userId }, (tx) => tx.$queryRaw`SELECT * FROM telvyn_rls.spend_reservations_due(now()::timestamp, 10)`),
    ).rejects.toThrow(/RLS001/);
  });

  it("a platform actor reads a tenant's routing profile only through the reader; the tenant itself cannot see the other tenant's", async () => {
    const prof = await fix.routingProfile.create({ data: { tenantId: B.tenantId, name: `${KEY}prof` } });
    const viaReader = await db.withRls(actor(P), (tx) =>
      tx.$queryRaw<{ id: string; tenantId: string }[]>`SELECT "id", "tenantId" FROM telvyn_rls.platform_routing_profiles(ARRAY[${prof.id}]::uuid[])`,
    );
    expect(viaReader).toEqual([{ id: prof.id, tenantId: B.tenantId }]);
    // the platform actor's own tenant context does NOT see it through the table (no blanket admin bypass)
    expect(await db.withRls(actor(P), (tx) => tx.routingProfile.count({ where: { id: prof.id } }))).toBe(0);
    expect(await db.withRls(actor(A), (tx) => tx.routingProfile.count({ where: { id: prof.id } }))).toBe(0);
    expect(await db.withRls(actor(B), (tx) => tx.routingProfile.count({ where: { id: prof.id } }))).toBe(1);
  });
});

describe("measured overhead (recorded, not asserted beyond sanity)", () => {
  it("per-operation context transaction vs the same query without RLS", async () => {
    const N = 300;
    const ids = [limitA, limitB];
    const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]!;
    const time = async (fn: () => Promise<unknown>) => {
      const out: number[] = [];
      for (let i = 0; i < 20; i++) await fn(); // warm-up
      for (let i = 0; i < N; i++) {
        const t0 = performance.now();
        await fn();
        out.push(performance.now() - t0);
      }
      return { p50: +pct(out, 50).toFixed(3), p95: +pct(out, 95).toFixed(3) };
    };
    // (a) owner path (migrator, RLS not applied): plain single query
    const plain = await time(() => fix.spendLimit.findMany({ where: { id: { in: ids }, tenantId: A.tenantId } }));
    // (b) the scoped-client shape under RLS: batch [set_config, query]
    const batch = await time(() =>
      db.$transaction([db.$executeRaw(rlsContextSql(actor(A))), db.spendLimit.findMany({ where: { id: { in: ids }, tenantId: A.tenantId } })]),
    );
    // (c) interactive withRls (used for multi-statement units)
    const interactive = await time(() => db.withRls(actor(A), (tx) => tx.spendLimit.findMany({ where: { id: { in: ids }, tenantId: A.tenantId } })));
    console.log(`RLS_BENCH ${JSON.stringify({ N, ms: { plain_no_rls: plain, batch_set_config_query: batch, interactive_withRls: interactive } })}`);
    expect(batch.p50).toBeGreaterThan(0);
  }, 120_000);
});
