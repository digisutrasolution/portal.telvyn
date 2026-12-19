# Telecom implementation slices — SIP edge, media and call lifecycle (PROPOSED, design only)

- **Status:** **Proposed.** Step 13, Priority 6 (AGENT-03 SIP signalling/carrier + AGENT-04
  RTP/media/call lifecycle). Base `main` `81a0ec6`. Design and contract proposals only: no product
  code, no migration, no database, no container, no network traffic to any carrier or SIP endpoint.
- **Parents (all Proposed unless stated):** ADR-0032 (SIP edge), ADR-0033 (identity, CDR, tariffs,
  rating) incl. its "Step 13 proposed directions" on PR #69, ADR-0021 (fraud, Accepted), ADR-0006 /
  0007 / 0011 / 0013 (Accepted), ADR-0022 (hybrid billing). The billing-gate ADR that ADR-0032/0033
  cited as "ADR-0034 (WS-A)" is **reserved as ADR-0035** (`docs/ADR/NUMBERING.md`, PR #70).
- **Nothing here accepts an ADR, an OD row or a P prerequisite, or chooses any monetary value.**
  Decision ids are cited exactly from `docs/telecom/WS-BC-OWNER-DECISIONS.md` (P-1..P-6,
  OD-B01..OD-B12, OD-C01..OD-C17, F-BC-01..F-BC-08) and from PR #69 (ADR-0033 Q1..Q14,
  F-S13-RR-01, OD-C17 sub-decisions C17-a..e). Slice ids `TS-xx` and finding ids `F-S13-TEL-xx` are
  introduced here as labels only.

## 1. Slices

| Id | Slice | File | Main parent sections |
|---|---|---|---|
| TS-01 | SIP signalling edge (Kamailio) | `TS-01-sip-signalling-edge.md` | ADR-0032 §1, §2, §4 EP1/EP3, §7–§9 |
| TS-02 | RTPengine integration | `TS-02-rtpengine-integration.md` | ADR-0032 §1, §7, §8; ADR-0033 §1 |
| TS-03 | Canonical call identity | `TS-03-canonical-call-identity.md` | ADR-0033 §1 |
| TS-04 | Call lifecycle contract | `TS-04-call-lifecycle-contract.md` | ADR-0032 §5; ADR-0033 §2 |
| TS-05 | CDR event contract | `TS-05-cdr-event-contract.md` | ADR-0033 §3 |
| TS-06 | Duplicate-event handling | `TS-06-duplicate-event-handling.md` | ADR-0033 §1–§3; ADR-0022 D4 |
| TS-07 | Retry behaviour | `TS-07-retry-behaviour.md` | ADR-0032 §3; ADR-0033 §2/§3 |
| TS-08 | Call termination (cap expiry, kill switch, renewal denial) | `TS-08-call-termination.md` | ADR-0032 §4 EP3/EP4/EP5, §5 |
| TS-09 | Fraud admission integration | `TS-09-fraud-admission-integration.md` | ADR-0032 §3 EP2, §6; ADR-0021 |
| TS-10 | Rating integration | `TS-10-rating-integration.md` | ADR-0033 §4, §5, §7 |
| TS-11 | Reservation lifecycle integration (renewal per PR #69) | `TS-11-reservation-lifecycle-integration.md` | ADR-0033 §6 + Step 13 directions; `RESERVATION-RENEWAL-DESIGN.md` |
| TS-12 | Failure recovery and reconciliation | `TS-12-failure-recovery.md` | ADR-0032 §3, §4 EP7/EP8, §8, §9 |

Every slice file has: goal, preconditions (exact ids), interfaces/contracts (proposal-level,
versioned), failure/retry/idempotency semantics, test strategy (synthetic or isolated-lab traffic
only), security and toll-fraud controls, deploy/drain notes, and "can start now" vs "blocked on".

## 2. Dependency graph

```
                    TS-03 identity
          ┌───────────┬─────┴──────┬──────────────┐
          ▼           ▼            ▼              ▼
     TS-04 lifecycle  TS-05 CDR    TS-09 fraud admission ◄── F-BC-04 guard (OD-B09/B11/B12)
          │  │          │   │        │  ▲                ◄── P-4 billing gate (ADR-0035)
          │  └──► TS-06 dedup ◄─┘    │  └── TS-10 rating (pure estimate/cap)
          │          │               │         ▲
          │          ▼               ▼         │
          │      TS-07 retry ──► TS-01 SIP edge ──► TS-02 RTPengine
          │                          │
          └──────────────┬───────────┘
                         ▼
                  TS-08 termination ──► TS-11 reservation lifecycle / renewal
                         │                        ▲
                         ▼                        └── TS-10 (estimate per segment)
                  TS-12 failure recovery (needs TS-01, 02, 04–08)
```

Edges are "needs the contract of" (design) and "needs the implementation of" (build). TS-05 feeds
TS-10 (rated input) and TS-12 (reconciliation).

## 3. Ordering and what is unblocked now

"Can start now" means: **no open OD / P decision gates it** beyond (a) owner acceptance of the parent
ADR section and (b) the slice's own implementation authorization. Neither (a) nor (b) exists today:
ADR-0032 and ADR-0033 are Proposed, and no slice is authorized. Nothing in this folder starts work.

| Wave | Slice | Can start now (once (a)+(b)) | Blocked on (exact ids) |
|---|---|---|---|
| W0 — pure / contract, no infrastructure | TS-03 | library, golden vectors, canonical JSON | — (only `TELVYN_LEG_NS` + separator to be fixed in ADR-0033, F-S13-TEL-07) |
| | TS-04 | session/leg reducers, transition tests, v1.1 envelope proposal | persistence: migration auth + DB-005; OD-C14; OD-C08 (`LOST`); OD-B06 (`call.reauthorized`) |
| | TS-06 | DUPLICATE/CONFLICT classifier, concurrency tests on an isolated test DB | guard tables: migration auth; OD-C09 retention; OD-B06/OD-C05 rows |
| | TS-07 | shipper spool/retry state machine, status-code clarifications | OD-B05 values; OD-B06; OD-C14 |
| | TS-05 | record validator, hashing, shipper custody machine | DB-005, OD-C13, OD-C14, OD-C09; F-BC-04 / OD-B09 / OD-B11 / OD-B12; money use OD-C01 + P-6 |
| W1 — control-plane composition | TS-09 | `EdgeNodeGuard` with the null (closed) authenticator + negative tests; composition with billing step = DENY `BILLING_GATE_UNAVAILABLE` | OD-B11, OD-B12, OD-B09, OD-B10, OD-C07, OD-C15, OD-C16 (F-BC-02/03), OD-C17 (C17-a..e), P-4, P-5, P-6 |
| | TS-10 | pure `rate` / `maxBillableSeconds` / `estimate` on synthetic policies | OD-C01, OD-C02, OD-C03, OD-C04, OD-C07, OD-C10, OD-C16, OD-C17; ADR-0033 Q13/Q14; OD-C08, OD-C12, P-4, OD-C09 |
| W2 — isolated lab (needs lab authorization, §4) | TS-01 | generic script + SIPp suite with lab-only OD-B03/OD-B04 defaults | non-lab: P-1, P-2, P-3, P-6, OD-B01, OD-B02, OD-B03, OD-B04, OD-B07, OD-B11, OD-B12 |
| | TS-02 | flag/label/stats mapping, synthetic RTP tests | OD-B02, OD-B03, P-2, P-3; ADR-0033 Q11; OD-B06 (interim) |
| | TS-08 | EP3 dialog cap + cap-to-BYE measurement | OD-B08 (EP5), P-5, OD-B06/OD-C05, ADR-0022 decision 3 / Q11 |
| W3 — integration and resilience | TS-12 | exception catalogue, recon design, chaos scripts | OD-B01, OD-B02, OD-C08, OD-C09, OD-C13, OD-C14; PR #59 gauge-reconcile follow-up |
| | TS-11 | edge-side renewal timer against a harness stub | P-4 (ADR-0035), OD-B06, OD-C05, OD-C06, OD-B08, ADR-0033 Q3–Q11, F-S13-RR-01 / Q12, OD-C17 |

**Unblocked now in the above sense:** TS-03 fully; the pure/contract parts of TS-04, TS-05, TS-06,
TS-07, TS-10; the fail-closed guard + DENY-only composition of TS-09. **Needs the lab first:** TS-01,
TS-02, TS-08 (EP3). **Blocked on owner decisions for any meaningful build:** TS-11 (renewal), TS-08
EP5, TS-12 settlement of `LOST`, and every money-bearing step.

**Prerequisites before any traffic other than isolated-lab synthetic traffic (none met):** ADR-0032
and ADR-0033 accepted; P-1..P-6; F-BC-01..F-BC-04 closed; the OD rows listed per slice.

## 4. Isolated-lab environment specification (what it needs — NOT created)

Purpose: exercise TS-01, TS-02, TS-07, TS-08, TS-11 (real Kamailio dialog timers) and TS-12 with
**synthetic SIP and RTP only**, and rehearse the `RUNBOOK_DEPLOY_ROLLBACK.md` §5A drain / §7A
rollback (DEPLOY-DRAIN-001), before any staging or production edge exists. Creating it is an
infrastructure action that needs its own owner authorization; this section only specifies it.

### 4.1 Hard isolation rules

- **No route to the PSTN, carriers, customers or the public SIP internet.** Default-deny egress on
  every lab host except package mirrors during image build (or pre-built images only); explicit
  drop rules for UDP/TCP 5060, TCP 5061 and the RTP range toward any non-lab address. Verified by a
  negative probe before every test run.
- Lab addresses only (private ranges); no public listener on any lab host. (D2 public-IP placement is
  a production property; the lab tests the *same* script with lab addresses and must still contain no
  HTTP proxy, CDN or Cloudflare on the SIP/RTP path.)
- Classification **test**, built from migrations only; never the protected PostgreSQL
  (5432/5433/5434) or Redis (6379/6380/6381) instances; INC-DB-001 E2E target guards, markers,
  leases and fencing apply. No production data, no real money, no real credentials.
- Separate from the existing disposable Kamailio management test VPS (ADR-0011 addendum, SIP ports
  closed) — that host is not reused for traffic tests unless the owner says so.
- Not on the workstation (under 1 GB free memory).

### 4.2 Components

| Component | Count | Role |
|---|---|---|
| Kamailio SIG node | 2 | the TS-01 generic script; `dialog`, `dmq`, `tls`, `topos`, `permissions`/`htable`, `pike`, `pipelimit`, `http_async_client`, `rtpengine`, `acc`; lab `TelecomNode` identities |
| RTPengine | 2 | one `rtpengine` set; one host able to load the kernel forwarding module for throughput runs, userspace acceptable for functional runs |
| SIPp "customer" UAC/UAS | 1+ | synthetic customer trunks (IP-auth; TLS) incl. scanner/flood profiles |
| SIPp "carrier simulator" UAS/UAC | 1+ | answers, rings, busy, no-answer, 5xx, timeout; inbound origination for DID tests |
| Synthetic media | — | pcap playback of synthetic tones only; no recorded human speech |
| Control plane | 2 `api`/edge-gateway instances + 1 PostgreSQL + 1 Redis + external sweeper | multi-instance behaviour; non-protected ports |
| Lab CA | 1 | lab-only node and trunk certificates (never used outside the lab; independent of OD-B11) |
| Fault injector | — | `tc netem` latency/loss/partition on the management network; response-drop proxy after commit; process kills; clock skew |
| Kill-switch / drain driver | — | drives §5A D1–D8 and §7A against the lab control plane |
| Evidence capture | — | SIP traces (masked numbers), RTPengine stats, Kamailio dialog dumps, gateway logs, DB snapshots; stored with the run id |

### 4.3 Synthetic data

- Synthetic tenants, trunks, DIDs, carriers, billing accounts and balances; tariff and policy rows with
  placeholder values clearly marked as test data (no commercial meaning; no OD-C value implied).
- Numbers only from ranges reserved for fiction/testing (e.g. North American 555-01XX, Ofcom drama
  ranges); the egress-deny rule makes every number unreachable regardless.

### 4.4 Indicative resources (INFERRED engineering estimate, for owner costing only)

- Functional: 4 small VMs (2 SIG, 2 media) + 1 VM for control plane + 1 VM for load generators;
  2 vCPU / 2–4 GB each is typically sufficient for functional runs.
- Load/throughput (`RESERVATION-RENEWAL-DESIGN.md` §8, M1–M8): sizing decided after the functional
  runs; kernel-mode RTPengine host required for media throughput figures.

### 4.5 Exit criteria per lab run

- Negative egress probe passed before and after the run; no protected port touched.
- Results labelled EXECUTED / NOT RUN with counts; failures reported, never retried away.
- Teardown of the lab hosts or their explicit retention is recorded.

## 5. Findings raised while planning (SOURCE-INSPECTED; not fixed — files outside this lease)

| Id | Finding | Where | Proposed owner |
|---|---|---|---|
| F-S13-TEL-01 | ADR-0033 §2 lists `call.admission.requested`; the AsyncAPI `CallEventEnvelope.eventType` enum omits it | `docs/contracts/proposals/telecom-events.v1.asyncapi.yaml` | WS-C / proposal owner |
| F-S13-TEL-02 | `nodeMtls` security scheme text says "kind SIG or MEDIA"; ADR-0032 §6 and the principal proposal allow only `KAMAILIO` nodes (media relays never call the control plane) | `edge-control.v1.proposal.yaml` `securitySchemes` | WS-B / WS-E |
| F-S13-TEL-03 | Response sets incomplete: reauthorizations lacks `401`/`403`/`409 extension_gap`/`503`; abandon and call-events lack `403` (binding mismatch); `AdmissionDecision.callSessionId` is `required` but documented as absent for DENY before ingress identification | `edge-control.v1.proposal.yaml` | WS-B |
| F-S13-TEL-04 | ADR-0032 "Related"/§3 and the admission operation text cite the billing gate as "ADR-0034"; ADR-0034 is now the Next.js 16 ADR and the billing gate is reserved as ADR-0035. ADR-0032 text corrected by PR #70; the two contract proposals still say ADR-0034 | `edge-control.v1.proposal.yaml`, `telecom-events.v1.asyncapi.yaml` | controller (ADR numbering, PR #70) |
| F-S13-TEL-05 | Runbook §5A D3 counts only `SpendReservation` ACTIVE rows and cites the 6 h TTL; once edge sessions exist it must also count non-terminal sessions, and state whether kill-switch activation drops live calls (OD-B08) | `docs/deploy/RUNBOOK_DEPLOY_ROLLBACK.md` | release owner |
| F-S13-TEL-06 | `AdmissionDecision.targets[]` carries a free `uri` beside `targetRef`; the edge could be steered to an endpoint not in the verified htable — must be dropped or cross-checked (deny on mismatch). **Remediated in the proposal (PR #77, 2026-12-19):** `uri` and `transport` dropped (v0.0.2-proposal); `targetRef` bounded to `carrier:<uuid>:<n>` / `trunk:<uuid>`; the edge resolves endpoints only from the verified htable and sends no INVITE for an unknown `targetRef`; an E.164-only `egressNumber` is REQUIRED on every `carrier:` target (the edge never reuses the raw ingress user part toward a carrier); `AdmissionDecision`, `media`, `holds` closed (`additionalProperties: false`); `fraudCallKey` and `CallLegRecord.targetRef` pattern-bounded. Tenant trunk `host`/`sipUri` (the only tenant-controlled egress endpoint source) now reject loopback / unspecified / link-local (metadata) / multicast and 240/4 / IPv4-mapped, -compatible and NAT64 IPv6 (any spelling), fec0::/10, internal names (`localhost`, `*.local`, `*.internal`, `*.lan`) and non-canonical numeric IPv4 forms (decimal / octal / hex / short), single-label / cluster-internal names (`.svc`, `.home.arpa`, `.localdomain`) and numeric-TLD names, plus SIP URI headers, `maddr`, percent-encoded parameter names / control characters, more than one `@`, `;` / `?` / passwords in the user part and malformed / duplicate parameters (reusing the `engine-endpoint.ts` SSRF helpers; trunk-only name rules). Independent reviews (same PR) M-1..M-5 and conditions L-A..L-C fixed and tested. Source guard: `apps/api/src/telecom/edge-control-proposal.guard.test.ts` | `edge-control.v1.proposal.yaml`, `sip-trunks.dto.ts` | WS-B / WS-E |
| F-S13-TEL-08 | TS-09 step 4 calls `authorizeCall` with one `destination`, and `CallAuthorizationService` evaluates exactly one E.164. An inbound DID routed to a `PHONE_NUMBER` rule (or a `PHONE_NUMBER` `failoverDestination`) is a Telvyn-paid PSTN egress whose number is not the dialled number: if admission authorizes only the dialled/ingress number, destination rules, geo and per-call spend are bypassed for the forwarded leg (classic forward-to-premium toll fraud). Requirement recorded in TS-09: authorize every Telvyn-paid egress target's effective E.164 (incl. failover) and DENY if any is not evaluated; the edge dials only `egressNumber` values that were authorized. Design only — nothing executes today | TS-09, `edge-control.v1.proposal.yaml` | WS-B / fraud plane |
| F-S13-TEL-09 | Tenant trunk `host`/`sipUri` still accept private RFC 1918 / CGNAT / ULA addresses and non-resolving-at-config-time hostnames. On a public-IP edge (ADR-0032 D2) these can only reach Telvyn's own private networks (management plane). Rejecting them is left to the owner (a private-interconnect product would need a platform allowlist, cf. `ENGINE_MGMT_ALLOWLIST`); DNS-rebinding and egress to internal ranges must in any case be blocked by the edge egress firewall (lab exit criteria, TS-01). Also: trunk rows stored before PR #77 are not re-validated, and `engine.service.ts` / `engine-assignments.service.ts` emit `host` into engine config without re-checking — re-apply the trunk endpoint policy (fail closed per trunk) where htable/engine config is compiled, before any edge consumes it | `sip-trunks.dto.ts`, `engines/engine.service.ts`, TS-01 | owner / WS-B |
| F-S13-TEL-07 | `callLegId` UUIDv5 name separator is written `‖` in ADR-0033 §1 and `|` in edge-control; `TELVYN_LEG_NS` value not yet fixed. Both must be pinned before the first CDR | ADR-0033 §1, `edge-control.v1.proposal.yaml` | WS-C |

## 6. Evidence

- All file and line references were read at `81a0ec6` (and PR #69 branch `docs/s13-rating-reservation`
  for its documents): **SOURCE-INSPECTED**.
- Kamailio / RTPengine module behaviour named in the slices (async admission, dialog timeouts,
  `dlg.end_dlg`, `dlg.list`, ng labels, `final-timeout`, `acc` JSON output) is **INFERRED** from
  upstream documentation and must be verified in the isolated lab before any slice relies on it.
- No test, lint, build, container or network action was run for this design: **NOT RUN**.
