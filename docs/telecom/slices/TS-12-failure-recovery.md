# TS-12 — Failure recovery and reconciliation (PROPOSED, design only)

- **Status:** Proposed slice plan. Parent: ADR-0032 §3 (fail-closed matrix), §4 (EP7 orphan sweep,
  EP8 post-hoc reconciliation), §8 (HA), §9 (drift); ADR-0033 §3 (late/orphan), §7 (reconciliation);
  ADR-0020 (honest health). Nothing built.

## Goal

For every component failure on the call path: a defined effect on new calls (always fail closed), a
defined effect on live calls (bounded by the cap), and a detective control that finds and names every
inconsistency afterwards. Nothing is silently corrected.

| Failure | New calls | Live calls | Recovery / detection |
|---|---|---|---|
| One SIG node lost | SRV/NAPTR or VRRP moves traffic (OD-B02) | dmq-replicated dialogs continue on the peer; others → `LOST` | peer reports with its own `edgeNodeId`; `LOST` sessions settled from CDR if one arrives, else held (OD-C08) |
| Both SIG nodes lost | none (no service) | all `LOST` | spools on disk survive restart; shippers resume; reconciliation |
| RTPengine instance lost | skip instance | media lost for its calls (OD-B02 default) | dialog keep-alive/timeouts end them (`EDGE_ERROR`) |
| edge-gateway / `api` down | DENY (503) | run to cap | admission abandons replayed; outbox resumes |
| PostgreSQL down | DENY (503) | run to cap | events/CDRs held in edge spools; replay after recovery |
| Redis down | DENY (fraud gauges unavailable, fail closed) | run to cap | gauge reconciliation (PR #59 residual: `fraud:conc:{tenant}` has no TTL; automatic reconcile is an open follow-up, `docs/PROJECT_STATE.md`) |
| Management network partition | DENY at the partitioned node | run to cap | drift check after heal; `DEGRADED` until re-verified |
| htable drift / unknown fingerprint | reject all at that node | unaffected | ADR-0013 re-apply + verify |
| Shipper spool full | node `DEGRADED`; proposed: EP1 stops new calls at that node | unaffected | alarm; custody resumes |
| Clock skew on a node | admissions unaffected (server clock) | unaffected | CDRs beyond tolerance → `CLOCK_SKEW` quarantine; NTP alarm |

## Preconditions (exact ids)

- ADR-0032 / ADR-0033 acceptance; TS-01, TS-02, TS-04, TS-05, TS-06, TS-07, TS-08.
- **OD-B01** (sites), **OD-B02** (HA addressing, media replication), **OD-C08** (`LOST` settlement
  timing), **OD-C09** (late window), **OD-C13** (retention of quarantine and evidence), **OD-C14**
  (outbox transport).
- The PR #59 residual in `docs/PROJECT_STATE.md`: `fraud:conc:{tenant}` has no TTL; an automatic reconcile from admitted ACTIVE holds is an open follow-up.

## Interfaces (proposal, versioned)

- **Reconciliation job** `call-recon.v1` (scheduled, read-mostly, writes only exception rows):
  joins admissions ↔ sessions ↔ legs ↔ CDRs ↔ ratings ↔ fraud holds ↔ usage holds ↔ `dlg.list`
  snapshots. Named exception classes (each a CRITICAL or WARNING `FraudEvent` / finance exception):
  `CDR_WITHOUT_ADMISSION` (EP8), `SESSION_WITHOUT_CDR`, `DURATION_OVER_CAP`, `HOLD_WITHOUT_SESSION`,
  `SESSION_NONTERMINAL_PAST_CAP`, `DIALOG_WITHOUT_SESSION`, `DUPLICATE_SESSION_PER_SIP_CALL`,
  `EVENT_GAP`, `RATED_WITHOUT_SETTLEMENT`.
- Node health: `DEGRADED` reasons added to the ADR-0020 model: `HTABLE_DRIFT`, `SPOOL_HIGH_WATER`,
  `SCRIPT_VERSION_UNSUPPORTED`.
- Event: `telecom.edge.config.applied` (AsyncAPI) already carries `APPLY_INCOMPLETE |
  PENDING_RECONCILIATION`.

## Failure, retry, idempotency

- Recovery never re-admits a call and never extends a cap; it only finalizes, releases, or raises an
  exception.
- Reconciliation is idempotent (exception rows keyed by class + entity ids); resolved exceptions are
  closed by an audited, maker-checker action (`cdr.quarantine.manage` proposal), never by deleting
  evidence.

## Test strategy (isolated lab, synthetic traffic)

- Chaos matrix: kill each row's component under SIPp load; assert the new-call and live-call
  behaviour in the table and that every induced inconsistency appears as exactly the expected
  exception class.
- Restart-from-spool: stop the gateway for longer than the batch window, restart, assert zero loss
  and zero duplicates.
- dmq takeover: kill the admitting SIG node mid-call; peer ends the call at cap and emits its events.
- Restore drills align with `docs/deploy/BACKUP_RECOVERY.md` (no production data).

## Security and toll-fraud controls

- Every failure mode is fail closed for admission (no "allow on error" path exists to test).
- EP8 exceptions are CRITICAL alerts routed like 12R-7 fraud alerts.
- Recovery tooling is PLATFORM-only, audited, maker-checker for anything that changes money state.

## Deploy / drain

- The reconciliation job is read-mostly and additive: mixed-version safe. Health-reason additions are
  additive enum values (consumer first). Chaos and drain drills run only in the isolated lab until a
  staging environment exists (DEPLOY-DRAIN-001).

## Can start now / blocked on

| Can start now (after slice authorization) | Blocked on |
|---|---|
| Exception-class catalogue, reconciliation query design, chaos-matrix scripts for the isolated lab | Lab creation; **OD-B01**, **OD-B02**, **OD-C08**, **OD-C09**, **OD-C13**, **OD-C14**; the PR #59 concurrency-gauge reconcile follow-up; upstream slices TS-01/02/04–08 |
