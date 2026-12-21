import { afterEach, describe, expect, it, vi } from "vitest";
import { RATING_OUTCOME_RECORD_TIMEOUT_MS, RATING_RESOLVE_TIMEOUT_MS, RatingAdmissionService, ratingOutcomeKey } from "./rating-admission.service";
import type { PrismaService } from "@/infra/prisma.service";
import type { RedisService } from "@/infra/redis.service";
import type { RatingAdmissionMode } from "@/config/rating-admission-config";
import { CallAuthorizationService } from "@/fraud/authorization/call-authorization.service";
import type { FraudAuthorizationService } from "@/fraud/authorization/fraud-authorization.service";
import type { VelocityCounterService } from "@/fraud/counters/velocity-counter.service";
import type { SpendReservationService } from "@/fraud/reservations/spend-reservation.service";
import type { FraudAlertService } from "@/fraud/alerts/fraud-alert.service";
import type { TenantContext } from "@/authz/tenant-context";

/**
 * Step 14 slice 4 — the I/O shell of the admission estimate (AGENT-12 Low-1 / Low-2): a resolver
 * throw, a resolver timeout, a Redis failure and a malformed row never throw, never hang beyond
 * the engineering budget, and end as `estimate_unavailable / store_unavailable`. Through the
 * call-authorization service that is "unchanged" in shadow and a fail-closed DENY in enforce.
 * Every number is a SYNTHETIC test value.
 */
const TENANT = "00000000-0000-7000-8000-000000000001";
const DEST = "+14155550123";
const UNAVAILABLE = { ok: false, code: "estimate_unavailable", detail: "store_unavailable" };

function okRow(over: Record<string, unknown> = {}) {
  return {
    resolved_at: new Date("2026-12-22T10:00:00.000Z"),
    default_account_count: 1,
    billing_account_id: "ba-1",
    billing_account_currency: "USD",
    tariff_id: "tar-1",
    tariff_currency: "USD",
    tariff_usable: true,
    tariff_version_id: "ver-1",
    rating_policy_id: "pol-1",
    rating_policy_status: "PUBLISHED",
    minimum_billed_seconds: 0,
    initial_increment_seconds: 1,
    subsequent_increment_seconds: 1,
    matched_prefix: "1415",
    rate_per_minute_micros: 60_000n,
    connect_fee_micros: 0n,
    ...over,
  };
}

type Query = () => Promise<unknown>;
function makePrisma(query: Query) {
  const executeRawUnsafe = vi.fn().mockResolvedValue(0);
  const queryRaw = vi.fn().mockImplementation(query);
  const transaction = vi.fn().mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn({ $executeRawUnsafe: executeRawUnsafe, $queryRaw: queryRaw }));
  return { prisma: { $transaction: transaction } as unknown as PrismaService, transaction, executeRawUnsafe, queryRaw };
}
function makeRedis(exec: () => Promise<unknown> = () => Promise.resolve([])) {
  const chain = { hincrby: vi.fn(), expire: vi.fn(), exec: vi.fn().mockImplementation(exec) };
  chain.hincrby.mockReturnValue(chain);
  chain.expire.mockReturnValue(chain);
  const multi = vi.fn().mockReturnValue(chain);
  return { redis: { client: { multi } } as unknown as RedisService, multi, chain };
}
function svc(mode: RatingAdmissionMode, query: Query, exec?: () => Promise<unknown>) {
  const p = makePrisma(query);
  const r = makeRedis(exec);
  return { s: new RatingAdmissionService(p.prisma, r.redis, { mode, estimateWindowSeconds: 120 }), ...p, ...r };
}
const never = () => new Promise<never>(() => undefined);

afterEach(() => {
  vi.useRealTimers();
});

describe("RatingAdmissionService.estimate — bounded and fail-closed", () => {
  it("reads through one READ ONLY transaction with the statement timeout and a bounded pool wait", async () => {
    const { s, transaction, executeRawUnsafe } = svc("enforce", () => Promise.resolve([okRow()]));
    expect(await s.estimate(TENANT, DEST)).toEqual(expect.objectContaining({ ok: true, amountMicros: 120_000n, currency: "USD" }));
    expect(executeRawUnsafe).toHaveBeenCalledWith("SET TRANSACTION READ ONLY");
    expect(executeRawUnsafe).toHaveBeenCalledWith(`SET LOCAL statement_timeout = ${RATING_RESOLVE_TIMEOUT_MS}`);
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), { maxWait: RATING_RESOLVE_TIMEOUT_MS, timeout: RATING_RESOLVE_TIMEOUT_MS * 2 });
  });

  it("the budget is an engineering bound well inside the call path (not a commercial value)", () => {
    expect(Number.isInteger(RATING_RESOLVE_TIMEOUT_MS)).toBe(true);
    expect(RATING_RESOLVE_TIMEOUT_MS).toBeGreaterThan(0);
    expect(RATING_RESOLVE_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
    expect(RATING_OUTCOME_RECORD_TIMEOUT_MS).toBeLessThan(RATING_RESOLVE_TIMEOUT_MS);
  });

  it.each<RatingAdmissionMode>(["shadow", "enforce"])("%s: a resolver throw → store_unavailable (never throws)", async (mode) => {
    const { s } = svc(mode, () => Promise.reject(new Error("connection reset")));
    expect(await s.estimate(TENANT, DEST)).toEqual(UNAVAILABLE);
  });

  it.each<RatingAdmissionMode>(["shadow", "enforce"])("%s: a resolver that never answers → store_unavailable at the deadline", async (mode) => {
    vi.useFakeTimers();
    const { s } = svc(mode, never);
    const p = s.estimate(TENANT, DEST);
    await vi.advanceTimersByTimeAsync(RATING_RESOLVE_TIMEOUT_MS - 1);
    let settled = false;
    void p.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toEqual(UNAVAILABLE);
    expect(vi.getTimerCount()).toBe(0); // the deadline timer is cleared
  });

  it.each<[string, () => Promise<unknown>]>([
    ["no row", () => Promise.resolve([])],
    ["not an array", () => Promise.resolve(null)],
    ["a non-integer rate", () => Promise.resolve([okRow({ rate_per_minute_micros: "1.5" })])],
    ["a non-numeric connect fee", () => Promise.resolve([okRow({ connect_fee_micros: "abc" })])],
  ])("a malformed result (%s) → store_unavailable, never a throw", async (_l, q) => {
    for (const mode of ["shadow", "enforce"] as const) {
      const { s } = svc(mode, q);
      expect(await s.estimate(TENANT, DEST)).toEqual(UNAVAILABLE);
    }
  });

  it("an invalid destination never reaches the database", async () => {
    const { s, transaction } = svc("enforce", () => Promise.resolve([okRow()]));
    expect(await s.estimate(TENANT, "not-a-number")).toEqual({ ok: false, code: "estimate_unavailable", detail: "invalid_destination" });
    expect(transaction).not.toHaveBeenCalled();
  });
});

describe("RatingAdmissionService.recordOutcome — bounded and fail-open", () => {
  it("writes the bounded labels to the tenant-scoped daily key", async () => {
    const { s, multi, chain } = svc("shadow", never);
    await s.recordOutcome(TENANT, { ok: true, amountMicros: 5n, currency: "USD" } as never, 7);
    expect(chain.hincrby).toHaveBeenCalledWith(ratingOutcomeKey(TENANT), "shadow:ok", 1);
    expect(chain.hincrby).toHaveBeenCalledWith(ratingOutcomeKey(TENANT), "shadow:caller_estimate_divergent", 1);
    expect(multi).toHaveBeenCalledTimes(1);
  });

  it.each<RatingAdmissionMode>(["shadow", "enforce"])("%s: a Redis failure is swallowed", async (mode) => {
    const { s } = svc(mode, never, () => Promise.reject(new Error("redis down")));
    await expect(s.recordOutcome(TENANT, UNAVAILABLE as never, 1)).resolves.toBeUndefined();
  });

  it("a synchronous Redis client error is swallowed", async () => {
    const { s, multi } = svc("shadow", never);
    multi.mockImplementation(() => {
      throw new Error("not connected");
    });
    await expect(s.recordOutcome(TENANT, UNAVAILABLE as never, undefined)).resolves.toBeUndefined();
  });

  it("a Redis write that never answers is abandoned at the record deadline", async () => {
    vi.useFakeTimers();
    const { s } = svc("shadow", never, never);
    const p = s.recordOutcome(TENANT, UNAVAILABLE as never, 1);
    await vi.advanceTimersByTimeAsync(RATING_OUTCOME_RECORD_TIMEOUT_MS);
    await expect(p).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});

// Through the real call-authorization flow: the I/O failures above are "unchanged" in shadow and a
// fail-closed DENY in enforce (the fraud plane itself is mocked to ALLOW).
describe("through authorizeCall — shadow unchanged, enforce fail-closed", () => {
  const ctx = { tenantId: TENANT, userId: "u1" } as TenantContext;
  const input = { callKey: "call-1", destinationRaw: DEST, estimatedCostMicros: 1000 };
  function flow(rating: RatingAdmissionService) {
    const decide = vi.fn().mockResolvedValue({
      decision: { decision: "ALLOW", reasons: [], destinationE164: DEST, destinationCountry: "US" },
      velocityLimits: [],
      spendLimits: [],
      spendCurrency: null,
    });
    const reservation = {
      id: "resv-1", idempotencyKey: "call-1", amountMicros: 1000, settledMicros: null, currency: null, requestFingerprint: "fp",
      admittedAt: null, status: "ACTIVE", correlationId: "call-1", expiresAt: new Date(), createdAt: new Date(),
    };
    const reserve = vi.fn().mockResolvedValue({ reservation, created: true });
    const reservations = { find: vi.fn().mockResolvedValue(null), reserve, readReserved: vi.fn().mockResolvedValue({}), admit: vi.fn().mockResolvedValue(true), release: vi.fn(), settle: vi.fn() };
    const counters = { acquireConcurrent: vi.fn().mockResolvedValue(1), recordCall: vi.fn().mockResolvedValue(undefined), releaseConcurrent: vi.fn() };
    const alerts = { alertOnDecision: vi.fn().mockResolvedValue(undefined) };
    const s = new CallAuthorizationService(
      { decide } as unknown as FraudAuthorizationService,
      counters as unknown as VelocityCounterService,
      reservations as unknown as SpendReservationService,
      alerts as unknown as FraudAlertService,
      rating,
    );
    return { s, reserve, decide };
  }
  const failures: Array<[string, Query, (() => Promise<unknown>) | undefined]> = [
    ["resolver throw", () => Promise.reject(new Error("boom")), undefined],
    ["malformed row", () => Promise.resolve([okRow({ rate_per_minute_micros: "x" })]), undefined],
    ["resolver throw + Redis failure", () => Promise.reject(new Error("boom")), () => Promise.reject(new Error("redis down"))],
  ];

  it.each(failures)("shadow + %s → ALLOW holding the caller's estimate, as off", async (_l, q, exec) => {
    const { s, reserve, decide } = flow(svc("shadow", q, exec).s);
    const r = await s.authorizeCall(ctx, input);
    expect(r.decision).toBe("ALLOW");
    expect(decide).toHaveBeenCalledWith(ctx, { destinationRaw: DEST, estimatedCostMicros: 1000 });
    expect(reserve).toHaveBeenCalledWith(ctx, expect.objectContaining({ amountMicros: 1000, currency: null }));
  });

  it.each(failures)("enforce + %s → DENY estimate_unavailable, nothing reserved", async (_l, q, exec) => {
    const { s, reserve } = flow(svc("enforce", q, exec).s);
    const r = await s.authorizeCall(ctx, input);
    expect(r.decision).toBe("DENY");
    expect(r.reasons).toEqual([expect.objectContaining({ control: "rating", code: "estimate_unavailable" })]);
    expect(reserve).not.toHaveBeenCalled();
  });

  it("shadow + resolver timeout → ALLOW as off; enforce + resolver timeout → DENY", async () => {
    vi.useFakeTimers();
    const sh = flow(svc("shadow", never).s);
    const pSh = sh.s.authorizeCall(ctx, input);
    await vi.advanceTimersByTimeAsync(RATING_RESOLVE_TIMEOUT_MS + RATING_OUTCOME_RECORD_TIMEOUT_MS);
    expect((await pSh).decision).toBe("ALLOW");
    expect(sh.reserve).toHaveBeenCalledWith(ctx, expect.objectContaining({ amountMicros: 1000 }));

    const en = flow(svc("enforce", never).s);
    const pEn = en.s.authorizeCall(ctx, input);
    await vi.advanceTimersByTimeAsync(RATING_RESOLVE_TIMEOUT_MS + RATING_OUTCOME_RECORD_TIMEOUT_MS);
    const r = await pEn;
    expect(r.decision).toBe("DENY");
    expect(r.reasons[0]).toEqual(expect.objectContaining({ control: "rating", code: "estimate_unavailable" }));
    expect(en.reserve).not.toHaveBeenCalled();
  });
});
