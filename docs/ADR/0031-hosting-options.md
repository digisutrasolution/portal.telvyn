# ADR-0031 — Production hosting options (provider-neutral)

- **Status:** **Proposed** — NOT accepted. No provider is selected, no account exists, nothing is
  deployed, nothing is spent. Acceptance requires the owner decisions in §7.
- **Date:** 2026-12-04
- **Deciders:** owner (pending). Prepared by WS-F (launch Wave 1, provider-neutral production
  architecture).
- **Related:** ADR-0001 (independent product), ADR-0003 (backend stack), ADR-0006 (control plane vs
  data plane), ADR-0022/0023/0024/0025/0026/0027/0028 (financial foundation, trust boundary, process
  isolation), owner decision **D2** (SIP trunk through a TELVYN-operated edge), `docs/TELECOM.md`,
  `docs/DEVOPS.md`, `docs/DISASTER_RECOVERY.md`, `docs/MONITORING.md`. Companion designs (same WS-F
  unit of work): `docs/deploy/IMAGES.md`, `docs/deploy/STAGING_AND_RELEASE.md`,
  `docs/deploy/MONITORING_ALERTING.md`, `docs/deploy/BACKUP_RECOVERY.md`,
  `docs/deploy/TRUSTED_PROXY.md` (F-07 boundary), `docs/deploy/IMAGE_REVIEW.md`.

Evidence labels used below: **SOURCE-INSPECTED** (read in this repository), **INFERRED** (engineering
judgement, not measured), **UNKNOWN** (needs owner input or a vendor quote).

## 1. Context

Telvyn has no hosting today (`DEVOPS.md`: staging and production hosts UNKNOWN). The product is a
carrier-grade control plane whose correctness depends on properties that constrain hosting more than
features do:

1. **Three isolated processes** (ADR-0025, SOURCE-INSPECTED): `api` (`telvyn_app`), `authn`
   (`telvyn_authn`), `finance` (`telvyn_finance`) from one image, each with only its own secrets
   injected as files, on separate networks (`authn` and `finance` never share one). ADR-0025 lists
   **production prerequisites** that any platform must satisfy:
   - transport encryption between services (mTLS from the platform or a mesh — I3);
   - an **egress policy** limiting `authn` and `finance` to their database endpoint (I11);
   - `pg_hba` (or equivalent) binding each runtime role to its service network (I10);
   - per-role `CONNECTION LIMIT` and a connection budget (OPS-POOL-001);
   - a shared store for the per-process jti cache and TOTP limiter before running more than one
     replica of `authn` / `finance` (I11);
   - an exact **trusted-proxy boundary** for client addresses (WS-E finding F-07): exactly one trusted
     hop (the edge proxy, by CIDR), the edge overwrites `X-Forwarded-For`, the API is reachable only
     from the edge — `docs/deploy/TRUSTED_PROXY.md`. Every platform option must be able to satisfy it.
2. **PostgreSQL 18** with a non-trivial role model (SOURCE-INSPECTED: `scripts/db/*.sql`,
   `DEVOPS.md`): bootstrap creates LOGIN roles (`telvyn_migrator`, `telvyn_app`, `telvyn_authn`,
   `telvyn_finance`) and NOLOGIN owners (`telvyn_ledger_fn`, `telvyn_fin_gov`); migrations need a
   just-in-time `GRANT … WITH INHERIT FALSE, SET TRUE` window (pre/post scripts), `SECURITY DEFINER`
   functions owned by NOLOGIN roles, column-level grants, and native `uuidv7()`. The drift and
   privilege checks must run after every migration.
3. **Money correctness**: an append-only double-entry ledger; balances derive from it. Backups and
   recovery must never silently discard committed financial transactions (see
   `docs/deploy/BACKUP_RECOVERY.md`).
4. **Telecom (D2)**: the SIP trunk terminates on a **TELVYN-operated edge**. SIP signalling and RTP
   media run on **directly reachable public IPs**, never behind Cloudflare or any HTTP-only proxy;
   no business logic or static dialplans in media servers (constitution, `TELECOM.md`). Only the HTTP
   control plane (web + API) may sit behind a CDN/WAF.
5. **Team and phase**: Commercial Beta is NOT READY; no live telecom or money movement is activated.
   Operational burden matters as much as unit cost (INFERRED: a small team).

## 2. Scope of the decision

Three independent choices, each with options; the SIP edge is deliberately **separate** from the
control-plane choice.

| Layer | What runs there |
|---|---|
| **Data** | PostgreSQL 18 (primary + PITR), Redis (sessions / rate limits; non-authoritative) |
| **Control-plane compute** | `web`, `api`, `authn`, `finance` containers (+ future workers: CDR ingest, billing jobs) |
| **SIP edge (D2)** | SIP proxy / SBC and media relays on static public IPs; future, Phase-gated |

## 3. Options

### 3.1 Database

| Option | Description |
|---|---|
| **DB-1 Managed PostgreSQL** | Provider-operated PG 18 with automated backups, PITR, HA standby, minor-version patching. |
| **DB-2 Self-run PostgreSQL on VMs** | PG 18 on dedicated VMs (primary + streaming standby), WAL archiving to object storage with a PITR tool (e.g. pgBackRest or WAL-G), HA via a manager (e.g. Patroni) or manual failover. |
| **DB-3 Self-run PostgreSQL on Kubernetes (operator)** | A PG operator on a managed cluster. |

Compatibility gate that **any DB-1 candidate must pass before it can be chosen** (UNKNOWN per vendor
until tested — the test itself needs owner authorization and a trial instance):

| # | Requirement | Why (source) |
|---|---|---|
| G1 | PostgreSQL **18** available (native `uuidv7()`) | constitution; migrations |
| G2 | Admin role can `CREATE ROLE … NOLOGIN NOINHERIT` and `GRANT role TO role WITH INHERIT FALSE, SET TRUE` / `ADMIN FALSE` | `trust-roles-bootstrap.sql`, `ledger-migration-pre.sql` |
| G3 | `ALTER FUNCTION … OWNER TO` a NOLOGIN role; `SECURITY DEFINER` functions; column-level `GRANT`/`REVOKE` | migrations 13-1 … 13-3E |
| G4 | No provider-injected role or extension that makes `ci-privilege-check.sql` / `ledger-drift-check.sql` fail (e.g. extra default privileges, PUBLIC grants) | drift check is fail-closed |
| G5 | PITR with a documented window ≥ 7 days and restore **to a new instance** (never in place only) | `BACKUP_RECOVERY.md` |
| G6 | Network restriction per client (private networking; ideally per-role source restriction ≈ `pg_hba`) | ADR-0025 I10 |
| G7 | TLS with `sslmode=verify-full` and a pinned CA | `SECURITY.md` transport |
| G8 | `max_connections` and per-role `CONNECTION LIMIT` settable | OPS-POOL-001 |
| G9 | Superuser-equivalent not required at runtime; bootstrap admin usable only in deploy windows | least privilege |
| G10 | Data residency in the owner's target region | UNKNOWN (market) |

If a managed service cannot provide G6 per role, the residual is recorded (role binding then rests on
credentials + network segmentation only), not hidden.

### 3.2 Control-plane compute

| Option | Description |
|---|---|
| **C-1 VMs + Docker Compose** | 2+ VMs per environment running the existing hardened topology (`docker-compose.isolation.yml` pattern: read-only root FS, `cap_drop: ALL`, per-service networks, file secrets), behind an HTTP load balancer / reverse proxy with TLS. |
| **C-2 Managed container platform** | Provider-run containers (serverless or service-based) with per-service secrets and private networking. |
| **C-3 Managed Kubernetes** | Provider control plane; NetworkPolicy for per-service ingress/egress, a mesh or CNI for mTLS, a secret store CSI driver. |
| **C-4 Self-run Kubernetes** | Listed for completeness; rejected for this phase (operational burden without matching benefit — INFERRED). |

### 3.3 SIP edge (D2) — always separate from the control plane

| Option | Description |
|---|---|
| **E-1 Dedicated VMs / bare metal with static public IPs**, same provider/region as the control plane | SIP proxy + SBC/media relay; UDP/TCP/TLS 5060/5061 and an RTP port range directly exposed; network DDoS protection at L3/L4 only. |
| **E-2 Dedicated hosts at a second provider / carrier-neutral facility** | Same as E-1, placed for carrier proximity and blast-radius separation; control channel to the API over an authenticated, encrypted link. |
| ~~E-3 Platform/PaaS containers or anything behind an HTTP proxy/CDN~~ | **Excluded** by the constitution and D2 (no HTTP proxy, needs static IPs, large UDP port ranges, predictable latency). |
| ~~E-4 Carrier-operated or third-party-hosted SBC~~ | **Excluded** by D2 (the edge must be TELVYN-operated). A vendor SBC appliance **operated by Telvyn** on E-1/E-2 hosts is allowed. |

Edge rules regardless of option: static IPs registered with carriers; no business logic or static
dialplans on media hosts (routing decisions come from the control plane); toll-fraud limits are
enforced before call admission (constitution, ADR-0021); the edge never holds financial credentials.
Detailed edge architecture belongs to **ADR-0032 (WS-B)**; this ADR only fixes its hosting envelope.

## 4. Criteria

Weights are proposals (sum 100). Scores are **INFERRED** (1 = poor … 5 = strong) and must be re-scored
against real vendor documentation after the owner shortlists candidates.

| Criterion | Weight | DB-1 | DB-2 | DB-3 |
|---|---:|---:|---:|---:|
| Role-model / migration compatibility (G1–G4, G9) | 20 | 3 (vendor-dependent) | 5 | 5 |
| Recovery: PITR, restore to new instance, tested drills | 20 | 5 | 3 | 3 |
| Operational burden (patching, HA, backups, on-call) | 20 | 5 | 2 | 2 |
| Network isolation (G6, private networking) | 10 | 3 | 5 | 4 |
| Cost at Beta scale | 10 | 3 | 4 | 3 |
| Portability / lock-in | 10 | 3 | 5 | 4 |
| Observability (metrics, logs, slow queries) | 10 | 4 | 3 | 3 |
| **Weighted (INFERRED)** | 100 | **3.9** | **3.7** | **3.4** |

| Criterion | Weight | C-1 | C-2 | C-3 |
|---|---:|---:|---:|---:|
| ADR-0025 fit: per-service secrets as files, separate networks, egress policy, mTLS | 25 | 4 (compose networks + host firewall; mTLS needs a sidecar/proxy) | 3 (vendor-dependent egress control) | 5 (NetworkPolicy + mesh) |
| Operational burden | 20 | 3 | 5 | 3 |
| Deploy safety (immutable digests, health-gated rollout, instant rollback) | 15 | 3 | 5 | 5 |
| Cost at Beta scale | 15 | 5 | 4 | 3 |
| Portability / lock-in | 15 | 5 | 2 | 4 |
| Path to horizontal scale (workers, replicas) | 10 | 2 | 4 | 5 |
| **Weighted (INFERRED)** | 100 | **3.8** | **3.8** | **4.2** |

C-3 scores highest on paper because it gives native NetworkPolicy and mesh mTLS; §6 still proposes
C-1 first because it reuses the already-verified topology with the least new moving parts — an
explicit trade-off for the owner (OD-H3), not a contradiction. The close scores are the honest result: the choice turns on owner priorities (cost vs burden vs
lock-in) and on vendor facts not yet verified, which is why no option is selected here.

## 5. Indicative cost ranges (USD / month, per environment)

**Not quotes.** INFERRED order-of-magnitude ranges for the *smallest configuration that satisfies the
constraints above*, at Beta scale (tens of tenants, low request rates, no live telecom). Excludes
taxes, support plans, carrier/DID charges, bandwidth spikes and staff time. Must be replaced by real
quotes before any decision.

| Component | Staging | Production (HA) | Notes |
|---|---|---|---|
| DB-1 managed PG 18 (+PITR, HA standby in prod) | 30 – 150 | 200 – 900 | HA roughly doubles the instance cost; PITR storage grows with WAL volume |
| DB-2 self-run PG (2 VMs + object storage) | 20 – 80 | 100 – 400 | + significant staff time (patching, failover drills) |
| Redis (managed or self-run) | 0 – 40 | 30 – 200 | non-authoritative; may co-locate in staging |
| C-1 VMs + Compose (2 hosts) + LB | 30 – 120 | 120 – 500 | |
| C-2 managed container platform | 20 – 150 | 150 – 700 | scales with always-on instances |
| C-3 managed Kubernetes (control plane + 3 nodes) | 100 – 300 | 300 – 1,200 | mesh/observability add-ons extra |
| Object storage for backups / WAL / evidence (versioned, immutable) | 5 – 30 | 20 – 150 | retention-driven |
| Observability (metrics, logs, alerting) | 0 – 100 | 50 – 600 | self-hosted is cheaper in cash, dearer in time |
| HTTP CDN/WAF (web + API only) | 0 – 50 | 20 – 300 | never in front of SIP/RTP |
| SIP edge E-1/E-2 (2 public-IP hosts, static IPs, L3/L4 DDoS) | 0 (not in staging until WS-B) | 80 – 600 | + per-IP charges; carrier cross-connects UNKNOWN |
| **Indicative total** | **~100 – 700** | **~650 – 4,000** | wide by design |

## 6. Proposed direction (for evaluation, not a selection)

Engineering's provisional preference, to be validated against vendor facts and owner priorities:

1. **Database: DB-1 (managed PostgreSQL 18)** *if and only if* a candidate passes the G1–G10 gate on a
   trial instance (owner-authorized, synthetic data). Otherwise **DB-2** with pgBackRest/WAL-G-class
   PITR to versioned object storage. Rationale: recovery quality and operational burden dominate for
   financial data and a small team.
2. **Compute: C-1 for staging and the first production release**, because it reuses the verified
   ADR-0025 topology unchanged (same networks, same secret files, same hardening), with a host
   firewall + a TLS sidecar/proxy for service-to-service mTLS and an egress allow-list. **Re-evaluate
   C-3** when workers (CDR ingest, billing jobs) or replica counts > 1 per service arrive (which also
   triggers the shared jti/limiter store, ADR-0025 I11).
3. **SIP edge: E-1 or E-2**, sized by WS-B (ADR-0032); never co-located with control-plane containers
   on the same host, never behind the HTTP CDN/WAF.
4. **One provider account/project per environment** (staging ≠ production), separate credentials,
   separate backup storage; production backup storage write-once (object lock) and readable only by
   the recovery role.

## 7. Owner decisions required before acceptance

| ID | Decision | Needed for |
|---|---|---|
| OD-H1 | Target market(s) and data-residency region(s) | G10, provider shortlist, SIP edge placement |
| OD-H2 | Budget envelope per environment (staging / production) | §5 |
| OD-H3 | Priority between operational burden, cost and portability (criteria weights) | §4 |
| OD-H4 | Provider shortlist to evaluate (2–3), and authorization for a trial account with **synthetic data only** to run the G1–G10 gate | §3.1 |
| OD-H5 | RPO / RTO targets (proposal in `BACKUP_RECOVERY.md`: RPO ≤ 5 min, RTO ≤ 4 h for production) | DB tier, HA |
| OD-H6 | Approval of the release-gate and migration policy in `STAGING_AND_RELEASE.md` | first deploy |
| OD-H7 | Observability approach: hosted vs self-run (`MONITORING_ALERTING.md`) | alerting |

## 8. Consequences

- **Easier:** the provider choice becomes a scored, evidence-based decision with explicit gates; the
  images (`docs/deploy/IMAGES.md`) are provider-neutral OCI images that run on C-1, C-2 or C-3.
- **Harder / costs:** managed PG candidates may fail G2–G4 (role model), forcing DB-2 and its on-call
  burden; C-1 needs hand-built mTLS and egress control; the SIP edge doubles the infrastructure
  surface (separate hosts, IPs, DDoS posture).
- **Not decided here:** provider, region, sizing, SLOs, the SIP edge design (ADR-0032), CI/CD
  delivery mechanism (registry, signing) beyond the proposals in `IMAGES.md`.
- **Follow-ups:** IMG-PRUNE-001, WEB-ENV-001, MON-METRICS-001, MON-LOG-001, REL-FREEZE-001,
  DR-DRILL-001 (defined in the companion documents).
