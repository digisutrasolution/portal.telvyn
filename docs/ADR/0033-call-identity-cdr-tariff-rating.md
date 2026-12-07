# ADR-0033 — Call session and leg identity, CDR delivery, tariff architecture, rating, reservation and settlement contracts

- **Status:** Proposed (WS-C, launch Wave 1, design only — **not accepted**; no migration, no code,
  no posting, no monetary policy chosen)
- **Date:** 2026-12-04
- **Deciders:** Owner (pending). Drafted by WS-C.
- **Related:** ADR-0032 (SIP edge, companion), ADR-0021 (fraud), ADR-0022 (hybrid billing — D2
  off-ledger reservations, D3 row-lock concurrency, D4 idempotency, F5 late CDR), ADR-0023/0025
  (financial trust boundary, process isolation), ADR-0028 (reconciliation precedent: evidence never
  touches the ledger), ADR-0030 (RLS, Proposed), ADR-0034 (WS-A reservations/checkpoints — to be
  written; owns the reservation *implementation*).
- **Proposal artifacts:** `docs/telecom/CDR_SCHEMA_PROPOSAL.md` (partition-ready schema, **not a
  migration**), `docs/contracts/proposals/edge-control.v1.proposal.yaml`,
  `docs/contracts/proposals/usage-rating.v1.proposal.yaml`,
  `docs/contracts/proposals/telecom-events.v1.asyncapi.yaml`,
  owner decisions in `docs/telecom/WS-BC-OWNER-DECISIONS.md` (OD-C…).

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

### 6. Usage reservation contract (interface only; implementation = WS-A ADR-0034)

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

## Consequences

- Stable identities let edge, media, fraud, billing and reporting join on one key
  (`callSessionId`) and one derivable leg key, with no shared sequence or coordination.
- Every monetary behaviour is a versioned `RatingPolicy` snapshot referenced by each result, so a
  later owner decision changes values, not contracts or schema.
- Phase 14 implementation is unblocked *in design* only; build remains gated on OD-C01 (source),
  DB-005 (volume → partition sizing), ADR-0034 (reservations) and the OD-C policy values.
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
