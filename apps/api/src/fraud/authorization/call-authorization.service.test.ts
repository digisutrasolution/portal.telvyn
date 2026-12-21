import { createHash } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { ConflictException } from "@nestjs/common";
import { CALL_RESERVATION_TTL_SECONDS, CallAuthorizationService, authorizeFingerprint, serverEstimateFingerprint } from "./call-authorization.service";
import type { FraudAuthorizationService, DecisionResult } from "./fraud-authorization.service";
import type { VelocityCounterService } from "../counters/velocity-counter.service";
import type { SpendReservationService, SpendReservationView } from "../reservations/spend-reservation.service";
import type { FraudAlertService } from "../alerts/fraud-alert.service";
import type { TenantContext } from "@/authz/tenant-context";
import type { FraudDecision } from "./fraud-decision";
import type { RatingAdmissionService } from "@/rating/rating-admission.service";
import type { RatingAdmissionMode } from "@/config/rating-admission-config";
import { MAX_ESTIMATE_WINDOW_SECONDS } from "@/config/rating-admission-config";
import type { EstimateResult } from "@/rating/admission-estimate";

const ctx = { tenantId: "t1", userId: "u1" } as TenantContext;
const DEST = "+14155550123";
const input = { callKey: "call-1", destinationRaw: DEST, estimatedCostMicros: 1000 };
const FP = authorizeFingerprint(DEST, 1000);

function allowDecision(): FraudDecision {
  return { decision: "ALLOW", reasons: [], destinationE164: DEST, destinationCountry: "US" };
}
function denyDecision(control: string, code: string): FraudDecision {
  return { decision: "DENY", reasons: [{ control, code, message: `${code} msg` }], destinationE164: DEST, destinationCountry: "US" };
}
function decision(over: Partial<DecisionResult> = {}): DecisionResult {
  return { decision: allowDecision(), velocityLimits: [], spendLimits: [], spendCurrency: null, ...over };
}
function reservationView(over: Partial<SpendReservationView> = {}): SpendReservationView {
  return {
    id: "resv-1",
    idempotencyKey: "call-1",
    amountMicros: 1000,
    settledMicros: null,
    currency: null,
    requestFingerprint: FP,
    admittedAt: new Date(),
    status: "ACTIVE",
    correlationId: "call-1",
    expiresAt: new Date(),
    createdAt: new Date(),
    ...over,
  };
}

interface Mocks {
  decide?: ReturnType<typeof vi.fn>;
  find?: ReturnType<typeof vi.fn>;
  reserve?: ReturnType<typeof vi.fn>;
  readReserved?: ReturnType<typeof vi.fn>;
  release?: ReturnType<typeof vi.fn>;
  settle?: ReturnType<typeof vi.fn>;
  admit?: ReturnType<typeof vi.fn>;
  acquireConcurrent?: ReturnType<typeof vi.fn>;
  recordCall?: ReturnType<typeof vi.fn>;
  releaseConcurrent?: ReturnType<typeof vi.fn>;
  alertOnDecision?: ReturnType<typeof vi.fn>;
  mode?: RatingAdmissionMode;
  estimate?: ReturnType<typeof vi.fn>;
  recordOutcome?: ReturnType<typeof vi.fn>;
}
function make(m: Mocks = {}) {
  const decide = m.decide ?? vi.fn().mockResolvedValue(decision());
  const find = m.find ?? vi.fn().mockResolvedValue(null);
  const reserve = m.reserve ?? vi.fn().mockResolvedValue({ reservation: reservationView({ admittedAt: null }), created: true });
  const readReserved = m.readReserved ?? vi.fn().mockResolvedValue({});
  const release = m.release ?? vi.fn().mockResolvedValue({ outcome: "RELEASED", returnsSlot: false });
  const settle = m.settle ?? vi.fn().mockResolvedValue({ outcome: "SETTLED", returnsSlot: true });
  const admit = m.admit ?? vi.fn().mockResolvedValue(true);
  const acquireConcurrent = m.acquireConcurrent ?? vi.fn().mockResolvedValue(1);
  const recordCall = m.recordCall ?? vi.fn().mockResolvedValue(undefined);
  const releaseConcurrent = m.releaseConcurrent ?? vi.fn().mockResolvedValue(undefined);
  const alertOnDecision = m.alertOnDecision ?? vi.fn().mockResolvedValue(undefined);

  const authorization = { decide } as unknown as FraudAuthorizationService;
  const counters = { acquireConcurrent, recordCall, releaseConcurrent } as unknown as VelocityCounterService;
  const reservations = { find, reserve, readReserved, release, settle, admit } as unknown as SpendReservationService;
  const alerts = { alertOnDecision } as unknown as FraudAlertService;
  const estimate = m.estimate ?? vi.fn().mockResolvedValue({ ok: false, code: "no_tariff_assigned", detail: "no_assignment" });
  const recordOutcome = m.recordOutcome ?? vi.fn().mockResolvedValue(undefined);
  const rating = { mode: m.mode ?? "off", estimate, recordOutcome } as unknown as RatingAdmissionService;
  const svc = new CallAuthorizationService(authorization, counters, reservations, alerts, rating);
  return { svc, decide, find, reserve, readReserved, release, settle, admit, acquireConcurrent, recordCall, releaseConcurrent, alertOnDecision, estimate, recordOutcome };
}

describe("authorizeFingerprint", () => {
  it("is stable across equivalent spellings of one destination", () => {
    expect(authorizeFingerprint("+1 (415) 555-0123", 1000)).toBe(FP);
  });
  it("changes with the destination or the estimate", () => {
    expect(authorizeFingerprint("+442071838750", 1000)).not.toBe(FP);
    expect(authorizeFingerprint(DEST, 1001)).not.toBe(FP);
  });
  it("treats a missing estimate as the 0 that is held", () => {
    expect(authorizeFingerprint(DEST, undefined)).toBe(authorizeFingerprint(DEST, 0));
  });
  it("is 64 lowercase hex characters (matches the column CHECK)", () => {
    expect(FP).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("authorizeCall — replay (F-BC-07, F-BC-05)", () => {
  it("replays an admitted ACTIVE hold with the same fingerprint without taking side effects", async () => {
    const { svc, decide, reserve, acquireConcurrent, recordCall } = make({ find: vi.fn().mockResolvedValue(reservationView({ id: "resv-9" })) });
    const r = await svc.authorizeCall(ctx, input);
    expect(r).toMatchObject({ decision: "ALLOW", callKey: "call-1", reservationId: "resv-9", destinationE164: DEST });
    expect(decide).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    expect(acquireConcurrent).not.toHaveBeenCalled();
    expect(recordCall).not.toHaveBeenCalled();
  });

  it("rejects a reused key with a different payload (409 CALL_KEY_REUSED) and alerts", async () => {
    const { svc, acquireConcurrent, alertOnDecision } = make({ find: vi.fn().mockResolvedValue(reservationView()) });
    await expect(svc.authorizeCall(ctx, { ...input, destinationRaw: "+442071838750" })).rejects.toThrow(ConflictException);
    await expect(svc.authorizeCall(ctx, { ...input, estimatedCostMicros: 5 })).rejects.toThrow(ConflictException);
    expect(acquireConcurrent).not.toHaveBeenCalled();
    expect(alertOnDecision).toHaveBeenCalledTimes(2);
    expect(alertOnDecision.mock.calls[0][0].reasons[0].code).toBe("CALL_KEY_REUSED");
  });

  it("fails closed for a legacy hold without a fingerprint", async () => {
    const { svc } = make({ find: vi.fn().mockResolvedValue(reservationView({ requestFingerprint: null })) });
    await expect(svc.authorizeCall(ctx, input)).rejects.toThrow(ConflictException);
  });

  it("denies (never ALLOWs) a replay of a hold whose original authorization is still in flight", async () => {
    const { svc, acquireConcurrent } = make({ find: vi.fn().mockResolvedValue(reservationView({ admittedAt: null })) });
    const r = await svc.authorizeCall(ctx, input);
    expect(r.decision).toBe("DENY");
    expect(r.reasons[0].code).toBe("AUTHORIZATION_IN_PROGRESS");
    expect(acquireConcurrent).not.toHaveBeenCalled();
  });

  it("denies a reused key whose call already finalized (DUPLICATE_CALL_KEY)", async () => {
    const { svc, decide } = make({ find: vi.fn().mockResolvedValue(reservationView({ status: "SETTLED" })) });
    const r = await svc.authorizeCall(ctx, input);
    expect(r.decision).toBe("DENY");
    expect(r.reasons[0].code).toBe("DUPLICATE_CALL_KEY");
    expect(r.callKey).toBeNull();
    expect(decide).not.toHaveBeenCalled();
  });

  it("a concurrent retry that loses the create race takes NO slot and replays", async () => {
    const { svc, acquireConcurrent, releaseConcurrent, recordCall, admit } = make({
      reserve: vi.fn().mockResolvedValue({ reservation: reservationView({ id: "winner" }), created: false }),
    });
    const r = await svc.authorizeCall(ctx, input);
    expect(r).toMatchObject({ decision: "ALLOW", reservationId: "winner" });
    expect(acquireConcurrent).not.toHaveBeenCalled();
    expect(releaseConcurrent).not.toHaveBeenCalled();
    expect(recordCall).not.toHaveBeenCalled();
    expect(admit).not.toHaveBeenCalled();
  });
});

describe("authorizeCall — decide (pre-state)", () => {
  it("denies and alerts on a pre-state DENY, taking NO side effects", async () => {
    const { svc, reserve, acquireConcurrent, alertOnDecision } = make({
      decide: vi.fn().mockResolvedValue(decision({ decision: denyDecision("kill-switch", "TENANT_KILL_SWITCH_ACTIVE") })),
    });
    const r = await svc.authorizeCall(ctx, input);
    expect(r.decision).toBe("DENY");
    expect(r.reasons[0].code).toBe("TENANT_KILL_SWITCH_ACTIVE");
    expect(reserve).not.toHaveBeenCalled();
    expect(acquireConcurrent).not.toHaveBeenCalled();
    expect(alertOnDecision).toHaveBeenCalledOnce();
  });
});

describe("authorizeCall — pre-state DENY racing a concurrent retry", () => {
  it("answers from the hold a concurrent retry created after our lookup, without alerting", async () => {
    const find = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(reservationView({ admittedAt: null }));
    const { svc, reserve, alertOnDecision } = make({
      find,
      decide: vi.fn().mockResolvedValue(decision({ decision: denyDecision("velocity", "CONCURRENT_CALLS_EXCEEDED") })),
    });
    const r = await svc.authorizeCall(ctx, input);
    expect(r.reasons[0].code).toBe("AUTHORIZATION_IN_PROGRESS");
    expect(reserve).not.toHaveBeenCalled();
    expect(alertOnDecision).not.toHaveBeenCalled();
  });
});

describe("authorizeCall — ALLOW commit", () => {
  it("reserves in the limits' currency with the fingerprint, THEN acquires the slot, records, and admits", async () => {
    const { svc, reserve, acquireConcurrent, recordCall, admit, release, releaseConcurrent, alertOnDecision } = make({
      decide: vi.fn().mockResolvedValue(decision({ spendCurrency: "EUR" })),
    });
    const r = await svc.authorizeCall(ctx, input);
    expect(r).toMatchObject({ decision: "ALLOW", callKey: "call-1", reservationId: "resv-1" });
    expect(reserve.mock.invocationCallOrder[0]).toBeLessThan(acquireConcurrent.mock.invocationCallOrder[0]);
    expect(reserve).toHaveBeenCalledWith(ctx, expect.objectContaining({ idempotencyKey: "call-1", amountMicros: 1000, currency: "EUR", requestFingerprint: FP }));
    expect(recordCall).toHaveBeenCalledOnce();
    expect(admit).toHaveBeenCalledWith(ctx, "resv-1");
    expect(release).not.toHaveBeenCalled();
    expect(releaseConcurrent).not.toHaveBeenCalled();
    expect(alertOnDecision).not.toHaveBeenCalled();
  });

  it("passes a null currency when no spend limit determined one (never a silent USD)", async () => {
    const { svc, reserve } = make();
    await svc.authorizeCall(ctx, input);
    expect(reserve).toHaveBeenCalledWith(ctx, expect.objectContaining({ currency: null }));
  });

  it("denies when the hold was finalized under the in-flight authorization (admit fails), returning its OWN slot once", async () => {
    const { svc, releaseConcurrent, release } = make({ admit: vi.fn().mockResolvedValue(false) });
    const r = await svc.authorizeCall(ctx, input);
    expect(r.decision).toBe("DENY");
    expect(r.reasons[0].code).toBe("DUPLICATE_CALL_KEY");
    expect(releaseConcurrent).toHaveBeenCalledOnce(); // the un-admitted hold never owned the slot; we do
    expect(release).not.toHaveBeenCalled(); // the finalizer already returned the spend
  });

  it("enforces the concurrent cap on the POST-acquire count, compensating + alerting on breach", async () => {
    const { svc, release, releaseConcurrent, recordCall, alertOnDecision } = make({
      decide: vi.fn().mockResolvedValue(decision({ velocityLimits: [{ metric: "CONCURRENT_CALLS", limit: 3 }] })),
      acquireConcurrent: vi.fn().mockResolvedValue(4),
    });
    const r = await svc.authorizeCall(ctx, input);
    expect(r.decision).toBe("DENY");
    expect(r.reasons[0].code).toBe("CONCURRENT_CALLS_EXCEEDED");
    expect(release).toHaveBeenCalledOnce();
    expect(releaseConcurrent).toHaveBeenCalledOnce(); // our own (pre-admission) slot
    expect(recordCall).not.toHaveBeenCalled();
    expect(alertOnDecision).toHaveBeenCalledOnce();
  });

  it("on a cap breach whose hold a concurrent abandon already released, still returns exactly its own slot", async () => {
    const { svc, releaseConcurrent } = make({
      decide: vi.fn().mockResolvedValue(decision({ velocityLimits: [{ metric: "CONCURRENT_CALLS", limit: 1 }] })),
      acquireConcurrent: vi.fn().mockResolvedValue(2),
      release: vi.fn().mockResolvedValue({ outcome: "ALREADY_RELEASED", returnsSlot: false }),
    });
    expect((await svc.authorizeCall(ctx, input)).decision).toBe("DENY");
    expect(releaseConcurrent).toHaveBeenCalledOnce();
  });

  it("enforces a period spend cap against the same-currency reserved total, compensating", async () => {
    const readReserved = vi.fn().mockResolvedValue({ DAILY: 5000 });
    const countedAt = new Date("2026-12-15T23:59:59.000Z");
    const { svc, release, releaseConcurrent, recordCall } = make({
      decide: vi.fn().mockResolvedValue(decision({ spendLimits: [{ period: "DAILY", amountMicros: 1000, currency: "EUR" }], spendCurrency: "EUR" })),
      readReserved,
      reserve: vi.fn().mockResolvedValue({ reservation: reservationView({ admittedAt: null, createdAt: countedAt }), created: true }),
    });
    const r = await svc.authorizeCall(ctx, input);
    expect(r.decision).toBe("DENY");
    expect(r.reasons[0].code).toBe("DAILY_SPEND_EXCEEDED");
    // F-S13-RR-01: the post-commit check reads the windows the hold was counted in.
    expect(readReserved).toHaveBeenCalledWith("t1", "EUR", countedAt);
    expect(release).toHaveBeenCalledOnce();
    expect(releaseConcurrent).toHaveBeenCalledOnce();
    expect(recordCall).not.toHaveBeenCalled();
  });

  it("fails closed when the slot cannot be acquired (Redis down), returning the hold's spend and taking no slot", async () => {
    const { svc, release, releaseConcurrent } = make({ acquireConcurrent: vi.fn().mockRejectedValue(new Error("redis down")) });
    await expect(svc.authorizeCall(ctx, input)).rejects.toThrow("redis down");
    expect(release).toHaveBeenCalledOnce();
    expect(releaseConcurrent).not.toHaveBeenCalled();
  });

  it("fails closed without taking a slot when the hold cannot be placed", async () => {
    const { svc, acquireConcurrent, releaseConcurrent, release } = make({ reserve: vi.fn().mockRejectedValue(new Error("db down")) });
    await expect(svc.authorizeCall(ctx, input)).rejects.toThrow("db down");
    expect(acquireConcurrent).not.toHaveBeenCalled();
    expect(releaseConcurrent).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  it("fails closed and compensates the hold + slot when a later commit step throws", async () => {
    const { svc, release, releaseConcurrent } = make({ recordCall: vi.fn().mockRejectedValue(new Error("redis down")) });
    await expect(svc.authorizeCall(ctx, input)).rejects.toThrow("redis down");
    expect(release).toHaveBeenCalledOnce();
    expect(releaseConcurrent).toHaveBeenCalledOnce();
  });
});

describe("lifecycle — the slot is returned only for a transition of an ADMITTED hold (F-BC-05)", () => {
  it("completeCall settles and returns the slot when it transitioned an admitted hold", async () => {
    const { svc, settle, releaseConcurrent } = make();
    expect(await svc.completeCall(ctx, "call-1", 777)).toBe("SETTLED");
    expect(settle).toHaveBeenCalledWith(ctx, "call-1", 777);
    expect(releaseConcurrent).toHaveBeenCalledOnce();
  });

  it("completeCall of an un-admitted hold (authorization still in flight) returns no slot", async () => {
    const { svc, releaseConcurrent } = make({ settle: vi.fn().mockResolvedValue({ outcome: "SETTLED", returnsSlot: false }) });
    expect(await svc.completeCall(ctx, "call-1", 1)).toBe("SETTLED");
    expect(releaseConcurrent).not.toHaveBeenCalled();
  });

  it.each(["ALREADY_SETTLED", "ALREADY_RELEASED", "ALREADY_EXPIRED", "NO_HOLD"] as const)("completeCall returns no slot on %s", async (outcome) => {
    const { svc, releaseConcurrent } = make({ settle: vi.fn().mockResolvedValue({ outcome, returnsSlot: false }) });
    expect(await svc.completeCall(ctx, "call-1", 1)).toBe(outcome);
    expect(releaseConcurrent).not.toHaveBeenCalled();
  });

  it("abandonCall releases the hold and returns the slot when it transitioned an admitted hold", async () => {
    const { svc, release, releaseConcurrent } = make({ release: vi.fn().mockResolvedValue({ outcome: "RELEASED", returnsSlot: true }) });
    expect(await svc.abandonCall(ctx, "call-1")).toBe("RELEASED");
    expect(release).toHaveBeenCalledWith(ctx, "call-1");
    expect(releaseConcurrent).toHaveBeenCalledOnce();
  });

  it.each(["ALREADY_SETTLED", "ALREADY_RELEASED", "ALREADY_EXPIRED", "NO_HOLD"] as const)("abandonCall returns no slot on %s", async (outcome) => {
    const { svc, releaseConcurrent } = make({ release: vi.fn().mockResolvedValue({ outcome, returnsSlot: false }) });
    expect(await svc.abandonCall(ctx, "call-1")).toBe(outcome);
    expect(releaseConcurrent).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------
// Step 14 slice 4 — server-computed estimate behind RATING_ADMISSION_MODE (default off).
// Amounts below are SYNTHETIC test values only.
const SERVER_OK: EstimateResult = {
  ok: true,
  amountMicros: 4242n,
  currency: "EUR",
  billedSeconds: 60,
  tariffId: "tar-1",
  tariffVersionId: "ver-1",
  ratingPolicyId: "pol-1",
  matchedPrefix: "1415",
  resolvedAt: new Date(),
};

describe("rating admission — off (default) is today's behaviour", () => {
  it("never calls the estimator or the recorder, holds and fingerprints the caller's estimate (v1)", async () => {
    const { svc, estimate, recordOutcome, reserve, decide } = make({ decide: vi.fn().mockResolvedValue(decision({ spendCurrency: "EUR" })) });
    const r = await svc.authorizeCall(ctx, input);
    expect(r).toEqual({ decision: "ALLOW", reasons: [], destinationE164: DEST, destinationCountry: "US", callKey: "call-1", reservationId: "resv-1" });
    expect(estimate).not.toHaveBeenCalled();
    expect(recordOutcome).not.toHaveBeenCalled();
    expect(decide).toHaveBeenCalledWith(ctx, { destinationRaw: DEST, estimatedCostMicros: 1000 });
    expect(reserve).toHaveBeenCalledWith(ctx, expect.objectContaining({ amountMicros: 1000, currency: "EUR", requestFingerprint: FP }));
  });
  it("still holds a missing estimate as 0 with a null currency (unchanged; the reason slice 4 exists)", async () => {
    const { svc, reserve } = make();
    await svc.authorizeCall(ctx, { callKey: "call-1", destinationRaw: DEST });
    expect(reserve).toHaveBeenCalledWith(ctx, expect.objectContaining({ amountMicros: 0, currency: null, requestFingerprint: authorizeFingerprint(DEST, undefined) }));
  });
});

describe("rating admission — shadow records but changes nothing", () => {
  it("computes + records the would-be outcome; decision, hold, fingerprint and response equal off", async () => {
    const off = make({ decide: vi.fn().mockResolvedValue(decision({ spendCurrency: "EUR" })) });
    const sh = make({ mode: "shadow", decide: vi.fn().mockResolvedValue(decision({ spendCurrency: "EUR" })) });
    const rOff = await off.svc.authorizeCall(ctx, input);
    const rSh = await sh.svc.authorizeCall(ctx, input);
    expect(rSh).toEqual(rOff);
    expect(sh.reserve.mock.calls).toEqual(off.reserve.mock.calls);
    expect(sh.decide.mock.calls).toEqual(off.decide.mock.calls);
    expect(sh.alertOnDecision).not.toHaveBeenCalled();
    expect(sh.estimate).toHaveBeenCalledWith("t1", DEST);
    expect(sh.recordOutcome).toHaveBeenCalledWith("t1", expect.objectContaining({ ok: false, code: "no_tariff_assigned" }), 1000);
  });
  it("records an ok estimate (with the caller's estimate for divergence) and still holds the caller's amount", async () => {
    const { svc, reserve, recordOutcome } = make({ mode: "shadow", estimate: vi.fn().mockResolvedValue(SERVER_OK) });
    await svc.authorizeCall(ctx, input);
    expect(recordOutcome).toHaveBeenCalledWith("t1", SERVER_OK, 1000);
    expect(reserve).toHaveBeenCalledWith(ctx, expect.objectContaining({ amountMicros: 1000, currency: null, requestFingerprint: FP }));
  });
});

describe("rating admission — enforce", () => {
  it.each([
    ["no_tariff_assigned", "no_assignment"],
    ["no_tariff_assigned", "no_version_in_effect"],
    ["no_rate_for_destination", "no_rate"],
    ["policy_not_published", "policy_not_published"],
    ["currency_mismatch", "tariff_account_currency"],
    ["overflow", "overflow"],
    ["estimate_unavailable", "window_undecided"],
    ["estimate_unavailable", "store_unavailable"],
  ] as const)("DENYs %s (%s) with a lowercase rating code, alerts, and takes NO side effect", async (code, detail) => {
    const { svc, reserve, acquireConcurrent, alertOnDecision } = make({ mode: "enforce", estimate: vi.fn().mockResolvedValue({ ok: false, code, detail }) });
    const r = await svc.authorizeCall(ctx, input);
    expect(r).toMatchObject({ decision: "DENY", callKey: null, reservationId: null });
    expect(r.reasons).toEqual([{ control: "rating", code, message: expect.stringContaining(detail) }]);
    expect(r.reasons[0].code).toBe(r.reasons[0].code.toLowerCase());
    expect(reserve).not.toHaveBeenCalled();
    expect(acquireConcurrent).not.toHaveBeenCalled();
    expect(alertOnDecision).toHaveBeenCalledOnce();
  });

  it("runs the fraud controls first: a kill-switch DENY wins over a rating DENY", async () => {
    const { svc, alertOnDecision } = make({
      mode: "enforce",
      decide: vi.fn().mockResolvedValue(decision({ decision: denyDecision("kill-switch", "TENANT_KILL_SWITCH_ACTIVE") })),
    });
    const r = await svc.authorizeCall(ctx, input);
    expect(r.reasons[0].code).toBe("TENANT_KILL_SWITCH_ACTIVE");
    expect(alertOnDecision).toHaveBeenCalledOnce();
  });

  it("holds the SERVER estimate in the tariff currency, evaluates spend with it, ignores the caller's amount", async () => {
    const { svc, reserve, decide, recordOutcome } = make({ mode: "enforce", estimate: vi.fn().mockResolvedValue(SERVER_OK) });
    const r = await svc.authorizeCall(ctx, { ...input, estimatedCostMicros: 1 });
    expect(r.decision).toBe("ALLOW");
    expect(decide).toHaveBeenCalledWith(ctx, { destinationRaw: DEST, estimatedCostMicros: 4242 });
    expect(reserve).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({ amountMicros: 4242, currency: "EUR", requestFingerprint: serverEstimateFingerprint(DEST), ttlSeconds: CALL_RESERVATION_TTL_SECONDS }),
    );
    expect(recordOutcome).toHaveBeenCalledWith("t1", SERVER_OK, 1); // divergence recorded
  });

  it("never holds zero: an absent caller estimate still holds the server amount", async () => {
    const { svc, reserve } = make({ mode: "enforce", estimate: vi.fn().mockResolvedValue(SERVER_OK) });
    await svc.authorizeCall(ctx, { callKey: "call-1", destinationRaw: DEST });
    expect(reserve.mock.calls[0][1].amountMicros).toBe(4242);
  });

  it("DENYs currency_mismatch when the spend limits fix a different currency (no conversion)", async () => {
    const { svc, reserve } = make({
      mode: "enforce",
      estimate: vi.fn().mockResolvedValue(SERVER_OK),
      decide: vi.fn().mockResolvedValue(decision({ spendLimits: [{ period: "DAILY", amountMicros: 10_000, currency: "USD" }], spendCurrency: "USD" })),
    });
    const r = await svc.authorizeCall(ctx, input);
    expect(r.reasons[0]).toMatchObject({ control: "rating", code: "currency_mismatch" });
    expect(reserve).not.toHaveBeenCalled();
  });

  it("replays by the v2 fingerprint: the same key with a different caller estimate is NOT key reuse (R4)", async () => {
    const { svc, reserve, estimate } = make({
      mode: "enforce",
      find: vi.fn().mockResolvedValue(reservationView({ requestFingerprint: serverEstimateFingerprint(DEST) })),
    });
    const r = await svc.authorizeCall(ctx, { ...input, estimatedCostMicros: 999_999 });
    expect(r).toMatchObject({ decision: "ALLOW", reservationId: "resv-1" });
    expect(reserve).not.toHaveBeenCalled();
    expect(estimate).not.toHaveBeenCalled();
  });

  it("refuses a hold created under off (v1 fingerprint) as key reuse — why a mode switch needs the drain", async () => {
    const { svc } = make({ mode: "enforce", find: vi.fn().mockResolvedValue(reservationView({ requestFingerprint: FP })) });
    await expect(svc.authorizeCall(ctx, input)).rejects.toThrow(ConflictException);
  });
});

describe("rating admission — a throwing rating service can never change the outcome (AGENT-12 Low-2)", () => {
  const boom = () => vi.fn().mockRejectedValue(new Error("boom"));
  it("shadow: estimate() throws → identical to off (decision, hold, fingerprint, response)", async () => {
    const off = make({ decide: vi.fn().mockResolvedValue(decision({ spendCurrency: "EUR" })) });
    const sh = make({ mode: "shadow", estimate: boom(), decide: vi.fn().mockResolvedValue(decision({ spendCurrency: "EUR" })) });
    const rOff = await off.svc.authorizeCall(ctx, input);
    const rSh = await sh.svc.authorizeCall(ctx, input);
    expect(rSh).toEqual(rOff);
    expect(sh.reserve.mock.calls).toEqual(off.reserve.mock.calls);
    expect(sh.decide.mock.calls).toEqual(off.decide.mock.calls);
    expect(sh.recordOutcome).toHaveBeenCalledWith("t1", { ok: false, code: "estimate_unavailable", detail: "store_unavailable" }, 1000);
  });
  it("shadow: recordOutcome() throws → identical to off", async () => {
    const off = make();
    const sh = make({ mode: "shadow", recordOutcome: boom() });
    expect(await sh.svc.authorizeCall(ctx, input)).toEqual(await off.svc.authorizeCall(ctx, input));
    expect(sh.reserve.mock.calls).toEqual(off.reserve.mock.calls);
  });
  it("enforce: estimate() throws → fail-closed DENY estimate_unavailable, nothing reserved", async () => {
    const { svc, reserve, alertOnDecision } = make({ mode: "enforce", estimate: boom() });
    const r = await svc.authorizeCall(ctx, input);
    expect(r.decision).toBe("DENY");
    expect(r.reasons).toEqual([expect.objectContaining({ control: "rating", code: "estimate_unavailable" })]);
    expect(r.reasons[0].message).toContain("store_unavailable");
    expect(reserve).not.toHaveBeenCalled();
    expect(alertOnDecision).toHaveBeenCalled();
  });
  it("enforce: recordOutcome() throws → the decision is unchanged (ALLOW still holds the server amount; DENY still denies)", async () => {
    const ok = make({ mode: "enforce", estimate: vi.fn().mockResolvedValue(SERVER_OK), recordOutcome: boom(), decide: vi.fn().mockResolvedValue(decision({ spendCurrency: "EUR" })) });
    expect((await ok.svc.authorizeCall(ctx, input)).decision).toBe("ALLOW");
    expect(ok.reserve).toHaveBeenCalledWith(ctx, expect.objectContaining({ amountMicros: 4242, currency: "EUR" }));
    const no = make({ mode: "enforce", recordOutcome: boom() });
    const r = await no.svc.authorizeCall(ctx, input);
    expect(r.decision).toBe("DENY");
    expect(r.reasons[0]).toEqual(expect.objectContaining({ control: "rating", code: "no_tariff_assigned" }));
    expect(no.reserve).not.toHaveBeenCalled();
  });
});

describe("fingerprints", () => {
  it("v2 ignores the estimate, follows the normalized destination, and never equals v1", () => {
    expect(serverEstimateFingerprint("+1 (415) 555-0123")).toBe(serverEstimateFingerprint(DEST));
    expect(serverEstimateFingerprint("+442071838750")).not.toBe(serverEstimateFingerprint(DEST));
    expect(serverEstimateFingerprint(DEST)).not.toBe(authorizeFingerprint(DEST, undefined));
    expect(serverEstimateFingerprint(DEST)).toMatch(/^[0-9a-f]{64}$/);
  });
  it("v1 is unchanged (off mode pins today's canonical form)", () => {
    expect(FP).toBe(
      createHash("sha256").update(JSON.stringify({ v: 1, destination: DEST, estimatedCostMicros: "1000" })).digest("hex"),
    );
  });
  it("the estimate window bound equals the fraud hold TTL", () => {
    expect(MAX_ESTIMATE_WINDOW_SECONDS).toBe(CALL_RESERVATION_TTL_SECONDS);
  });
});
