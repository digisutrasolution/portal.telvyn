# TS-10 — Rating integration (PROPOSED, design only)

- **Status:** Proposed slice plan. Parent: ADR-0033 §4 (tariffs), §5 (rating contract and inverse),
  §7 (settlement interface); `CUSTOMER-SELL-TARIFF-FOUNDATION.md` (PR #69, Proposed);
  `usage-rating.v1.proposal.yaml`; `telecom-events.v1.asyncapi.yaml` (`billing.usage.rated`).
  Nothing built. **No monetary value is chosen here.**
- **Status note 2026-12-22:** point 1 (admission estimate) is implemented for the existing
  `/v1/fraud/authorize` hook behind `RATING_ADMISSION_MODE` (default off; Step 14 slice 4, draft PR) as a
  *sizing* function only (`apps/api/src/rating/admission-estimate.ts`, rounds up, value-free). Final rating
  (`rate`, `maxBillableSeconds`, `inputsHash`) and point 2 are still not built.

## Goal

Connect the call path to the pure, integer-only rating functions at two points:

1. **Admission / renewal estimate** (Q-3 in the sell-tariff foundation): the control plane computes
   the estimate from the session's pinned `TariffVersion` + `RatingPolicy` — never from the edge or a
   tenant (OD-C17 owner-approved direction) — and the duration cap through the inverse
   `maxBillableSeconds`.
2. **Final rating** (Q-6): an async worker consumes `cdr.recorded` for billable legs, produces a
   `RatingResult` with `inputsHash`, and emits `usage.rated` for settlement (settlement itself is
   WS-A / ADR-0035, not this slice).

## Preconditions (exact ids)

- ADR-0033 §4/§5 acceptance; ADR-0033 Q13 / Q14 (PR #69) for the tariff model and the no-assignment
  rule.
- Rating source: **OD-C01** (direction: edge records; precondition F-BC-04, **OD-B09**, **OD-B11**,
  **OD-B12**, **P-6**).
- Policy values: **OD-C02** (increments, minimum, time basis), **OD-C03** (rounding), **OD-C04**
  (unanswered / failed-after-answer), **OD-C07** (billable legs), **OD-C10** (currency).
- Estimate: **OD-C17** row and sub-decisions C17-a (freshness/cache), C17-b (zero-priced rows),
  C17-c (emergency classes, with **P-1**), C17-d (postpaid scope), C17-e (no amount in requests).
- Money encoding at the API boundary: **OD-C16**.
- Settlement/posting: **OD-C08**, **OD-C12**, **P-4** (ADR-0035). Late records: **OD-C09**.

## Interfaces (proposal, versioned)

```
rating.v1 (pure; ADR-0033 §5)
  rate(RatingInput, TariffVersionSnapshot, RatingPolicySnapshot) -> RatingResult | RatingError
  maxBillableSeconds(heldMicros, rate, policy) -> int     -- monotonic search, no float
  estimate(sessionPin, windowSeconds, firstSegment: bool) -> Money | DENY{reason}
```

- `RatingError` → admission DENY (`NO_TARIFF_ASSIGNED | NO_RATE_FOR_DESTINATION | CURRENCY_MISMATCH |
  OVERFLOW`, plus `POLICY_NOT_PUBLISHED` from the sell-tariff foundation §6) — never a zero estimate.
- Session pinning: admission stores `tariffVersionId` + `ratingPolicyId` on the session; renewals and
  final rating reuse them (sell-tariff foundation §4; mismatch handling is OWNER-UNDECIDED).
- Event `billing.usage.rated` (AsyncAPI v0.0.1-proposal) carries `ratingId`, `inputsHash`, amounts as
  micros strings, currency.
- `ratingFunctionVersion` is part of every result; a new function version is a new, reviewed release.

## Failure, retry, idempotency

- Pure functions: deterministic; same input + snapshots ⇒ byte-identical result.
- Worker: idempotent on (`callLegId`, `ratingFunctionVersion`, snapshot ids); a re-run returns the
  stored `ratingId`. A deliberate re-rate creates a new `ratingId` and goes through a compensating
  settlement path — history is never edited (ADR-0022).
- `INTERIM` records are never rated when a `FINAL` exists (ADR-0033 §3).
- Errors become named exceptions in a queue for finance review; nothing is skipped silently.

## Test strategy (synthetic only)

- Property tests with **synthetic, clearly marked test policies** (the values carry no commercial
  meaning): monotonicity of `rate` in `talkMs`; `rate(maxBillableSeconds(h)) ≤ h` for all h;
  BigInt overflow boundaries → `OVERFLOW`; currency mismatch → DENY.
- Golden vectors per policy shape once OD-C02/C03 values exist (owner supplies values; tests only
  encode them).
- End-to-end in the isolated lab: synthetic CDR → rated result → `usage.rated` event; replay of the
  same CDR → same `ratingId`.

## Security and toll-fraud controls

- No caller- or edge-supplied amount is accepted anywhere on the call path (C17-e; edge-control v1
  has no amount field and must not gain one).
- Tariff publish is maker-checker + step-up (`tariff.publish`, PLATFORM); assignments audited.
- EP8 joins: admission ↔ session ↔ CDR ↔ rating; a rated leg with no ALLOW admission is impossible by
  construction (orphans are never rated).

## Deploy / drain

- New `ratingFunctionVersion` or policy semantics: workers of two versions must not rate the same
  backlog concurrently → stop old workers, start new (worker-level drain; no call drain needed).
- Changing the **estimate** or **cap** computation used at admission is a call-admission contract
  change → §5A / §7A.

## Can start now / blocked on

| Can start now (after ADR-0033 §5 acceptance + slice authorization) | Blocked on |
|---|---|
| Pure `rate` / `maxBillableSeconds` / `estimate` functions parameterized by policy, with property tests on synthetic policies | Policy values: **OD-C02**, **OD-C03**, **OD-C04**; source: **OD-C01**; legs: **OD-C07**; currency: **OD-C10**; estimate rules: **OD-C17** (C17-a..e); boundary unit: **OD-C16**; tariff tables: migration authorization + ADR-0033 Q13/Q14; settlement: **OD-C08**, **OD-C12**, **P-4**; late: **OD-C09** |
