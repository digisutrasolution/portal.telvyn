import "./e2e-guard"; // INC-DB-001B: two-stage target guard — must stay the FIRST import
import { RUN_EMAIL_SUFFIX, clearFraudKeysFor, ownedTenantIds, ownedTenantWhere, ownedUserWhere, resetRunRateLimits } from "./e2e-run";
import { fixturePrisma } from "./fixture-db";
/**
 * Step 14 slice 8 — synthetic rating / renewal harness skeleton, E2E smoke
 * (RESERVATION-RENEWAL-DESIGN.md §8 / §13). Runs ONLY scenario S0: the existing
 * fraud SpendReservation lifecycle (authorize → admit, complete → settle,
 * abandon → release, TTL sweep → expire) through the public fraud API and the
 * existing sweeper, on the guarded E2E database and Redis. It proves the
 * harness runs a tiny synthetic scenario deterministically with the I3 auditor
 * clean. It measures nothing for a window decision: no renewal exists yet
 * (slices 5/6), no cost is sent, and no value here is an accepted value.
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
import { generateCalls, type GeneratorInput } from "./harness/rating-renewal/call-generator";
import { fraudHoldHttpDriver } from "./harness/rating-renewal/fraud-hold-http-driver";
import { runFraudHoldBaseline } from "./harness/rating-renewal/runner";
import { SCENARIOS } from "./harness/rating-renewal/scenario-matrix";
import { synthetic } from "./harness/rating-renewal/synthetic";

const prisma = fixturePrisma;
const redis = new Redis(process.env.REDIS_URL!);
let app: NestExpressApplication;
let http: ReturnType<NestExpressApplication["getHttpServer"]>;
const PASSWORD = "correct-horse-battery-staple-9";
const TRANSPORT = { "x-token-transport": "body" } as const;
const NAMES = ["rrh"];
const DEST = "+14155550123";
/**
 * The CURRENT fraud hold TTL (call-authorization.service.ts CALL_RESERVATION_TTL_SECONDS,
 * design R1). Asserted only to show the harness exercises today's fixed-TTL path;
 * it is not a harness parameter and not a reviewed value.
 */
const EXISTING_R1_FIXED_TTL_SECONDS = 6 * 3600;

/** Tiny synthetic plan — test values only (ADR-0033 Q10/Q11). */
const PLAN: GeneratorInput = {
  seed: 1408,
  count: 6,
  accounts: 1,
  duration: { kind: "exponential", meanSeconds: synthetic(30) },
  meanInterArrivalSeconds: synthetic(1),
  endActionWeights: { SETTLE: 1, RELEASE: 1, EXPIRE: 1 },
};

async function flush(): Promise<void> {
  await resetRunRateLimits(redis);
  await clearFraudKeysFor(redis, await ownedTenantIds(prisma, NAMES));
}
async function provision(): Promise<{ token: string; tenantId: string }> {
  const tag = NAMES[0];
  const email = `${tag}.${Date.now()}.${Math.round(performance.now())}${RUN_EMAIL_SUFFIX}`;
  const user = await prisma.user.create({ data: { email, passwordHash: await argon2.hash(PASSWORD, ARGON2_OPTIONS), status: "ACTIVE" } });
  const tenant = await prisma.tenant.create({ data: { slug: `${tag}-${user.id}`, name: tag, type: TenantType.CUSTOMER } });
  const membership = await prisma.membership.create({ data: { userId: user.id, tenantId: tenant.id, status: "ACTIVE" } });
  const admin = await prisma.role.findFirstOrThrow({ where: { tenantId: null, key: "admin" } });
  await prisma.membershipRole.create({ data: { membershipId: membership.id, roleId: admin.id } });
  await prisma.user.update({ where: { id: user.id }, data: { tenantId: tenant.id } });
  const res = await request(http).post("/v1/auth/login").set(TRANSPORT).send({ email, password: PASSWORD });
  return { token: res.body.accessToken, tenantId: tenant.id };
}
async function driverFor(t: { token: string; tenantId: string }) {
  return fraudHoldHttpDriver({
    http,
    token: t.token,
    tenantId: t.tenantId,
    prisma,
    readConcurrentGauge: async (tenantId) => Number((await redis.get(`fraud:conc:${tenantId}`)) ?? 0),
    sweep: () => app.get(FraudSweeperService).sweep(),
    destination: DEST,
  });
}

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

describe("rating/renewal harness skeleton — S0 existing fraud hold baseline (synthetic)", () => {
  it("runs a tiny synthetic scenario deterministically against the existing fixed-TTL fraud hold, I3 clean", async () => {
    const s0 = SCENARIOS.find((s) => s.id === "S0_FRAUD_HOLD_BASELINE")!;
    const calls = generateCalls(PLAN);
    const a = await provision();
    const b = await provision();
    const first = await runFraudHoldBaseline(s0, calls, await driverFor(a));
    const second = await runFraudHoldBaseline(s0, generateCalls(PLAN), await driverFor(b));

    // Same seed on two fresh tenants → identical outcome sequence.
    expect(second.outcomes).toEqual(first.outcomes);
    expect(first.outcomes.filter((o) => o.startsWith("ADMIT:")).every((o) => o.endsWith(":ALLOW"))).toBe(true);
    expect(first.outcomes.at(-1)).toBe("AUDIT_I3:quiescence:0/0");
    expect([...first.invariants, ...second.invariants].every((c) => c.violations === 0)).toBe(true);

    // Every hold reached the final status its synthetic end action asked for.
    const expected = { SETTLE: "SETTLED", RELEASE: "RELEASED", EXPIRE: "EXPIRED" } as const;
    const rows = await prisma.spendReservation.findMany({ where: { tenantId: a.tenantId }, select: { idempotencyKey: true, status: true, createdAt: true, expiresAt: true } });
    expect(rows).toHaveLength(calls.length);
    for (const c of calls) expect(rows.find((r) => r.idempotencyKey === c.callKey)?.status).toBe(expected[c.endAction]);

    // The path exercised is today's fixed TTL (R1), set by the service, not by the harness.
    const live = rows.filter((r) => r.status !== "EXPIRED");
    for (const r of live) expect(Math.abs((r.expiresAt.getTime() - r.createdAt.getTime()) / 1000 - EXISTING_R1_FIXED_TTL_SECONDS)).toBeLessThan(60);
  });
});
