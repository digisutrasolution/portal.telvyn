import { describe, expect, it } from "vitest";
import {
  HOLD_EXACT_MAX,
  RATING_DENY_CODES,
  RATING_DENY_DETAILS,
  billedSecondsFor,
  checkHoldCurrency,
  estimateAdmission,
  type EstimateOk,
  type RatingSnapshot,
} from "./admission-estimate";

/**
 * Step 14 slice 4 — the pure admission estimator. Every number below is a SYNTHETIC test value
 * (no price, increment, minimum or window here is an owner decision).
 */
const T = new Date("2026-12-22T10:00:00.000Z");
function snap(over: Partial<RatingSnapshot> = {}): RatingSnapshot {
  return {
    resolvedAt: T,
    defaultAccountCount: 1,
    billingAccountId: "ba-1",
    billingAccountCurrency: "USD",
    tariffId: "tar-1",
    tariffCurrency: "USD",
    tariffUsable: true,
    tariffVersionId: "ver-1",
    ratingPolicyId: "pol-1",
    ratingPolicyStatus: "PUBLISHED",
    minimumBilledSeconds: 0,
    initialIncrementSeconds: 1,
    subsequentIncrementSeconds: 1,
    matchedPrefix: "1415",
    ratePerMinuteMicros: 60_000n,
    connectFeeMicros: 0n,
    ...over,
  };
}
const W = 120; // SYNTHETIC window

describe("codes", () => {
  it("are lowercase and bounded (the problem filter drops uppercase)", () => {
    for (const c of [...RATING_DENY_CODES, ...RATING_DENY_DETAILS]) expect(c).toMatch(/^[a-z][a-z_]*$/);
  });
});

describe("resolution order — the first missing link decides", () => {
  it.each<[string, Partial<RatingSnapshot>, string, string]>([
    ["ambiguous default accounts (OD-C10)", { defaultAccountCount: 2, billingAccountId: null }, "estimate_unavailable", "billing_account_ambiguous"],
    ["no billing account", { defaultAccountCount: 0, billingAccountId: null, billingAccountCurrency: null }, "no_tariff_assigned", "no_billing_account"],
    ["no live assignment (TODAY: no tariff rows exist anywhere)", { tariffId: null }, "no_tariff_assigned", "no_assignment"],
    ["retired / deleted tariff", { tariffUsable: false }, "no_tariff_assigned", "tariff_not_active"],
    ["no PUBLISHED version in effect (draft, retired or future only)", { tariffVersionId: null }, "no_tariff_assigned", "no_version_in_effect"],
    ["tariff vs account currency (OD-C10)", { tariffCurrency: "EUR" }, "currency_mismatch", "tariff_account_currency"],
    ["no policy row", { ratingPolicyId: null, ratingPolicyStatus: null }, "policy_not_published", "policy_missing"],
    ["policy DRAFT", { ratingPolicyStatus: "DRAFT" }, "policy_not_published", "policy_not_published"],
    ["policy RETIRED", { ratingPolicyStatus: "RETIRED" }, "policy_not_published", "policy_not_published"],
    ["policy with a NULL parameter", { subsequentIncrementSeconds: null }, "policy_not_published", "policy_not_published"],
    ["policy with a non-positive increment", { initialIncrementSeconds: 0 }, "policy_not_published", "policy_not_published"],
    ["no rate for the destination", { matchedPrefix: null, ratePerMinuteMicros: null, connectFeeMicros: null }, "no_rate_for_destination", "no_rate"],
    ["a zero rate (C17-b undecided)", { ratePerMinuteMicros: 0n }, "estimate_unavailable", "zero_rate_undecided"],
    ["a NULL connect fee (never read as 0)", { connectFeeMicros: null }, "estimate_unavailable", "connect_fee_unset"],
  ])("%s", (_name, over, code, detail) => {
    expect(estimateAdmission(snap(over), W)).toEqual({ ok: false, code, detail });
  });

  it("an unset / invalid window is window_undecided (Q3 / Q10: no duration approved)", () => {
    for (const w of [null, 0, -1, 1.5, Number.NaN]) {
      expect(estimateAdmission(snap(), w as number | null)).toEqual({ ok: false, code: "estimate_unavailable", detail: "window_undecided" });
    }
  });
});

describe("sizing — rounds up, never zero", () => {
  it("billedSecondsFor: initial, then whole subsequent increments, at least the minimum", () => {
    expect(billedSecondsFor(1n, 0n, 30n, 6n)).toBe(30n);
    expect(billedSecondsFor(30n, 0n, 30n, 6n)).toBe(30n);
    expect(billedSecondsFor(31n, 0n, 30n, 6n)).toBe(36n);
    expect(billedSecondsFor(37n, 0n, 30n, 6n)).toBe(42n);
    expect(billedSecondsFor(10n, 60n, 1n, 1n)).toBe(60n);
  });

  it("estimate = connect fee + ceil(rate × billed / 60), from the policy's own data", () => {
    const r = estimateAdmission(snap({ ratePerMinuteMicros: 100n, connectFeeMicros: 7n, initialIncrementSeconds: 60, subsequentIncrementSeconds: 60 }), 61);
    expect(r).toMatchObject({ ok: true, billedSeconds: 120, amountMicros: 207n, currency: "USD", tariffVersionId: "ver-1", ratingPolicyId: "pol-1", matchedPrefix: "1415" });
  });

  it("rounds a fractional micro UP (hold ≥ any charge for the window)", () => {
    // 1 micro/min × 1 s = 1/60 micro → 1.
    const r = estimateAdmission(snap({ ratePerMinuteMicros: 1n }), 1);
    expect(r).toMatchObject({ ok: true, amountMicros: 1n });
  });

  it("does not read the undecided rounding-mode names (OD-C03): any identifier gives the same hold", () => {
    const a = estimateAdmission(snap(), W);
    const withModes = { ...snap(), subSecondMode: "ANYTHING", residualMicrosMode: "OTHER" } as RatingSnapshot;
    expect(estimateAdmission(withModes, W)).toEqual(a);
  });

  it("is deterministic", () => {
    expect(estimateAdmission(snap(), W)).toEqual(estimateAdmission(snap(), W));
  });
});

describe("overflow — never truncation", () => {
  it("past the exact-hold bound", () => {
    expect(estimateAdmission(snap({ connectFeeMicros: HOLD_EXACT_MAX }), W)).toEqual({ ok: false, code: "overflow", detail: "overflow" });
  });
  it("past the ledger BIGINT bound in the product", () => {
    expect(estimateAdmission(snap({ ratePerMinuteMicros: (1n << 62n) }), W)).toEqual({ ok: false, code: "overflow", detail: "overflow" });
  });
  it("exactly at the exact-hold bound is still representable", () => {
    const r = estimateAdmission(snap({ ratePerMinuteMicros: 60n, initialIncrementSeconds: 1, connectFeeMicros: HOLD_EXACT_MAX - 1n }), 1);
    expect(r).toMatchObject({ ok: true, amountMicros: HOLD_EXACT_MAX });
  });
});

describe("hold currency (F-BC-08 precedent)", () => {
  const ok = estimateAdmission(snap(), W) as EstimateOk;
  it("passes when no spend limit fixes a currency, or it matches", () => {
    expect(checkHoldCurrency(ok, null)).toBe(ok);
    expect(checkHoldCurrency(ok, "USD")).toBe(ok);
  });
  it("denies a different spend-limit currency", () => {
    expect(checkHoldCurrency(ok, "EUR")).toEqual({ ok: false, code: "currency_mismatch", detail: "hold_currency" });
  });
});
