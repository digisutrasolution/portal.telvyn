# TS-07 — Retry behaviour (PROPOSED, design only)

- **Status:** Proposed slice plan. Parent: ADR-0032 §3 (fail-closed matrix, admission timing), ADR-0033
  §2/§3 (at-least-once delivery), `RESERVATION-RENEWAL-DESIGN.md` §5.7 (PR #69). Nothing built.

## Goal

A single written retry policy per edge → control-plane channel, so that every retry is either a
replay of the same idempotent request (TS-06) or no retry at all, and so that **no retry can extend
a call beyond what was granted**.

| Channel | Who retries | On what | How | Give-up behaviour |
|---|---|---|---|---|
| C2 admission | edge (Kamailio `http_async_client`) | timeout, 5xx, TLS/connect error | **0 retries proposed** (OD-B05 candidates 0/1); a retry, if any, re-sends the *same* (`edgeNodeId`, `edgeCallRef`) body | SIP 503 to caller, then `abandon` for `edgeCallRef` |
| Admission abandon | edge | timeout, 5xx | async, bounded exponential backoff with jitter, idempotent | logged; orphan hold is caught by EP7 sweeper and TS-12 reconciliation |
| C3 call events | edge event shipper | timeout, 5xx, 503 | same batch, exponential backoff + jitter, cap on in-memory buffer, spill to local spool | after spool high-water mark: node `DEGRADED`, EP1 denies new calls at that node (proposed, deny-only) |
| C3 CDR batches | CDR shipper | timeout, 5xx, 413 (split batch) | same `batchRef` for the same records; 413 → halve batch with **new** `batchRef`s | spool retains records indefinitely until custody; spool alarm |
| Renewal (only if OD-B06) | edge | timeout, 5xx | same `extensionIndex` until `cap − teardownBudget` | call ends at current cap (I7) |
| C1 config push | control plane apply job | timeout | ADR-0013: timeout → `PENDING_RECONCILIATION`, re-dump verify, never assumed applied | node marked drifted/`DEGRADED`; monotonic-deny |
| EP5 teardown RPC (TS-08) | control plane | timeout, error | bounded retries; per-dialog idempotent (`dlg.end_dlg` on a gone dialog is a no-op) | call still ends at cap (EP3) |

## Preconditions

- **OD-B05** (admission timeout 1,000–2,000 ms; edge retries 0/1). Proposed default 1,500 ms / 0.
- **OD-B06** for the renewal row. **OD-C14** for the server-side outbox consumer retries.

## Interfaces (proposal)

- Retry-relevant HTTP semantics, edge-control v1 (proposed v1.1 clarifications — **F-S13-TEL-03**):
  - `503` (and only 503) carries `Retry-After` and means "nothing was stored; same request may be
    retried";
  - `409` is never retried (conflicting key);
  - `400`/`401`/`403`/`413` are not retried as-is;
  - the reauthorization operation is missing `401`, `403`, `409 extension_gap` and `503`; abandon and
    call-events are missing `403` (binding mismatch). These are documentation gaps in the proposal,
    not behaviour changes.
- Backoff parameters (base, factor, cap, jitter) are engineering defaults for owner review under the
  OD-B05 operational envelope; they are **not** monetary policy.

## Failure semantics (invariants)

- **R-1** No retry ever changes an immutable field of the original request (else 409).
- **R-2** A retry after the caller has already received SIP 503 is never made for admission; the
  edge only sends `abandon`. A late ALLOW committed on the server is released by that abandon.
- **R-3** Retries are bounded in time by the call's own cap; nothing retried can lengthen a call.
- **R-4** Server-side retries of `40001` / `40P01` happen inside the request, bounded (ADR-0022 D3),
  else 503.
- **R-5** Shippers never drop a record or event without a server result (custody rule).

## Test strategy (synthetic / isolated lab)

- Fault injector (lab, `tc netem` + response-drop proxy on the private management network only):
  latency above the admission timeout, response lost after commit, connection reset, 503 storms.
- Assertions: exactly one hold per admitted session; every timed-out admission has its abandon
  processed; no session with ALLOW and no finalization after the drain window; shipper spools return
  to zero after recovery; renewal retries never exceed the teardown budget (TS-11 harness).

## Security and toll-fraud controls

- Retry storms are rate-limited per node (principal proposal: per-node QPS, fail closed when Redis is
  down) — a compromised or buggy node cannot amplify load into the fraud plane.
- Admission retries reuse the same `edgeCallRef`; a node that sends a *new* `edgeCallRef` for the same
  SIP dialog would create a second session — detectable by EP8 (two sessions, one SIP Call-ID hash on
  one node within seconds) → alert.

## Deploy / drain

- Changing retry counts or timeouts is configuration, mixed-version safe. Changing which status codes
  are retryable is a contract change → coordinated release (consumer first).

## Can start now / blocked on

| Can start now (after ADR-0032 §3 acceptance + slice authorization) | Blocked on |
|---|---|
| Shipper retry/spool state machine (pure), v1.1 status-code documentation proposal, fault-injector design | Default values: **OD-B05**; renewal retry: **OD-B06**; outbox consumer retries: **OD-C14**; Kamailio-side retry config: isolated lab |
