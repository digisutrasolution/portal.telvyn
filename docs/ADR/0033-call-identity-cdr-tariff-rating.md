# ADR-0033 — Call session and leg identity, CDR delivery, tariff architecture, rating, reservation and settlement contracts

- **Status:** Proposed (WS-C, launch Wave 1, design only — **not accepted**; no migration, no code,
  no posting, no monetary policy chosen)
- **Date:** 2026-12-04
- **Deciders:** Owner (pending). Drafted by WS-C.
- **Related:** ADR-0032 (SIP edge, companion), ADR-0021 (fraud), ADR-0022 (hybrid billing — D2
  off-ledger reservations, D3 row-lock concurrency, D4 idempotency, F5 late CDR), ADR-0023/0025
  (financial trust boundary, process isolation), ADR-0028 (reconciliation precedent: evidence never
  touches the ledger), ADR-0030 (RLS, Proposed), ADR-0035 (reserved; WS-A reservations/checkpoints — to be
  written; owns the reservation *implementation*).
- **Proposal artifacts:** `docs/telecom/CDR_SCHEMA_PROPOSAL.md` (partition-ready schema, **not a
  migration**), `docs/contracts/proposals/edge-control.v1.proposal.yaml`,
  `docs/contracts/proposals/usage-rating.v1.proposal.yaml`,
  `docs/contracts/proposals/telecom-events.v1.asyncapi.yaml`,
  owner decisions in `docs/telecom/WS-BC-OWNER-DECISIONS.md` (OD-C…).
- **Step 13 proposed amendment (2026-12-15, not accepted):** section "Step 13 proposed directions"
  below; designs `docs/telecom/CUSTOMER-SELL-TARIFF-FOUNDATION.md` and
  `docs/telecom/RESERVATION-RENEWAL-DESIGN.md`.
- **Owner decisions 2026-12-19 (recorded, ADR still Proposed):** Q1–Q14 statuses in "Owner decisions
  2026-12-19" below; Q9 analysis in `RESERVATION-RENEWAL-DESIGN.md` §11.

## Context

ROADMAP Phase 14 (CDR) is gated on DB-005 (CDR source + volume); ADR-0022 defines `UsageCharge` as
"traceable to its CDR and rating inputs" but leaves rating, rounding and tariffs to Phase 14, and
lists tariff/rating/rounding rules, reservation TTL/sizing and late-CDR treatment as open owner
decisions. D2 (Telvyn-operated edge) makes Telvyn the producer of its own call records, which
changes the CDR-source question from "whose files?" to "how do our records arrive exactly once in
effect, and how do they meet carrier records?".

This ADR fixes **identities and contracts** — the shapes that must be stable before any code — and
deliberately leaves **every monetary policy value open**. Where a formula needs a policy, the policy
appears as a named parameter with no value.

## Decision (proposed)

### 1. Identities

| Identity | Minted by | Form | Scope / uniqueness | Purpose |
|---|---|---|---|---|
| `edgeCallRef` | edge (SIG node) on first INVITE | UUID (random) | unique per `edgeNodeId` | pre-admission handle; survives admission retries |
| `callSessionId` | control plane at admission | **UUIDv7** | global | the call; correlation id in logs, events, holds, CDRs |
| admission idempotency key | — | (`edgeNodeId`, `edgeCallRef`) | unique | retried admission returns the **same** `callSessionId` and decision |
| `callKey` (fraud, existing) | derived | `"cs:" + callSessionId` (≤128) | per tenant (existing `@@unique(tenantId, idempotencyKey)`) | binds 12R-8 holds to the session; the `cs:` prefix is reserved for the edge (tenant callers get 400), and a replay must match the stored request fingerprint (`fraud-call-authorization.v1.proposal.yaml`, F-BC-07) |
| usage reservation key | derived | `"usage:" + callSessionId` | per tenant (ADR-0022 D4) | binds the billing hold |
| `callLegId` | **derived, not minted** | UUIDv5(`TELVYN_LEG_NS`, `callSessionId` ‖ `legRole` ‖ `attemptIndex`) | global | both edge and control plane compute it without coordination |
| `legRole` | — | `INGRESS` \| `EGRESS` | — | A-leg is `INGRESS/0`; each egress attempt `EGRESS/n` (n = 1…maxAttempts) |
| `eventId` | producer | UUIDv7 | global | event dedup |
| event `sequence` | edge per session | integer, strictly increasing per (`callSessionId`, `edgeNodeId`) | — | ordering of lifecycle events |
| `cdrRecordId` | producer | UUIDv7 | global | record identity |
| CDR dedup key | derived | (`sourceSystem`, `callLegId`, `recordKind`, `recordVersion`) | unique (guard table) | at-least-once → effectively-once |
| `cdrContentHash` | consumer | SHA-256 over canonical JSON of the record's immutable fields | — | distinguishes true duplicate from conflicting duplicate |
| `ratingRunId` / `ratingId` | rating worker | UUIDv7 | — | provenance of each rated result |

Rules:
- **SIP `Call-ID`, tags and branch are attributes, never identities**: they are attacker-influenced on
  ingress, differ per leg and are not globally unique. They are stored (bounded) for forensics and
  carrier reconciliation only.
- Database primary keys remain UUIDv7 (constitution); `callLegId` is an external natural identity
  stored in a unique column, not the PK.
- Media correlation: Kamailio passes `callSessionId` and `callLegId` to RTPengine as the ng `label`/
  `metadata`; RTPengine statistics are keyed back to the leg by the edge before the CDR is written.
  RTPengine never sees tenant, number-plan or price data.
- Internal ids never cross the edge boundary (ADR-0032 §7, topology hiding).

### 2. Call-event contract (edge → control plane)

Event types: `call.admission.requested`, `call.admitted`, `call.rejected`, `call.leg.state_changed`,
`call.answered`, `call.ended`, `call.lost`. Envelope: `eventId`, `eventType`, `schemaVersion`,
`occurredAt` (edge clock, ms), `receivedAt` (server), `edgeNodeId`, `callSessionId`, `sequence`,
`callLegId?`, payload. Delivery at-least-once (batch endpoint, per-event ack). Application is
idempotent on `eventId` and **monotonic** on the ADR-0032 state machine; out-of-order events are
buffered by `sequence` for a bounded window, then applied or flagged (`EVENT_GAP`). Schemas:
`docs/contracts/proposals/telecom-events.v1.asyncapi.yaml`.

### 3. CDR delivery contract

**Source of truth.** With D2, the **edge-produced leg record** is proposed as the primary rating
input; carrier CDRs/invoices become a reconciliation input (ADR-0028 pattern: evidence, never a
ledger effect). **This is OD-C01** (TELECOM.md UNKNOWN #4 / DB-005).

**Record unit.** One `CallLegRecord` per leg; `recordKind` = `FINAL` (exactly one intended per leg)
or `INTERIM` (optional, long calls, `recordVersion` increasing; only if OD-B06 enables
re-authorization). Durations are **raw integer milliseconds** (`setupMs`, `ringMs`, `talkMs`) with
UTC timestamps at millisecond precision (`invitedAt`, `progressAt?`, `answeredAt?`, `endedAt`).
**No rounding at the edge** — rounding exists only in rating.

**Pipeline.**
1. Kamailio `acc` writes the leg record (JSON lines) to a **local durable spool** on the SIG node
   (fsync on rotate; spool size alarm; never deleted before ack).
2. A shipper sidecar batches records (≤ 500 or ≤ 1 s, whichever first — engineering default for
   review) to `POST /v1/edge/cdr-batches` over mTLS.
3. The edge-gateway validates each record against the schema, then in **one transaction per batch**:
   inserts the dedup guard row (`ON CONFLICT DO NOTHING`), inserts the raw record into the
   partitioned store, writes an outbox row (`cdr.recorded`). It returns a **per-record result**:
   `ACCEPTED`, `DUPLICATE` (same key, same content hash), `CONFLICT` (same key, different hash →
   quarantined, CRITICAL alert, never overwritten), `REJECTED` (schema/validation; quarantined with
   reason). The shipper deletes from the spool only `ACCEPTED`/`DUPLICATE`/`CONFLICT`/`REJECTED`
   acknowledged records — i.e. everything the server has durably taken custody of.
4. Rating and settlement are **asynchronous workers** off the outbox (constitution: no heavy work on
   request threads).

**Ordering.** No ordering is guaranteed between records or between records and events. Consumers
are order-independent: a `FINAL` supersedes any `INTERIM` for the same leg regardless of arrival
order; an `INTERIM` arriving after its `FINAL` is stored and ignored for rating.

**Late and duplicate handling.**
- *Duplicate:* `DUPLICATE` ack, no side effect (the dedup guard is the D4-style non-partitioned
  table, so the check works across partitions).
- *Late relative to the reservation* (hold already expired/released): rated normally; settlement
  follows ADR-0022 F5 (settlement exception, never a silent negative balance).
- *Late relative to a closed rating/billing period:* the record is preserved and rated; how it is
  billed (next period vs re-open vs write-off) is **OD-C09**. The *late window* length is OD-C09 too.
- *Orphan* (no matching admitted session): stored, flagged `ORPHAN`, CRITICAL fraud signal (ADR-0032
  EP8), never rated until resolved.
- *Clock skew:* records with `endedAt < invitedAt`, negative durations or timestamps beyond a
  tolerance from `receivedAt` are `REJECTED` to quarantine (tolerance = engineering default 300 s,
  for review).

**Partition-ready schema.** See `docs/telecom/CDR_SCHEMA_PROPOSAL.md`: monthly `RANGE` partitions on
`started_at`, PK `(started_at, id)`, non-partitioned dedup guard, tenant-owned rows with `tenant_id`
(RLS-ready per ADR-0030), quarantine table, ingest-batch table. **No migration is created.**

### 4. Tariff architecture

Concepts (new, platform-authored; tenants read the tariff assigned to them):

- **Tariff** — a named price plan in **one currency** (no FX; OD-C10 if multi-currency is needed).
- **TariffVersion** — immutable once `PUBLISHED`; `DRAFT → PUBLISHED → RETIRED`; `effectiveFrom`
  (and implicit end = next version's start). Publishing is maker-checker (ADR-0024 pattern, proposed
  keys `tariff.read`, `tariff.manage`, `tariff.publish` — PLATFORM only; WS-E review).
- **TariffRate** — rows of a version: `direction` (`OUTBOUND` | `INBOUND`), `match` (E.164 digit
  prefix, longest-prefix wins, exact preferred — identical semantics to LCR 12J-8), optional
  `destinationGroup`, **`ratePerMinuteMicros`** (integer, string-encoded on the wire), optional
  **`connectFeeMicros`**, and a reference to a **RatingPolicy**.
- **RatingPolicy** — a versioned, immutable parameter set holding **all** rounding/increment rules.
  Fields exist; **values are owner decisions**:
  `minimumBilledSeconds` (OD-C02), `initialIncrementSeconds` / `subsequentIncrementSeconds`
  (OD-C02), `subSecondMode` (how raw ms become seconds: OD-C03), `residualMicrosMode` (how a
  fractional micro is resolved: OD-C03), `chargeUnanswered` / `chargeFailedAfterAnswer` (OD-C04),
  `ratingTimeBasis` (`ANSWERED_AT` \| `INVITED_AT` — which instant selects the effective version,
  OD-C02).
- **TariffAssignment** — `BillingAccount` → `Tariff`, effective-dated, audited.
- **Buy side:** carrier cost (`LcrRoute.costMicros`, 12J) stays a **route-selection** input. A
  carrier `RateDeck` for margin/reconciliation is a later concept (OD-C11); it never prices a customer.

### 5. Rating contract

Rating is a **pure, deterministic, integer-only function** (the `decideFraud` precedent):

```
rate(RatingInput, TariffVersionSnapshot, RatingPolicySnapshot) -> RatingResult | RatingError

RatingInput   = { callSessionId, callLegId, direction, destinationE164, answered: bool,
                  talkMs: int>=0, invitedAt, answeredAt?, currency }
RatingResult  = { billedSeconds: int, connectFeeMicros: int, durationChargeMicros: int,
                  totalChargeMicros: int, matchedPrefix, tariffVersionId, ratingPolicyId,
                  ratingFunctionVersion, inputsHash }
RatingError   = NO_TARIFF_ASSIGNED | NO_RATE_FOR_DESTINATION | CURRENCY_MISMATCH | OVERFLOW
```

Structure only (every symbol in `⟦ ⟧` is an open owner decision):

```
billedSeconds        = Increment⟦minimum, initial, subsequent⟧( ToSeconds⟦subSecondMode⟧(talkMs) )
durationChargeMicros = Resolve⟦residualMicrosMode⟧( ratePerMinuteMicros * billedSeconds / 60 )
totalChargeMicros    = (answered or ⟦chargeUnanswered⟧ ? connectFeeMicros : 0) + durationChargeMicros
```

- All arithmetic in `BigInt`; the division by 60 is the *only* place a fraction can arise, and how it
  resolves is policy. Overflow is checked against the ledger's BIGINT bound → `OVERFLOW` (exception,
  never truncation).
- **Reproducibility:** same input + same snapshots ⇒ same result, byte-for-byte. `inputsHash`
  (SHA-256 of canonical input + snapshot ids + function version) makes re-rating auditable. A
  re-rate never edits a result; it creates a new `ratingId` and, if it changes money, a compensating
  path via settlement (ADR-0022: history is never edited).
- **Inverse (duration cap):** `maxBillableSeconds(heldMicros, rate, policy)` = the largest
  `billedSeconds` whose `totalChargeMicros ≤ heldMicros`, computed by the same functions (monotonic
  search, no inverse float). ADR-0032 EP3 uses it: `maxDurationSeconds` never permits a charge above
  the hold.

### 6. Usage reservation contract (interface only; implementation = WS-A ADR-0035, reserved)

Operations the call path needs from billing (all idempotent, all under the ADR-0022 D3 row lock,
off-ledger per D2):

| Operation | Idempotency key | Inputs | Result |
|---|---|---|---|
| `reserve` | `usage:{callSessionId}` | tenant, billingAccountId, currency, `amountMicros`, `ttlSeconds` | `RESERVED{reservationId, expiresAt}` \| `INSUFFICIENT_FUNDS` \| `CREDIT_EXHAUSTED` \| `ACCOUNT_NOT_ACTIVE` \| `UNAVAILABLE` (→ DENY) |
| `extend` (only if OD-B06) | `usage:{callSessionId}:ext:{n}` | additional `amountMicros` | `EXTENDED` \| denial |
| `release` | `usage:{callSessionId}:release` | — | `RELEASED` (no-op if already closed) |
| `settle` | `usage-settle:{callSessionId}:{callLegId}` | `ratingId`, `totalChargeMicros`, currency | `SETTLED{ledgerTransactionId}` \| `SETTLEMENT_EXCEPTION{reason}` (F5) |

- **Sizing is open (OD-C05):** the contract accepts `amountMicros` from a sizing policy; candidate
  shapes (fixed duration window × rate; available-headroom-bounded; per-destination floor) are listed
  in the owner-decision file, **none chosen**.
- **TTL is open (OD-C06)** — ADR-0022 decision 3 already requires it to be configurable.
- Composition order and compensation are ADR-0022 "Fraud ↔ billing coordination" unchanged.

### 7. Settlement contract (interface only)

- Trigger: a `RatingResult` for the **billable leg(s)** of a session (which legs are billable —
  ingress, answered egress, or both for inbound DID usage — is OD-C07).
- One settlement per (`callSessionId`, `callLegId`), idempotency key as above; the ledger posting
  itself (debit customer funds / credit revenue, posting-matrix entry under BA-11) is **WS-A /
  owner-approved**, not designed here (OD-C12).
- **Timing is open (OD-C08):** per-call near-real-time after rating vs periodic batch; postpaid
  accrual vs invoice-time. The contract supports both (async worker; idempotent).
- Four states kept distinct (ADR-0022 F5): rated obligation, collected charge, uncollected/disputed
  charge, settlement exception.
- Reconciliation (detective): admissions ↔ sessions ↔ CDRs ↔ ratings ↔ settlements ↔ fraud and
  billing holds; every mismatch class is a named exception, never silently corrected.

## Step 13 proposed directions (Proposed amendment — NOT accepted)

- **Status:** Proposed amendment, 2026-12-15 (Step 13, Priority 3). This ADR stays **Proposed**.
  Nothing below accepts an OD row, chooses a monetary value, or authorizes a migration, code or contract
  merge. The only accepted item it relies on is the owner-approved OD-C17 **design direction**, quoted
  verbatim below.
- **Design documents (Proposed):** `docs/telecom/CUSTOMER-SELL-TARIFF-FOUNDATION.md` (tariff model,
  the seven separate money quantities, OWNER-UNDECIDED parameter list) and
  `docs/telecom/RESERVATION-RENEWAL-DESIGN.md` (root cause of the non-extendable fraud hold, renewal
  protocol, synthetic load harness and pass criteria).
- **Option text** below is quoted from `docs/telecom/WS-BC-OWNER-DECISIONS.md` §C. That file gives
  candidates as quoted text, not option letters; no option id is introduced here.

### OD-C01 — rating source

- **Row (verbatim):** "Primary rating source (TELECOM UNKNOWN #4 / DB-005)"; candidates "edge-produced
  leg records (carrier CDRs for reconciliation) / carrier CDRs / both with a precedence rule".
- **Owner's stated direction:** trusted edge-generated call records as the rating source.
- **Matching option:** "edge-produced leg records (carrier CDRs for reconciliation)" — the same as §3
  above. Clean match; no option text change.
- **Precondition to record with any acceptance:** "trusted" means *authenticated and threat-modelled*,
  not *already trusted*: no edge record becomes a money input until the edge node principal (F-BC-04,
  `docs/telecom/EDGE_SERVICE_PRINCIPAL_PROPOSAL.md`), OD-B09 / OD-B11 / OD-B12 and P-6 (edge threat
  model and pen-test) are closed. Carrier CDRs remain reconciliation evidence only (ADR-0028 pattern).

### OD-C17 — mandatory server-computed estimate

- **Row (verbatim):** "Is `estimatedCost` mandatory on enforcing authorization?"; candidates "required
  (as proposed; a missing value holds 0 today and disables spend caps for that call) / optional with a
  policy-defined default (a monetary policy — owner)".
- **Accepted design direction (owner-approved earlier; preserved verbatim):** "A valid and sufficiently
  fresh cost estimate must be available before a billable prepaid call is admitted. Missing, invalid,
  stale or unsupported estimates must not silently become zero-cost calls. Fail closed for billable
  prepaid admission when required rating information is unavailable."
- **Owner's stated direction:** mandatory, **server-computed** estimate; a missing, invalid or stale
  customer sell tariff **DENIES** billable prepaid admission; caller-supplied monetary estimates are
  never trusted; missing pricing is never converted to zero.
- **Matching option:** "required". Partial match: the option answers *whether* an estimate is required,
  not *who computes it*. On the admission and renewal paths the estimate is computed by the control
  plane from the assigned, published customer sell tariff and `RatingPolicy`
  (`CUSTOMER-SELL-TARIFF-FOUNDATION.md` §6); the edge request carries no amount.
- **Text corrections (this amendment):**
  1. The candidate wording "disables spend caps for that call" is imprecise for the code on `main`.
     As built, a missing estimate is held as 0 (`apps/api/src/fraud/authorization/call-authorization.service.ts:145`)
     and evaluated as 0 (`apps/api/src/fraud/authorization/fraud-decision.ts:189`): the **per-call**
     cap can never trigger for that call (`:190-194`), and the **period** caps count the call as 0, so
     they still deny only when the already-reserved total exceeds the cap (`:201-207`; post-commit check
     `call-authorization.service.ts:169-177`). An omitted estimate and an explicit 0 also fingerprint
     identically (`:101`). The corrected wording is recorded in `WS-BC-OWNER-DECISIONS.md`.
  2. `WS-BC-OWNER-DECISIONS.md` said "none decided" for C17 although the design direction above is
     owner-approved; it now records the direction (the row itself stays open).
  3. `docs/contracts/proposals/fraud-call-authorization.v1.proposal.yaml` Part B `estimatedCost`
     ("How the caller sizes the estimate is a reservation-sizing policy (OD-C05)") assumes the caller
     computes the estimate. That file is outside this change's lease; the intended replacement text is
     carried in the Step 13 report for its owner.
- **Scope note:** the existing tenant route `/v1/fraud/authorize` keeps its optional estimate until a
  separately authorized fraud-plane change (OD-C15 / OD-C16); it is not an admission path for billable
  calls.

### OD-C05 — renewable reservation, subject to demonstrated safe enforcement

- **Row (verbatim):** "Reservation sizing"; candidates "fixed duration window × rate / bounded by
  available headroom (cap derived from balance) / per-destination floor / combination; with or without
  re-authorization (OD-B06)". Linked: OD-B06 "Mid-call re-authorization (EP4)", candidates "off (single
  hold sized for the whole call, cap = hold) / on (periodic extension)", "needs OD-C05 first".
- **Owner's stated direction:** a renewable reservation model, **subject to demonstrated safe
  enforcement**. **The 60-second window is NOT accepted.**
- **Matching options:** "fixed duration window × rate" + "with … re-authorization (OD-B06)" + OD-B06
  "on (periodic extension)". "Rate" means the customer **sell** rate. "Fixed" means one window length
  per segment, held as a configurable value (OD-C06 / ADR-0022 decision 3), not one value for all time.
- **Confirmed limitation:** the built fraud hold cannot be extended (seven structural causes R1–R7,
  `RESERVATION-RENEWAL-DESIGN.md` §2, e.g. the fixed 6 h TTL at `call-authorization.service.ts:67-68`
  and the estimate-bound replay fingerprint at `:96-104`). Renewal needs the parent-plus-segment model
  in that document for **both** the fraud `SpendReservation` and the financial `UsageReservation`,
  which remain separate records.
- **"Demonstrated safe enforcement"** is defined as the §8 harness pass criteria of
  `RESERVATION-RENEWAL-DESIGN.md` (zero I1–I8 invariant violations; lead time covering measured p99.9
  renewal latency and teardown latency; hot-account throughput; kill-switch and drain bounds). No
  window value is proposed; candidates to evaluate are owner-supplied.
- **ADR-0032 text affected on acceptance:** fail-closed matrix "Control plane unreachable mid-call"
  (`0032:143`), §8 "admitted calls run to their cap" (`0032:239`) and EP4 (`0032:156`).

### OD-C06 — reservation TTL

- **Row (verbatim):** "Reservation TTL"; "value(s) per account type; relation to `maxDurationSeconds`
  (ADR-0022 decision 3 requires configurability)". The row lists **no** further candidates.
- **Framings from the launch decision package** (`RATING-DECISION-PACKAGE-2026-12-14.md` §4.1, a
  checkpoint document, not a repository option list): "fixed per account type; derived from the granted
  `maxDurationSeconds` plus a margin; configurable per account".
- **Recommendation (not accepted):** derive each hold's expiry from the **granted cumulative cap**:
  `answeredAt + current funded cap + margin`, recomputed on every renewal, for both the usage hold and
  the fraud hold; the 6 h constant (`call-authorization.service.ts:67-68`) is replaced on the renewal
  path. The margin value, and any per-account-type variation, are OWNER-UNDECIDED. Reason: with renewal,
  a fixed TTL is either shorter than a funded call (holds expire under live calls) or far longer than a
  window (leaked holds lock headroom); a cap-derived TTL is neither, and it satisfies ADR-0022
  decision 3 ("no universal hard-coded six-hour TTL").

### Owner acceptance questions (exact; answer A = accept, O = other quoted option, D = defer)

| Q | Question |
|---|---|
| Q1 | OD-C01: accept "edge-produced leg records (carrier CDRs for reconciliation)" as the primary rating source, with the precondition that no edge record becomes a money input until F-BC-04, OD-B09, OD-B11, OD-B12 and P-6 are closed? |
| Q2 | OD-C17: accept "required", clarified as: computed server-side from the assigned, published customer sell tariff and `RatingPolicy`; never taken from a caller or the edge; a missing, invalid, stale or unsupported sell tariff DENIES billable prepaid admission and renewal; never converted to zero? |
| Q3 | OD-C05 + OD-B06: accept "fixed duration window × rate" (customer sell rate, configurable window) "with … re-authorization", OD-B06 "on (periodic extension)", as a design direction only, with no window value accepted until the `RESERVATION-RENEWAL-DESIGN.md` §8 pass criteria are met with EXECUTED evidence? |
| Q4 | When funds or headroom cover less than one full window at renewal: end the call at the current cap, or grant a partial final segment? |
| Q5 | Control-plane outage during prepaid calls: accept fail-closed (every live call ends at its current funded cap, i.e. within about one window)? For postpaid, is any grace allowed, and if so under which explicit credit-exposure limit? |
| Q6 | OD-B08 ("block new calls only / also tear down live calls"): which option? Renewal follows it — under "block new calls only" the kill switch does not deny renewals. |
| Q7 | For a release that is not mixed-version safe (`RUNBOOK_DEPLOY_ROLLBACK.md` §5A/§7A): accept that live calls end at their current cap during the drain, or require a separate design for renewals that survive the drain? |
| Q8 | OD-C06: accept the rule "expiry = answer time + current funded cap + owner-set margin, recomputed on each renewal, for both usage and fraud holds", leaving the margin value open? |
| Q9 | Must the fraud and usage segment amounts always be equal (same server estimate), or may they differ? |
| Q10 | Which candidate window values and lead times should the harness evaluate, and what thresholds apply to the §8.5 safety margin, false-teardown rate, kill-switch propagation and drain duration? |
| Q11 | Values for maximum call duration and per-account exposure limits (ADR-0022 decision 3), required before any window is accepted? |
| Q12 | Authorize a separate fraud-plane slice for F-S13-RR-01 (spend gauge released into the wrong UTC window) and the expiry re-check needed before any renewal implementation? |
| Q13 | Accept `CUSTOMER-SELL-TARIFF-FOUNDATION.md` (seven separate quantities; platform-authored, versioned, effective-dated tariffs; session pinning) as design direction, with every parameter in its §9 left undecided? |
| Q14 | Billing account without a tariff assignment: deny billable calls (no default tariff), or assign a default tariff (whose values are then an owner decision)? |

Dependency order: Q1 → Q2, Q13, Q14 → OD-C02/C03/C04/C07/C10 values → Q3, Q8, Q9 → Q4–Q7, Q11 → Q10
→ harness run → window decision. Q12 is independent and can be answered first.

### Owner decisions 2026-12-19 (recorded; this ADR stays Proposed)

- **Source:** the owner's instruction of 2026-12-19, transcribed verbatim in
  `portal.telvyn-launch\checkpoints\STEP13-OWNER-DECISIONS-2026-12-19.md` (section "PR #69"). The
  quotations below are the owner's words from that transcription.
- **What this records:** policy and design directions. It does **not** accept this ADR, ADR-0032 or
  any OD row as a whole, does not authorize a migration, code or contract merge, and chooses **no**
  value. Each implementation slice needs its own authorization (list:
  `docs/telecom/RESERVATION-RENEWAL-DESIGN.md` §12).
- **Status codes:** ACCEPTED (direction) = design direction, nothing built or activated;
  ACCEPTED (rule) = a behavioural rule the implementation must follow; NOT ACCEPTED = the proposed
  answer was refused; PENDING VALUE = a value the owner has not set.

| Q | Owner's words (2026-12-19) | Status | Still pending |
|---|---|---|---|
| Q1 | "accept authenticated edge-produced call records as the rating source, keeping the edge-security and pen-test prerequisites." | ACCEPTED (direction) | F-BC-04, OD-B09, OD-B11, OD-B12, P-6 must close before any edge record becomes a money input |
| Q2 | "accept mandatory server-generated estimates; missing, invalid or stale pricing denies billable prepaid admission." | ACCEPTED (rule) | — (tariff values: Q13) |
| Q3 | "accept the renewable reservation architecture as design direction only. No production duration is approved." | ACCEPTED (direction) | reservation window / duration: PENDING VALUE |
| Q4 | "terminate at the current funded cap if renewal cannot be authorized." | ACCEPTED (rule) | — (no partial final segment) |
| Q5 | "prepaid calls terminate at their cap during a control-plane failure. No additional postpaid grace period; postpaid exposure policies are subject to their own acceptance." | ACCEPTED (rule) | postpaid exposure policy: PENDING VALUE (own acceptance) |
| Q6 | "the global kill switch terminates live calls. Prepare authorized tenant-scoped termination with strict isolation, explicit permissions and audit, and verify it cannot affect other tenants." | GLOBAL: ACCEPTED (rule). Tenant scope: ACCEPTED (direction), prepare only | tenant-scoped termination design and isolation evidence (design note below); nothing implemented |
| Q7 | "during the initial Beta deployment drain, end live calls at their cap. Preserve the drain and rollback runbook." | ACCEPTED (rule), initial Beta | runbook §5A D3 wording changes only when renewal ships |
| Q8 | "accept answer time + authorized cap + safety margin as the expiry direction. The margin stays pending measurement; expiry must never come before exposure is resolved." | ACCEPTED (rule) | safety margin: PENDING VALUE (after measurement) |
| Q9 | "NOT accepted as mandatory equality." Invariant analysis requested. | NOT ACCEPTED (mandatory equality) | analysis and recommendation: `RESERVATION-RENEWAL-DESIGN.md` §11 (Proposed) |
| Q10 | "synthetic benchmark candidates of 15, 30, 60, 120 and 300 s are TEST VALUES ONLY, not accepted windows." | PENDING VALUE | production windows, lead times, thresholds; benchmark plan `RESERVATION-RENEWAL-DESIGN.md` §13 (NOT RUN) |
| Q11 | "production maximum duration and exposure limits stay pending; use synthetic limits in isolated tests." | PENDING VALUE | maximum call duration; per-account exposure limits |
| Q12 | "accept a separate fraud expiry re-check remediation slice, keeping the #75 counter fix. No fraud-policy change without authorization." | ACCEPTED (direction): separate slice | slice not built; #75 (`1f421b8`) F-S13-RR-01 fix preserved |
| Q13 | "accept the customer tariff foundation architecture, versioned and effective-dated. Commercial values remain unapproved." | ACCEPTED (direction) | every `CUSTOMER-SELL-TARIFF-FOUNDATION.md` §9 parameter: PENDING VALUE |
| Q14 | "refuse billable calls with no valid tariff; no silent default and no zero-cost fallback." | ACCEPTED (rule) | — (no default tariff exists or is to be created) |

**Explicitly pending (no value is chosen or implied anywhere in this ADR or its design documents):**
reservation window and duration; the Q8 safety margin; Q10 production windows (15 / 30 / 60 / 120 /
300 s are **SYNTHETIC BENCHMARK CANDIDATES ONLY**); Q11 maximum call duration and exposure limits;
the postpaid exposure policy; and every tariff or commercial value — customer and carrier prices,
currency, billing increments, minimum charges, rounding.

**Owner's closing directions (verbatim):** "Do not invent customer or carrier prices, currency, billing
increments, minimum charges, rounding, reservation duration or maximum exposure. Keep fraud and
financial reservations separate. Prioritize the six-hour fixed fraud hold limitation."

**Q6 design note — tenant-scoped termination (prepare only; no implementation in this change).** The
owner's direction is to prepare tenant-scoped termination "with strict isolation, explicit permissions
and audit". Requirements for the future slice:

1. *Strict tenant isolation:* the target tenant is resolved server-side from the authenticated
   context or an explicit platform-scoped target, never from an edge-supplied or free-form value; the
   termination selects calls and holds through the tenant-scoped data path only.
2. *Explicit permission:* a dedicated, deny-by-default permission, distinct from the GLOBAL switch;
   its name and role mapping are fixed in the contract-first OpenAPI change, not here. MFA step-up
   applies as for other call-affecting actions.
3. *Audit:* every activation and deactivation is audited (actor, action, tenant, reason, IP) and
   emits an outbox event.
4. *Must be shown unable to affect other tenants:* negative tests with at least two tenants prove that
   activating tenant A's switch does not deny tenant B's admissions or renewals, does not end B's live
   calls, and does not change B's fraud gauges, concurrent slot or usage holds; positive tests prove
   A's live calls end and A's renewals are denied.

## Consequences

- Stable identities let edge, media, fraud, billing and reporting join on one key
  (`callSessionId`) and one derivable leg key, with no shared sequence or coordination.
- Every monetary behaviour is a versioned `RatingPolicy` snapshot referenced by each result, so a
  later owner decision changes values, not contracts or schema.
- Phase 14 implementation is unblocked *in design* only; build remains gated on OD-C01 (source),
  DB-005 (volume → partition sizing), ADR-0035 (reservations, reserved number) and the OD-C policy values.
- New tables (proposal only): see the schema proposal; new permissions (proposal only):
  `tariff.read|manage|publish`, `cdr.read` (exists) for tenant CDR reads, `cdr.quarantine.manage`
  (PLATFORM).

## Alternatives considered

- **Carrier CDRs as the rating source.** Delays rating to carrier file cadence, ties Telvyn's money
  to each carrier's format, and cannot cover calls the carrier never saw. Kept as a reconciliation
  input; owner may still choose it (OD-C01).
- **Edge-minted `callSessionId`.** Avoids one round-trip dependency but makes an internet-facing
  node the authority for the identity that binds money. Rejected; edge mints only `edgeCallRef`.
- **Unique constraint on the partitioned table for dedup.** PostgreSQL requires the partition key in
  every unique index; `started_at` from a duplicate with a corrected clock would bypass it. Rejected
  for a non-partitioned guard table (ADR-0022 D4 precedent).
- **Rounding at the edge** (billing seconds in the CDR). Loses raw evidence and makes policy changes
  require edge releases. Rejected.
