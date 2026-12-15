# ADR-0032 — SIP edge architecture: signalling, media, admission and call lifecycle

- **Status:** Proposed (WS-B, launch Wave 1, design only — **not accepted**; nothing built, deployed or exposed)
- **Date:** 2026-12-04
- **Deciders:** Owner (pending). Drafted by WS-B.
- **Related:** ADR-0006 (control plane vs data plane), ADR-0007 (engine abstraction), ADR-0010 (node
  config vs runtime), ADR-0011 (engine runtime integration boundary), ADR-0013 (Kamailio htable
  apply), ADR-0020 (liveness), ADR-0021 (fraud-event foundation), ADR-0022 (hybrid billing),
  ADR-0025 (process isolation), ADR-0030 (RLS, Proposed), ADR-0031 (hosting, Proposed),
  ADR-0033 (call identity, CDR, tariffs, rating — Proposed, companion), ADR-0035 (WS-A
  reservations/checkpoints — not yet written; reserved number, cited here as ADR-0034 before
  2026-12-15, see `NUMBERING.md`).
- **Owner decision in force:** **D2 (APPROVED)** — SIP-trunk delivery through a **Telvyn-operated
  edge**; signalling and media on **directly reachable public-IP hosts**, never behind Cloudflare
  or any HTTP proxy; **no business logic or static dialplans in media servers**.
- **Not decided here (and not decidable by this ADR):** launch market, carrier(s), any rating,
  rounding, reservation-sizing or settlement policy, hosting provider. See
  `docs/telecom/WS-BC-OWNER-DECISIONS.md`.

## Context

D2 resolves TELECOM.md UNKNOWN #2 (delivery model): Telvyn runs its own SIP edge for trunk
delivery. ADR-0021 left the **engine-enforcement boundary** explicitly deferred until (a) the
delivery model and (b) a call-capable engine with an authorization hook existed. D2 supplies (a);
this ADR proposes (b): where and how live calls are admitted, routed, limited, observed and torn
down, without moving business logic into the data plane.

What already exists on `main` (`f32a378`) and is reused, not rebuilt (SOURCE-INSPECTED):

| Capability | Where | State |
|---|---|---|
| Provider-neutral engine adapters, Kamailio `originate:false` | ADR-0007, `apps/api/src/telecom` | stubs + typed op layer |
| Engine connector, SSRF egress policy, mTLS JSON-RPC, bounded timeouts | ADR-0011 | built; production DI = `NullEngineConnector` |
| Kamailio `htable` diff-and-apply with re-dump verification | ADR-0013 (12N-4b) | built, live-validated against a disposable test VPS only |
| Node config + honest health, heartbeat vs probe | ADR-0010, ADR-0020 | built |
| Credential vault (AES-256-GCM, reveal only at adapter boundary) | ADR-0009 | built |
| Trunk / DID / routing profile / LCR declarative config | Phases 12F–12J | built, never executed |
| Fraud decision + enforcing `CallAuthorizationService` (`POST /v1/fraud/authorize`, `/complete`, `/abandon`, idempotent on `callKey`) + sweeper | 12R-4…12R-9 | built, **not wired to any call** |
| Billing `UsageReservation` gate composed after fraud ALLOW | ADR-0022 (Proposed sections) | **not built**; WS-A ADR-0035 (reserved) |

Gaps found while drafting (SOURCE-INSPECTED; filed as findings, not fixed here — shared files):

- **F-BC-01** `POST /v1/fraud/authorize`, `/complete`, `/abandon` exist in
  `apps/api/src/fraud/authorization/authorization.controller.ts` but are **absent from
  `packages/contracts/openapi/telvyn.v1.yaml`** (only `/preview` is in the contract) — contract drift
  against the contract-first rule.
- **F-BC-02** The fraud authorization DTOs carry money as a JS `number` (`z.number().int().max(1e18)`),
  while the billing contract encodes micros as decimal strings (`pattern: "^-?[0-9]+$"`). Values above
  `Number.MAX_SAFE_INTEGER` (≈ 9.007 × 10^15 micros) lose precision before validation. The edge
  contracts in this ADR use the string encoding.
- **F-BC-03** `AuthorizeCallDto.estimatedCostMicros` / `CompleteCallDto.actualCostMicros` carry **no
  currency**; spend limits are currency-tagged.
- **F-BC-04** The fraud authorization routes run under a **user** JWT + tenant context
  (`JwtAuthGuard, TenantGuard, PermissionGuard`). An edge has no user and must not assert a tenant;
  a service-principal path is required (§6).

## Decision (proposed)

### 1. Topology

```
                 PUBLIC INTERNET (directly routed; L3/L4 filtering only — no HTTP proxy, no CDN)
  Customer PBX/SBC ──SIP/TLS──┐                                    ┌──SIP──► Carrier (selected later)
  (tenant SipTrunk)           ▼                                    │
                    ┌──────────────────────────┐  rtpengine ng     │
                    │ SIG tier: Kamailio x2    │──(private net)──┐ │
                    │ stateful proxy + dialog  │                 ▼ │
                    │ (no B2BUA, no dialplan)  │        ┌─────────────────────┐
                    └──────────┬───────────────┘        │ MEDIA tier:          │
           RTP/SRTP ◄──────────┼────────────────────────│ RTPengine x2 (kernel │──► RTP to carrier
                               │ HTTPS+mTLS (private)   │ forwarding, anchored)│
                               ▼                        └─────────────────────┘
               ┌────────────────────────────────┐
               │ CONTROL PLANE (not public SIP) │  edge-gateway process (admission, call events,
               │ NestJS, PostgreSQL, Redis      │  CDR ingest)  +  api (config, JSON-RPC htable push)
               └────────────────────────────────┘
```

- **Signalling tier (SIG):** Kamailio as a **stateful proxy** with the `dialog` module (call state,
  forced teardown via `dlg_end_dlg`, per-dialog timers), `topos` (topology stripping), `tls`,
  `permissions`/`htable` (ACL), `pike` + `pipelimit` (flood and CPS limiting), `http_async_client`
  (non-blocking admission), `rtpengine` (media control), `dmq` + dialog replication (HA), `acc`
  (CDR spool, see ADR-0033). Kamailio stays `originate:false` — the edge never invents calls.
- **Media tier:** RTPengine, **always anchoring** media (no direct media between customer and
  carrier): hides both parties' addresses, enables SRTP↔RTP bridging and supplies per-leg media
  statistics for CDRs. RTPengine is controlled only by Kamailio over the ng protocol on a private
  interface; it holds **no configuration about tenants, numbers, prices or routes**.
- **Public exposure:** SIP (5061/TLS; 5060/UDP|TCP only where a carrier contract requires it, ACL-
  restricted) and the RTP port range only. Hosts have their own public IPs (D2). Volumetric
  protection, if any, must be L3/L4 scrubbing that preserves source addresses (OD-B07).
- **Management plane:** Kamailio JSON-RPC, RTPengine ng and the edge→control-plane API listen on a
  **private management network** with mTLS (ADR-0011 transport), never on a public address.
- **"No dialplan" rule, made concrete:** `kamailio.cfg` is a **generic, versioned, tenant-agnostic
  routing script** (parse → sanity → ACL → admit → relay per instructions → account). It contains
  no number, prefix, tenant, carrier, price or schedule. Every per-tenant fact arrives either as
  typed `htable` entries (ADR-0013) or in the per-call admission response. A script change is a
  reviewed release artifact, not configuration.

### 2. Control-plane ↔ edge interfaces (three channels, one direction each)

| Channel | Direction | Mechanism | Purpose | Authority |
|---|---|---|---|---|
| C1 Config push | control → edge | ADR-0013 `htable` diff-and-apply over mTLS JSON-RPC, re-dump verified | slow-moving data: ingress ACL entries, trunk CPS/concurrency caps, carrier egress endpoints, kill-switch mirror, config fingerprint | **deny-only cache** |
| C2 Admission | edge → control | `POST /v1/edge/admissions` (contract: `docs/contracts/proposals/edge-control.v1.proposal.yaml`) via `http_async_client`, bounded timeout | per-call decision: ALLOW/DENY, `callSessionId`, ordered egress targets, `maxDurationSeconds`, media policy | **authoritative** |
| C3 Call events + CDR | edge → control | `POST /v1/edge/call-events`, `POST /v1/edge/cdr-batches` (at-least-once, ADR-0033) | lifecycle transitions, completion/abandon, CDRs | evidence |

**Monotonic-deny principle:** edge-local state (C1) may only ever **reject** a call earlier; it can
never allow one. Allowing a call always requires a fresh C2 ALLOW. A stale or empty htable
therefore fails closed, never open. An edge that boots with an empty `telvyn` htable rejects all
traffic until the first verified apply (`fingerprint` entry present and equal to the desired
version).

### 3. Admission (the single enforcement chokepoint)

A new stateless **edge-gateway** process (ADR-0025 pattern: its own image target, its own least-
privilege DB identity, proposed `telvyn_edge`) serves C2/C3. It composes, in this order, and stops at
the first DENY:

1. **Ingress identification** from facts the edge observed (source IP/port, transport, TLS client-
   certificate fingerprint, digest-auth result, called/calling numbers). The control plane resolves
   the `SipTrunk`/`Carrier` and therefore the **tenant** server-side; the edge never asserts a tenant.
2. **Direction + target resolution**: inbound (carrier → `Did` → `RoutingProfile` → tenant trunk) or
   outbound (tenant trunk → `LcrPolicy` candidates → carrier endpoints). Evaluation reuses the 12H–
   12J declarative config and the deterministic ordering already implemented.
3. **Fraud decision + holds** — the existing `CallAuthorizationService.authorize` (kill-switch
   GLOBAL→TENANT, geo/destination, spend per-call/period, velocity, concurrency), idempotent on
   `callKey = "cs:" + callSessionId`.
4. **Billing gate** — ADR-0022 `UsageReservation` under the `BillingAccount` row lock, composed after
   fraud ALLOW, compensating the fraud hold on failure. **Owner/WS-A gated (ADR-0035, reserved); until it is
   accepted and built, admission of any chargeable call is DENY (`BILLING_GATE_UNAVAILABLE`).**
5. **Duration cap** — `maxDurationSeconds` returned to the edge so that the cost of the call can
   never exceed the held amounts (derivation contract in ADR-0033 §5; the sizing *policy* is OD-C05).
6. **Emit** the admission event (outbox) and, on DENY, the 12R-7 fraud alert.

**Fail-closed matrix** (edge behaviour):

| Condition | SIP response to caller | Notes |
|---|---|---|
| ACL/flood/CPS/kill-switch mirror hit (edge-local) | 403 / 503 + `Retry-After` | no admission call; counted |
| Admission timeout (no response within the bound) | 503 | edge sends `abandon` for its `edgeCallRef` (idempotent) so any hold taken late is released |
| Admission 5xx / TLS failure / gateway unreachable | 503 | identical to timeout |
| DENY (fraud, billing, unknown trunk/DID, routing empty) | 403 / 404 / 480 per reason class | reason code never reveals policy detail |
| ALLOW but every egress target fails | final failure relayed | each attempt is its own leg (ADR-0033) |
| Control plane unreachable **mid-call** | call continues until `maxDurationSeconds` then BYE both sides | the cap was granted at admission; no unbounded call is possible |

Engineering defaults proposed for the admission timeout (1,500 ms) and retries (0 — a retry happens
only by the edge re-sending the *same* idempotent request) are **operational parameters for owner
review**, not monetary policy (OD-B05).

### 4. Toll-fraud enforcement points (ADR-0021 mapping)

| # | Point | Enforced by | Controls | Mode |
|---|---|---|---|---|
| EP1 | Edge pre-filter | Kamailio (htable mirror, `pike`, `pipelimit`, `permissions`) | IP ACL, scanner/UA drop, per-source flood, per-trunk CPS and concurrency mirror, kill-switch mirror | deny-only, local |
| EP2 | Admission | edge-gateway → `CallAuthorizationService` + billing gate | kill-switch, geo/destination, spend (per-call + period), velocity, concurrency, balance/credit headroom | **authoritative, fail-closed** |
| EP3 | In-call cap | Kamailio `dialog` timer | `maxDurationSeconds` from EP2 | hard teardown |
| EP4 | Mid-call re-authorization | edge-gateway `reauthorizations` | extend hold + cap for long calls | **OD-B06** (off unless approved) |
| EP5 | Kill-switch on live calls | control plane → Kamailio JSON-RPC `dlg.end_dlg` for affected dialogs | GLOBAL / TENANT activation tears down in-flight calls | **OD-B08** (whether activation also ends live calls) |
| EP6 | Finalization | C3 `complete` / `abandon` → fraud settle/release; billing settle via rated CDR | exact-once per `callSessionId` | idempotent |
| EP7 | Orphan sweep | 12R-9 sweeper + ADR-0022 reservation expiry | leaked holds, leaked concurrency gauge | scheduled |
| EP8 | Post-hoc reconciliation | CDR ↔ admission ↔ reservation join (ADR-0033) | calls without admission, duration > cap, CDR without session → CRITICAL `FraudEvent` | detective |

EP8 matters: a CDR whose `callSessionId` has no ALLOW admission is evidence of edge compromise or a
script defect and raises a CRITICAL alert.

### 5. Call lifecycle state machine (session)

```
RECEIVED ──admit req──► ADMITTING ──DENY / timeout / error──► REJECTED            (terminal)
                            │ ALLOW
                            ▼
                         ROUTING ──attempt n (leg)──► PROCEEDING ──18x──► ALERTING
                            ▲  │                         │                  │
                            │  └─all targets failed──────┴──────────────────┴──► FAILED     (terminal)
                            └── leg failed, failover permitted (bounded by maxAttempts)
                    ALERTING / PROCEEDING ──CANCEL from caller──────────────────► CANCELLED (terminal)
                    ALERTING / PROCEEDING ──2xx──► ANSWERED
                    ANSWERED ──BYE (either party)──────────────────────────────► COMPLETED (terminal)
                    ANSWERED ──cap reached / kill-switch / re-auth denied───────► TERMINATED (terminal)
                    any non-terminal ──edge node lost, dialog not recovered─────► LOST       (terminal, reconciled)
```

- Transitions are produced by the edge as ordered events (`sequence` per session, ADR-0033) and
  applied by the control plane **idempotently and monotonically**: a transition to an earlier state or
  a second terminal state is recorded as an anomaly, never applied.
- **Exactly one finalization per session:** entering `REJECTED` (after a hold), `FAILED` or
  `CANCELLED` calls fraud `abandon`; entering `COMPLETED`, `TERMINATED` or `LOST` calls fraud
  `complete` with the provisional (unrated) cost; the billing settlement is driven later by the rated
  CDR (ADR-0033 §6). `LOST` sessions are settled from the CDR if one arrives, otherwise held for
  reconciliation (OD-C08).
- **Leg state machine** (one per attempt, ADR-0033): `CREATED → TRYING → EARLY → CONFIRMED →
  ENDED`, or `→ FAILED` from any non-terminal state.

### 6. Edge identity and authentication to the control plane

- Each SIG/media host is a `TelecomNode` (ADR-0010) with a vaulted mTLS client credential (the 12O
  node-credential precedent). The edge-gateway authenticates **nodes**, not users: a new
  **service-principal** path (`EdgeNodeGuard`: mTLS identity → ACTIVE `TelecomNode` whose engine type
  is `KAMAILIO`, in the deployment's environment; media relays never call the control plane) replaces
  JWT+tenant for C2/C3 (F-BC-04). It is not reachable with a user token and a user is not reachable
  with a node identity. It generalizes the ADR-0020 heartbeat authentication seam (fail-closed null
  default). Full proposal: `docs/telecom/EDGE_SERVICE_PRINCIPAL_PROPOSAL.md`; permission surface in
  `docs/contracts/proposals/README.md`.
- Every node request carries `edgeNodeId`; the gateway rejects a body whose `edgeNodeId` differs from
  the authenticated identity.

### 7. Security controls

- **Transport:** SIP over TLS 1.2+ (1.3 preferred) toward customers; certificate per edge FQDN; mutual
  TLS for customer trunks offered (OD-B03). UDP/TCP 5060 only where a carrier requires it, restricted
  by ACL to that carrier's published addresses.
- **Media:** SRTP (SDES over TLS) toward customers where the trunk declares `srtp=true`; RTPengine
  bridges to the carrier's media profile. WebRTC/DTLS-SRTP out of scope.
- **Authentication of customer trunks:** IP-auth (existing `SipTrunk.authMode=IP`) and digest
  (`CREDENTIALS`). Digest needs verifier material at the edge: the proposal pushes **HA1 digests
  only** (derived inside the adapter boundary from the vault, ADR-0009; plaintext never leaves the
  vault), never the password — **OD-B04** decides whether digest is offered at launch at all.
- **Topology hiding:** `topos` strips internal Via/Record-Route/Contact; no internal identifier,
  header (`X-Telvyn-*`) or address crosses the edge boundary in either direction; inbound `X-Telvyn-*`
  headers are removed on ingress.
- **Input hygiene:** max SIP message size, max header count, Max-Forwards floor, sanity checks,
  request-URI/E.164 validation before admission; non-INVITE out-of-dialog methods restricted
  (OPTIONS keep-alive answered locally; REGISTER refused — registration delivery is not in scope).
- **Rate limits:** per-source `pike`; per-trunk CPS (`pipelimit`, value from trunk/node caps); global
  node CPS from `TelecomNode.maxCps`; concurrency from `maxConcurrentCalls` + fraud gauge.
- **Secrets:** TLS private keys and node credentials from the secret manager chosen in ADR-0031;
  nothing secret in `kamailio.cfg`, htable entries (other than HA1 if OD-B04 allows), logs or CDRs.
- **Logging:** the session `callSessionId` is the correlation id (EngineContext); SIP payloads are
  never logged in full; numbers are logged masked outside the CDR store.

### 8. High availability

- **SIG:** two Kamailio nodes per site, active-active, reached by DNS SRV/NAPTR (or one floating IP
  via VRRP — OD-B02). `dmq` replicates dialogs so either node can tear down or account for a call
  after a peer loss; sessions on a lost node without replicated state become `LOST` (EP8).
- **Media:** two or more RTPengine instances in a Kamailio `rtpengine` set; new calls skip a dead
  instance; in-flight media on a failed instance is lost (documented limit; media-state replication
  is an OD-B02 sub-question).
- **Control plane:** edge-gateway is stateless and horizontally scaled; total unavailability means
  **no new calls** (fail-closed) while admitted calls run to their cap.
- **Sites/regions:** single site vs multi-site at launch is OD-B01 (depends on market + carrier).

### 9. Provisioning and sync model

- Desired state = the existing secret-free `EngineConfigurationIntent`, extended with the edge
  entry namespaces (`acl:`, `trunk:`, `carrier:`, `ks:`, `meta:fingerprint`). Apply = ADR-0013 diff
  → bounded sets/deletes → re-dump verify; timeouts → `PENDING_RECONCILIATION`; versions in
  `TelecomConfigVersion`; concurrency via the existing Redis `SET NX` mutex.
- **Triggers:** any mutation of trunk / carrier endpoint / kill-switch / caps enqueues an apply job
  (event-driven, not request-thread). Kill-switch activation is applied **first and alone**
  (priority lane) and is also enforced at EP2 regardless of push success.
- **Drift:** periodic `htable.dump` compare; a drifted node is marked `DEGRADED` (honest health) and
  re-applied; a node whose fingerprint is unknown denies all traffic (monotonic-deny).

## Consequences

- The ADR-0021 deferred enforcement boundary gets a concrete home (EP2) built from existing,
  tested services; no second fraud or billing implementation is introduced.
- New components to build (all later, all owner-gated): edge-gateway process + `telvyn_edge` role,
  `EdgeNodeGuard`, admission/call-event/CDR-ingest endpoints, `kamailio.cfg` generic script, htable
  namespaces, rtpengine integration, CDR shipper (ADR-0033), contract entries in `telvyn.v1.yaml`
  (under lease), runbooks.
- Harder: the edge is now a security-critical, internet-facing system; it needs its own threat model
  (`/sec-threat-model`, WS-E), pen-test, and a staged activation plan with a disposable environment
  before any public exposure.
- **Prerequisites before any traffic (none met today):** owner acceptance of this ADR and ADR-0033;
  carrier and market selection; hosting (ADR-0031); billing gate (ADR-0035, reserved) or an explicit owner
  decision to admit only non-chargeable traffic in a test; regulatory surface per market
  (TELECOM.md UNKNOWN #3: STIR/SHAKEN, emergency services, porting/LOA, KYC, robocall mitigation);
  threat model + pen-test; RUNBOOK edge sections; fixed fraud default thresholds (open since 12R).

## Alternatives considered

- **B2BUA (FreeSWITCH/Asterisk) at the edge.** Gives native per-leg CDRs and call control but puts a
  dialplan-capable engine on the media path, invites business logic into it and adds a second state
  owner. Rejected for launch; a stateful proxy + dialog + RTPengine meets the requirements. Revisit
  only if features (IVR, recording, transcoding-heavy flows) are approved.
- **Edge-local authorization from pushed limits** (no per-call API). Faster, but makes Redis-like
  local caches a financial/fraud authority — contradicts ADR-0022 D3 and the fail-closed rule.
  Rejected; edge-local state is deny-only.
- **Synchronous `http_client` admission.** Blocks Kamailio worker processes during the call to the
  control plane; under latency it exhausts workers. Rejected in favour of `http_async_client`.
- **Cloudflare Spectrum or other proxying for SIP.** Forbidden by D2 and the constitution.
- **Pull-based config** (edge polls a snapshot endpoint). Duplicates ADR-0013 and widens the edge's
  read surface; rejected while htable push is accepted.

## Step 13 implementation slice plan (Proposed)

- **Status:** Proposed addition, 2026-12-15 (Step 13, Priority 6). This ADR stays **Proposed**. The
  text above is unchanged; this section accepts no OD row and authorizes no build, lab, exposure or
  traffic.
- **Where:** `docs/telecom/slices/` — `README.md` (dependency graph, ordering, what is unblocked, the
  isolated-lab environment specification) and one file per independently implementable slice:
  TS-01 SIP signalling edge, TS-02 RTPengine integration, TS-03 canonical call identity, TS-04 call
  lifecycle contract, TS-05 CDR event contract, TS-06 duplicate-event handling, TS-07 retry
  behaviour, TS-08 call termination (cap expiry, kill switch, renewal denial), TS-09 fraud admission
  integration, TS-10 rating integration, TS-11 reservation lifecycle integration (renewal per
  `RESERVATION-RENEWAL-DESIGN.md`, PR #69), TS-12 failure recovery.
- **Numbering note:** the billing gate this ADR cited as "ADR-0034 (WS-A)" is reserved as
  **ADR-0035** (`docs/ADR/NUMBERING.md`, PR #70); ADR-0034 is the Next.js 16 ADR. PR #70 updated
  the ADR-0032 references above to "ADR-0035 (reserved)". Recorded as F-S13-TEL-04 in the slice
  README.
- **Gate:** every slice still needs owner acceptance of this ADR (and ADR-0033 where cited) plus its
  own implementation authorization; slices list their exact P-x / OD-B / OD-C blockers. Only
  synthetic or isolated-lab traffic is ever proposed; no live carrier traffic.
