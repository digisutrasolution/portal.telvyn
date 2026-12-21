import "./e2e-guard"; // INC-DB-001B: two-stage target guard — must stay the FIRST import
import { RUN_EMAIL_SUFFIX, clearFraudKeysFor, resetRunRateLimits, scanKeys } from "./e2e-run";
import { fixturePrisma } from "./fixture-db";
/**
 * Step 14 slice 4 — server-computed admission estimate + no-tariff DENY behind
 * RATING_ADMISSION_MODE (default off). Real PostgreSQL 18 + Redis, restricted telvyn_app runtime.
 * Owner basis: ADR-0033 Q2 / Q14 (2026-12-19); authorization 2026-12-22 "Authorize, default-off".
 *
 *   off      unchanged: caller's estimate held + v1 fingerprint, no rating read, no rating counter;
 *   shadow   would-be outcome recorded (bounded Redis counter), decision / hold / fingerprint unchanged;
 *   enforce  no tariff → DENY no_tariff_assigned; a fully seeded synthetic tariff → the hold equals the
 *            server estimate (v2 fingerprint, caller estimate ignored); unpublished, retired and future
 *            versions → DENY; no rate → DENY;
 *   privileges: only telvyn_app may execute billing.rating_admission_resolve; the tariff tables stay
 *            42501 for every runtime identity.
 *
 * ALL PRICES, FEES, INCREMENTS AND THE WINDOW BELOW ARE SYNTHETIC TEST VALUES ONLY — kept in this
 * file, never in product code or seed data, and none is an owner decision.
 *
 * Tariff rows are created by the fixture connection (maker-checker: approver ≠ author / editor).
 * Cleanup follows tariff-foundation.e2e.test.ts: TRUNCATE of the five tariff tables only after proving
 * every row belongs to this run's users, under the E2E database marker + the opt-in (TR019); no trigger
 * is disabled. Billing accounts and their tenants are FK-RESTRICT protected and intentionally left
 * (the E2E database is disposable), as in the billing E2E files.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import * as argon2 from "argon2";
import Redis from "ioredis";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { PrismaClient, TenantType } from "@prisma/client";
import { testAccountNumber, testFingerprint, testProvisioningKey } from "./billing-fixtures";

process.env.NODE_ENV = "test";
process.env.JWT_ACCESS_SECRET ??= "test-secret-test-secret-test-secret-42";
process.env.APP_ENCRYPTION_KEY ??= Buffer.alloc(32, 3).toString("base64");
delete process.env.RATING_ADMISSION_MODE;
delete process.env.RATING_ADMISSION_ESTIMATE_WINDOW_SECONDS;

import { createApp } from "../src/main";
import { ARGON2_OPTIONS } from "../src/auth/account-flows.service";
import { authorizeFingerprint, serverEstimateFingerprint } from "../src/fraud/authorization/call-authorization.service";

const fix = fixturePrisma;
const runtime = new PrismaClient(); // DATABASE_URL → telvyn_app
const authn = new PrismaClient({ datasources: { db: { url: process.env.AUTHN_DATABASE_URL as string } } });
const finance = new PrismaClient({ datasources: { db: { url: process.env.FINANCE_DATABASE_URL as string } } });
const redis = new Redis(process.env.REDIS_URL!);

const PASSWORD = "correct-horse-battery-staple-9";
const TRANSPORT = { "x-token-transport": "body" } as const;
const AUTHORIZE = "/v1/fraud/authorize";
const DEST = "+14155550123"; // matches the SYNTHETIC prefix 1415
const DEST_NO_RATE = "+442071838750"; // no SYNTHETIC rate covers 44
const RUN = `rae-${Date.now().toString(36)}`;
let seq = 0;
const uniq = (p: string) => `${RUN}-${p}-${++seq}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

// ---- SYNTHETIC TEST VALUES ONLY (not prices, not increments, not a window) ----
const SYN_RATE_PER_MINUTE_MICROS = 1_200_000n;
const SYN_CONNECT_FEE_MICROS = 50_000n;
const SYN_MIN_BILLED = 0;
const SYN_INITIAL_INCREMENT = 60;
const SYN_SUBSEQUENT_INCREMENT = 6;
const SYN_WINDOW_SECONDS = 61;
// billed = 60 + ceil(1 / 6) × 6 = 66 s; duration = ceil(1_200_000 × 66 / 60) = 1_320_000; + fee 50_000.
const SYN_EXPECTED_HOLD_MICROS = 1_370_000;

const runUsers: string[] = [];
const runTenants: string[] = [];

// ---------------------------------------------------------------- fixtures
async function tenantWithAdmin(tag: string): Promise<{ tenantId: string; email: string }> {
  const email = `${tag}.${uniq("u")}${RUN_EMAIL_SUFFIX}`;
  const user = await fix.user.create({ data: { email, passwordHash: await argon2.hash(PASSWORD, ARGON2_OPTIONS), status: "ACTIVE" } });
  runUsers.push(user.id);
  const tenant = await fix.tenant.create({ data: { slug: `${tag}-${user.id}`, name: tag, type: TenantType.CUSTOMER } });
  runTenants.push(tenant.id);
  const membership = await fix.membership.create({ data: { userId: user.id, tenantId: tenant.id, status: "ACTIVE" } });
  const role = await fix.role.findFirstOrThrow({ where: { tenantId: null, key: "admin" } });
  await fix.membershipRole.create({ data: { membershipId: membership.id, roleId: role.id } });
  await fix.user.update({ where: { id: user.id }, data: { tenantId: tenant.id } });
  return { tenantId: tenant.id, email };
}
async function platformUser(): Promise<string> {
  const id = (await fix.user.create({ data: { email: `${uniq("tariff")}${RUN_EMAIL_SUFFIX}`, passwordHash: "x", status: "ACTIVE" } })).id;
  runUsers.push(id);
  return id;
}
async function defaultAccount(tenantId: string): Promise<string> {
  const r = await fix.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "BillingAccount" ("tenantId","accountNumber","label","currency","mode","isDefault","provisioningKey","provisioningFingerprint","updatedAt")
     VALUES ($1::uuid,$2,$3,'USD','PREPAID',true,$4,$5,now()) RETURNING "id"`,
    tenantId,
    testAccountNumber(),
    uniq("label").slice(0, 64),
    testProvisioningKey(uniq("pk")),
    testFingerprint(uniq("fp")),
  );
  return r[0].id;
}
async function dbClockPlus(seconds: number): Promise<Date> {
  const r = await fix.$queryRawUnsafe<Array<{ t: Date }>>(`SELECT clock_timestamp() + make_interval(secs => $1::float8) AS t`, seconds);
  return r[0].t;
}
const PUBLISH = `UPDATE "TariffVersion" SET "status" = 'PUBLISHED', "approverUserId" = $2::uuid WHERE "id" = $1::uuid`;

type VersionState = "published" | "draft" | "future" | "retired";
/**
 * One tenant with an ACTIVE default USD account, assigned (from `startsAt`) a SYNTHETIC tariff whose
 * only version is in `state`. Maker-checker: the author creates and edits, a different user approves.
 */
async function seededTenant(tag: string, state: VersionState, startsAt: Date): Promise<{ tenantId: string; email: string }> {
  const t = await tenantWithAdmin(tag);
  const ba = await defaultAccount(t.tenantId);
  const author = await platformUser();
  const approver = await platformUser();
  const policy = await fix.ratingPolicy.create({
    data: {
      versionNo: 5_000_000 + Math.floor(Math.random() * 1_000_000) + ++seq,
      authorUserId: author,
      lastEditorUserId: author,
      minimumBilledSeconds: SYN_MIN_BILLED,
      initialIncrementSeconds: SYN_INITIAL_INCREMENT,
      subsequentIncrementSeconds: SYN_SUBSEQUENT_INCREMENT,
      subSecondMode: "SYNTHETIC_MODE",
      residualMicrosMode: "SYNTHETIC_MODE",
      chargeUnanswered: false,
      chargeFailedAfterAnswer: false,
      ratingTimeBasis: "INVITED_AT",
    },
  });
  await fix.ratingPolicy.update({ where: { id: policy.id }, data: { status: "PUBLISHED", approverUserId: approver } });
  const tariff = await fix.tariff.create({ data: { name: uniq("SyntheticPlan"), currency: "USD", authorUserId: author } });
  // A DRAFT keeps the same (soon past) start, so only its status keeps it from pricing a call;
  // future and retired versions start a day ahead (only a not-yet-effective version can be retired).
  const effectiveFrom = state === "published" || state === "draft" ? startsAt : await dbClockPlus(86_400);
  const version = await fix.tariffVersion.create({
    data: { tariffId: tariff.id, currency: "USD", versionNo: 1, effectiveFrom, authorUserId: author, lastEditorUserId: author, ratingPolicyId: policy.id },
  });
  await fix.tariffRate.create({
    data: {
      versionId: version.id,
      currency: "USD",
      direction: "OUTBOUND",
      matchPrefix: "1415",
      ratePerMinuteMicros: SYN_RATE_PER_MINUTE_MICROS,
      connectFeeMicros: SYN_CONNECT_FEE_MICROS,
      editorUserId: author,
    },
  });
  // A shorter prefix with a different SYNTHETIC rate proves longest-prefix wins.
  await fix.tariffRate.create({
    data: { versionId: version.id, currency: "USD", direction: "OUTBOUND", matchPrefix: "1", ratePerMinuteMicros: 1n, connectFeeMicros: 0n, editorUserId: author },
  });
  if (state !== "draft") await fix.$executeRawUnsafe(PUBLISH, version.id, approver);
  if (state === "retired") await fix.$executeRawUnsafe(`UPDATE "TariffVersion" SET "status" = 'RETIRED' WHERE "id" = $1::uuid`, version.id);
  await fix.tariffAssignment.create({
    data: { tenantId: t.tenantId, billingAccountId: ba, tariffId: tariff.id, effectiveFrom: startsAt, createdByUserId: author },
  });
  return t;
}

// ---------------------------------------------------------------- app per mode
let app: NestExpressApplication | null = null;
let http: ReturnType<NestExpressApplication["getHttpServer"]>;
async function startApp(env: { mode?: string; window?: string }): Promise<void> {
  if (env.mode === undefined) delete process.env.RATING_ADMISSION_MODE;
  else process.env.RATING_ADMISSION_MODE = env.mode;
  if (env.window === undefined) delete process.env.RATING_ADMISSION_ESTIMATE_WINDOW_SECONDS;
  else process.env.RATING_ADMISSION_ESTIMATE_WINDOW_SECONDS = env.window;
  app = await createApp();
  await app.init();
  http = app.getHttpServer();
}
async function stopApp(): Promise<void> {
  if (app) await app.close();
  app = null;
  delete process.env.RATING_ADMISSION_MODE;
  delete process.env.RATING_ADMISSION_ESTIMATE_WINDOW_SECONDS;
}
async function login(email: string): Promise<string> {
  const res = await request(http).post("/v1/auth/login").set(TRANSPORT).send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.accessToken as string;
}
async function hold(tenantId: string, callKey: string) {
  return fix.spendReservation.findFirst({ where: { tenantId, idempotencyKey: callKey } });
}
async function ratingCounters(tenantId: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const k of await scanKeys(redis, `fraud:rating:${tenantId}:*`)) {
    for (const [f, v] of Object.entries(await redis.hgetall(k))) out[f] = (out[f] ?? 0) + Number(v);
  }
  return out;
}
function sqlstate(e: unknown): string {
  const err = e as { code?: string; meta?: { code?: string }; message?: string };
  if (err?.meta?.code) return err.meta.code;
  const m = /\b(42501|RA00\d)\b/.exec(err?.message ?? "");
  return m ? m[1] : `NO_CODE(${err?.code ?? "?"}: ${(err?.message ?? "").slice(0, 200)})`;
}
async function code(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return "OK";
  } catch (e) {
    return sqlstate(e);
  }
}

// ---------------------------------------------------------------- shared fixtures
let plain: { tenantId: string; email: string }; // no billing account at all
let accountOnly: { tenantId: string; email: string }; // default account, no assignment
let seeded: { tenantId: string; email: string }; // published version in effect
let draftOnly: { tenantId: string; email: string };
let futureOnly: { tenantId: string; email: string };
let retiredOnly: { tenantId: string; email: string };

beforeAll(async () => {
  plain = await tenantWithAdmin("rae-plain");
  accountOnly = await tenantWithAdmin("rae-acct");
  await defaultAccount(accountOnly.tenantId);
  // Publish and assignment start must not be in the past: start a few seconds ahead, then wait.
  const startsAt = await dbClockPlus(4);
  seeded = await seededTenant("rae-seeded", "published", startsAt);
  draftOnly = await seededTenant("rae-draft", "draft", startsAt);
  futureOnly = await seededTenant("rae-future", "future", startsAt);
  retiredOnly = await seededTenant("rae-retired", "retired", startsAt);
  for (let i = 0; i < 100 && (await dbClockPlus(0)) <= startsAt; i++) await sleep(200);
  expect(await dbClockPlus(0)).toBeInstanceOf(Date);
}, 60_000);

beforeEach(async () => {
  await resetRunRateLimits(redis);
  await clearFraudKeysFor(redis, runTenants);
});

afterAll(async () => {
  await stopApp();
  await clearFraudKeysFor(redis, runTenants);
  // Verified cleanup: TRUNCATE only when every row of the five tariff tables belongs to this run.
  const r = await fix.$queryRawUnsafe<Array<{ n: bigint }>>(
    `SELECT ((SELECT count(*) FROM "RatingPolicy" WHERE NOT ("authorUserId" = ANY ($1::uuid[])))
           + (SELECT count(*) FROM "Tariff" WHERE NOT ("authorUserId" = ANY ($1::uuid[])))
           + (SELECT count(*) FROM "TariffVersion" WHERE NOT ("authorUserId" = ANY ($1::uuid[])))
           + (SELECT count(*) FROM "TariffRate" WHERE NOT ("editorUserId" = ANY ($1::uuid[])))
           + (SELECT count(*) FROM "TariffAssignment" WHERE NOT ("createdByUserId" = ANY ($1::uuid[])))) AS n`,
    runUsers,
  );
  if (Number(r[0].n) !== 0) throw new Error(`refusing tariff cleanup: ${r[0].n} row(s) not created by this run`);
  await fix.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL telvyn.tariff_e2e_cleanup = 'on'`);
    await tx.$executeRawUnsafe(`TRUNCATE "TariffAssignment", "TariffRate", "TariffVersion", "Tariff", "RatingPolicy"`);
  });
  await Promise.all([runtime.$disconnect(), authn.$disconnect(), finance.$disconnect()]);
  await redis.quit();
});

// ---------------------------------------------------------------- privileges
describe("privileges: the resolver is the only tariff read path, and only for telvyn_app", () => {
  const CALL = `SELECT * FROM billing.rating_admission_resolve(uuidv7(), '14155550123', 'OUTBOUND')`;
  it("telvyn_app may execute it; it resolves nothing for an unknown tenant", async () => {
    const rows = await runtime.$queryRawUnsafe<Array<{ default_account_count: number; billing_account_id: string | null }>>(CALL);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ default_account_count: 0, billing_account_id: null });
  });
  it("validates its input (RA002)", async () => {
    expect(await code(() => runtime.$queryRawUnsafe(`SELECT * FROM billing.rating_admission_resolve(uuidv7(), '+1 415', 'OUTBOUND')`))).toBe("RA002");
  });
  it.each([
    ["telvyn_authn", () => authn],
    ["telvyn_finance", () => finance],
  ] as const)("%s cannot execute it (42501)", async (_who, client) => {
    expect(await code(() => client().$queryRawUnsafe(CALL))).toBe("42501");
  });
  it.each([
    ["telvyn_app", () => runtime],
    ["telvyn_authn", () => authn],
    ["telvyn_finance", () => finance],
  ] as const)("%s still cannot read any tariff table (42501)", async (_who, client) => {
    for (const t of ["RatingPolicy", "Tariff", "TariffVersion", "TariffRate", "TariffAssignment"]) {
      expect(await code(() => client().$queryRawUnsafe(`SELECT count(*) FROM "${t}"`)), t).toBe("42501");
    }
  });
  it("the resolver finds the seeded chain (longest prefix) for telvyn_app", async () => {
    const rows = await runtime.$queryRawUnsafe<Array<Record<string, unknown>>>(
      `SELECT * FROM billing.rating_admission_resolve($1::uuid, '14155550123', 'OUTBOUND')`,
      seeded.tenantId,
    );
    expect(rows[0]).toMatchObject({ default_account_count: 1, tariff_currency: "USD", tariff_usable: true, matched_prefix: "1415", rating_policy_status: "PUBLISHED" });
    expect(BigInt(rows[0].rate_per_minute_micros as bigint)).toBe(SYN_RATE_PER_MINUTE_MICROS);
  });
});

// ---------------------------------------------------------------- off (default)
describe("off (default): today's behaviour, unchanged", () => {
  beforeAll(() => startApp({}));
  afterAll(stopApp);

  it("holds the caller's estimate with the v1 fingerprint, even for a tenant with a tariff, and records nothing", async () => {
    const token = await login(seeded.email);
    const r = await request(http).post(AUTHORIZE).set(auth(token)).send({ callKey: "off-1", destination: DEST, estimatedCostMicros: 2500 }).expect(200);
    expect(r.body).toEqual({
      decision: "ALLOW",
      reasons: [],
      destinationE164: DEST,
      destinationCountry: "US",
      callKey: "off-1",
      reservationId: expect.any(String),
    });
    const h = await hold(seeded.tenantId, "off-1");
    expect(Number(h?.amountMicros)).toBe(2500);
    expect(h?.currency).toBeNull();
    expect(h?.requestFingerprint).toBe(authorizeFingerprint(DEST, 2500));
    expect(await ratingCounters(seeded.tenantId)).toEqual({});
  });

  it("still ALLOWs a tenant with no tariff and holds a missing estimate as 0 (the gap slice 4 closes under enforce)", async () => {
    const token = await login(plain.email);
    const r = await request(http).post(AUTHORIZE).set(auth(token)).send({ callKey: "off-2", destination: DEST }).expect(200);
    expect(r.body.decision).toBe("ALLOW");
    expect(Number((await hold(plain.tenantId, "off-2"))?.amountMicros)).toBe(0);
    expect(await ratingCounters(plain.tenantId)).toEqual({});
  });
});

// ---------------------------------------------------------------- shadow
describe("shadow (window NOT set): records the would-be outcome, changes nothing", () => {
  beforeAll(() => startApp({ mode: "shadow" }));
  afterAll(stopApp);

  it("no tariff: ALLOW exactly as off, caller hold + v1 fingerprint; would-be no_tariff_assigned recorded", async () => {
    const token = await login(plain.email);
    const r = await request(http).post(AUTHORIZE).set(auth(token)).send({ callKey: "sh-1", destination: DEST, estimatedCostMicros: 777 }).expect(200);
    expect(r.body).toMatchObject({ decision: "ALLOW", reasons: [], callKey: "sh-1" });
    const h = await hold(plain.tenantId, "sh-1");
    expect(Number(h?.amountMicros)).toBe(777);
    expect(h?.currency).toBeNull();
    expect(h?.requestFingerprint).toBe(authorizeFingerprint(DEST, 777));
    expect(await ratingCounters(plain.tenantId)).toEqual({ "shadow:no_tariff_assigned:no_billing_account": 1 });
    expect(await fix.fraudEvent.count({ where: { tenantId: plain.tenantId, source: "rating" } })).toBe(0);
  });

  it("seeded tariff but no window configured: window_undecided is recorded — never a default window", async () => {
    const token = await login(seeded.email);
    await request(http).post(AUTHORIZE).set(auth(token)).send({ callKey: "sh-2", destination: DEST, estimatedCostMicros: 5 }).expect(200);
    expect(Number((await hold(seeded.tenantId, "sh-2"))?.amountMicros)).toBe(5);
    expect(await ratingCounters(seeded.tenantId)).toEqual({ "shadow:estimate_unavailable:window_undecided": 1 });
  });
});

// ---------------------------------------------------------------- enforce
describe("enforce (SYNTHETIC window): server estimate held; no tariff denies", () => {
  beforeAll(() => startApp({ mode: "enforce", window: String(SYN_WINDOW_SECONDS) }));
  afterAll(stopApp);

  it.each([
    ["no billing account", () => plain, "no_tariff_assigned", "no_billing_account"],
    ["no tariff assignment", () => accountOnly, "no_tariff_assigned", "no_assignment"],
    ["only a DRAFT version", () => draftOnly, "no_tariff_assigned", "no_version_in_effect"],
    ["only a future version", () => futureOnly, "no_tariff_assigned", "no_version_in_effect"],
    ["only a RETIRED version", () => retiredOnly, "no_tariff_assigned", "no_version_in_effect"],
  ] as const)("%s → DENY %s (lowercase), no hold, alerted", async (_name, who, deny, detail) => {
    const t = who();
    const token = await login(t.email);
    const key = `enf-${detail}-${++seq}`;
    const r = await request(http).post(AUTHORIZE).set(auth(token)).send({ callKey: key, destination: DEST, estimatedCostMicros: 2500 }).expect(200);
    expect(r.body).toMatchObject({ decision: "DENY", callKey: null, reservationId: null, destinationE164: DEST });
    expect(r.body.reasons).toEqual([{ control: "rating", code: deny, message: expect.stringContaining(detail) }]);
    expect(await hold(t.tenantId, key)).toBeNull();
    expect(await fix.fraudEvent.count({ where: { tenantId: t.tenantId, source: "rating", code: deny } })).toBeGreaterThanOrEqual(1);
    expect((await ratingCounters(t.tenantId))[`enforce:${deny}:${detail}`]).toBe(1);
  });

  it("a destination without a rate → DENY no_rate_for_destination", async () => {
    // "1" covers every +1 number; +44 has no SYNTHETIC rate at all.
    const token = await login(seeded.email);
    const r = await request(http).post(AUTHORIZE).set(auth(token)).send({ callKey: "enf-norate", destination: DEST_NO_RATE }).expect(200);
    expect(r.body.reasons).toEqual([{ control: "rating", code: "no_rate_for_destination", message: expect.any(String) }]);
    expect(await hold(seeded.tenantId, "enf-norate")).toBeNull();
  });

  it("a fully seeded SYNTHETIC tariff → ALLOW holding exactly the server estimate (caller's ignored, v2 fingerprint)", async () => {
    const token = await login(seeded.email);
    const r = await request(http).post(AUTHORIZE).set(auth(token)).send({ callKey: "enf-ok", destination: DEST, estimatedCostMicros: 1 }).expect(200);
    expect(r.body).toEqual({
      decision: "ALLOW",
      reasons: [],
      destinationE164: DEST,
      destinationCountry: "US",
      callKey: "enf-ok",
      reservationId: expect.any(String),
    });
    const h = await hold(seeded.tenantId, "enf-ok");
    expect(Number(h?.amountMicros)).toBe(SYN_EXPECTED_HOLD_MICROS);
    expect(h?.currency).toBe("USD");
    expect(h?.requestFingerprint).toBe(serverEstimateFingerprint(DEST));
    expect(await ratingCounters(seeded.tenantId)).toEqual({ "enforce:ok": 1, "enforce:caller_estimate_divergent": 1 });

    // R4: a retry with a different (or no) caller estimate replays the same hold — not key reuse.
    const again = await request(http).post(AUTHORIZE).set(auth(token)).send({ callKey: "enf-ok", destination: DEST, estimatedCostMicros: 999_999 }).expect(200);
    expect(again.body.reservationId).toBe(r.body.reservationId);
    const none = await request(http).post(AUTHORIZE).set(auth(token)).send({ callKey: "enf-ok", destination: DEST }).expect(200);
    expect(none.body.reservationId).toBe(r.body.reservationId);
    expect(await fix.spendReservation.count({ where: { tenantId: seeded.tenantId, idempotencyKey: "enf-ok" } })).toBe(1);
  });

  it("a hold placed under off (v1 fingerprint) is refused as key reuse after the switch — why §5A drains first", async () => {
    const token = await login(seeded.email);
    // "off-1" was created by the off app with a v1 fingerprint.
    const r = await request(http).post(AUTHORIZE).set(auth(token)).send({ callKey: "off-1", destination: DEST, estimatedCostMicros: 2500 });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("call_key_reused");
  });

  it("the fraud controls still run first: a tenant kill switch wins over the rating outcome", async () => {
    const token = await login(accountOnly.email);
    await request(http).post("/v1/fraud/kill-switch/activate").set(auth(token)).send({ reason: "slice 4 e2e" }).expect(200);
    try {
      const r = await request(http).post(AUTHORIZE).set(auth(token)).send({ callKey: "enf-ks", destination: DEST }).expect(200);
      expect(r.body.reasons[0].code).toBe("TENANT_KILL_SWITCH_ACTIVE");
    } finally {
      await request(http).post("/v1/fraud/kill-switch/deactivate").set(auth(token)).send({ reason: "slice 4 e2e" }).expect(200);
    }
  });
});
