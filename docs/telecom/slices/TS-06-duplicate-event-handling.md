# TS-06 — Duplicate-event handling (PROPOSED, design only)

- **Status:** Proposed slice plan. Parent: ADR-0033 §1 (dedup keys, content hash), §2 (event
  idempotency), §3 (CDR dedup guard); ADR-0022 D4 (non-partitioned idempotency guard precedent).
  Nothing built.

## Goal

One uniform rule for every at-least-once input on the call path, so that a duplicate never takes a
second side effect and a *conflicting* duplicate is never silently accepted:

| Input | Dedup key | Same key + same content | Same key + different content |
|---|---|---|---|
| Admission | (`edgeNodeId`, `edgeCallRef`) | return stored decision + `callSessionId` | 409, never re-decided (edge-control v1) + security event |
| Admission abandon | `edgeCallRef` | 204 no-op | n/a (no content) |
| Lifecycle event | `eventId` | `DUPLICATE` | `REJECTED` + anomaly (an `eventId` reused for a different payload) |
| CDR record | (`sourceSystem`, `callLegId`, `recordKind`, `recordVersion`) | `DUPLICATE` | `CONFLICT` → quarantine, CRITICAL |
| CDR batch | `batchRef` | stored per-record results | 409 (different record set under one `batchRef`) |
| Fraud hold | `callKey = cs:<id>` | stored hold (existing replay) | 409 `call_key_reused` (existing F-BC-07 fix, PR #59) |
| Renewal segment (if OD-B06) | (`callSessionId`, `extensionIndex`) | stored decision | anomaly logged, stored decision returned (`RESERVATION-RENEWAL-DESIGN.md` §5.2) |
| Finalization | (`callSessionId`, `COMPLETE|ABANDON`) outbox key | no-op | second, different terminal → anomaly, never executed |
| Settlement | `usage-settle:{callSessionId}:{callLegId}` | stored result | exception (ADR-0033 §6) |

## Preconditions

- ADR-0033 §1–§3 acceptance. Guard retention must be ≥ the late-CDR window: **OD-C09**.
- Content hashing uses TS-03 `canonicalJson`.

## Interfaces (proposal)

- Guard tables are **non-partitioned** (a partitioned unique index would need the partition key,
  which a skewed duplicate could change — ADR-0033 "Alternatives").
- Insert pattern: `INSERT … ON CONFLICT DO NOTHING RETURNING` inside the same transaction as the side
  effect; on no row returned, read the stored hash and classify DUPLICATE vs CONFLICT.
- Each guard row stores: key, content hash, first-seen `receivedAt`, producing `edgeNodeId`, result.

## Failure, retry, idempotency

- The guard insert and the side effect commit atomically; a crash between them is impossible by
  construction (one transaction). A lost response is resolved by replay (TS-07).
- Concurrent duplicates (two gateway instances): the unique constraint serializes; the loser reads
  the winner's row after commit (READ COMMITTED retry on conflict, bounded).
- Guard pruning after the retention window is a scheduled, audited job; a record arriving after its
  guard was pruned is treated as **late** (OD-C09) and also flagged by reconciliation — never silently
  re-inserted as new money input.

## Test strategy (synthetic only)

- For each row of the table above: same-content replay, different-content replay, concurrent replay
  from two instances (isolated test DB, never protected ports), replay after restart.
- Fuzz: random duplication factor 1–5 over a synthetic stream of 10⁵ events; assert exactly-once side
  effects (counts of holds, finalizations, stored records).
- Pruning boundary: replay just before / just after retention.

## Security and toll-fraud controls

- Conflicting duplicates are attack signals (key reuse, replay with altered destination or duration)
  → CRITICAL alert + quarantine; never overwrite (ADR-0033 §3).
- A duplicate never returns *more* than the original grant (no larger cap, no new target list).

## Deploy / drain

- Guard tables are additive. Changing a dedup key definition is **not** mixed-version safe and must
  not happen while records within the retention window exist (it would split the key space).

## Can start now / blocked on

| Can start now (after ADR-0033 acceptance + slice authorization) | Blocked on |
|---|---|
| Classification library (DUPLICATE / CONFLICT), canonical hash, concurrency tests against an isolated test DB | Guard tables: migration authorization; retention/pruning: **OD-C09**; renewal rows: **OD-B06** / **OD-C05** |
