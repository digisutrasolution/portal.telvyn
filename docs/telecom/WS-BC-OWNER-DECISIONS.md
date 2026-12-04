# WS-B / WS-C — owner decisions required (ADR-0032, ADR-0033)

Status: **OPEN — none decided.** Drafted 2026-12-04 on branch `docs/ws-bc-sip-edge-cdr-contracts`
(base `main` `f32a378`). Owner decision in force: **D2** (Telvyn-operated SIP edge; public-IP
signalling/media; no HTTP proxy; no business logic or static dialplans in media servers).
"Candidates" list the options considered; **no option is chosen or recommended for any monetary
policy** (OD-C02…C09, C12). Where WS-B/WS-C recommend a non-monetary engineering option, it is marked
*proposed default* and still needs approval.

## A. Prerequisites outside WS-B/WS-C (block any traffic)

| Id | Decision | Owner of design |
|---|---|---|
| P-1 | Launch market(s) → regulatory surface (STIR/SHAKEN, emergency services, porting/LOA, KYC, robocall mitigation) | owner + compliance |
| P-2 | Carrier(s) for termination/origination and DID supply | owner |
| P-3 | Hosting provider / sites (ADR-0031) — must allow direct public IPs and L3/L4-only protection | WS-F |
| P-4 | Billing gate: UsageReservation design + implementation (ADR-0034) | WS-A |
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

## D. Findings raised while drafting (SOURCE-INSPECTED; not fixed — shared files)

| Id | Finding | Severity (proposed) | Owner |
|---|---|---|---|
| F-BC-01 | `POST /v1/fraud/authorize`, `/complete`, `/abandon` implemented but missing from `telvyn.v1.yaml` (contract-first drift) | Medium | controller (lease on `telvyn.v1.yaml`) |
| F-BC-02 | Fraud authorization DTOs accept money as JS `number` up to 1e18 (> `Number.MAX_SAFE_INTEGER`); billing contract uses decimal strings | Medium (latent precision loss in a money path) | WS-A / WS-E |
| F-BC-03 | Fraud authorize/complete cost fields carry no currency | Low–Medium | WS-A |
| F-BC-04 | Fraud authorization routes require a user JWT + tenant; an edge needs a node service-principal path that cannot assert a tenant | Design gap (blocks EP2) | WS-E review of `EdgeNodeGuard` |
