# TS-08 — Call termination: cap expiry, kill switch, re-authorization denial (PROPOSED, design only)

- **Status:** Proposed slice plan. Parent: ADR-0032 §4 (EP3 in-call cap, EP4 re-authorization, EP5
  kill switch on live calls), §5 (`TERMINATED`), `RESERVATION-RENEWAL-DESIGN.md` §5.8/§5.9 (PR #69),
  `RUNBOOK_DEPLOY_ROLLBACK.md` §5A/§7A. Nothing built.

## Goal

Every admitted call ends, at the latest, at its funded cap — enforced locally at the edge with no
round trip — and, where the owner decides so, earlier on kill-switch activation or renewal denial.
Each forced end produces a `TERMINATED` session with a precise `terminationCause`
(`MAX_DURATION | KILL_SWITCH | REAUTH_DENIED | EDGE_ERROR`) and exactly one finalization.

| Trigger | Mechanism | Decided? |
|---|---|---|
| Cap reached (EP3) | Kamailio `dialog` per-dialog timeout = `maxDurationSeconds` from ALLOW; on expiry the edge sends BYE to both sides | ADR-0032 (Proposed); no open OD for the mechanism |
| Renewal denied / not obtained (EP4) | edge keeps the current cap; the dialog timer fires | **OD-B06**, **OD-C05** (TS-11) |
| Kill switch, new calls (EP1/EP2) | htable `ks:*` mirror + authoritative check at admission | built path (fraud kill switch) + C1 mirror |
| Kill switch, live calls (EP5) | control plane → JSON-RPC `dlg.end_dlg` for each affected dialog | **OD-B08** (block new calls only / also tear down live calls) |
| Control plane unreachable mid-call | none needed: cap timer still fires | ADR-0032 §3 matrix |
| Media dead (RTPengine timeout / dialog keep-alive failure) | dialog ended by the edge | TS-02 |

## Preconditions (exact ids)

- ADR-0032 acceptance; TS-01 (dialog module), TS-04 (terminal states), TS-09 (cap derivation).
- EP5: **OD-B08**. Kill-switch maker-checker + step-up: **P-5**.
- Cap derivation from holds: ADR-0033 §5 inverse; teardown guard from measured cap-to-BYE latency
  (`RESERVATION-RENEWAL-DESIGN.md` §8 M6) — the guard value is owner-set after measurement.
- Maximum call duration (absolute ceiling regardless of funds): ADR-0022 decision 3 / ADR-0033 Q11
  (PR #69).

## Interfaces (proposal, versioned)

- **EP5 teardown job** (control plane, async, priority lane): input = kill-switch activation event
  (`FraudEvent` `KILL_SWITCH` already emitted by `kill-switch.service.ts` `recordToggle`), scope
  GLOBAL or TENANT; selects non-terminal sessions in scope; for each, the owning SIG node (and dmq
  peer) receives `dlg.end_dlg(hEntry, hId)` using the `dialogHandle` reported in `call.answered`
  (TS-04 v1.1 field) — or, if that field is not adopted, `dlg.list` filtered by the `cs` dialog
  variable. Proposed typed connector operation: `endDialogs(node, handles[]) -> {ended, notFound, failed}`.
- Edge event on forced end: `call.ended` with `sessionState: TERMINATED` and `terminationCause`.
- CDR: `releasedBy: EDGE_POLICY`, `disposition: TERMINATED`.

## Failure, retry, idempotency

- EP3 is local and requires no network; it is the guarantee. EP5 is best-effort acceleration:
  RPC failure is retried (bounded); a dialog already gone returns not-found (idempotent success).
- dmq-replicated dialogs: the teardown is sent to both the admitting node and its peer; whichever
  holds the dialog ends it; double BYE is harmless.
- A session whose node never confirms the end is caught by TS-12 reconciliation (`dlg.list` vs
  non-terminal sessions) and EP8.
- Finalization exactly once via the TS-04 outbox key, regardless of how many forced-end signals arrive.

## Test strategy (isolated lab, synthetic traffic)

- Cap: SIPp calls admitted with small lab caps (synthetic values, no commercial meaning); measure
  cap-to-BYE latency distribution (M6), assert no CDR `talkMs` exceeds cap + guard.
- Control-plane partition during calls: cut the management network; calls still end at cap.
- Kill switch (only once OD-B08 is decided, both variants can be rehearsed in the lab): activate
  GLOBAL/TENANT during load; measure time to new-call DENY and (EP5 variant) time to last BYE.
- Drain rehearsal: §5A D1–D8 under synthetic load (DEPLOY-DRAIN-001), including D3 counting and the
  §7A rollback path.

## Security and toll-fraud controls

- No unbounded call can exist: the cap is set at admission from held amounts and enforced locally.
- An absolute maximum duration applies even to non-billable calls (inbound, if OD-C07 says
  "not charged") so a stuck dialog cannot run forever.
- EP5 RPC is reachable only on the private management network with mTLS (ADR-0011 allow-list).
- EP8: any CDR with `talkMs` above cap + guard → CRITICAL `FraudEvent` (edge defect or compromise).

## Deploy / drain

- The drain itself uses the global kill switch (§5A D2). Under OD-B08 "block new calls only" live
  calls run to their caps (runbook D3 waits); under "also tear down live calls" D2 ends them — the
  runbook text must then state that activation drops live calls (runbook owner, **F-S13-TEL-05**).
- Changing the cap derivation or teardown guard is a call-admission contract change → §5A / §7A.

## Can start now / blocked on

| Can start now (after ADR-0032 acceptance + slice authorization) | Blocked on |
|---|---|
| EP3 dialog-timer enforcement and cap-to-BYE measurement in the isolated lab; `endDialogs` typed operation design; reconciliation query design | EP5 behaviour: **OD-B08**; kill-switch governance: **P-5**; renewal-denial path: **OD-B06** / **OD-C05**; absolute ceiling: ADR-0022 decision 3 / ADR-0033 Q11; guard value: §8 harness evidence (TS-11) |
