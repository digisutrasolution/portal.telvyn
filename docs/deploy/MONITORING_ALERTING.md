# Monitoring and alerting design — Telvyn DID Portal PROMAX

> Status: **PROPOSED** (WS-F, companion to ADR-0031 Proposed). Refines `docs/MONITORING.md` (which
> remains the summary). Tooling (hosted vs self-run) is an owner decision (OD-H7); this design is
> tool-neutral (OpenTelemetry / Prometheus-compatible signals).

## 1. Current instrumentation (SOURCE-INSPECTED, 2026-12-04)

- Health: `GET /healthz` (api), `GET /healthz` + `GET /readyz` (authn, finance).
- Logs: plain `console` output; financial and security events are persisted as **audit rows** in the
  database (mandatory, atomic). Log lines exist for the authn outbox ("not delivered", "accepted after
  … changed").
- **No metrics library, no tracing, no structured logger** in `apps/api` (no `prom-client`,
  OpenTelemetry, pino or winston dependency).
  - **MON-METRICS-001 (open):** add a metrics endpoint per process (internal network only, never on
    the public edge) with the RED metrics below.
  - **MON-LOG-001 (open):** structured JSON logs with a request/correlation id propagated api → authn
    / finance (in the caller assertion's `jti` or a header), and a redaction list (no secrets, tokens,
    TOTP codes, connection strings, full PANs/IBANs).

Until those exist, monitoring relies on healthchecks, database-side signals and audit-table queries.

## 2. Signals

### 2.1 Golden signals per process (api, authn, finance, web)

| Signal | Metric (proposed name) | Notes |
|---|---|---|
| Availability | `up`, healthcheck status | from the orchestrator / blackbox probe |
| Rate | `http_requests_total{service,route,method,status}` | route = template, never raw path (tenant ids) |
| Errors | 5xx ratio; **503 from internal calls** split by cause (timeout / unavailable / protocol refusal) | a protocol refusal (assertion/key mismatch) is a **deployment fault** (ADR-0025 I9) |
| Latency | `http_request_duration_seconds` p50/p95/p99 | finance budget 15 s, authn 5 s |
| Saturation | event-loop lag, heap, Prisma pool in-use / waiters / timeouts per pool | pool exhaustion answers 503 (OPS-POOL-001) |

### 2.2 Database

Connections vs budget (`DEVOPS.md` connection budget, per role), long transactions (> 30 s), lock
waits / `lock_timeout` hits, deadlocks, replication lag, **WAL archive success/age**, **last base
backup age**, PITR window, disk/WAL growth, slow queries (p95 by query id), autovacuum health, and
the **drift check** (`ledger-drift-check.sql`) run on a schedule (daily) against production — any non-OK result pages. The
script currently runs as the bootstrap admin (`DEVOPS.md`); a scheduled production run needs a
read-only variant under a dedicated monitoring role (**MON-DRIFT-001**, open) so the admin credential
is not held by a scheduler.

### 2.3 Security and money (business signals)

| Signal | Source | Why |
|---|---|---|
| Login failures / lockouts per minute; MFA failures; step-up failures | audit rows / logs | credential stuffing, relayed codes |
| Financial audit `DENIED` rate, especially `actorVerified: false` | financial audit | compromised api asserting actors (ADR-0025 I4) |
| Mandatory audit write failures (generic 500 on financial routes) | logs / 5xx on finance | money operations rolled back |
| Authn outbox: undelivered age / "accepted after … changed" lines | logs | TXSIG-DELIVERY-001 |
| Reconciliation: open exceptions, unmatched age, import failures | reconciliation tables | FUND-RECON-001 |
| Ledger invariants (debits = credits; derived balance consistency) | scheduled read-only check | append-only ledger integrity |
| Fraud-limit trips, velocity breaches | fraud events (ADR-0021) | toll fraud is existential |
| Governance: permission requests/approvals, auto-revocations | governance tables | privilege changes |

### 2.4 Telecom (when the SIP edge exists — ADR-0032)

Registrations, SIP response classes (4xx/5xx) per trunk, ASR / ACD / PDD, concurrent calls vs limits,
RTP packet loss / jitter, CDR ingest lag, carrier API failures, and **spend velocity per tenant**.
Edge metrics are collected over a private path; the edge never exposes metrics publicly.

## 3. SLOs (proposal; targets need owner input on scale)

| SLI | Proposed SLO |
|---|---|
| API availability (non-5xx on `/v1/*`, excluding 503 `ACCOUNT_BUSY`) | 99.5 % / 30 days (Beta) |
| API p95 latency (reads) | < 500 ms |
| Financial write p95 | < 5 s |
| WAL archive freshness | 99.9 % of minutes with last archive < 5 min old |
| Backup + drill compliance | 100 % (release gate R4) |

## 4. Alerting policy

Every alert is **actionable** and maps to a runbook entry (`RUNBOOK.md`, to be extended with the
platform). Severities:

| Sev | Response | Examples |
|---|---|---|
| **P1 — page** | immediate, 24×7 once production is live | api down > 2 min; `readyz` failing for authn or finance > 2 min; **any drift-check failure**; **ledger invariant violation**; WAL archiving failing > 10 min; backup older than 26 h; DB connections > 90 % of budget; spike in `actorVerified:false` DENIED events; fraud velocity breach |
| **P2 — ticket, same business day** | | 5xx ratio > 1 % for 15 min; p95 above SLO for 30 min; pool timeouts; reconciliation exceptions older than 3 days; authn outbox undelivered > 15 min; certificate expiry < 21 days |
| **P3 — review weekly** | | disk growth trend, slow-query regressions, SBOM/image scan new HIGH findings |

Rules: no alert without an owner and a runbook; alerts on symptoms first, causes second; deduplicate
per incident; staging alerts never page; alert payloads carry no secrets or personal data (tenant id
at most).

## 5. Log and data hygiene

- Retention: application logs 30 days hot / 1 year archive (proposal); audit rows live in the database
  under backup policy.
- Access to logs is role-restricted; production logs are not copied to staging.
- Monitoring identities are read-only and separate from runtime identities (one extra connection slot
  in the budget: "monitoring / readiness ≤ 2").

## 6. Implementation order (after ADR-0031 acceptance)

1. Blackbox probes + healthchecks + DB/backup metrics + drift-check schedule (no code change).
2. MON-LOG-001 structured logs with correlation ids and redaction.
3. MON-METRICS-001 RED metrics per process on an internal port.
4. Business-signal queries (read-only role) and dashboards.
5. Telecom signals with WS-B.
