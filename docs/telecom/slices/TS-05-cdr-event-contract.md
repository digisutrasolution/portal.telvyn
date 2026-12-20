# TS-05 — CDR event contract (PROPOSED, design only)

- **Status:** Proposed slice plan. Parent: ADR-0033 §3 (CDR delivery), `CDR_SCHEMA_PROPOSAL.md`,
  `edge-control.v1.proposal.yaml` (`/v1/edge/cdr-batches`, `CallLegRecord`),
  `telecom-events.v1.asyncapi.yaml` (`telecom.cdr.recorded`, `telecom.cdr.quarantined`). Nothing built.
- **Contract proposed (Step 14, 2026-12-20; Proposed, not implemented):**
  [`docs/contracts/proposals/cdr-events.v1.1.asyncapi.yaml`](../../contracts/proposals/cdr-events.v1.1.asyncapi.yaml), CI source guard
  `apps/api/src/telecom/call-cdr-contracts-proposal.guard.test.ts`. No runtime code, no migration, no value.

## Goal

Durable, effectively-once custody of edge leg records: Kamailio `acc` writes one record per leg to a
local spool; a shipper sends batches; the edge-gateway validates, dedups (TS-06), stores raw records
in the partition-ready store, quarantines bad ones and emits `cdr.recorded` through the outbox. **No
rating and no money in this slice** (TS-10).

## Preconditions

- Owner acceptance of ADR-0033 §3.
- **OD-C01** decides whether these records are the *rating* source; storage and custody do not depend
  on it (carrier CDRs would still need the edge record for EP8 reconciliation). Using them as a money
  input additionally needs F-BC-04, **OD-B09**, **OD-B11**, **OD-B12** and **P-6** closed (ADR-0033
  "Step 13 proposed directions", Q1, PR #69).
- **DB-005** (volume) for partition sizing; **OD-C13** (retention/archive); **OD-C14** (outbox
  transport); **OD-C09** (late window → guard retention).
- Edge principal (F-BC-04 resolution, `EDGE_SERVICE_PRINCIPAL_PROPOSAL.md`) for the ingest route.

## Interfaces (proposal, versioned)

- `POST /v1/edge/cdr-batches` v1: `{edgeNodeId, batchRef, records[1..500]}` → per-record
  `ACCEPTED | DUPLICATE | CONFLICT | REJECTED` + `quarantineReason`
  (`ORPHAN | CONFLICT | SCHEMA | CLOCK_SKEW | NO_PARTITION`). One DB transaction per batch; results only
  after commit.
- `CallLegRecord` `schemaVersion: 1`, `sourceSystem: EDGE`, `recordKind: INTERIM|FINAL`, raw integer
  ms durations, UTC ms timestamps, **no rounding at the edge**.
- Spool format (edge-local, proposal): JSON Lines, one `CallLegRecord` per line, files rotated by size
  or time and fsynced on rotate; file names carry `edgeNodeId` and a monotonic file sequence.
- Proposed v1.1 contract corrections (**F-S13-TEL-02**, README): the `nodeMtls` scheme text says
  "kind SIG or MEDIA", while ADR-0032 §6 and the principal proposal say only `KAMAILIO` nodes call
  the control plane (media relays never do). The CDR route must accept SIG nodes only.

## Failure, retry, idempotency

- The shipper deletes a spooled record only after receiving **any** per-record result for it (the
  server has durable custody). Network error / 5xx / 413 / timeout → keep the record, resend the
  **same `batchRef`** with the same records (TS-07 backoff).
- Batch replay with the same `batchRef` returns the stored per-record results (ingest-batch table).
  A batch is atomic: all results or none.
- Spool full → alarm; Kamailio keeps routing (accounting loss is detected by TS-12 reconciliation as
  "session without CDR") — **open question for owner via P-6 threat model**: whether spool-full
  should instead stop new admissions at that node (fail closed for billing integrity). Proposed
  default: the node reports `DEGRADED` health and EP1 stops admitting new calls at that node when the
  spool crosses a high-water mark (deny-only, monotonic).
- Partition missing for `started_at` → `NO_PARTITION` quarantine (never an insert failure that
  blocks the batch).

## Test strategy (synthetic / isolated lab only)

- Schema conformance: valid and invalid records from fixtures; clock-skew tolerance (engineering
  default 300 s, ADR-0033 §3) boundaries.
- Custody: kill the shipper between send and ack; kill the gateway after commit before response;
  resend → `DUPLICATE`, no second row.
- Conflict: same dedup key, different content → `CONFLICT`, quarantined, CRITICAL, original intact.
- Orphan: record whose `callSessionId` has no ALLOW admission → `ORPHAN` + EP8 alert.
- Lab: SIPp calls through Kamailio `acc` → spool → shipper → gateway; compare SIPp-side call count
  and durations with stored records (± timer resolution).

## Security and toll-fraud controls

- Edge principal only; body `edgeNodeId` must equal the authenticated node (403 + security event).
- Records are evidence: no ledger effect from ingest (ADR-0028 precedent).
- `calledNumber` / `callingNumber` are stored in the CDR store only; masked elsewhere (ADR-0032 §7).
  `sipCallIdSha256` instead of raw Call-ID.
- EP8: orphan records and `talkMs` greater than the granted cap (+ teardown guard) → CRITICAL
  `FraudEvent`.

## Deploy / drain

- Ingest is append-only and additive: mixed-version safe while `schemaVersion` stays 1. A new
  schema version requires the gateway to accept both versions **before** any shipper sends the new
  one. Spools survive gateway deploys (that is their purpose); no drain needed for ingest-only
  releases.

## Can start now / blocked on

| Can start now (after ADR-0033 §3 acceptance + slice authorization) | Blocked on |
|---|---|
| Record schema validator, canonical hashing, shipper spool/ack state machine (pure + file-system tests) | Ingest store: migration authorization + **DB-005**; outbox: **OD-C14**; retention: **OD-C13**; guard retention: **OD-C09**; route auth: F-BC-04 / **OD-B09** / **OD-B11** / **OD-B12**; money use: **OD-C01** + **P-6**; `acc` spool in Kamailio: isolated lab |
