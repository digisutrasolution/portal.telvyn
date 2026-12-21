/**
 * Server-computed admission estimate — the PURE function (Step 14 slice 4; ADR-0033 §5 / OD-C17
 * direction, owner rules Q2 + Q14 of 2026-12-19; CUSTOMER-SELL-TARIFF-FOUNDATION.md §6).
 *
 *   estimate(snapshot, windowSeconds) -> Money | DENY{code, detail}
 *
 * The snapshot is what `billing.rating_admission_resolve` (migration 20261216000200) found at the
 * database's own time: the tenant's single ACTIVE default billing account → the live tariff
 * assignment → the tariff → the PUBLISHED version with the greatest effectiveFrom ≤ t → its
 * RatingPolicy → the longest live rate prefix. No I/O here; integer-only BigInt arithmetic.
 *
 * VALUE-FREE. Nothing here chooses a price, currency, increment, minimum, rounding mode,
 * reservation window or exposure cap. Every input is data from the published tariff rows or the
 * operator-set window; anything undecided by the owner is a fail-closed DENY, never a default:
 *   - no window configured (Q3 / Q10: no duration approved)        → estimate_unavailable / window_undecided
 *   - a zero rate (C17-b: "free" vs "unsupported" undecided)       → estimate_unavailable / zero_rate_undecided
 *   - a NULL connect fee ("not set", never 0; foundation §10)      → estimate_unavailable / connect_fee_unset
 *   - tariff currency ≠ billing-account currency (OD-C10 undecided) → currency_mismatch / tariff_account_currency
 *   - several ACTIVE default accounts (choosing one = OD-C10)      → estimate_unavailable / billing_account_ambiguous
 *
 * SIZING ONLY (not final rating). The estimate sizes a HOLD, so it rounds UP unconditionally (the
 * foundation §6 engineering invariant "hold ≥ any charge for the funded duration"):
 *   billed   = Increment(window): the initial increment, then whole subsequent increments, at least the minimum
 *   duration = ceil(ratePerMinuteMicros × billed / 60)
 *   total    = connectFeeMicros + duration     (connect fee always included: the call may be answered)
 * Because the window is whole seconds and the division always rounds up, the estimate never
 * consumes `subSecondMode`, `residualMicrosMode` or `chargeUnanswered` (OD-C03 / OD-C04): those
 * names stay undecided and belong to final rating (TS-10), which this slice does not implement.
 * Overflow of any product or sum past the ledger BIGINT bound, or past the integers the fraud hold
 * can carry exactly (Number.MAX_SAFE_INTEGER), is `overflow` — never truncation.
 */

/** ADR-0033 RatingError family, lowercase (the problem filter drops uppercase codes). */
export const RATING_DENY_CODES = [
  "no_tariff_assigned",
  "no_rate_for_destination",
  "policy_not_published",
  "currency_mismatch",
  "overflow",
  "estimate_unavailable",
] as const;
export type RatingDenyCode = (typeof RATING_DENY_CODES)[number];

/** Bounded-cardinality detail label (metrics / logs / alerts). Never free text. */
export const RATING_DENY_DETAILS = [
  "no_billing_account",
  "billing_account_ambiguous",
  "no_assignment",
  "tariff_not_active",
  "no_version_in_effect",
  "tariff_account_currency",
  "hold_currency",
  "policy_missing",
  "policy_not_published",
  "no_rate",
  "zero_rate_undecided",
  "connect_fee_unset",
  "window_undecided",
  "overflow",
  "zero_estimate",
  "invalid_destination",
  "store_unavailable",
] as const;
export type RatingDenyDetail = (typeof RATING_DENY_DETAILS)[number];

/** One row of billing.rating_admission_resolve (NULL from the first missing link on). */
export interface RatingSnapshot {
  resolvedAt: Date;
  defaultAccountCount: number;
  billingAccountId: string | null;
  billingAccountCurrency: string | null;
  tariffId: string | null;
  tariffCurrency: string | null;
  tariffUsable: boolean | null;
  tariffVersionId: string | null;
  ratingPolicyId: string | null;
  ratingPolicyStatus: string | null;
  minimumBilledSeconds: number | null;
  initialIncrementSeconds: number | null;
  subsequentIncrementSeconds: number | null;
  matchedPrefix: string | null;
  ratePerMinuteMicros: bigint | null;
  connectFeeMicros: bigint | null;
}

export interface EstimateOk {
  ok: true;
  /** Integer micros, > 0, ≤ Number.MAX_SAFE_INTEGER. */
  amountMicros: bigint;
  currency: string;
  billedSeconds: number;
  tariffId: string;
  tariffVersionId: string;
  ratingPolicyId: string;
  matchedPrefix: string;
  resolvedAt: Date;
}
export interface EstimateDeny {
  ok: false;
  code: RatingDenyCode;
  detail: RatingDenyDetail;
}
export type EstimateResult = EstimateOk | EstimateDeny;

/** The ledger's BIGINT bound (ADR-0033 §5). */
export const LEDGER_BIGINT_MAX = (1n << 63n) - 1n;
/** The largest amount the fraud hold (a JS number at the reservation boundary) carries exactly. */
export const HOLD_EXACT_MAX = BigInt(Number.MAX_SAFE_INTEGER);

export function deny(code: RatingDenyCode, detail: RatingDenyDetail): EstimateDeny {
  return { ok: false, code, detail };
}

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b; // a ≥ 0, b > 0

/** Billed seconds for a window: initial increment, then whole subsequent increments; never below the minimum. */
export function billedSecondsFor(windowSeconds: bigint, minimum: bigint, initial: bigint, subsequent: bigint): bigint {
  const billed = windowSeconds <= initial ? initial : initial + ceilDiv(windowSeconds - initial, subsequent) * subsequent;
  return billed < minimum ? minimum : billed;
}

/** Turn the resolver row into Money or a fail-closed DENY. Pure; deterministic. */
export function estimateAdmission(s: RatingSnapshot, windowSeconds: number | null): EstimateResult {
  if (s.defaultAccountCount > 1) return deny("estimate_unavailable", "billing_account_ambiguous");
  if (s.billingAccountId === null || s.billingAccountCurrency === null) return deny("no_tariff_assigned", "no_billing_account");
  if (s.tariffId === null) return deny("no_tariff_assigned", "no_assignment");
  if (s.tariffUsable !== true || s.tariffCurrency === null) return deny("no_tariff_assigned", "tariff_not_active");
  if (s.tariffVersionId === null) return deny("no_tariff_assigned", "no_version_in_effect");
  if (s.tariffCurrency !== s.billingAccountCurrency) return deny("currency_mismatch", "tariff_account_currency");
  if (s.ratingPolicyId === null || s.ratingPolicyStatus === null) return deny("policy_not_published", "policy_missing");
  if (
    s.ratingPolicyStatus !== "PUBLISHED" ||
    s.minimumBilledSeconds === null ||
    s.initialIncrementSeconds === null ||
    s.subsequentIncrementSeconds === null ||
    s.minimumBilledSeconds < 0 ||
    s.initialIncrementSeconds <= 0 ||
    s.subsequentIncrementSeconds <= 0
  ) {
    return deny("policy_not_published", "policy_not_published");
  }
  if (s.matchedPrefix === null || s.ratePerMinuteMicros === null) return deny("no_rate_for_destination", "no_rate");
  if (s.ratePerMinuteMicros < 0n) return deny("no_rate_for_destination", "no_rate"); // CHECK >= 0; defensive
  if (s.ratePerMinuteMicros === 0n) return deny("estimate_unavailable", "zero_rate_undecided");
  if (s.connectFeeMicros === null || s.connectFeeMicros < 0n) return deny("estimate_unavailable", "connect_fee_unset");
  if (windowSeconds === null || !Number.isSafeInteger(windowSeconds) || windowSeconds <= 0) {
    return deny("estimate_unavailable", "window_undecided");
  }

  const billed = billedSecondsFor(
    BigInt(windowSeconds),
    BigInt(s.minimumBilledSeconds),
    BigInt(s.initialIncrementSeconds),
    BigInt(s.subsequentIncrementSeconds),
  );
  const product = s.ratePerMinuteMicros * billed;
  if (billed > LEDGER_BIGINT_MAX || product > LEDGER_BIGINT_MAX) return deny("overflow", "overflow");
  const duration = ceilDiv(product, 60n);
  const total = s.connectFeeMicros + duration;
  if (total > LEDGER_BIGINT_MAX || total > HOLD_EXACT_MAX) return deny("overflow", "overflow");
  if (total <= 0n) return deny("estimate_unavailable", "zero_estimate"); // never hold zero (Q14)

  return {
    ok: true,
    amountMicros: total,
    currency: s.tariffCurrency,
    billedSeconds: Number(billed),
    tariffId: s.tariffId,
    tariffVersionId: s.tariffVersionId,
    ratingPolicyId: s.ratingPolicyId,
    matchedPrefix: s.matchedPrefix,
    resolvedAt: s.resolvedAt,
  };
}

/**
 * The hold currency rule at the fraud boundary (F-BC-08 precedent): when the tenant's spend limits
 * fix a currency, the estimate must be in it — there is no conversion (OD-C10). Pure.
 */
export function checkHoldCurrency(est: EstimateOk, spendCurrency: string | null): EstimateResult {
  if (spendCurrency !== null && spendCurrency !== est.currency) return deny("currency_mismatch", "hold_currency");
  return est;
}
