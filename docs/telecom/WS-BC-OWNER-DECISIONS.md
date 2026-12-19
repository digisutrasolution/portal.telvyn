# WS-B / WS-C — owner decisions required (ADR-0032, ADR-0033)

Status: **OPEN — none decided.** Drafted 2026-12-04 on branch `docs/ws-bc-sip-edge-cdr-contracts`
(base `main` `f32a378`). Owner decision in force: **D2** (Telvyn-operated SIP edge; public-IP
signalling/media; no HTTP proxy; no business logic or static dialplans in media servers).
"Candidates" list the options considered; **no option is chosen or recommended for any monetary
policy** (OD-C02…C09, C12, C17). Where WS-B/WS-C recommend a non-monetary engineering option, it is marked
*proposed default* and still needs approval.

> **Update 2026-12-15 (Step 13, Proposed — no row accepted by this note):**
> - **OD-C17 design direction — owner-approved** (recorded verbatim; the OD-C17 row itself, its form and
>   its sub-decisions stay open): "A valid and sufficiently fresh cost estimate must be available before a
>   billable prepaid call is admitted. Missing, invalid, stale or unsupported estimates must not silently
>   become zero-cost calls. Fail closed for billable prepaid admission when required rating information is
>   unavailable." The OD-C17 candidate text below is corrected to match the code on `main`.
> - The owner's stated directions for OD-C01, OD-C05 (renewable; the 60-second window is **not** accepted),
>   OD-C06 and OD-C17 are mapped to the quoted candidates in ADR-0033 "Step 13 proposed directions", with
>   the exact acceptance questions (Q1–Q14). Designs: `CUSTOMER-SELL-TARIFF-FOUNDATION.md`,
>   `RESERVATION-RENEWAL-DESIGN.md` (this folder). Nothing is decided until the owner answers them.

## A. Prerequisites outside WS-B/WS-C (block any traffic)

| Id | Decision | Owner of design |
|---|---|---|
| P-1 | Launch market(s) → regulatory surface (STIR/SHAKEN, emergency services, porting/LOA, KYC, robocall mitigation) | owner + compliance |
| P-2 | Carrier(s) for termination/origination and DID supply | owner |
| P-3 | Hosting provider / sites (ADR-0031) — must allow direct public IPs and L3/L4-only protection | WS-F |
| P-4 | Billing gate: UsageReservation design + implementation (ADR-0035, reserved; formerly cited as ADR-0034) | WS-A |
| P-5 | Toll-fraud default thresholds, high-risk destination source, kill-switch maker-checker + step-up MFA (open since 12R) | owner |
| P-6 | Edge threat model + pen-test before any public exposure | WS-E |

## B. Edge (ADR-0032) — OD-B

| Id | Decision | Candidates | Proposed default (non-monetary) |
|---|---|---|---|
| OD-B01 | Sites at launch | single site / two sites active-active / active-standby | depends on P-1/P-2 |
| OD-B02 | HA addressing and media failover | DNS SRV/NAPTR across nodes / VRRP floating IP; RTPengine media-state replication yes/no | SRV/NAPTR; no media replication (in-flight media loss on RTPengine failure accepted and documented) |
| OD-B03 | Customer trunk transport | TLS-only / TLS + UDP/TCP fallback; mutual TLS offered yes/no | TLS-only for customers; UDP only to carriers that require it, ACL-bound |
| OD-B04 | Digest authentication for customer trunks | IP-auth only at launch / IP + digest (HA1 pushed to edge from the vault) | IP-auth only at launch |
| OD-B05 | Admission timing envelope | timeout 1,000–2,000 ms; edge retries 0/1 | 1,500 ms, 0 retries (same idempotent request only) |
| OD-B06 | Mid-call re-authorization (EP4) | off (single hold sized for the whole call, cap = hold) / on (periodic extension) | needs OD-C05 first |
| OD-B07 | Volumetric (DDoS) protection for SIP/RTP | none / provider L3/L4 scrubbing preserving source IPs | L3/L4 scrubbing if the host offers it; never an L7/HTTP proxy |
| OD-B08 | Kill-switch effect on in-flight calls | block new calls only / also tear down live calls (EP5) | tear down live calls on GLOBAL; tenant scope owner's choice |
| OD-B09 | Edge-gateway as its own process + DB identity `telvyn_edge` (ADR-0025 pattern) | yes / serve from `api` | own process + own identity |
| OD-B10 | Inbound calls to tenant DIDs | admitted under the same fraud + billing gate / fraud gate only (if inbound is not charged — see OD-C07) | same gate; outcome depends on OD-C07 |
| OD-B11 | Edge node certificate authority + lifecycle | Telvyn private CA / hosting-provider PKI / vault-issued short-lived certs; lifetime; rotation overlap | none (depends on P-3) |
| OD-B12 | Inbound mTLS terminator for `/v1/edge/*` | app-terminated TLS socket / private ingress forwarding a verified fingerprint over an authenticated hop | either, private network only; null authenticator stays until chosen |

## C. Identity, CDR, tariff, rating, reservation, settlement (ADR-0033) — OD-C

| Id | Decision | Candidates (none chosen) |
|---|---|---|
| OD-C01 | Primary rating source (TELECOM UNKNOWN #4 / DB-005) | edge-produced leg records (carrier CDRs for reconciliation) / carrier CDRs / both with a precedence rule |
| OD-C02 | Billing increments and minimums; tariff time basis | `minimumBilledSeconds`, `initialIncrementSeconds`, `subsequentIncrementSeconds` values (e.g. 60/60, 30/6, 1/1, 0 minimum — **examples of shape, not proposals**); `ratingTimeBasis` ANSWERED_AT / INVITED_AT |
| OD-C03 | Rounding | `subSecondMode` (ceil / floor / half-up to the second); `residualMicrosMode` (ceil / floor / half-even / half-up of a fractional micro) |
| OD-C04 | Charging of non-answered / failed attempts | connect fee on unanswered: yes / no; failed-after-answer treatment |
| OD-C05 | Reservation sizing | fixed duration window × rate / bounded by available headroom (cap derived from balance) / per-destination floor / combination; with or without re-authorization (OD-B06) |
| OD-C06 | Reservation TTL | value(s) per account type; relation to `maxDurationSeconds` (ADR-0022 decision 3 requires configurability) |
| OD-C07 | Billable legs | outbound: answered egress leg; inbound: ingress leg charged / not charged / DID-plan-dependent; forwarded calls (inbound + outbound) |
| OD-C08 | Settlement timing | per-call near-real-time after rating / periodic batch; postpaid accrual at call vs at cycle |
| OD-C09 | Late CDR policy | late-window length; billing of records after period close (next period / re-open / write-off); dedup-guard retention ≥ window |
| OD-C10 | Currency | tariff currency must equal billing-account currency (no FX) / FX allowed (needs its own ADR) |
| OD-C11 | Carrier buy-side rate decks for margin/reconciliation | in scope for launch / later |
| OD-C12 | Usage posting-matrix entry (BA-11) — accounts, sides, revenue recognition | WS-A / finance |
| OD-C13 | Retention of CDRs, ratings, quarantine; archive target | per market regulation (P-1) |
| OD-C14 | Event transport behind the outbox | PostgreSQL outbox + workers polling / Redis Streams / dedicated broker |
| OD-C15 | Migration of the fraud authorization API to the `Money` shape | replace in place (no external consumer exists today: only E2E tests and the generated web types) / dual-accept legacy number + `Money` for a deprecation window / new `/v2` paths |
| OD-C16 | Amount unit on the fraud boundary | integer micros (consistent with ADR-0022 R5 and the ledger) / ISO-4217 minor units (as `amountMinor` in funding) |
| OD-C17 | Is `estimatedCost` mandatory on enforcing authorization? | required (as proposed; as built on `main` a missing value is held and evaluated as 0, so the per-call cap can never trigger for that call and the period caps count it as 0 — they deny only when the already-reserved total exceeds the cap — corrected 2026-12-15, see ADR-0033 "Step 13 proposed directions") / optional with a policy-defined default (a monetary policy — owner) |

## D. Findings raised while drafting (SOURCE-INSPECTED; not fixed — shared files)

| Id | Finding | Severity (proposed) | Owner |
|---|---|---|---|
| F-BC-01 | `POST /v1/fraud/authorize`, `/complete`, `/abandon` implemented but missing from `telvyn.v1.yaml` (contract-first drift) | Medium | controller (lease on `telvyn.v1.yaml`) |
| F-BC-02 | Fraud authorization DTOs accept money as JS `number` up to 1e18 (> `Number.MAX_SAFE_INTEGER`); billing contract uses decimal strings | Medium (latent precision loss in a money path) | WS-A / WS-E |
| F-BC-03 | Fraud authorize/complete cost fields carry no currency | Low–Medium | WS-A |
| F-BC-04 | Fraud authorization routes require a user JWT + tenant; an edge needs a node service-principal path that cannot assert a tenant | Design gap (blocks EP2) | WS-E review of `EdgeNodeGuard` |
| F-BC-05 | `CallAuthorizationService.completeCall` / `abandonCall` release the concurrent-call gauge **unconditionally**, even when the reservation settle/release was a no-op (already finalized, or already expired by the 12R-9 sweeper, which also returns the gauge). Every retried complete/abandon decrements the gauge for *another* live call; the floor stops only negatives. Retries can therefore defeat the `CONCURRENT_CALLS` cap. | High (toll-fraud control bypass; no live traffic today) | WS-A / WS-E |
| F-BC-06 | `SpendReservationService.settle` / `release` read the row and then update it by `id` without a `status = 'ACTIVE'` guard (unlike `expireDue`, which uses `updateMany` with the guard). A concurrent settle + release or settle + expire can both transition the row and both return the spend gauge. | Medium (race; double release of spend headroom) | WS-A |
| F-BC-07 | Authorization replay ignores the payload: a repeat `callKey` while the hold is ACTIVE returns ALLOW for the original hold even if `destination` or `estimatedCostMicros` differ | Medium (a reused key can authorize a different destination without a decision) | WS-A / WS-E |
| F-BC-08 | Spend holds are always stored as `USD` (`reserve` is never passed a currency) and spend caps are compared without checking currency, although `SpendLimit.currency` is tenant-selectable | Medium (latent wrong comparison for any non-USD tenant) | WS-A |

**Proposed resolutions (contract proposals only; no code changed):** F-BC-01, 02, 03, 05, 06, 07
and 08 → `docs/contracts/proposals/fraud-call-authorization.v1.proposal.yaml` (Part A documents the
routes as built for the `telvyn.v1.yaml` lease; Part B is the money-safe target). F-BC-04 →
`docs/telecom/EDGE_SERVICE_PRINCIPAL_PROPOSAL.md`. The code fixes for F-BC-05..08 belong to a
separately authorized fraud-plane slice. They are required **before any billing↔fraud integration**
(ADR-0022 X-4) and before any live traffic.

> **Status 2026-12-14:** F-BC-05..08 are fixed on `main` by PR #59 (merge `17487db`, migration 54;
> Wave 2 fraud remediation; see `docs/PROJECT_STATE.md` and `docs/RUNBOOK.md`). F-BC-01..04 remain open
> as documented above.
