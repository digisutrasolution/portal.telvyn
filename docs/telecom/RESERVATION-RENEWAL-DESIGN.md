# Reservation renewal design (OD-C05 / OD-B06 / OD-C06) — PROPOSED, design only

- **Status:** **Proposed.** Design and documentation only. Nothing here is accepted, implemented or
  migrated. No reservation window, lead time, TTL, exposure limit or any other monetary or commercial
  value is chosen. **The 60-second window is NOT accepted** and is not assumed anywhere below.
- **Date:** 2026-12-15 (Step 13, Priority 3; AGENT-05/06 with AGENT-10 fraud review).
- **Base:** `main` `81a0ec6`. Every `file:line` below was read at that commit (SOURCE-INSPECTED unless
  marked INFERRED).
- **Parent decisions:** ADR-0033 §6 and its "Step 13 proposed directions" (Proposed amendment);
  ADR-0032 §3/§4 (EP3, EP4, EP5); ADR-0022 D2/D3/D4, owner decisions 3 and 4, F5 and "Fraud ↔ billing
  reservation coordination"; ADR-0021 (fraud). Owner rows: `WS-BC-OWNER-DECISIONS.md` OD-C05, OD-C06,
  OD-B06, OD-B08.
- **Companion:** `CUSTOMER-SELL-TARIFF-FOUNDATION.md` (where the amounts come from).
- **No ADR number is allocated** (ADR numbering 0035–0037 is under review). The billing-gate ADR that
  ADR-0032/0033 formerly called "ADR-0034 (WS-A)" (now reserved as **ADR-0035**, see `docs/ADR/NUMBERING.md`, PR #70) is referred to here as **the billing-gate ADR**.

## 1. Two different holds — never conflated

| | Fraud `SpendReservation` (built) | Financial `UsageReservation` (not built) |
|---|---|---|
| Protects | the tenant's own fraud caps (tenant-authored `SpendLimit` / `VelocityLimit`) | Telvyn's money: prepaid available balance or postpaid credit headroom |
| Authority | PostgreSQL row + Redis hot gauges (`fraud:spend:…`, `fraud:conc:…`) | PostgreSQL only, under the `BillingAccount` `SELECT … FOR UPDATE` lock (ADR-0022 D3); Redis is never the financial authority |
| Amount source today | caller-supplied `estimatedCostMicros`, missing → 0 (`call-authorization.service.ts:145`) | none (not built) |
| Amount source proposed | the same server-computed estimate as the billing hold (OD-C17 direction) | server-computed from the customer sell tariff + `RatingPolicy` |
| Ledger effect | none, ever | none until settlement; settlement posts and closes the hold in one DB transaction (ADR-0022 D2) |
| Key | `callKey` = `"cs:" + callSessionId` (ADR-0033 §1) | `usage:{callSessionId}` (ADR-0033 §1, §6) |
| TTL today | fixed 6 h constant | configurable (ADR-0022 decision 3), value OD-C06 |

A fraud hold says "the tenant allowed this much risk". A usage hold says "Telvyn has set aside this much
of the customer's money". Renewal must extend **both**, in the ADR-0022 composition order (fraud first,
then billing, compensating fraud on billing failure). Neither substitutes for the other: fraud caps are
tenant-set and can be absent, so they can never be Telvyn's exposure control.

## 2. Root cause: why the current fraud hold cannot be extended (SOURCE-INSPECTED)

The limitation is structural, not a missing endpoint. Seven independent properties of the built code
each prevent a hold from growing in amount or lifetime:

| # | Property | Evidence | Effect on a long call |
|---|---|---|---|
| R1 | **The hold lifetime is a compile-time constant fixed at creation.** `CALL_RESERVATION_TTL_SECONDS = 6 * 3600`, commented "max call duration" | `apps/api/src/fraud/authorization/call-authorization.service.ts:67-68`, passed at `:149`; `expiresAt = now + ttlSeconds` computed once at `apps/api/src/fraud/reservations/spend-reservation.service.ts:210` | Nothing ever moves `expiresAt`. A call that outlives 6 h loses its hold while still running |
| R2 | **No operation can change a hold's amount or expiry.** The service's whole surface is `readReserved`, `find`, `reserve`, `admit`, `settle`, `release`, `expireDue` | `spend-reservation.service.ts:143, :153, :169, :252, :289, :308, :329` | There is no extend primitive to call |
| R3 | **One hold row per call key, and a repeat `reserve` returns it unchanged.** `@@unique([tenantId, idempotencyKey])`; `reserve` returns the existing row with `created: false` | `apps/api/prisma/schema.prisma:1285`; `spend-reservation.service.ts:169-171` | Re-reserving under the same key cannot add funds |
| R4 | **The replay fingerprint binds the estimate.** The fingerprint hashes the destination and `String(estimatedCostMicros ?? 0)`; a repeat key with a different fingerprint is 409 `call_key_reused` and alerted | `call-authorization.service.ts:96-104` (estimate at `:101`), checked at `:232-241` | Re-authorizing the same call with a larger amount is treated as key reuse (an attack signal), by design (F-BC-07) |
| R5 | **Finalized holds are terminal.** Status `ACTIVE → SETTLED / RELEASED / EXPIRED`; a replay of a non-ACTIVE key is DENY `DUPLICATE_CALL_KEY` | `schema.prisma:1250-1255`; `call-authorization.service.ts:228-231` | An expired hold of a live call cannot be revived |
| R6 | **The sweeper expires by wall clock, with no liveness signal.** `expireDue` selects `status = ACTIVE AND expiresAt <= now` and returns the spend gauge and the concurrent slot | `spend-reservation.service.ts:329-343`; `apps/api/src/fraud/maintenance/fraud-sweeper.service.ts:38-48` | At 6 h the live call's slot and spend are returned: the tenant's `CONCURRENT_CALLS` and period caps under-count a call that is still running |
| R7 | **The gauges are symmetric only because `amountMicros` never changes.** `reserve` raises the gauge by `amountMicros` before the row exists; every finalizer lowers it by the row's `amountMicros` | raise `spend-reservation.service.ts:183-198`; lower `:294`, `:313`, `:339` via `releaseGauge` `:351-362` | Any in-place amount change that does not move the gauge in the same step breaks the gauge invariant |

**Consequence today (INFERRED):** there is no live traffic and no edge, so nothing enforces a call
length. If a call ran longer than 6 h on the current path, its fraud hold would be swept while the call
continued: the concurrent-call cap and the period spend caps would stop counting it, and the caller's
later `complete` (`call-authorization.service.ts:211-216`) would see `ALREADY_EXPIRED` and return
nothing. That is the confirmed "cannot be extended for long calls" limitation. A single hold sized for
the whole call (OD-B06 off) avoids R1–R7 only by holding the maximum call cost up front.

### 2.1 Related finding raised while inspecting (not fixed here; fraud-plane slice)

**F-S13-RR-01 — spend gauge released into the wrong window (Medium; latent, no live traffic).** The
spend gauge key has no window identifier: `fraud:spend:{tenant}:{currency}:{DAILY|MONTHLY}`
(`spend-reservation.service.ts:133-135`). Its TTL is set on first hit to the end of the UTC day / month
(`:52-54`, `:192-193`, `:397-405`). `releaseGauge` lowers whatever key exists **now** (`:351-358`). A
hold reserved before 00:00 UTC and finalized after it therefore lowers the **new** day's gauge, which
never counted it: the new window's reserved total is under-counted by up to the hold amount (floored at
0 by `DECR_LUA`, `:56-57`). The same applies at the month boundary. The code comment at `:20` covers
only the over-count direction ("a stuck gauge self-heals on the window roll"). Long holds make this
more likely; a renewal design that adds amounts over time makes it systematic. **Proposed fix
direction (for the fraud slice, not this PR):** window-stamped keys
(`…:DAILY:{yyyymmdd}`, `…:MONTHLY:{yyyymm}`) and each hold (or each renewal segment) records the
window ids it was counted in, so its release lowers exactly those keys.

**F-S13-RR-02 — stale code comment (Low).** `apps/api/src/fraud/kill-switch.service.ts:11-12` says
"NOTHING reads or enforces it at call time yet", but `FraudAuthorizationService.decide` reads both
switches (`apps/api/src/fraud/authorization/fraud-authorization.service.ts:46-47, :80`) and
`decideFraud` denies on them (`fraud-decision.ts:160-165`). Documentation drift only.

## 3. Design goals and invariants

Invariants every renewal design must hold (each is a pass criterion in §8):

- **I1 Funded cap.** At every instant, the edge cap for a call satisfies
  `rate(cap) ≤ Σ usage-hold amounts granted to that call` (ADR-0033 §5 inverse), less an owner-approved
  teardown guard (§5.9).
- **I2 No negative prepaid.** Prepaid available balance (posted − Σ active holds) is never driven below
  zero by a renewal (ADR-0022 decision 4).
- **I3 One slot per call.** A call owns exactly one `CONCURRENT_CALLS` slot from admission to its
  single finalization; renewals never acquire or return a slot.
- **I4 Gauge symmetry.** Every micro added to a spend gauge by a reserve or renewal is removed exactly
  once, from the same window key it was added to.
- **I5 No resurrection.** A finalized or expired hold is never extended.
- **I6 Idempotent decisions.** A retried renewal (same call, same index) returns the original decision
  and never takes a side effect twice.
- **I7 Fail closed.** Any uncertainty (timeout, store outage, unknown session, wrong owner) results in
  no extension; the edge ends the call at its current cap.
- **I8 Server-sized amounts.** No renewal amount, rate or estimate is accepted from the edge or a
  tenant (OD-C17 direction; C17-e).

## 4. Proposed renewal model: parent hold + append-only segments

**Shape (proposal, no migration):**

- The admission hold stays the **parent**: it owns the concurrent slot, the call identity and the
  lifecycle (ACTIVE → SETTLED / RELEASED / EXPIRED). Its `amountMicros` becomes the **cumulative**
  amount held (admission segment + every granted renewal), so a finalizer that lowers the gauge by
  `amountMicros` stays correct (R7).
- Each renewal appends an immutable **segment** row: `(holdId, extensionIndex)` unique, the delta
  amount, the window ids it was counted in (F-S13-RR-01), the new cumulative cap, the outcome
  (`GRANTED` / `DENIED{code}` / `COMPENSATED`), a request fingerprint, the requesting `edgeNodeId`, the
  edge-asserted `elapsedTalkMs` (logged, never trusted for money) and timestamps. Segment 0 is the
  admission itself.
- The same shape applies to both hold types: a fraud segment table beside `SpendReservation` and a
  usage segment table beside the future `UsageReservation`. Names, columns and indexes belong to the
  billing-gate ADR and a fraud-plane slice; nothing is created here.

**Why not the alternatives (INFERRED):**

| Alternative | Problem |
|---|---|
| Re-`reserve` with a new key per window (independent holds) | Each new hold would be `admitted` and therefore slot-owning (`SLOT_OWNING`, `spend-reservation.service.ts:122-124`), so the slot would be returned once per window (breaks I3) unless the slot rules change; nothing ties the holds together for settlement or reconciliation |
| Mutate `amountMicros` / `expiresAt` in place with no history | Loses the audit trail of who extended what and why; a lost response cannot be told apart from a second grant; retries cannot be answered from a stored decision (I6) |
| Re-authorize under the same `callKey` with a larger estimate | Refused by design as key reuse (R4); weakening F-BC-07 is not acceptable |
| Heartbeat that only pushes `expiresAt` | Extends lifetime without funds; violates I1 |

## 5. Renewal protocol

### 5.1 Who may renew (ownership and identity)

- Only the **edge node principal** may renew (`EDGE_SERVICE_PRINCIPAL_PROPOSAL.md`, F-BC-04, OD-B09,
  OD-B12). The tenant-JWT route `/v1/fraud/authorize*` (`authorization.controller.ts:34-35`) never
  renews.
- The request names `callSessionId` (path) and `edgeNodeId`. The control plane resolves tenant,
  billing account, destination, pinned tariff version and policy from the **admitted session**, never
  from the request (ADR-0032 §3: the edge never asserts a tenant).
- **Owner check:** the authenticated node must be the session's admitting node, or a node of the same
  dialog-replication group (`dmq`, ADR-0032 §8) recorded on the session. Anything else → DENY
  `NOT_SESSION_OWNER` + fraud alert.
- Unknown `callSessionId`, a session not in an answered/talking state, or a session whose holds are not
  ACTIVE → DENY (I5, I7).

### 5.2 Request and idempotency

- Contract surface already proposed: `POST /v1/edge/calls/{callSessionId}/reauthorizations` with
  `edgeNodeId`, `extensionIndex` (1..1000), `elapsedTalkMs`
  (`docs/contracts/proposals/edge-control.v1.proposal.yaml:120-152`). No amount field exists and none
  may be added (I8).
- Keys: fraud segment `cs:{callSessionId}:ext:{n}`, usage segment `usage:{callSessionId}:ext:{n}`
  (ADR-0033 §6). Both are server-derived from the path and `extensionIndex`.
- Fingerprint = SHA-256 of `{callSessionId, extensionIndex, edgeNodeId}`. `elapsedTalkMs` is **not**
  part of it: a retry after a lost response may legitimately carry a later value. The first value is
  stored; a differing retry is logged as an anomaly, not a conflict.
- **Ordering:** `n` must equal `lastIndex + 1`. `n ≤ lastIndex` → return the stored decision for `n`
  (replay). `n > lastIndex + 1` → 409 `extension_gap`, no side effect; the edge keeps its current cap.
- **Decisions are stored, including DENY.** A DENY for index `n` is final for that index; the call ends
  at the current cap. Only transient failures (503: store unavailable, lock timeout) are not stored and
  may be retried with the same `n`.

### 5.3 Server sequence (one renewal)

```
1  authenticate edge principal; resolve session; owner check (5.1)        -> DENY on any failure
2  replay check on (hold, n) -> stored decision if present                (I6)
3  re-run fraud controls on the SESSION, not a new call:
     kill switch (GLOBAL, TENANT)  -> semantics per OD-B08 (5.8)
     destination rules             -> re-evaluated against the admitted destination
     PER_CALL cap                  -> against the CUMULATIVE amount after this segment
     period caps                   -> post-commit check, as admission does
     velocity                      -> NOT re-counted (no recordCall, no slot)
4  size the delta server-side: window x pinned sell rate under the pinned RatingPolicy,
   aligned to the billing increment (CUSTOMER-SELL-TARIFF-FOUNDATION.md §6)
5  FRAUD segment:
     a raise spend gauge by delta into the CURRENT window keys (atomic script, as reserve)
     b one DB txn: insert segment(hold, n, GRANTED)  [unique (hold, n)]
                   UPDATE parent SET amountMicros += delta, expiresAt = newExpiry,
                                     lastExtensionIndex = n
                   WHERE id = hold AND status = 'ACTIVE' AND lastExtensionIndex = n-1
                         AND expiresAt > now()                                   (I5)
     c 0 rows updated -> lower own gauge raise; re-read -> replay or DENY
     d period-cap post-commit check; breach -> compensate (5.6) -> DENY
6  BILLING segment (under BillingAccount SELECT ... FOR UPDATE, ADR-0022 D3):
     available >= delta (prepaid) / headroom >= delta (postpaid), per-account exposure limit,
     max call duration, max extensions -> insert usage segment + update usage parent (same guards)
     failure -> compensate the fraud segment (5.6) -> DENY
7  newCap = maxBillableSeconds(cumulative usage hold, pinned rate, pinned policy) - teardown guard
8  store decision; emit call.reauthorized / call.reauthorization_denied (outbox)
9  respond { decision, newMaxDurationSeconds = newCap measured from answeredAt }
```

- The cap is **cumulative from `answeredAt`**, not relative to the response time. A delayed or retried
  response can never grant more talk time than was funded.
- `newExpiry` for both parents = `answeredAt + newCap + TTL margin` (margin = OD-C06, owner). This
  replaces the 6 h constant for calls on the renewal path (R1).
- The fraud and usage segment deltas are both computed from the same server estimate, so they are
  equal by construction. Whether they may ever differ is an owner question (ADR-0033 Q9).

### 5.4 Sweeper and finalizer changes this design requires

- **Expiry must re-check expiry.** Today `expireDue` selects due rows, then `transition` updates with
  a guard on `status` only (`spend-reservation.service.ts:271, :273, :336`). With renewal, a segment
  that commits between the select and the update would be expired anyway. The guarded update must add
  `expiresAt <= now`.
- **Release lowers the windows actually counted.** Finalizers lower each segment's amount from the
  window keys recorded on that segment (F-S13-RR-01, I4).
- **Slot rules unchanged.** Only the parent owns the slot; segments are never slot-owning (I3).

### 5.5 Concurrency

| Race | Outcome under this design |
|---|---|
| Two renewals with the same `n` (retry storm, two instances) | unique `(hold, n)` + guarded parent update: one commits; the other lowers its own gauge raise and answers from the stored decision |
| Renewals `n` and `n+1` in flight together | `n+1` fails the `lastExtensionIndex = n` guard → 409 `extension_gap` or a retry after `n` commits; never both on the same base |
| Renewal vs `complete` / `abandon` | whichever guarded update commits first wins; a renewal after finalization → DENY (I5); a finalization after renewal lowers the new cumulative amount |
| Renewal vs sweeper | guarded expiry with `expiresAt <= now` (5.4): an extended hold is no longer due |
| Many calls of one hot `BillingAccount` renewing together | serialized on the D3 row lock — throughput and lock wait are measured in §8; this is the main scaling risk |

### 5.6 Compensation (fraud granted, billing failed)

No cross-store atomic commit exists or is claimed (ADR-0022 "Fraud ↔ billing coordination"). If step 6
fails after step 5 committed: mark the fraud segment `COMPENSATED` and subtract its delta from the
parent in one guarded DB transaction, then lower the gauge for that segment's windows. If compensation
itself fails (crash), the fraud parent carries an over-count until finalization or expiry: the safe
direction (more denials, never more calls). Reconciliation reports segments whose fraud and usage
outcomes differ.

### 5.7 Failure handling

| Failure | Behaviour |
|---|---|
| Edge → control plane timeout / 5xx / TLS failure | edge retries the **same** `n` until `cap − teardownBudget`; then ends the call at the cap (I7). A late grant on the server only over-reserves; finalization or settlement releases the unused amount |
| Lost response after commit | retry with the same `n` returns the stored decision (I6) |
| Redis unavailable | fraud gauge raise fails → 503 → retry, then the call ends at the cap. Gauge lowering stays best-effort (as today); a missed lower is an over-count |
| PostgreSQL unavailable / lock timeout | 503, nothing stored; same edge behaviour |
| `40001` / `40P01` | bounded retry inside the request (ADR-0022 D3), else 503 |
| One `api` instance dies mid-request | the DB transaction aborts or commits; the retry lands on another instance and replays or completes |
| Control plane fully down | every live call ends at its current cap: total exposure is bounded by one window per live call (§6), and a long outage drops every call within one window (owner trade-off, ADR-0033 Q5) |
| Edge node dies | `dmq` peer may renew (5.1); otherwise the call is `LOST` (ADR-0032 EP8); holds expire at `answeredAt + cap + margin` |

### 5.8 Kill switch, deploy drain and mixed versions

- **Kill-switch semantics on renewal must follow OD-B08** ("block new calls only / also tear down live
  calls"). If OD-B08 = block new calls only, renewals must **not** be denied by the switch — otherwise
  activating it silently tears down every live call within one window. If OD-B08 = tear down live calls,
  renewals are denied and EP5 also ends calls immediately. Until OD-B08 is decided, the renewal path
  cannot be specified completely (ADR-0033 Q6).
- **Renewal is a call-admission contract change and is not mixed-version safe.** An `api` version
  without the segment logic would finalize or expire a renewed hold without the expiry re-check (5.4)
  or the per-window release (I4). The first release that ships renewal, and any later release changing
  it, must use the drain in `docs/deploy/RUNBOOK_DEPLOY_ROLLBACK.md` §5A and the rollback in §7A.
- **Drain interaction (INFERRED):** during §5A D4–D6 no `api` instance serves renewals, so every live
  call ends at its current cap. Under renewal the §5A D3 wait ("count `SpendReservation` rows with
  `status = 'ACTIVE'`") is bounded by about one window plus the lead time, instead of the 6 h TTL the
  runbook cites today. The runbook D3 text ("the sweep expires them after the 6 h TTL") must change when
  renewal ships. Whether a planned deploy may drop live calls this way, or needs a renewal-only path
  that survives the drain, is an owner question (ADR-0033 Q7). The kill switch remains the drain mechanism
  until REL-FREEZE-001 provides a dedicated admission freeze.

### 5.9 Edge termination latency, exhaustion, release, late CDRs, settlement

- **Termination latency.** The cap is enforced by the edge-local `dialog` timer (EP3, ADR-0032 §4), so
  no round trip is involved. The measured cap-to-BYE latency (§8 M6) becomes a **teardown guard**
  subtracted from the funded cap (step 7), rounded up to the billing increment so that overshoot never
  crosses into an unfunded increment.
- **Exhaustion.** Renewal is denied, and the call ends at the current cap, when: funds or credit
  headroom are insufficient for one more segment; the per-account exposure limit would be exceeded;
  the cumulative amount would breach PER_CALL; the maximum call duration (owner value) is reached; or
  `extensionIndex` would exceed the contract maximum (1000). Each has its own DENY code and outbox event.
  Whether a partial final segment may be granted is an owner question (ADR-0033 Q4).
- **Duplicate release.** Unchanged guarded transitions (F-BC-06): the parent leaves ACTIVE once, and
  the cumulative amount is lowered once; a renewal arriving after that is DENY (I5).
- **Late CDRs.** The usage parent stays ACTIVE until the rated settlement or its expiry
  (`answeredAt + cap + margin`). A CDR rated after expiry follows ADR-0022 F5 (settlement exception,
  never a silent negative). Post-close handling remains OD-C09.
- **Final settlement.** One settlement per (`callSessionId`, `callLegId`) (ADR-0033 §7) consumes the
  cumulative usage hold: the rated amount is posted and the hold closed in one transaction; the unused
  remainder is released. A rated amount above the cumulative hold (only possible if I1 failed) settles
  the held amount and records an F5 exception for the excess. The fraud parent is settled to the
  **rated** amount from the server, replacing today's caller-supplied `actualCostMicros`
  (`call-authorization.service.ts:211-212`; `authorization.dto.ts:38`).

## 6. Exposure bound (INFERRED; symbols only, no values)

With window `W`, sell rate `r`, connect fee `f`, `N` concurrent calls on an account:

- per call, at any instant: held ≤ `f + r·W·(k+1)` after `k` renewals; unfunded talk is zero by I1;
- extra exposure renewal adds over a single up-front hold of the same call: at most one segment
  (`r·W`) beyond the talk already funded;
- per account: Σ held ≤ available balance (prepaid, I2) and ≤ the per-account exposure limit (ADR-0022
  decision 3, value open);
- renewal load ≈ `N / W` renewals per second per account (≈ `2N / W` if the lead time is half a
  window), all serialized on one `BillingAccount` row lock.

Shorter windows reduce held amounts and the size of a fraud burst between re-checks, and raise renewal
load and sensitivity to control-plane outages linearly. That trade-off is why the window is chosen
only after the §8 measurements.

## 7. What this changes in other documents (on acceptance only)

- ADR-0032 fail-closed matrix row "Control plane unreachable mid-call … call continues until
  `maxDurationSeconds`" (`docs/ADR/0032-sip-edge-architecture.md:143`) and §8 "admitted calls run to
  their cap" (`:239`): true only if the cap means the **current funded cap**. EP4 (`:156`) moves from
  "off unless approved" to in scope.
- ADR-0033 §6 `extend` row: key pattern unchanged; add the segment model and the stored-decision rule.
- `docs/deploy/RUNBOOK_DEPLOY_ROLLBACK.md` §5A D3: replace the 6 h TTL wording for renewal-path calls.
- Fraud code (separate authorized slice): F-S13-RR-01 window-stamped gauges; expiry re-check (5.4);
  segment table; replace the 6 h constant (R1) with the OD-C06 rule.

## 8. Synthetic load harness and measurement protocol (required before any window is accepted)

**Purpose:** produce evidence that renewal enforces I1–I8 under load and faults, and measure the
latencies that bound the lead time and teardown guard. The harness selects **no** window. The owner
supplies the candidate windows to evaluate; the harness reports results per candidate.

### 8.1 Environment (constraints)

- A disposable, isolated environment classified **test**, built from migrations only; never the
  protected PostgreSQL (5432/5433/5434) or Redis (6379/6380/6381) instances; E2E target guards,
  markers and leases apply (INC-DB-001). No live telecom, no real money, no production data.
- At least **two** `api` instances behind a load balancer (multi-instance behaviour), one PostgreSQL,
  one Redis, the external sweeper on its production cadence.
- Synthetic tenants and billing accounts with synthetic balances; synthetic tariff and policy rows
  with placeholder values clearly marked as test data (the values carry no commercial meaning).

### 8.2 Components

| Component | Role |
|---|---|
| Edge simulator | Emulates N concurrent sessions: admission, answer, renewal at `cap − lead`, retry of the same `n` on timeout/5xx until the teardown budget, local cap timer, BYE, `complete`, CDR emission. Records every request, response, timer and teardown with monotonic timestamps |
| Call-length generator | Duration distributions: fixed, exponential, and a heavy tail containing calls longer than 6 h |
| Fault injector | Latency, jitter, packet loss and partitions on edge↔api; response drop **after** server commit (lost response); Redis kill / failover; PostgreSQL restart and lock contention; `api` instance kill mid-request; clock skew on the simulator |
| Hot-account driver | Many concurrent calls on **one** `BillingAccount` to measure D3 row-lock serialization |
| Kill-switch / drain driver | Activates the GLOBAL / TENANT switch and runs the §5A D1–D8 sequence during load |
| Invariant auditor | Read-only checks during and after each run (8.4) against PostgreSQL and Redis |

### 8.3 Scenario matrix

For each owner-supplied candidate window `W` and lead time `L`:

1. Steady state at several concurrency levels (low, expected peak, 2× peak), spread across many
   accounts.
2. Hot account: all calls on one billing account at expected and 2× peak.
3. Balance exhaustion mid-call (prepaid) and headroom exhaustion (postpaid).
4. Each fault from 8.2 alone, then combined (latency + lost responses + one instance kill).
5. Full control-plane outage lasting `< W − L`, `≈ W`, and `> W`.
6. Kill switch GLOBAL and TENANT under load (both OD-B08 variants, simulated).
7. §5A drain and §7A rollback rehearsal under load (DEPLOY-DRAIN-001).
8. Midnight-UTC and month-boundary crossing with renewals (F-S13-RR-01).
9. Sweeper racing renewals at expiry boundaries.

### 8.4 Measurements

| Id | Metric |
|---|---|
| M1 | Renewal round-trip latency p50 / p95 / p99 / p99.9 / max, per scenario |
| M2 | `BillingAccount` lock wait and transaction time; `40001` / `40P01` retry counts |
| M3 | Renewal throughput (per account and platform-wide) at which M1 p99.9 stays within the budget |
| M4 | False-teardown rate: calls ended at a cap while funds, headroom and caps allowed continuation |
| M5 | Overshoot: talk time beyond the funded cap; billed amount beyond the cumulative hold |
| M6 | Edge cap-to-BYE teardown latency distribution |
| M7 | Kill-switch propagation: activation → last renewal granted, and → last call ended |
| M8 | Drain duration (§5A D2 → D3 complete) under load |
| M9 | Recovery: time after Redis / PostgreSQL restoration until the gauges match the holds |

**Hard invariants (checked continuously and at quiescence):**

- I1: for every call, rated amount ≤ cumulative usage hold, and talk ≤ funded cap + measured guard;
- I2: no prepaid available balance below zero at any sampled instant or at the end;
- I3: `fraud:conc:{tenant}` = count of slot-owning ACTIVE holds per tenant at quiescence;
- I4: each spend gauge = Σ ACTIVE segment amounts counted in that window and currency at quiescence;
- I5: zero segments granted on a non-ACTIVE or expired parent;
- I6: zero duplicate grants for one `(hold, n)`; every replay identical to the stored decision;
- I7: every injected failure resolves to no extension; zero calls continue past an unfunded cap;
- I8: zero amounts accepted from the simulator.

### 8.5 Pass criteria (form fixed here; thresholds owner-set)

1. **Zero violations** of I1–I8 across every scenario and every repetition. A single violation fails
   the candidate.
2. **Lead-time sufficiency:** `L ≥ p99.9(M1) × (1 + allowed retries) + p99.9(M6) + safety margin`,
   measured at 2× expected peak and in the hot-account scenario. The safety margin is owner-set.
3. **False teardown:** M4 under steady state (scenarios 1–2) ≤ an owner-set threshold; under fault
   scenarios M4 is reported, not gated (fail-closed is the expected behaviour).
4. **Hot account:** M2/M3 show the expected peak renewal rate of the largest planned account served
   within criterion 2.
5. **Kill switch and drain:** M7 and M8 within owner-set bounds, and consistent with the decided
   OD-B08 variant.
6. **Recovery:** M9 completes with the I3/I4 auditor clean, without manual gauge resets.
7. **Statistical floor:** each scenario runs at least 100,000 renewals (so p99.9 rests on at least 100
   tail samples) and is repeated 3 times; the worst repetition is reported.
8. **Evidence:** every run is labelled EXECUTED with its commit SHA, environment, parameters, raw
   result files and the auditor output, stored with the launch evidence. A candidate window is
   presented to the owner only with this evidence.

## 9. Residual risks

- **Hot-row serialization** on large single accounts may make short windows infeasible; only M2/M3
  can show this.
- **Mass call drop** on any control-plane outage longer than about `W − L` (fail-closed trade-off).
- **Kill-switch ambiguity** until OD-B08 is decided (5.8).
- **Deploy drain drops live calls** unless the owner accepts it or a renewal-surviving drain is
  designed (5.8).
- **Fraud-plane defects to fix first:** F-S13-RR-01 (window under-count), the expiry re-check (5.4),
  the `fraud:conc` gauge without TTL (PROJECT_STATE Wave 2 residual), the missing estimate defaulting
  to 0 (`fraud-decision.ts:189`, `call-authorization.service.ts:145`).
- **Edge trust:** `elapsedTalkMs` and every CDR field are edge-asserted; carrier reconciliation
  (OD-C01) is the detective control.
- **No harness exists** and nothing above has been executed (NOT RUN).

## 10. Owner questions this design depends on

Listed in ADR-0033 "Step 13 proposed directions" (questions Q1–Q14); the ones specific to renewal are
Q3–Q12 there.
