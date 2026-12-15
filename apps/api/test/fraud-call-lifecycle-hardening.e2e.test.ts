import "./e2e-guard"; // INC-DB-001B: two-stage target guard — must stay the FIRST import
import { RUN_EMAIL_SUFFIX, clearFraudKeysFor, ownedTenantIds, ownedTenantWhere, ownedUserWhere, resetRunRateLimits } from "./e2e-run";
import { fixturePrisma } from "./fixture-db";
/**
 * Wave 2 fraud remediation (F-BC-05..F-BC-08) — regression e2e on real Postgres
 * + Redis. Each block reproduces a finding from PR #52 (WS-BC-OWNER-DECISIONS §D)
 * and pins the remediated behaviour:
 *
 *  F-BC-05  a retried / late complete or abandon must never return the
 *           concurrent-call gauge a second time (cap bypass);
 *  F-BC-06  concurrent settle / release / expire transition a hold exactly once
 *           and return its spend gauge exactly once;
 *  F-BC-07  a repeated callKey with a different payload is 409 CALL_KEY_REUSED,
 *           never an ALLOW for the original hold;
 *  F-BC-08  holds carry the tenant's spend-limit currency (never a silent USD),
 *           and mixed-currency spend limits fail closed (CURRENCY_MISMATCH).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import * as argon2 from "argon2";
import Redis from "ioredis";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { TenantType } from "@prisma/client";

process.env.NODE_ENV = "test";
process.env.JWT_ACCESS_SECRET ??= "test-secret-test-secret-test-secret-42";
process.env.APP_ENCRYPTION_KEY ??= Buffer.alloc(32, 3).toString("base64");

import { createApp } from "../src/main";
import { ARGON2_OPTIONS } from "../src/auth/account-flows.service";
import { FraudSweeperService } from "../src/fraud/maintenance/fraud-sweeper.service";
import { spendGaugeKey } from "../src/fraud/reservations/spend-reservation.service";

const prisma = fixturePrisma;
const redis = new Redis(process.env.REDIS_URL!);
let app: NestExpressApplication;
let http: ReturnType<NestExpressApplication["getHttpServer"]>;
const PASSWORD = "correct-horse-battery-staple-9";
const TRANSPORT = { "x-token-transport": "body" } as const;
const AUTHORIZE = "/v1/fraud/authorize";
const NAMES = ["fbch"];
const DEST = "+14155550123";

async function flush(): Promise<void> {
  await resetRunRateLimits(redis);
  await clearFraudKeysFor(redis, await ownedTenantIds(prisma, NAMES));
}
async function systemRole(key: string): Promise<string> {
  return (await prisma.role.findFirstOrThrow({ where: { tenantId: null, key } })).id;
}
async function provision(): Promise<{ token: string; tenantId: string }> {
  const tag = "fbch";
  const email = `${tag}.${Date.now()}.${Math.round(performance.now())}${RUN_EMAIL_SUFFIX}`;
  const user = await prisma.user.create({ data: { email, passwordHash: await argon2.hash(PASSWORD, ARGON2_OPTIONS), status: "ACTIVE" } });
  const tenant = await prisma.tenant.create({ data: { slug: `${tag}-${user.id}`, name: tag, type: TenantType.CUSTOMER } });
  const membership = await prisma.membership.create({ data: { userId: user.id, tenantId: tenant.id, status: "ACTIVE" } });
  await prisma.membershipRole.create({ data: { membershipId: membership.id, roleId: await systemRole("admin") } });
  await prisma.user.update({ where: { id: user.id }, data: { tenantId: tenant.id } });
  const res = await request(http).post("/v1/auth/login").set(TRANSPORT).send({ email, password: PASSWORD });
  return { token: res.body.accessToken, tenantId: tenant.id };
}
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const conc = async (tenantId: string): Promise<number> => Number((await redis.get(`fraud:conc:${tenantId}`)) ?? 0);
const activeHolds = (tenantId: string) => prisma.spendReservation.count({ where: { tenantId, status: "ACTIVE" } });
/** Sum of every spend gauge (all currencies) for one tenant and period. */
async function spendGauge(tenantId: string, period: "DAILY" | "MONTHLY"): Promise<number> {
  let cursor = "0";
  let total = 0;
  do {
    const [next, keys] = await redis.scan(cursor, "MATCH", `fraud:spend:${tenantId}:*`, "COUNT", 200);
    cursor = next;
    for (const k of keys) if (k.includes(`:${period}:`)) total += Number((await redis.get(k)) ?? 0); // window-stamped (F-S13-RR-01)
  } while (cursor !== "0");
  return total;
}
const authorizeCall = (token: string, body: Record<string, unknown>) => request(http).post(AUTHORIZE).set(auth(token)).send(body);

beforeAll(async () => {
  app = await createApp();
  await app.init();
  http = app.getHttpServer();
});
beforeEach(flush);
afterAll(async () => {
  const ownedTenants = await ownedTenantWhere(prisma, NAMES);
  await flush();
  await prisma.user.deleteMany({ where: ownedUserWhere() });
  await prisma.tenant.deleteMany({ where: ownedTenants }); // reservations + policies cascade
  await prisma.$disconnect();
  await redis.quit();
  await app.close();
});

describe("F-BC-05 — retried finalization cannot defeat the CONCURRENT_CALLS cap", () => {
  it("a retried complete does not release the gauge of another live call", async () => {
    const a = await provision();
    await request(http).post("/v1/fraud/policies/velocity-limits").set(auth(a.token)).send({ metric: "CONCURRENT_CALLS", limit: 2 }).expect(201);
    expect((await authorizeCall(a.token, { callKey: "r1", destination: DEST })).body.decision).toBe("ALLOW");
    expect((await authorizeCall(a.token, { callKey: "r2", destination: DEST })).body.decision).toBe("ALLOW");
    await request(http).post(`${AUTHORIZE}/complete`).set(auth(a.token)).send({ callKey: "r1", actualCostMicros: 0 }).expect(204);
    // Retries of the same completion (lost response, duplicate event).
    await request(http).post(`${AUTHORIZE}/complete`).set(auth(a.token)).send({ callKey: "r1", actualCostMicros: 0 }).expect(204);
    await request(http).post(`${AUTHORIZE}/complete`).set(auth(a.token)).send({ callKey: "r1", actualCostMicros: 0 }).expect(204);
    expect(await conc(a.tenantId)).toBe(1); // r2 is still live
    expect((await authorizeCall(a.token, { callKey: "r3", destination: DEST })).body.decision).toBe("ALLOW");
    const over = await authorizeCall(a.token, { callKey: "r4", destination: DEST });
    expect(over.body.decision).toBe("DENY"); // r2 + r3 already fill the cap of 2
    expect(over.body.reasons[0].code).toBe("CONCURRENT_CALLS_EXCEEDED");
    expect(await conc(a.tenantId)).toBe(await activeHolds(a.tenantId));
  });

  it("a retried abandon, and an abandon after complete, release nothing a second time", async () => {
    const a = await provision();
    await authorizeCall(a.token, { callKey: "b1", destination: DEST }).expect(200);
    await authorizeCall(a.token, { callKey: "b2", destination: DEST }).expect(200);
    await request(http).post(`${AUTHORIZE}/abandon`).set(auth(a.token)).send({ callKey: "b1" }).expect(204);
    await request(http).post(`${AUTHORIZE}/abandon`).set(auth(a.token)).send({ callKey: "b1" }).expect(204);
    await request(http).post(`${AUTHORIZE}/complete`).set(auth(a.token)).send({ callKey: "b1", actualCostMicros: 0 }).expect(204);
    expect(await conc(a.tenantId)).toBe(1);
    expect(await activeHolds(a.tenantId)).toBe(1);
  });

  it("finalizing an unknown callKey (admission timed out before a hold) releases nothing", async () => {
    const a = await provision();
    await authorizeCall(a.token, { callKey: "live", destination: DEST }).expect(200);
    await request(http).post(`${AUTHORIZE}/abandon`).set(auth(a.token)).send({ callKey: "never-held" }).expect(204);
    await request(http).post(`${AUTHORIZE}/complete`).set(auth(a.token)).send({ callKey: "never-held", actualCostMicros: 0 }).expect(204);
    expect(await conc(a.tenantId)).toBe(1);
  });

  it("a late complete after the TTL sweeper expired the hold does not release the gauge again", async () => {
    const a = await provision();
    await authorizeCall(a.token, { callKey: "leak", destination: DEST }).expect(200);
    await authorizeCall(a.token, { callKey: "other", destination: DEST }).expect(200);
    await prisma.spendReservation.updateMany({ where: { tenantId: a.tenantId, idempotencyKey: "leak" }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await app.get(FraudSweeperService).sweep();
    expect((await prisma.spendReservation.findFirst({ where: { tenantId: a.tenantId, idempotencyKey: "leak" } }))?.status).toBe("EXPIRED");
    expect(await conc(a.tenantId)).toBe(1);
    await request(http).post(`${AUTHORIZE}/complete`).set(auth(a.token)).send({ callKey: "leak", actualCostMicros: 0 }).expect(204);
    expect(await conc(a.tenantId)).toBe(1); // "other" is still live
  });

  it("concurrent retries of one authorization take one hold and one gauge slot, and never release the winner", async () => {
    const a = await provision();
    await request(http).post("/v1/fraud/policies/velocity-limits").set(auth(a.token)).send({ metric: "CONCURRENT_CALLS", limit: 1 }).expect(201);
    const results = await Promise.all(Array.from({ length: 8 }, () => authorizeCall(a.token, { callKey: "race", destination: DEST, estimatedCostMicros: 100 })));
    for (const r of results) expect(r.status).toBe(200);
    // Every response either reports the one authorization, or (while the original
    // is still in flight) a fail-closed AUTHORIZATION_IN_PROGRESS — never a second hold.
    const allowed = results.filter((r) => r.body.decision === "ALLOW");
    for (const r of results.filter((x) => x.body.decision !== "ALLOW")) expect(r.body.reasons[0].code).toBe("AUTHORIZATION_IN_PROGRESS");
    expect(allowed.length).toBeGreaterThanOrEqual(1);
    expect(new Set(allowed.map((r) => r.body.reservationId)).size).toBe(1);
    // A retry after the original completed sees the same authorization.
    const later = await authorizeCall(a.token, { callKey: "race", destination: DEST, estimatedCostMicros: 100 }).expect(200);
    expect(later.body).toMatchObject({ decision: "ALLOW", reservationId: allowed[0].body.reservationId });
    expect(await prisma.spendReservation.count({ where: { tenantId: a.tenantId, idempotencyKey: "race" } })).toBe(1);
    expect(await activeHolds(a.tenantId)).toBe(1);
    expect(await conc(a.tenantId)).toBe(1);
    await request(http).post(`${AUTHORIZE}/complete`).set(auth(a.token)).send({ callKey: "race", actualCostMicros: 50 }).expect(204);
    expect(await conc(a.tenantId)).toBe(0);
  });
});

describe("F-BC-06 — a hold transitions out of ACTIVE exactly once", () => {
  it("concurrent complete + abandon of one hold return its spend exactly once", async () => {
    const a = await provision();
    // Generous USD caps so holds are counted in the (USD) spend gauges without denying anything.
    await request(http).post("/v1/fraud/policies/spend-limits").set(auth(a.token)).send({ period: "DAILY", amountMicros: 1_000_000_000 }).expect(201);
    await request(http).post("/v1/fraud/policies/spend-limits").set(auth(a.token)).send({ period: "MONTHLY", amountMicros: 1_000_000_000 }).expect(201);
    await authorizeCall(a.token, { callKey: "s-a", destination: DEST, estimatedCostMicros: 1000 }).expect(200);
    await authorizeCall(a.token, { callKey: "s-b", destination: DEST, estimatedCostMicros: 500 }).expect(200);
    expect(await spendGauge(a.tenantId, "DAILY")).toBe(1500);
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        i % 2 === 0
          ? request(http).post(`${AUTHORIZE}/complete`).set(auth(a.token)).send({ callKey: "s-a", actualCostMicros: 900 })
          : request(http).post(`${AUTHORIZE}/abandon`).set(auth(a.token)).send({ callKey: "s-a" }),
      ),
    );
    expect(await spendGauge(a.tenantId, "DAILY")).toBe(500); // only s-b remains held
    expect(await spendGauge(a.tenantId, "MONTHLY")).toBe(500);
    expect(await conc(a.tenantId)).toBe(1);
    const row = await prisma.spendReservation.findFirst({ where: { tenantId: a.tenantId, idempotencyKey: "s-a" } });
    expect(["SETTLED", "RELEASED"]).toContain(row?.status);
  });
});

describe("F-BC-07 — a reused callKey cannot authorize a different call", () => {
  it("same callKey + same payload is a replay; a different destination or estimate is 409 CALL_KEY_REUSED", async () => {
    const a = await provision();
    const first = await authorizeCall(a.token, { callKey: "fp", destination: DEST, estimatedCostMicros: 1000 }).expect(200);
    expect(first.body.decision).toBe("ALLOW");
    const replay = await authorizeCall(a.token, { callKey: "fp", destination: "+1 (415) 555-0123", estimatedCostMicros: 1000 }).expect(200);
    expect(replay.body.reservationId).toBe(first.body.reservationId);
    const otherDest = await authorizeCall(a.token, { callKey: "fp", destination: "+442071838750", estimatedCostMicros: 1000 });
    expect(otherDest.status).toBe(409);
    expect(otherDest.body.code).toBe("call_key_reused");
    const otherCost = await authorizeCall(a.token, { callKey: "fp", destination: DEST, estimatedCostMicros: 999_000 });
    expect(otherCost.status).toBe(409);
    expect(otherCost.body.code).toBe("call_key_reused");
    expect(await prisma.spendReservation.count({ where: { tenantId: a.tenantId } })).toBe(1);
    expect(await conc(a.tenantId)).toBe(1);
    const events = await prisma.fraudEvent.findMany({ where: { tenantId: a.tenantId, code: "CALL_KEY_REUSED" } });
    expect(events.length).toBeGreaterThanOrEqual(1); // monitored, not silent
  });

  it("a completion repeated with a different actual cost is 409 call_key_reused; the same cost is a safe retry", async () => {
    const a = await provision();
    await authorizeCall(a.token, { callKey: "settle-fp", destination: DEST, estimatedCostMicros: 1000 }).expect(200);
    await request(http).post(`${AUTHORIZE}/complete`).set(auth(a.token)).send({ callKey: "settle-fp", actualCostMicros: 800 }).expect(204);
    await request(http).post(`${AUTHORIZE}/complete`).set(auth(a.token)).send({ callKey: "settle-fp", actualCostMicros: 800 }).expect(204);
    const diff = await request(http).post(`${AUTHORIZE}/complete`).set(auth(a.token)).send({ callKey: "settle-fp", actualCostMicros: 1 });
    expect(diff.status).toBe(409);
    expect(diff.body.code).toBe("call_key_reused");
    const row = await prisma.spendReservation.findFirst({ where: { tenantId: a.tenantId, idempotencyKey: "settle-fp" } });
    expect(Number(row?.settledMicros)).toBe(800);
  });
});

describe("F-BC-08 — holds carry the tenant's spend-limit currency", () => {
  it("a hold is stored in the currency of the tenant's spend limits, never a silent USD", async () => {
    const a = await provision();
    await request(http).post("/v1/fraud/policies/spend-limits").set(auth(a.token)).send({ period: "DAILY", amountMicros: 5000, currency: "EUR" }).expect(201);
    await authorizeCall(a.token, { callKey: "eur", destination: DEST, estimatedCostMicros: 3000 }).expect(200);
    const row = await prisma.spendReservation.findFirst({ where: { tenantId: a.tenantId, idempotencyKey: "eur" } });
    expect(row?.currency).toBe("EUR");
    // The EUR cap is compared only with EUR holds: a second EUR call that would exceed it is denied.
    const over = await authorizeCall(a.token, { callKey: "eur2", destination: DEST, estimatedCostMicros: 3000 }).expect(200);
    expect(over.body.decision).toBe("DENY");
    expect(over.body.reasons[0].code).toBe("DAILY_SPEND_EXCEEDED");
  });

  it("holds of another currency never count against this currency's cap", async () => {
    const a = await provision();
    await request(http).post("/v1/fraud/policies/spend-limits").set(auth(a.token)).send({ period: "DAILY", amountMicros: 5000, currency: "EUR" }).expect(201);
    // A large USD reserved total (e.g. from holds placed before the tenant switched its limits to EUR).
    await redis.set(spendGaugeKey(a.tenantId, "USD", "DAILY", new Date()), "999999999", "EX", 600);
    const r = await authorizeCall(a.token, { callKey: "eur-only", destination: DEST, estimatedCostMicros: 1000 }).expect(200);
    expect(r.body.decision).toBe("ALLOW");
    expect(await spendGauge(a.tenantId, "DAILY")).toBe(999999999 + 1000); // EUR gauge holds only the EUR hold
    expect(Number(await redis.get(spendGaugeKey(a.tenantId, "EUR", "DAILY", new Date())))).toBe(1000);
  });

  it("spend limits in more than one currency fail closed with CURRENCY_MISMATCH and take nothing", async () => {
    const a = await provision();
    await request(http).post("/v1/fraud/policies/spend-limits").set(auth(a.token)).send({ period: "DAILY", amountMicros: 5000, currency: "EUR" }).expect(201);
    await request(http).post("/v1/fraud/policies/spend-limits").set(auth(a.token)).send({ period: "MONTHLY", amountMicros: 50000, currency: "USD" }).expect(201);
    const r = await authorizeCall(a.token, { callKey: "mix", destination: DEST, estimatedCostMicros: 100 }).expect(200);
    expect(r.body.decision).toBe("DENY");
    expect(r.body.reasons[0]).toMatchObject({ control: "currency", code: "CURRENCY_MISMATCH" });
    expect(await prisma.spendReservation.count({ where: { tenantId: a.tenantId } })).toBe(0);
    expect(await conc(a.tenantId)).toBe(0);
  });

  it("without any spend limit the hold carries no currency rather than an assumed USD", async () => {
    const a = await provision();
    await authorizeCall(a.token, { callKey: "nocur", destination: DEST, estimatedCostMicros: 100 }).expect(200);
    const row = await prisma.spendReservation.findFirst({ where: { tenantId: a.tenantId, idempotencyKey: "nocur" } });
    expect(row?.currency).toBeNull();
  });
});
