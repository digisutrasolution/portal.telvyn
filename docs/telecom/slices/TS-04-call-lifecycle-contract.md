# TS-04 — Call lifecycle contract (PROPOSED, design only)

- **Status:** Proposed slice plan. Parent: ADR-0032 §5 (session + leg state machines), ADR-0033 §2
  (call-event contract), `docs/contracts/proposals/telecom-events.v1.asyncapi.yaml`
  (`CallEventEnvelope`). Nothing built.
- **Contract proposed (Step 14, 2026-12-20; Proposed, not implemented):**
  [`docs/contracts/proposals/call-lifecycle.v1.1.asyncapi.yaml`](../../contracts/proposals/call-lifecycle.v1.1.asyncapi.yaml), CI source guard
  `apps/api/src/telecom/call-cdr-contracts-proposal.guard.test.ts`. No runtime code, no migration, no value.
- **Lab traffic:** none for the reducer; synthetic SIPp traffic in the lab for end-to-end (TS-01).

## Goal

A single, pure, monotonic **session reducer** and **leg reducer** that the control plane applies to
edge-reported lifecycle events, plus the persisted `CallSession` / `CallLeg` projections they feed.
The reducer decides, for each event: apply, duplicate, buffer (gap), or anomaly. It also emits the
exactly-once **finalization intent** (fraud `complete` / `abandon`) that TS-09 executes.

## Preconditions

- Owner acceptance of ADR-0032 §5 and ADR-0033 §2.
- Persisted projections need a migration: CDR/session tables from `CDR_SCHEMA_PROPOSAL.md`
  (separate migration authorization; partition sizing needs DB-005).
- Outbox transport for the `telecom.call.lifecycle` channel: **OD-C14**.
- `LOST` settlement path: **OD-C08** (settlement timing) — the reducer only marks `LOST` and defers.

## Interfaces (proposal, versioned)

- Inbound: `POST /v1/edge/call-events` (edge-control v1 proposal) — batch ≤ 500, per-event result
  `APPLIED | DUPLICATE | BUFFERED_OUT_OF_ORDER | ANOMALY_RECORDED | REJECTED`.
- Event envelope: `CallEventEnvelope` v1 (`schemaVersion: 1`). Proposed **v1.1 additive** changes,
  each backwards compatible (new optional field or new enum value consumers must tolerate):
  - add `call.admission.requested` to `eventType` (listed in ADR-0033 §2, missing from the AsyncAPI
    enum — **F-S13-TEL-01**);
  - add `call.reauthorized` (renewal outcome, only if OD-B06 is accepted; TS-11);
  - add optional `dialogHandle { hEntry, hId }` on `call.answered` (private network only; consumed by
    TS-08 EP5 teardown).
- Reducer contract:

```
reduceSession(state: SessionState|null, lastSeq: int, ev: CallEvent)
  -> { result: APPLIED|DUPLICATE|BUFFERED|ANOMALY, next?: SessionState,
       finalize?: COMPLETE|ABANDON, anomaly?: { code, detail } }
```

  Terminal states `REJECTED, FAILED, CANCELLED, COMPLETED, TERMINATED, LOST` are absorbing: a second
  terminal or a backwards transition is `ANOMALY` (recorded, never applied).
- Finalization mapping (ADR-0032 §5, unchanged): `REJECTED` (after a hold) / `FAILED` / `CANCELLED`
  → fraud `abandon`; `COMPLETED` / `TERMINATED` / `LOST` → fraud `complete` with the provisional
  cost; billing settlement only from the rated CDR (TS-10).

## Failure, retry, idempotency

- Idempotent on `eventId` (dedup table, TS-06). Monotonic on `sequence` per
  (`callSessionId`, `edgeNodeId`).
- Gap handling: events with `sequence > lastSeq + 1` are buffered for a bounded window (engineering
  default proposed: 30 s, owner review under OD-B05's operational envelope), then applied in order
  if the gap fills, else flagged `EVENT_GAP` and the terminal event (if any) is applied anyway —
  finalization must never wait forever on a lost intermediate event.
- **dmq handover:** after a SIG node loss, the peer reports with its own `edgeNodeId`; sequences are
  per (`callSessionId`, `edgeNodeId`), so the reducer orders per node and merges by state
  monotonicity, not by cross-node sequence.
- Finalization is executed through an outbox row keyed by (`callSessionId`, `finalize`) so the fraud
  call happens exactly once even if the event is re-delivered (TS-06).

## Test strategy (synthetic only)

- Exhaustive transition table test: every (state, event) pair → expected result.
- Property tests: random permutations / duplications of a valid event stream converge to the same
  terminal state and exactly one finalization intent.
- Gap tests: drop one event; drop the terminal event; deliver terminal before `answered`.
- Multi-node: interleave two `edgeNodeId` streams for one session (dmq takeover).
- Integration (DB, isolated test environment): concurrent batches carrying the same events from two
  edge-gateway instances → one projection row, one finalization.

## Security and toll-fraud controls

- A lifecycle event for a `callSessionId` that has no ALLOW admission is an **EP8** signal: stored as
  anomaly + CRITICAL `FraudEvent` (ADR-0032 §4).
- Events from a node that is not the admitting node nor in its recorded dmq group → `REJECTED` +
  security event (same owner check as `RESERVATION-RENEWAL-DESIGN.md` §5.1).
- Tenant is taken from the admitted session row, never from the event.

## Deploy / drain

- Adding enum values is safe only if every consumer tolerates unknown values **before** a producer
  emits them: ship consumer tolerance first, producer second (two releases).
- A change to the state machine or the finalization mapping changes the call-admission contract →
  not mixed-version safe → `RUNBOOK_DEPLOY_ROLLBACK.md` §5A drain and §7A rollback.

## Can start now / blocked on

| Can start now (after ADR-0032 §5 / ADR-0033 §2 acceptance + slice authorization) | Blocked on |
|---|---|
| Pure session/leg reducers, transition-table and property tests, v1.1 envelope proposal text | Persistence: migration authorization + DB-005 (partition sizing); outbox: **OD-C14**; `LOST` settlement: **OD-C08**; `call.reauthorized`: **OD-B06** |
