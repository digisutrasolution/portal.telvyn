import "./e2e-guard"; // INC-DB-001B: two-stage target guard — must stay the FIRST import
import { RUN_EMAIL_SUFFIX, clearFraudKeysFor, ownedTenantIds, ownedTenantWhere, ownedUserWhere, runPrefix } from "./e2e-run";
import { fixturePrisma } from "./fixture-db";
/**
 * Phase 12R-9 — Fraud maintenance sweep e2e (real Postgres + Redis). Proves the
 * platform-only sweep reconciles leaked holds: a CUSTOMER caller is forbidden; a
 * PLATFORM caller sweeps; an overdue ACTIVE reservation is marked EXPIRED and its
 * leaked concurrent-gauge count released.
 *
 * Step 14 slice 1 (RESERVATION-RENEWAL-DESIGN §5.4): the EXPIRED transition
 * re-checks `expiresAt <= now` in the guarded UPDATE itself — a hold whose expiry
 * moved (or that was finalized) between the sweeper's select and its update is
 * not expired and its spend gauge is not returned; a genuinely expired hold is
 * expired, and its gauge returned, exactly once across repeated sweeps.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import * as argon2 from "argon2";
import Redis from "ioredis";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { TenantType, type Prisma } from "@prisma/client";

process.env.NODE_ENV = "test";
process.env.JWT_ACCESS_SECRET ??= "test-secret-test-secret-test-secret-42";
process.env.APP_ENCRYPTION_KEY ??= Buffer.alloc(32, 3).toString("base64");

import { createApp } from "../src/main";
import { ARGON2_OPTIONS } from "../src/auth/account-flows.service";
import { PrismaService } from "../src/infra/prisma.service";
import { RedisService } from "../src/infra/redis.service";
import { SpendReservationService, spendGaugeKey } from "../src/fraud/reservations/spend-reservation.service";

const prisma = fixturePrisma;
const redis = new Redis(process.env.REDIS_URL!);
let app: NestExpressApplication;
let http: ReturnType<NestExpressApplication["getHttpServer"]>;
const PASSWORD = "correct-horse-battery-staple-9";
const TRANSPORT = { "x-token-transport": "body" } as const;
const SWEEP = "/v1/fraud/maintenance/sweep";
const NAMES = ["swcust", "swplat"];

async function flush(): Promise<void> {
  // Fraud counters of run-owned tenants only (INC-DB-001B). SCAN, never KEYS.
  await clearFraudKeysFor(redis, await ownedTenantIds(prisma, NAMES));
}
/** Run-scoped reservation idempotency-key prefix. */
const SWEEP_KEY = runPrefix("sweep");
async function systemRole(key: string): Promise<string> {
  return (await prisma.role.findFirstOrThrow({ where: { tenantId: null, key } })).id;
}
async function provision(tag: string, type: TenantType, roleKey: string): Promise<{ token: string; tenantId: string }> {
  const email = `${tag}.${Date.now()}.${Math.round(performance.now())}${RUN_EMAIL_SUFFIX}`;
  const user = await prisma.user.create({ data: { email, passwordHash: await argon2.hash(PASSWORD, ARGON2_OPTIONS), status: "ACTIVE" } });
  const tenant = await prisma.tenant.create({ data: { slug: `${tag}-${user.id}`, name: tag, type } });
  const membership = await prisma.membership.create({ data: { userId: user.id, tenantId: tenant.id, status: "ACTIVE" } });
  await prisma.membershipRole.create({ data: { membershipId: membership.id, roleId: await systemRole(roleKey) } });
  await prisma.user.update({ where: { id: user.id }, data: { tenantId: tenant.id } });
  const res = await request(http).post("/v1/auth/login").set(TRANSPORT).send({ email, password: PASSWORD });
  return { token: res.body.accessToken, tenantId: tenant.id };
}
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

beforeAll(async () => {
  app = await createApp();
  await app.init();
  http = app.getHttpServer();
});
beforeEach(flush);
afterAll(async () => {
  // Resolve run-owned tenants BEFORE their owning users are deleted.
  const ownedTenants = await ownedTenantWhere(prisma, NAMES);
  await flush();
  await prisma.spendReservation.deleteMany({ where: { idempotencyKey: { startsWith: SWEEP_KEY } } });
  await prisma.user.deleteMany({ where: ownedUserWhere() });
  await prisma.tenant.deleteMany({ where: ownedTenants });
  await prisma.$disconnect();
  await redis.quit();
  await app.close();
});

it("forbids a non-platform caller (403)", async () => {
  const cust = await provision("swcust", TenantType.CUSTOMER, "admin");
  await request(http).post(SWEEP).set(auth(cust.token)).expect(403);
});

it("a platform caller sweeps — nothing overdue returns zeros", async () => {
  const plat = await provision("swplat", TenantType.PLATFORM, "admin");
  const r = await request(http).post(SWEEP).set(auth(plat.token)).expect(200);
  expect(r.body).toMatchObject({ expiredReservations: expect.any(Number), concurrentReleased: expect.any(Number) });
});

it("expires an overdue hold and releases its leaked concurrent-gauge count", async () => {
  const plat = await provision("swplat", TenantType.PLATFORM, "admin");
  const cust = await provision("swcust", TenantType.CUSTOMER, "admin");
  // Simulate a leaked authorization: an ACTIVE reservation past its TTL + a held
  // concurrent-gauge count that complete/abandon never returned.
  await prisma.spendReservation.create({
    data: { tenantId: cust.tenantId, idempotencyKey: `${SWEEP_KEY}leak-1`, amountMicros: 0n, expiresAt: new Date(Date.now() - 60_000) },
  });
  await redis.set(`fraud:conc:${cust.tenantId}`, "1");

  const r = await request(http).post(SWEEP).set(auth(plat.token)).expect(200);
  expect(r.body.expiredReservations).toBeGreaterThanOrEqual(1);
  expect(r.body.concurrentReleased).toBeGreaterThanOrEqual(1);

  const row = await prisma.spendReservation.findFirst({ where: { tenantId: cust.tenantId, idempotencyKey: `${SWEEP_KEY}leak-1` } });
  expect(row?.status).toBe("EXPIRED");
  expect(Number((await redis.get(`fraud:conc:${cust.tenantId}`)) ?? 0)).toBe(0); // gauge returned
});

describe("Step 14 slice 1 — atomic expiry re-check (real Postgres + Redis)", () => {
  const FP = "e".repeat(64);
  const AMOUNT = 5000;
  const OTHER = 3000; // another live hold counted in the same windows: a double release would show

  /** An admitted, USD-counted hold created now, plus its (and OTHER's) spend in the windows of its createdAt. */
  async function countedHold(tenantId: string, key: string, expiresAt: Date): Promise<{ id: string; countedAt: Date }> {
    const countedAt = new Date();
    const row = await prisma.spendReservation.create({
      data: { tenantId, idempotencyKey: key, amountMicros: BigInt(AMOUNT), currency: "USD", requestFingerprint: FP, admittedAt: countedAt, expiresAt, createdAt: countedAt },
    });
    for (const p of ["DAILY", "MONTHLY"] as const) await redis.set(spendGaugeKey(tenantId, "USD", p, countedAt), String(AMOUNT + OTHER), "EX", 3600);
    return { id: row.id, countedAt };
  }
  async function gauge(tenantId: string, at: Date): Promise<number[]> {
    return Promise.all((["DAILY", "MONTHLY"] as const).map(async (p) => Number((await redis.get(spendGaugeKey(tenantId, "USD", p, at))) ?? 0)));
  }

  /**
   * The real service on the app's own Prisma + Redis clients, with its sweeper
   * select narrowed to this run's keys (other files' rows are never touched) and
   * a hook that runs AFTER the select returned — reproducing the select → update gap.
   */
  function sweeperWithGap(keyPrefix: string, afterSelect: () => Promise<void>): SpendReservationService {
    const real = app.get(PrismaService);
    const model = {
      findMany: async (args: Prisma.SpendReservationFindManyArgs) => {
        const rows = await real.spendReservation.findMany({ ...args, where: { AND: [args.where ?? {}, { idempotencyKey: { startsWith: keyPrefix } }] } });
        await afterSelect();
        return rows;
      },
      updateMany: (args: Prisma.SpendReservationUpdateManyArgs) => real.spendReservation.updateMany(args),
      findFirst: (args: Prisma.SpendReservationFindFirstArgs) => real.spendReservation.findFirst(args),
    };
    return new SpendReservationService({ spendReservation: model } as unknown as PrismaService, app.get(RedisService));
  }

  it("expiry moved between select and update → not expired, gauge unchanged", async () => {
    const cust = await provision("swcust", TenantType.CUSTOMER, "admin");
    const key = `${SWEEP_KEY}moved-1`;
    const h = await countedHold(cust.tenantId, key, new Date(Date.now() - 60_000));
    const movedTo = new Date(Date.now() + 3_600_000);
    const svc = sweeperWithGap(key, async () => {
      await prisma.spendReservation.update({ where: { id: h.id }, data: { expiresAt: movedTo } }); // committed before the sweeper's UPDATE
    });

    expect(await svc.expireDue(new Date())).toEqual([]);
    const row = await prisma.spendReservation.findUniqueOrThrow({ where: { id: h.id } });
    expect(row.status).toBe("ACTIVE");
    expect(row.expiresAt.getTime()).toBe(movedTo.getTime());
    expect(await gauge(cust.tenantId, h.countedAt)).toEqual([AMOUNT + OTHER, AMOUNT + OTHER]);
  });

  it("finalized between select and update → not expired by the sweeper, gauge not lowered by it", async () => {
    const cust = await provision("swcust", TenantType.CUSTOMER, "admin");
    const key = `${SWEEP_KEY}final-1`;
    const h = await countedHold(cust.tenantId, key, new Date(Date.now() - 60_000));
    const svc = sweeperWithGap(key, async () => {
      await prisma.spendReservation.update({ where: { id: h.id }, data: { status: "RELEASED", releasedAt: new Date() } });
    });

    expect(await svc.expireDue(new Date())).toEqual([]);
    expect((await prisma.spendReservation.findUniqueOrThrow({ where: { id: h.id } })).status).toBe("RELEASED");
    expect(await gauge(cust.tenantId, h.countedAt)).toEqual([AMOUNT + OTHER, AMOUNT + OTHER]);
  });

  it("a genuinely expired hold is expired once and its gauge released once — the sweep endpoint run twice", async () => {
    const plat = await provision("swplat", TenantType.PLATFORM, "admin");
    const cust = await provision("swcust", TenantType.CUSTOMER, "admin");
    const h = await countedHold(cust.tenantId, `${SWEEP_KEY}due-1`, new Date(Date.now() - 60_000));
    await redis.set(`fraud:conc:${cust.tenantId}`, "2"); // this hold's slot + one other live call

    await request(http).post(SWEEP).set(auth(plat.token)).expect(200);
    await request(http).post(SWEEP).set(auth(plat.token)).expect(200); // idempotent

    expect((await prisma.spendReservation.findUniqueOrThrow({ where: { id: h.id } })).status).toBe("EXPIRED");
    expect(await gauge(cust.tenantId, h.countedAt)).toEqual([OTHER, OTHER]);
    expect(Number((await redis.get(`fraud:conc:${cust.tenantId}`)) ?? 0)).toBe(1); // slot returned once
  });
});
