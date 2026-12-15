# TS-11 — Reservation lifecycle integration (incl. renewal) (PROPOSED, design only)

- **Status:** Proposed slice plan. Parent: ADR-0033 §6 (usage reservation interface) and "Step 13
  proposed directions" (OD-C05 / OD-C06 / OD-C17, Q1–Q14); `RESERVATION-RENEWAL-DESIGN.md` (PR #69,
  Proposed — the authoritative design for renewal; this slice only maps it onto the edge);
  ADR-0032 §4 EP4/EP6/EP7. Billing-gate implementation is WS-A, **ADR-0035 (reserved)**. Nothing
  built. **The 60-second window is NOT accepted** and no window value appears here.

## Goal

Define how the edge-side call lifecycle drives the two separate holds — fraud `SpendReservation`
(built) and financial `UsageReservation` (not built) — through their whole life:

```
admit  -> reserve fraud (cs:<id>) + reserve usage (usage:<id>)         [TS-09]
answer -> (if OD-B06 = on) renew at cap - lead: segment n              [this slice]
end    -> fraud complete/abandon (TS-04 intent); usage release or settle after rating (TS-10)
leak   -> EP7 sweeper expiry; TS-12 reconciliation
```

## Preconditions (exact ids)

- Billing gate: **P-4** (ADR-0035, reserved).
- Single hold vs renewal: **OD-B06** + **OD-C05** (owner direction: renewable, subject to demonstrated
  safe enforcement; ADR-0033 Q3). Window value: none until the `RESERVATION-RENEWAL-DESIGN.md` §8
  harness passes with EXECUTED evidence (Q10).
- TTL rule: **OD-C06** (recommendation, not accepted: expiry = answer time + current funded cap +
  owner-set margin; Q8).
- Kill switch semantics on renewal: **OD-B08** (Q6).
- Shortfall rule (end at cap vs partial final segment): ADR-0033 Q4. Outage policy: Q5. Drain
  policy: Q7. Fraud/usage amount equality: Q9. Exposure limits and max duration: Q11.
- Fraud-plane fixes first: **F-S13-RR-01** (spend gauge released into the wrong UTC window) and the
  expiry re-check (Q12, separate authorized slice).
- Server estimate: TS-10 / **OD-C17**.

## Interfaces (proposal, versioned)

- Edge → control: `POST /v1/edge/calls/{callSessionId}/reauthorizations` (edge-control v1, OWNER-GATED,
  501 until OD-B06): `{edgeNodeId, extensionIndex, elapsedTalkMs}` → `{decision, newMaxDurationSeconds,
  code}`. No amount field, ever (I8).
- Proposed v1.1 response completeness (**F-S13-TEL-03**): add `401`, `403` (`NOT_SESSION_OWNER`),
  `409 extension_gap`, `503` (+ `Retry-After`; nothing stored).
- Edge behaviour: renewal timer at `cap − lead` (lead owner-set after measurement); on ALLOW reset
  the dialog timeout to `newMaxDurationSeconds`; on DENY or give-up keep the current cap (TS-08).
- Event: `call.reauthorized` (TS-04 v1.1) with index and outcome, for reconciliation.
- Control-side sequence and invariants I1–I8: `RESERVATION-RENEWAL-DESIGN.md` §3, §5.3 (not repeated).

## Failure, retry, idempotency

- Keys: `cs:{id}:ext:{n}` and `usage:{id}:ext:{n}`; decisions stored including DENY; `n` must be
  `lastIndex + 1` (TS-06 table).
- Retries of the same `n` until `cap − teardownBudget` (TS-07), then the call ends at the cap (I7).
- Compensation: fraud segment granted, usage segment denied → fraud segment released in the same
  request (design §5.6).
- Control plane fully down: every live call ends within one window (design §5.7) — owner trade-off Q5.
- Edge node lost: dmq peer may renew (owner check §5.1), else `LOST`; holds expire per OD-C06.

## Test strategy (synthetic / isolated only)

- The `RESERVATION-RENEWAL-DESIGN.md` §8 harness is the test strategy: edge simulator, ≥ 2 `api`
  instances, fault injector, kill-switch/drain driver, scenario matrix 1–8, measurements M1–M8, pass
  criteria §8.5 with owner-set thresholds. Synthetic tenants, balances, tariffs, policies only.
- This slice adds lab cases with **real Kamailio dialog timers** (TS-01) driven by SIPp, so the
  measured teardown latency (M6) is from the real data plane, not only the simulator.

## Security and toll-fraud controls

- Only the edge node principal may renew; tenant routes never renew (design §5.1).
- Server-sized amounts only (I8); renewal never acquires or returns a concurrency slot (I3).
- No resurrection of finalized/expired holds (I5); exposure bounded by one window per live call (§6).

## Deploy / drain

- Renewal is **not mixed-version safe** (design §5.8): first release and every change use
  `RUNBOOK_DEPLOY_ROLLBACK.md` §5A / §7A. During D4–D6 no instance serves renewals, so live calls end
  at their current cap — acceptable only if the owner answers Q7 so. Runbook §5A D3 wait text
  ("6 h TTL") must change when renewal ships (runbook owner).

## Can start now / blocked on

| Can start now (after slice authorization) | Blocked on |
|---|---|
| Edge-side renewal timer and dialog-timeout reset logic in the isolated lab against a harness stub that returns stored decisions; harness wiring of real Kamailio | Everything financial: **P-4** (ADR-0035); renewal itself: **OD-B06**, **OD-C05**; TTL: **OD-C06**; kill-switch interplay: **OD-B08**; ADR-0033 Q3–Q11; fraud fixes: **F-S13-RR-01** / Q12; estimate: **OD-C17** |
