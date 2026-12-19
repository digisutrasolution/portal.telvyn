# TS-09 — Fraud admission integration (PROPOSED, design only)

- **Status:** Proposed slice plan. Parent: ADR-0032 §3 (EP2) / §4 / §6, ADR-0021 (fraud foundation,
  deferred engine-enforcement boundary), `EDGE_SERVICE_PRINCIPAL_PROPOSAL.md`,
  `fraud-call-authorization.v1.proposal.yaml`. Code read (SOURCE-INSPECTED, read-only):
  `apps/api/src/fraud/authorization/call-authorization.service.ts`,
  `authorization.controller.ts` (`@UseGuards(JwtAuthGuard, TenantGuard, PermissionGuard)`, line 35).

## Goal

Make the existing, tested `CallAuthorizationService.authorizeCall` the **single enforcement
chokepoint** for edge calls without a second fraud implementation: a new `/v1/edge/admissions`
handler, authenticated as a **node principal**, resolves ingress → tenant server-side, resolves
targets, calls `authorizeCall` in-process with a system `TenantContext` (`actorType = EDGE_NODE`),
then the billing gate, then computes `maxDurationSeconds`, and returns ALLOW/DENY.

## Preconditions (exact ids)

- ADR-0032 §3/§6 acceptance.
- **F-BC-04** resolved by `EdgeNodeGuard` (principal proposal) → needs **OD-B09** (own process +
  `telvyn_edge`), **OD-B11** (CA / cert lifecycle), **OD-B12** (mTLS terminator). Until OD-B12 is
  built, the null authenticator keeps `/v1/edge/*` closed (fail-closed, testable now).
- **OD-B10** (inbound DID calls through the same gate) and **OD-C07** (billable legs).
- Money shape at the fraud boundary: **OD-C15**, **OD-C16**; F-BC-02 / F-BC-03 still open.
- Estimate: **OD-C17** design direction is owner-approved (server-computed, missing never becomes
  zero); the row and sub-decisions C17-a..e stay open (PR #69). Until a server estimate exists (TS-10
  pure functions + an assigned published tariff), **billable** admission is DENY.
- Billing gate: **P-4** (ADR-0035, reserved; formerly cited as ADR-0034). Until built, chargeable
  calls are DENY `BILLING_GATE_UNAVAILABLE` (ADR-0032 §3 step 4).
- Default thresholds / high-risk destinations / kill-switch maker-checker: **P-5**.
- Kill switch on live calls: **OD-B08** (TS-08).
- Threat model + pen-test before any exposure: **P-6**.

## Interfaces (proposal, versioned)

- `POST /v1/edge/admissions` (edge-control v1): request carries observed facts only (source, transport,
  TLS fingerprint, digest result per **OD-B04**, numbers); **no tenant, no amount**.
- In-process composition (no HTTP call to `/v1/fraud/*`):

```
1 identifyIngress(facts)            -> trunk|carrier|DID -> tenantId    | DENY UNKNOWN_INGRESS
2 resolveTargets(direction, ...)    -> ordered targets (12H–12J config) | DENY NO_ROUTE
3 estimate = serverEstimate(...)    -> Money (TS-10)                    | DENY (C17 direction)
4 fraud = authorizeCall(sysCtx, { callKey: "cs:"+callSessionId, destination, estimate })
                                                                        | DENY <fraud reason>
5 billing = usageReservation.reserve("usage:"+callSessionId, ...)       | DENY + fraud abandon (compensation)
6 cap = maxBillableSeconds(held, pinned rate, pinned policy) - teardown guard
7 persist session (ADMITTED), outbox call.admitted; return ALLOW{callSessionId, targets, cap, media}
```

- **Effective routed destination (F-S13-TEL-08):** step 4 must evaluate the number Telvyn actually
  pays to reach, not only the dialled number. For every target that egresses to a carrier (outbound
  calls, and inbound DIDs routed to a `PHONE_NUMBER` rule or `PHONE_NUMBER` failover), the target's
  normalized E.164 (`egressNumber`, required on every `carrier:` target) is authorized by `CallAuthorizationService`
  (destination rules, geo, per-call/period spend, velocity) before ALLOW; any carrier-bound target
  that was not evaluated, or that DENYs, is removed — and if none remains the call is DENY
  `NO_ROUTE`/`DESTINATION_DENIED`. Delivery to the tenant's own trunk (`trunk:<id>`) is not a
  Telvyn-paid PSTN leg. How holds are sized across several authorized targets (one hold for the most
  expensive target vs. one per attempt) is a monetary policy question for the owner (OD-C05).
- DENY `reasonClass` (`FORBIDDEN | NOT_FOUND | TEMPORARILY_UNAVAILABLE | POLICY`) maps to SIP
  403 / 404 / 503 / 480 — never revealing which control fired. Internal reason codes are logged.
- Finalization: TS-04 intents call `completeCall` / `abandonCall` in-process with the same system
  context; F-BC-05 / F-BC-06 fixes (PR #59, main `17487db`) guarantee single-transition finalization.

## Failure, retry, idempotency

- Admission idempotency key (`edgeNodeId`, `edgeCallRef`) is stored in the same transaction as the
  session row; fraud idempotency is the existing `callKey` replay (fingerprint-checked).
- Compensation: billing DENY after fraud ALLOW → fraud `abandon` in the same request; failure of the
  compensation is retried by the outbox and caught by the EP7 sweeper.
- Any exception, timeout of a dependency, Redis or PostgreSQL unavailability → 503 to the edge →
  SIP 503 (fail closed). There is no degraded "allow" mode.
- 6 h fraud hold TTL (`CALL_RESERVATION_TTL_SECONDS`, `call-authorization.service.ts:68`) bounds any
  leaked hold until TS-11 replaces it on the renewal path.

## Test strategy (synthetic only)

- Unit: composition order (stop at first DENY), compensation, reason-class mapping, no amount accepted
  from the request (`additionalProperties: false`).
- Principal negative tests 1–8 from `EDGE_SERVICE_PRINCIPAL_PROPOSAL.md` §5.
- Integration on an isolated test DB/Redis (never protected ports 5432–5434 / 6379–6381; INC-DB-001
  guards and leases apply): kill switch GLOBAL/TENANT, destination rules, spend per-call/period,
  velocity, concurrency — each reached through `/v1/edge/admissions` with synthetic tenants.
- Lab (TS-01): SIPp INVITEs from a synthetic "customer" trunk → Kamailio → gateway; assert SIP
  response codes per DENY class and that no INVITE leaves the edge on DENY.

## Security and toll-fraud controls

- Toll fraud day one: every call-affecting path passes kill switch, geo/destination, spend, velocity,
  concurrency and balance/credit (billing gate) — **or it is denied**.
- Edge never asserts a tenant; tenant comes from server-side ingress resolution; RLS applies with the
  server-derived tenant (ADR-0030 Proposed; SEC-RLS-001 open).
- `fraud.call.authorize` is never granted to a node principal; `/v1/fraud/*` stays a user route.
- Audit: admissions are recorded as call events + `FraudEvent` on DENY (12R-7 alert path).

## Deploy / drain

- First release that wires `/v1/edge/admissions` and every later change to composition, reason codes
  or caps is a **call-admission contract change → not mixed-version safe** →
  `RUNBOOK_DEPLOY_ROLLBACK.md` §5A drain (global kill switch) and §7A rollback. DEPLOY-DRAIN-001
  (tabletop-only until staging exists) must be rehearsed in the isolated lab first.
- Runbook §5A D3 counts `SpendReservation` ACTIVE rows; once edge sessions exist it must also count
  non-terminal `CallSession` rows (**F-S13-TEL-05**, raised for the runbook owner, not edited here).

## Can start now / blocked on

| Can start now (after ADR-0032 acceptance + slice authorization) | Blocked on |
|---|---|
| `EdgeNodeGuard` with the null authenticator (closed by default) + negative tests; composition skeleton whose billing step returns the specified DENY `BILLING_GATE_UNAVAILABLE`; reason-class mapping | Live mTLS: **OD-B11**, **OD-B12**; process/role: **OD-B09**; inbound: **OD-B10**, **OD-C07**; money shape: **OD-C15**, **OD-C16** (F-BC-02/03); estimate: **OD-C17** row + TS-10; billing: **P-4** (ADR-0035); thresholds: **P-5**; exposure: **P-6** |
