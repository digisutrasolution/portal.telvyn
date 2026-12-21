# Customer sell tariff foundation — PROPOSED, design only

- **Status:** **Proposed.** Design and documentation only: no migration, no Prisma model, no code, no
  contract merge. **No price, currency, rounding mode, increment, minimum or other commercial value is
  chosen here** (§9 lists every one as OWNER-UNDECIDED).
- **Implementation status (2026-12-20):** the §3 model is built as an **inert, value-free schema** — Step 14
  slice 3, migration 56 `20261216000100_customer_tariff_foundation` (owner Q13 / Q14, 2026-12-19); see
  `docs/DATABASE.md` "Customer tariff foundation". Field names follow ADR-0033 §4 (`ratePerMinuteMicros`,
  `connectFeeMicros`, `residualMicrosMode`). No row and no §9 value exists; this design stays Proposed.
- **Date:** 2026-12-15 (Step 13, Priority 3; AGENT-05 tariffs/rating, AGENT-06 reservations, AGENT-10
  fraud review).
- **Base:** `main` `81a0ec6`. Labels: SOURCE-INSPECTED (SI) with `file:line`, INFERRED (INF),
  "Not found in repository" (NF).
- **Refines:** ADR-0033 §4 (tariff architecture), §5 (rating contract), §6 (usage reservation) — all
  Proposed — and `docs/contracts/proposals/usage-rating.v1.proposal.yaml`. Consistent with ADR-0022
  (Accepted architecture D1–D4, owner decisions 1–5). **No ADR number is allocated.**
- **Companion:** `RESERVATION-RENEWAL-DESIGN.md`.

## 1. What exists today (SI)

- No `Tariff`, `TariffVersion`, `TariffRate`, `RatingPolicy`, `TariffAssignment`, CDR or rating model
  exists in `apps/api/prisma/schema.prisma` (NF).
- The only per-destination money-like value is `LcrRoute.costMicros`, documented as "a route-selection
  cost, not a billed amount" (`docs/TELECOM.md` 12J section) and stated in ADR-0033 §4 to never price a
  customer. It sits on a tenant-owned `LcrPolicy` editable with `routing.manage`.
- The fraud path holds a **caller-supplied** estimate: `estimatedCostMicros` is optional
  (`apps/api/src/fraud/authorization/authorization.dto.ts:32`) and a missing value becomes 0
  (`call-authorization.service.ts:145`, `fraud-decision.ts:189`).
- The ledger stores signed integer micros, one currency per billing account (ADR-0022 decision 2, R5).

## 2. Seven quantities that stay separate

| # | Quantity | Authored by | Lives in (proposed) | Derived from | Must never be derived from | Ledger effect |
|---|---|---|---|---|---|---|
| Q-1 | **Carrier buy rate** | carrier contract (P-2); a rate deck is OD-C11 | future carrier `RateDeck` (not designed here) | carrier price list | — | none |
| Q-2 | **Customer sell tariff** | Telvyn PLATFORM, maker-checker | `Tariff` → `TariffVersion` → `TariffRate` + `RatingPolicy` | owner commercial decisions | Q-1, `LcrRoute.costMicros`, any tenant or edge input | none |
| Q-3 | **Estimated call cost** | control plane, per admission / renewal | computed, stored on the hold segment | Q-2 (pinned version + policy) via the rating functions | caller or edge values, Q-1, LCR cost | none |
| Q-4 | **Reserved exposure** | control plane | fraud `SpendReservation` and financial `UsageReservation` (+ segments) | Q-3 | anything else | none (off-ledger, ADR-0022 D2) |
| Q-5 | **Available balance / headroom** | computed under the D3 lock | not stored; computed | prepaid: posted balance − Σ active usage holds; postpaid: credit limit − (outstanding + Σ active usage holds) (ADR-0022 D2) | Redis, any cache | none |
| Q-6 | **Final rated usage** | rating worker | `RatingResult` (ADR-0033 §5) | edge leg record (OD-C01 direction) + pinned Q-2 snapshots | Q-3, Q-4 (the estimate never becomes the charge) | none |
| Q-7 | **Ledger settlement** | settlement worker | ledger legs + hold closure, one transaction | Q-6 | Q-3, Q-4 | **the only one** |

Rules (proposed):

- **S1** The sell side (Q-2) is the only price input to Q-3, Q-4 and Q-6. Q-1 feeds route ordering and
  margin reporting only.
- **S2** Q-3 is computed by the **same pure integer functions** as Q-6 (ADR-0033 §5), applied to a
  window instead of a measured duration, so an estimate and a rating can never disagree on rounding.
- **S3** Q-6 is never copied from Q-3. A call that ends early is charged its rated amount; the unused
  hold is released.
- **S4** Only Q-7 touches the ledger (ADR-0022 D2). Reconciliation compares Q-4, Q-6 and Q-7 per call
  and reports every mismatch as a named exception (ADR-0033 §7).

## 3. Model (proposal; field names indicative, no migration)

| Entity | Key fields | Rules |
|---|---|---|
| `Tariff` | id (UUIDv7), name, `currency`, status, timestamps, `deletedAt` | platform-owned; exactly one currency (OD-C10 candidate "tariff currency must equal billing-account currency") |
| `TariffVersion` | id, tariffId, `versionNo`, `status` DRAFT → PUBLISHED → RETIRED, `effectiveFrom`, `ratingPolicyId`, authorId, approverId, `publishedAt` | immutable once PUBLISHED; implicit end = next published version's `effectiveFrom`; publish refused when `effectiveFrom` is in the past (usage-rating proposal, publish 422) |
| `TariffRate` | id, versionId, `direction` OUTBOUND / INBOUND, `matchPrefix` (E.164 digits), optional `destinationGroup`, `ratePerMinute` (integer), optional `connectFee` (integer) | longest-prefix match, as LCR 12J-8; unique (versionId, direction, matchPrefix); immutable with its version |
| `RatingPolicy` | id, `versionNo`, status, `minimumBilledSeconds`, `initialIncrementSeconds`, `subsequentIncrementSeconds`, `subSecondMode`, `residualMode`, `chargeUnanswered`, `chargeFailedAfterAnswer`, `ratingTimeBasis` | every field nullable only in DRAFT; publish refused while any is null (usage-rating proposal); immutable once PUBLISHED |
| `TariffAssignment` | id, `tenantId`, `billingAccountId`, tariffId, `effectiveFrom`, `effectiveTo?`, actor, timestamps | tenant-owned row (tenant id carried, RLS-ready per ADR-0030); non-overlapping per account (exclusion constraint or guarded insert); audited |

- All primary keys UUIDv7; `created_at` / `updated_at` everywhere; soft delete on mutable entities;
  foreign keys and indexes on every reference (constitution data rules).
- Permissions (proposed in ADR-0033): `tariff.read` (tenant: own assignment and its published version
  only), `tariff.manage` and `tariff.publish` (PLATFORM only; approver ≠ author; step-up MFA on
  publish). Every mutation audited (actor, action, entity, metadata, IP).

## 4. Versioning and effective dating

- **Resolution:** for a billing account and an instant `t`, the effective tariff is the assignment
  whose `[effectiveFrom, effectiveTo)` contains `t`, and the effective version is the PUBLISHED version
  of that tariff with the greatest `effectiveFrom ≤ t`. No match → `NO_TARIFF_ASSIGNED`.
- **Which instant** (`t` = invite or answer time) is `ratingTimeBasis`, OD-C02, OWNER-UNDECIDED.
- **Session pinning (proposed):** the admission estimate records `tariffVersionId` and
  `ratingPolicyId` on the session. Renewals (`RESERVATION-RENEWAL-DESIGN.md` §5.3) reuse the pinned
  snapshots, so a mid-call price change never makes a running call's holds stale. If
  `ratingTimeBasis` resolves to a different version than the one pinned (possible with answer-time
  basis when a version takes effect between invite and answer), the first renewal re-sizes against
  the rating version, or the call ends at its funded cap; this edge case is a design item for the
  billing-gate ADR once OD-C02 is decided (INF).
- **Freshness (OD-C17 sub-decision C17-a):** computing the estimate inside the admission request from
  immutable published rows leaves nothing to go stale. If a cache is ever introduced, its maximum age
  is OWNER-UNDECIDED and a cache miss or expiry fails closed.
- **Retirement:** RETIRED versions remain readable forever for re-rating and audit; nothing is edited
  in place (ADR-0022: history is never edited).

## 5. Money representation

- Integer amounts only, `BigInt` in code, decimal strings on the wire, never floating point; every
  amount is tagged with an ISO-4217 currency.
- **Unit scale is open:** the constitution says "integer minor unit"; ADR-0022 R5 (Accepted) and every
  proposal use integer **micros** (millionths of the currency unit). OD-C16 ("integer micros … / ISO-4217
  minor units") is OWNER-UNDECIDED for the API boundary. This design stores amounts in the ledger's
  unit (micros) internally and does not choose the boundary form.
- **Currency rule (candidate, not chosen):** tariff currency = billing-account currency = hold currency;
  a mismatch is `CURRENCY_MISMATCH` → DENY, following the fail-closed precedent in
  `fraud-decision.ts:184-185`. Any FX needs its own ADR (OD-C10).
- **Overflow:** every product and sum is checked against the ledger BIGINT bound → `OVERFLOW` →
  DENY / exception, never truncation (ADR-0033 §5).

## 6. Server-computed estimate (OD-C17 direction)

> **Status 2026-12-22 (Step 14 slice 4, draft PR, not deployed):** implemented behind
> `RATING_ADMISSION_MODE` (default **off**) — pure estimator `apps/api/src/rating/admission-estimate.ts`, read
> path `billing.rating_admission_resolve` (migration 57). Sizing rounds up unconditionally, so the estimate
> does not consume `subSecondMode`, `residualMicrosMode` or `chargeUnanswered` (they stay for final rating,
> TS-10). Every undecided input fails closed: no window configured → `estimate_unavailable`
> (`window_undecided`); zero rate (C17-b) → `estimate_unavailable` (`zero_rate_undecided`); NULL connect fee →
> `estimate_unavailable` (`connect_fee_unset`); tariff ≠ account currency (OD-C10) → `currency_mismatch`;
> several default accounts → `estimate_unavailable` (`billing_account_ambiguous`). With no tariff rows (main
> today) every call resolves to `no_tariff_assigned`.

```
estimate(session, windowSeconds) ->
    Money | DENY{NO_TARIFF_ASSIGNED | NO_RATE_FOR_DESTINATION | POLICY_NOT_PUBLISHED |
                 CURRENCY_MISMATCH | OVERFLOW | ESTIMATE_UNAVAILABLE}

  = connect fee (first segment only, per chargeUnanswered / OD-C04)
  + rate(ratePerMinute, Increment⟦policy⟧(windowSeconds), policy)      -- ADR-0033 §5 functions
```

- Inputs come only from the admitted session (tenant, billing account, normalized destination,
  direction) and the pinned snapshots. The request carries **no amount** (C17-e).
- **Fail closed:** any error above, a missing assignment, an unpublished or null-field policy, or an
  unavailable store DENIES billable admission (and renewal). Missing pricing is **never** converted to
  zero. Whether a deliberately zero-priced rate row means "free" or "unsupported" is OWNER-UNDECIDED
  (C17-b).
- **Sizing invariants (engineering, proposed):** reservation sizing always rounds **up** (hold ≥ any
  charge for the funded duration); the window is ≥ the minimum / initial increment and a whole multiple
  of the subsequent increment, so a funded cap never ends mid-increment; `maxDurationSeconds` comes
  from the ADR-0033 §5 inverse, independent of the charge rounding mode.
- The existing tenant route `/v1/fraud/authorize` keeps its optional estimate until a separate,
  authorized fraud-plane change (OD-C15 / OD-C16). It is not the admission path and is never used to
  admit billable calls (PROJECT_STATE Wave 2 residuals).

## 7. Reservation, balance, rating and settlement (cross-reference)

- Reservation amounts (Q-4) are Q-3 per segment; renewal design in `RESERVATION-RENEWAL-DESIGN.md`.
- Available balance (Q-5) is computed under the `BillingAccount` row lock (ADR-0022 D3) and may never
  go negative for prepaid (decision 4).
- Final rating (Q-6) and settlement (Q-7) follow ADR-0033 §5 and §7; late records follow ADR-0022 F5
  and OD-C09.

## 8. Non-goals

- No carrier buy-rate deck (OD-C11), no margin reporting, no FX, no tax, no invoice presentation.
- No UI design; the tariff management screens follow once the model is accepted (definition of done:
  API and UI ship together).

## 9. OWNER-UNDECIDED commercial parameters (no value chosen)

| Parameter | Owner row / source |
|---|---|
| Sell rate per destination and direction (outbound, inbound) | ADR-0033 §4; P-1 / P-2 |
| Connect fee per destination; whether charged on unanswered attempts; failed-after-answer treatment | OD-C04 |
| Tariff currency per market; multi-currency / FX | OD-C10; BILLING.md currency unknowns |
| Minimum billed seconds; initial increment; subsequent increment | OD-C02 |
| Rating time basis (answer vs invite time) | OD-C02 |
| Sub-second rounding mode; residual fractional-amount rounding mode | OD-C03 |
| Amount unit at the API boundary (micros vs minor units) | OD-C16 |
| Which legs are billable (outbound egress, inbound ingress, forwarded) | OD-C07 |
| Reservation window length, renewal lead time, shortfall rule (deny vs partial final segment) | OD-C05, OD-B06 |
| Reservation TTL margin | OD-C06 |
| Per-account exposure limits; maximum call duration | ADR-0022 decision 3 |
| Treatment of deliberately zero-priced destinations | OD-C17 sub-decision C17-b |
| Estimate cache maximum age (only if a cache is ever allowed) | OD-C17 sub-decision C17-a |
| Emergency / legally mandated call classes | OD-C17 sub-decision C17-c; P-1 |
| Postpaid scope of the fail-closed rule | OD-C17 sub-decision C17-d |
| Settlement timing; late-CDR window and post-close rule | OD-C08, OD-C09 |
| Usage posting-matrix entry (accounts, revenue recognition) | OD-C12 |
| Carrier buy-rate decks in launch scope | OD-C11 |
| Tariff assignment policy (default tariff for new accounts, or none = deny) | not yet raised; proposed as a new owner question (ADR-0033 Q14) |

## 10. Schema rules proposed for owner confirmation (independent review AGENT-12, 2026-12-20)

Implemented value-free in migration 56; each is **Proposed** until the owner confirms it.

- **Retirement fails closed.** Resolution takes the PUBLISHED version with the greatest `effectiveFrom ≤ t`, so
  retiring the version in effect would silently fall back to an older price. Only a version that has not yet
  taken effect may be RETIRED; a version in effect stays PUBLISHED and is superseded by publishing a newer one
  (TR015).
- **No history rewrite.** Assignments start at or after the decision time, their end is never set to or moved
  from the past, and one that has taken effect is ended, never deleted (TR014).
- **CLOSED billing accounts** cannot be assigned a tariff, and an existing assignment cannot be extended
  (TR017); ending or shortening it stays possible. **Owner question:** may a CLOSING account still receive a
  new assignment? (Currently allowed.)
- **Publish needs at least one live rate** (TR016).
- **Rates are replaced, never edited** (re-review N2): the only rate UPDATE is a soft delete that records
  `deletedByUserId`; the approver may not be the author, the last editor, or the creator / deleter of any rate
  of the version (TR018). A DRAFT version's or policy's own fields record only author and last editor; per-edit
  audit events in the management slice are to cover intermediate editors.
- **Guarded writes are refused under REPEATABLE READ** (TR010, re-review N1), and **TRUNCATE is refused**
  (TR019, N3) except the E2E cleanup path (admin-set database marker plus the `telvyn.tariff_e2e_cleanup`
  opt-in; the tests set it transaction-locally, but a session `SET` also satisfies it — the database marker is
  the real gate).
- **A NULL connect fee is "not set", never 0**: the rater must refuse it (no zero-cost fallback, Q14).

Left for the owner, documented only (not implemented):

- **OD-C10** tariff currency must equal billing-account currency. The reviewer recommends enforcing it through
  composite foreign keys while the tables are still empty.
- **OD-C03** rounding-mode names (only an identifier shape is enforced).
- **OD-C17 C17-b** meaning of a zero-priced rate (the schema allows `>= 0`).
- **`btree_gist`** for an `EXCLUDE` non-overlap constraint (infrastructure decision; a guarded insert is used).
