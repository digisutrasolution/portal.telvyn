# RUNBOOK.md — Telvyn DID Portal PROMAX

> Status taxonomy: see PROJECT_STATE.md.

## Current state — EXISTING

**Empty by necessity** — no system is running. Every entry below is PLANNED and
gets written *with* the feature/infrastructure it operates, containing
copy-paste-runnable commands with real paths and hosts (never placeholders).

## Procedure index — PLANNED

1. Deploy / rollback
2. Run & verify a DB migration
3. Restore database from backup (drill-tested)
4. Rotate a compromised secret/credential
5. Suspend a customer / freeze billing
6. Investigate a stuck DID order or port request
7. CDR ingest backlog recovery
8. Fraud event lock-down
9. Incident response & post-mortem template

## On-call quick facts

| Item | Value | Status |
|---|---|---|
| Production URL | https://portal.telvyn.co | not live |
| Hosting | — | UNKNOWN |
| Escalation | — | UNKNOWN |

---

## Local auth data plane + e2e (Phase 2)

Bring up Postgres 18 + Redis, apply the schema, create an operator, run the suite:

```bash
cd "D:/Claude Dev/portal.telvyn.co"
docker compose -f docker-compose.dev.yml up -d
cp .env.example .env   # then set JWT_ACCESS_SECRET + APP_ENCRYPTION_KEY (openssl rand)
npx pnpm@9 --filter @telvyn/api exec prisma migrate dev --name init_auth
npx pnpm@9 --filter @telvyn/api test          # 13-scenario auth e2e + unit
```

Create/reset an operator login (no hardcoded credentials — supply at call time):

```bash
npx pnpm@9 --dir "D:/Claude Dev/portal.telvyn.co" --filter @telvyn/api create-operator -- ops@telvyn.co 'a-strong-passphrase-here' 'Ops One'
```

Run the API in dev (listens on :3311, health at /healthz):

```bash
npx pnpm@9 --dir "D:/Claude Dev/portal.telvyn.co" --filter @telvyn/api dev
```

---

## Tenancy + RBAC bootstrap (Phases 3+4)

After the auth data plane is up and migrated:

```bash
cd "D:/Claude Dev/portal.telvyn.co"
npx pnpm@9 --filter @telvyn/api exec prisma migrate dev --name tenancy_rbac
npx pnpm@9 --filter @telvyn/api exec prisma db seed          # permission catalog + system roles
npx pnpm@9 --filter @telvyn/api create-operator -- ops@telvyn.co 'a-strong-passphrase' 'Ops One'
npx pnpm@9 --filter @telvyn/api create-tenant   -- telvyn "Telvyn Platform" ops@telvyn.co owner
npx pnpm@9 --filter @telvyn/api test                          # unit + auth + authz e2e
```

Enable RLS defense-in-depth in production (after `prisma migrate deploy`), run as a NOBYPASSRLS role:

```bash
psql "$DATABASE_URL" -f apps/api/prisma/rls/enable-rls.sql
```

---

## Local dev WITHOUT Docker (this machine — PostgreSQL 17 + Redis already running)

Docker isn't installed here; the workspace's local PostgreSQL 17 (:5432) and
Redis (:6379) are used instead. PG17 lacks native `uuidv7()`, so a polyfill is
applied once. `apps/api/.env` points at :5432/:6379 (gitignored).

```bash
# 1. As the postgres superuser — create the role + database (one time):
& "D:\Claude Dev\pgsql\bin\psql.exe" -U postgres -h localhost -p 5432 -v ON_ERROR_STOP=1 -c "CREATE ROLE telvyn LOGIN PASSWORD 'telvyn_dev' CREATEDB;" -c "CREATE DATABASE telvyn OWNER telvyn;"
# 2. Install the uuidv7() polyfill into the telvyn DB (one time):
$env:PGPASSWORD='telvyn_dev'; & "D:\Claude Dev\pgsql\bin\psql.exe" -U telvyn -h localhost -p 5432 -d telvyn -f "D:\Claude Dev\portal.telvyn.co\apps\api\prisma\pg17-uuidv7.sql"
# 3. Point the session at the local ports (overrides any stale env), then migrate/seed/test:
$env:DATABASE_URL='postgresql://telvyn:telvyn_dev@localhost:5432/telvyn?schema=public'; $env:REDIS_URL='redis://localhost:6379'
npx pnpm@9 --filter @telvyn/api exec prisma migrate dev
npx pnpm@9 --filter @telvyn/api exec prisma db seed
npx pnpm@9 --filter @telvyn/api test
```

---

## Financial trust-boundary roles (Phase 13-3A, ADR-0023) — before migrating

Every database that will receive migration `20261130190000_financial_trust_boundary` needs the
roles `telvyn_authn` and `telvyn_finance` first. Run as the cluster/bootstrap administrator of
**that** database only (never 5432/5433/5434 protected instances without separate authorization):

```powershell
# From the repo root (D:\Claude Dev\portal.telvyn.co). Example: the isolated ledger dev cluster.
Get-Content scripts/db/trust-roles-bootstrap.sql | docker exec -i telvyn-ledger-dev-pg `
  psql -U telvyn_ledger_admin -d telvyn_ledger_e2e -v confirm_target=1 -v db_name=telvyn_ledger_e2e -v ON_ERROR_STOP=1 -f -
```

Then set each login password from the secret manager in an interactive `psql` session as the
administrator (`\password telvyn_authn`, `\password telvyn_finance` — the password is never
echoed or placed on a command line), record them only in the gitignored role file
(`.env.ledger-dev.roles`: `AUTHN_DATABASE_URL`, `FINANCE_DATABASE_URL`) or the environment's
secret store, and only then run `prisma migrate deploy` as `telvyn_migrator`.

Operational notes:
- The API opens three pools (`DATABASE_URL`, `AUTHN_DATABASE_URL`, `FINANCE_DATABASE_URL`); size
  `max_connections` for all three (OPS-POOL-001). *Update 2026-12-01 (TB-RR-1, ADR-0025):* each pool now
  belongs to its own process (api / authn / finance); budget in `DEVOPS.md`.
- A refused financial call with SQLSTATE `LG040` means no posting authorization in the current
  transaction; `LG041` means a posting without its ALLOWED audit event; `LC007` an operation that is
  not in the (empty) database catalogue; `AZ001`–`AZ005` a protected-authority write;
  `AZ010`/`AZ011` an MFA-state / trusted-writer violation. None of these is retried.
- Granting a `billing.*` permission to anyone requires the schema owner today; there is no runtime
  path until 13-3B (maker-checker). Do not assign financial permissions to real users.
  *Update 2026-11-30 (Phase 13-3B, ADR-0024 — implemented + verified):* a role-held
  `billing.*` key no longer confers anything; financial permissions are granted only through the governed
  procedures in the next section. Still: do not assign financial permissions to real users.

## Financial permission governance (Phase 13-3B, ADR-0024) — keys, revocation, expiry

Status: implemented + verified (`feat/phase-13-3b-financial-governance`); **not deployed**. No
financial permission is assigned to a real user. Every database that receives
`20261130210000_financial_permission_governance` needs `telvyn_fin_gov` first — re-run
`scripts/db/trust-roles-bootstrap.sql` exactly as in the previous section (it is idempotent and now also
creates `telvyn_fin_gov`), then `ledger-migration-pre.sql` → `prisma migrate deploy` →
`ledger-migration-post.sql` (`DEVOPS.md`).

### Provision a governance key (`fin-gov-bootstrap.sql`) — NOT AUTHORIZED for production users in 13-3B

The four keys `billing.governance.request` / `.approve` / `.revoke` / `.read` are OWNER_ONLY: the API
cannot grant them. One run inserts **one** BOOTSTRAP assignment and its OWNER event atomically. Every run
needs an owner-approved change reference; in 13-3B it may be run only on an isolated dev / verify
database for test identities. Running it for a real person — on any environment — waits for the
commercial-activation gate (TB-RR-1, ADR-0024 G9) and a separate owner authorization.

Run as the cluster/bootstrap administrator of **that** database (it must be able to `SET ROLE
telvyn_migrator`; never 5432/5433/5434 protected instances without separate authorization). The membership
id and change reference are copied from the owner-approved change record; the script asserts the database
name, `confirm_target`, the key (governance keys only), the change-reference format
(`^[A-Z][A-Z0-9_-]{2,63}$`), and that the membership is ACTIVE, MFA-enabled, in an ACTIVE PLATFORM tenant,
and does not already hold the key:

```powershell
# From the repo root (D:\Claude Dev\portal.telvyn.co). Example: the isolated ledger dev cluster.
# $MembershipId and $ChangeRef come from the owner-approved change record; one key per run.
Get-Content scripts/db/fin-gov-bootstrap.sql | docker exec -i telvyn-ledger-dev-pg `
  psql -U telvyn_ledger_admin -d telvyn_ledger_e2e -v ON_ERROR_STOP=1 -v confirm_target=1 `
  -v db_name=telvyn_ledger_e2e -v membership_id=$MembershipId `
  -v permission_key=billing.governance.approve -v change_ref=$ChangeRef -f -
```

Expected last line: `FIN_GOV_BOOTSTRAP_OK: one governance assignment and its OWNER event committed.` Any
`ABORT:` line means nothing was written. Separation of duties is only meaningful with at least two
distinct approvers (`billing.governance.approve`) who are not the requesters of each other's grants
(FG020 / FG021); provision request, approve, revoke and read keys to different people where possible.

### Emergency revocation

Pick the fastest path that is available; each one is immediate, permanent and audited
(`FinancialPermissionEvent`). Re-activating a membership or user later restores **nothing** — authority
needs a new governed request.

**A. Via the API (preferred — needs a member holding `billing.governance.revoke` with MFA).** Find the
ACTIVE assignment (`billing.governance.read`), take a step-up grant for purpose
`financial_permission.revoke` with the revoker's current TOTP code, then revoke within 300 s:

```bash
# 1. List the subject's active assignments (reader token).
curl -fsS "https://api.portal.telvyn.co/v1/platform/financial-permission-assignments?status=ACTIVE&userId=$SUBJECT_USER_ID" \
  -H "Authorization: Bearer $TELVYN_PLATFORM_TOKEN"
# 2. Step-up for the revoke purpose (the TOTP code is read without echo, never stored).
read -rs TOTP
GRANT_ID=$(curl -fsS -X POST https://api.portal.telvyn.co/v1/auth/step-up \
  -H "Authorization: Bearer $TELVYN_PLATFORM_TOKEN" -H "Content-Type: application/json" \
  -d "{\"purpose\":\"financial_permission.revoke\",\"code\":\"$TOTP\"}" | jq -r .grantId); unset TOTP
# 3. Revoke one assignment (repeat 2-3 per assignment: each grant is single-use).
curl -fsS -X POST "https://api.portal.telvyn.co/v1/platform/financial-permission-assignments/$ASSIGNMENT_ID/revoke" \
  -H "Authorization: Bearer $TELVYN_PLATFORM_TOKEN" -H "Content-Type: application/json" \
  -H "X-Correlation-Id: $INCIDENT_ID" \
  -d "{\"reasonCode\":\"EMERGENCY_REVOKE\",\"stepUpGrantId\":\"$GRANT_ID\"}"
```

Response `{ "id": "…", "status": "REVOKED" }`. A 403 `step_up_required` means the grant expired, was
already used, or belongs to another session or purpose — take a new one. A 409 `already_decided` means
the assignment is already REVOKED; a 404 `not_found` means the id is unknown.

**B. Via membership (or user) suspension — no governance key needed, revokes everything at once.** As the
schema owner on that database; the SECURITY DEFINER triggers revoke every ACTIVE assignment of the
membership (`MEMBERSHIP_INACTIVE`) or of all the user's memberships (`USER_INACTIVE`, or `MFA_DISABLED`
when MFA is turned off) and write SYSTEM events in the same transaction. This also removes all
non-financial access of that membership / user:

```powershell
# $MembershipId from the incident record. Example: the isolated ledger dev cluster.
@'
BEGIN;
SET LOCAL ROLE telvyn_migrator;
UPDATE "Membership" SET "status" = 'SUSPENDED', "updatedAt" = now() WHERE "id" = :'membership_id';
COMMIT;
SELECT "permissionKey", "status", "revocationKind" FROM "FinancialPermissionAssignment"
 WHERE "membershipId" = :'membership_id' ORDER BY "grantedAt";
'@ | docker exec -i telvyn-ledger-dev-pg psql -U telvyn_ledger_admin -d telvyn_ledger_e2e `
  -v ON_ERROR_STOP=1 -v membership_id=$MembershipId -f -
```

The final SELECT must show no ACTIVE row. Any writer that suspends the membership (or disables / deletes
the user, or turns off MFA) has the same effect, because the trigger fires for every writer.

### Expiry sweep

PENDING requests expire 24 h after creation. Approve / reject / cancel already expire a due request lazily
(the caller gets 409 `request_expired`), so the sweep is housekeeping: it moves the remaining due requests
to EXPIRED with a SYSTEM event. It is bounded (`limit` 1..1000), idempotent and `SKIP LOCKED`-safe to run
concurrently. There is no in-process timer and no HTTP endpoint in 13-3B; only `telvyn_finance` may execute
it. Run it as `telvyn_finance` (password typed at the prompt from the secret store, never on the command
line):

```powershell
docker exec -it telvyn-ledger-dev-pg psql -h 127.0.0.1 -U telvyn_finance -d telvyn_ledger_e2e `
  -v ON_ERROR_STOP=1 -c "SELECT billing.fin_gov_expire_due(1000) AS expired"
```

Repeat while `expired` equals the limit.

### SQLSTATEs (none is retried by the API except 40001 / 40P01 / 55P03 → 503 `busy`)

`FG001` actor not an active MFA platform member · `FG002` governance key missing · `FG003` step-up not
fresh / not bound · `FG005` arguments · `FG006` idempotency key reused differently · `FG010` key not
grantable via maker-checker · `FG011` subject not eligible · `FG012` already held · `FG013` duplicate
pending / reused key or grant · `FG014` not found · `FG015` already decided · `FG016` stale details ·
`FG020` separation of duties · `FG021` reciprocity · `FG022` maker no longer authorized · `FG023` cancel by
non-maker · `FG090` change without event · `FG091` delete / truncate / append-only · `FG092` wrong writer ·
`FG093` illegal transition · `FG094` binding immutable · `FG095` FIXTURE without E2E marker · `FG096`
binding mismatch.

## Prepaid manual funding (Phase 13-3C, ADR-0026) — migrate, enable, diagnose

Status: implemented; **not deployed**; no one holds `billing.funding.manual`.

**Migrating:** same sequence as TB-RR-1 below (pre-window → `prisma migrate deploy` → post-window → grants
→ drift `PREPAID_FUNDING_DRIFT_OK` → privilege `PRIV_CHECK_FUNDING_OK`). The migration refuses a database
whose catalogue already holds a non-fixture row. If it fails, nothing is applied (single transaction); a
failed attempt leaves a rolled-back history row that Gate B refuses — rebuild that verification database
from empty with owner approval rather than editing history.

**Enabling for an operator (owner-gated, not authorized for production):**
1. An authentication-domain sender delivers `AuthnMessageOutbox` (TXSIG-DELIVERY-001). Without it no
   confirmation code reaches anyone and funding stays impossible.
2. Assign `billing.funding.manual` to at least two platform members through the 13-3B governance flow
   (two governors, step-up each). MFA is required; changing the holder's email or disabling MFA revokes it.

**Operating flow:** maker verifies the bank transfer → `POST /v1/auth/step-up/confirmations` (purpose
`prepaid.funding.request`, the exact details) → reads the email, checks amount / account / reference →
`POST /v1/auth/step-up` with TOTP + confirmation → `POST /v1/billing/funding-requests`. Checker reviews
`GET …/{id}` → confirmation for `prepaid.funding.approve` with the reviewed `detailsHash` → step-up →
`POST …/{id}/approve`.

**SQLSTATEs (FN):** `FN001` actor ineligible · `FN002` key missing · `FN003` step-up / confirmation / digest
· `FN004` arguments (incl. value date in the future or > 90 days old) · `FN005` account not found · `FN006`
not fundable (mode, currency, no `customer_funds`) · `FN007` account status · `FN008` request not found ·
`FN009` already decided · `FN010` idempotency conflict · `FN011` duplicate bank reference · `FN012` stale
details · `FN013` expired · `FN014` operation unavailable (catalogue row disabled / deleted — the emergency
stop) · `FN020` separation of duties · `FN021` requester no longer eligible · `FN022` cancel by non-maker ·
`FN090` change without audit · `FN091` binding immutable · `FN093` illegal transition. `SG005` grant without
a same-transaction confirmation; `LC008` context authorization of a DEDICATED operation.

**A posted funding is never deleted.** Corrections need the future reversing operation (FUND-REV-001).

## Process isolation (TB-RR-1, ADR-0025) — migrate, run, diagnose

Status: implemented + verified, merged via PR #44 (`main` `2c243b4`); **not deployed**.

**Migrating a database** (owner, per target, never a protected instance 5432/5433/5434):
1. `scripts/db/ledger-migration-pre.sql` — opens the window; `20261201090100` replaces
   `billing.fin_gov_actor_check` as `telvyn_fin_gov` and fails closed without it.
2. `prisma migrate deploy` as `telvyn_migrator` — `20261201090000` (operation digest, trust-identity column
   reads), `20261201090100` (governance actor serialization), `20261201090200` (`telvyn_app` loses SELECT on
   `User.mfaSecretEnc` / `mfaLastTotpStep`), `20261201090300` (actor lock order; per-column `User` UPDATE —
   also needs the window). Each asserts its result and aborts on mismatch.
3. `scripts/db/ledger-migration-post.sql`, then the grants script (`ci-bootstrap-grants.sql` /
   `ledger-dev-grants.sql` — both keep the `User` column grant), then `ledger-drift-check.sql`
   (`PROCESS_ISOLATION_DRIFT_OK`, `GOV_ACTOR_SERIALIZATION_DRIFT_OK`,
   `GENERAL_RUNTIME_TOTP_ISOLATION_DRIFT_OK`) and `ci-privilege-check.sql` as `telvyn_app`
   (`PRIV_CHECK_PROCESS_ISOLATION_OK`).

**Running the three processes locally:** see `DEVOPS.md` "Process isolation topology". Start `authn` and
`finance` first; the api's financial / MFA routes answer 503 until they are ready.

**Diagnosing:**
- `GET /healthz` and `GET /readyz` on authn (3312) and finance (3313) inside their networks; `readyz` fails
  when that service's own database identity cannot connect.
- Public **503 + `Retry-After: 5`** on login-with-MFA, MFA management or step-up → authn unavailable or timed
  out (5 s); on a financial write → finance unavailable or timed out (15 s), or a definitive busy account
  (`ACCOUNT_BUSY`). Never retried automatically; the client retries with the same `Idempotency-Key`.
- A 503 with an api log line `internal call refused without a public reason` → a caller-assertion or key
  mismatch between services (deployment fault: wrong public key, clock skew > 5 s, wrong service URL). Check
  the key files and clocks; it never fails open.
- A service exiting at boot with `refusing to start, secrets of another service are present: <NAME>` → that
  secret was injected into the wrong container; remove it (the value is never printed).
- `403 A valid step-up grant … is required` on a financial write → the attestation does not match this
  exact request (different details, other session, expired, consumed) — request a new step-up for the
  operation being submitted.

**Rotation** of database passwords, the caller-assertion key, the attestation key and the TOTP key:
`DEVOPS.md` "Credential and key rotation" (owner only; one service at a time).

## Live engine management plane — Kamailio over mTLS/WireGuard (Phase 12M-4)

The first real engine connector (`KamailioJsonRpcConnector`) proven end-to-end
against a disposable Kamailio 6.1 test engine. The management plane is PRIVATE:
WireGuard transport + an nginx mTLS gateway; SIP/RTP stay closed. Default is
unchanged (`NullEngineConnector`) until `ENGINE_CONNECTOR=kamailio` is set.

**VPS (dedicated, `167.114.98.53` / host `vps-9345109a`, Ubuntu 24.04):**
- Kamailio JSON-RPC on loopback only: `/etc/kamailio/kamailio.cfg` = a
  management-only config (`listen=tcp:127.0.0.1:8000`, `xhttp` + `jsonrpcs`
  `transport=1`, `event_route[xhttp:request]` → `127.0.0.1` source check →
  `^/RPC` → `jsonrpc_dispatch()`). No public SIP. Verify:
  `curl -s -X POST http://127.0.0.1:8000/RPC -d '{"jsonrpc":"2.0","method":"core.version","id":1}'`
- mTLS gateway: `/etc/telvyn/mtls/` holds `ca.{crt,key}`, `server.{crt,key}`
  (SAN `IP:10.9.0.1`), `client.crt`. nginx site `engine-mgmt` listens
  `10.9.0.1:8443 ssl` (`ssl_verify_client on`) → `proxy_pass http://127.0.0.1:8000/RPC`.
  Port opened on the tunnel only: `ufw allow in on wg0 to any port 8443 proto tcp`.
- WireGuard: `wg0 = 10.9.0.1/24`, port `51820`; control-plane peer `10.9.0.2`.

**Control-plane host (this dev box = `10.9.0.2`):** WireGuard for Windows tunnel
(AllowedIPs `10.9.0.1/32`, endpoint `167.114.98.53:51820`). The `ENGINE_API`
vault credential's secret is a JSON mTLS bundle `{"cert","key","ca"}`; the client
private key is generated here and never leaves (only its CSR goes to the VPS CA).

**Prove it (from `apps/api`, services up):**
```bash
node -r @swc-node/register scripts/probe-live-engine.ts "<dir with client.crt/client.key/ca.crt>" https://10.9.0.1:8443
# → ENGINE PROBE RESULT: { "status": "HEALTHY", "detail": "reachable — kamailio 6.1.5 ...", "contacted": true }
```
Or the opt-in integration test:
```bash
# INC-DB-001B: E2E files run only through the guarded lane. Set an approved profile's
# variables first, e.g. ws-a (docs/DEVOPS.md, "Guarded E2E regression"); local-isolated is retired.
ENGINE_LIVE_MTLS_DIR="<dir>" corepack pnpm test:e2e test/telecom-engine-live.e2e.test.ts
```
To wire the running API to the live engine, set in `apps/api/.env`:
`ENGINE_CONNECTOR=kamailio` and `ENGINE_MGMT_ALLOWLIST=10.9.0.1/32@8443`.

**Gotchas hit (save yourself the time):**
- `wg-quick save wg0` can DROP the `Address = 10.9.0.1/24` line → nginx
  `bind() to 10.9.0.1:8443 failed (99: Cannot assign requested address)`. Re-add:
  `ip addr add 10.9.0.1/24 dev wg0` and restore the line in `wg0.conf`.
- A stale apt index gives nginx `404 Not Found`; if `apt-get update` won't lock,
  a hung `apt-get update` may be holding it (`ps -o etime -p <pid>`) — kill it,
  clear `/var/lib/apt/lists/lock` + dpkg locks, `dpkg --configure -a`, re-update.
- A MITM antivirus on the control-plane host (e.g. AVG Web/Mail Shield) will
  intercept the TLS and present its own cert → `UNABLE_TO_VERIFY_LEAF_SIGNATURE`.
  Disable its HTTPS scanning / add an exception. A real control-plane host has no
  such interception.
- Windows `curl` uses the schannel TLS backend and cannot load a PEM client cert
  (`schannel: Failed to import cert file`) — use Node (the connector) to test mTLS.

---

## Engine config apply — htable (Phase 12N-4b, ADR-0013) — OPERATOR-GATED

The real apply mutates ONLY the dedicated `telvyn` in-memory htable via JSONRPC.
It is off by default; the live mutation needs the VPS prerequisite + operator
confirmation.

**VPS prerequisite (one-time, on `vps-9345109a`):** declare the htable in the
management-only `kamailio.cfg`, then restart Kamailio:
```bash
# add near the other loadmodule lines:
#   loadmodule "htable.so"
# add near the other modparam lines:
#   modparam("htable", "htable", "telvyn=>size=8;")
grep -q 'htable.so' /etc/kamailio/kamailio.cfg || sed -i '/loadmodule "jsonrpcs.so"/a loadmodule "htable.so"' /etc/kamailio/kamailio.cfg
grep -q 'telvyn=>size' /etc/kamailio/kamailio.cfg || sed -i '/modparam("jsonrpcs"/a modparam("htable", "htable", "telvyn=>size=8;")' /etc/kamailio/kamailio.cfg
kamailio -c -f /etc/kamailio/kamailio.cfg && systemctl restart kamailio
# verify the table exists (empty dump is fine):
curl -s -X POST http://127.0.0.1:8000/RPC -d '{"jsonrpc":"2.0","method":"htable.dump","params":["telvyn"],"id":1}'
```

**Live apply test (opt-in, MUTATES the `telvyn` htable — disposable VPS only):**
after confirming identity/version/private path and the `telvyn` htable exists, and
with explicit operator go-ahead:
```bash
ENGINE_LIVE_MTLS_DIR="<dir with client.crt/client.key/ca.crt>" \
ENGINE_LIVE_ENDPOINT=https://10.9.0.1:8443 \
ENGINE_LIVE_ALLOWLIST=10.9.0.1/32@8443 \
corepack pnpm test:e2e test/telecom-engine-apply-live.e2e.test.ts   # guarded lane (INC-DB-001B)
```
It applies a small set, verifies, re-applies (idempotent 0-op), then rolls back to
empty. To wire the running API to real apply, set `ENGINE_CONNECTOR=kamailio` +
`ENGINE_MGMT_ALLOWLIST=10.9.0.1/32@8443` in `apps/api/.env`. Production DI stays
`NullEngineConnector` until that flag is set.

## Toll-fraud alerts (Phase 12R, SEC-002) — the alert → response path

Toll fraud is the #1 ranked risk (SEC-002). The fraud control plane records
fraud-relevant occurrences as append-only **`FraudEvent`** rows, read via
`GET /v1/fraud/events` (`fraud.events.read`; owner/admin/auditor), newest-first,
filterable by `type`/`severity`. Every alert carries `source` (the control),
`code` (machine reason), `severity`, an optional `correlationId` (the call
attempt), and bounded non-PII `metadata` (e.g. `destinationCountry`).

**Current wiring (as of 12R-7).** Two producers emit today:
- **`KILL_SWITCH`** — on every kill-switch activate/deactivate (12R-3). CRITICAL
  on activate, WARNING on deactivate.
- **`AUTHORIZATION_DENIED`** — `FraudAlertService` maps a denied toll-fraud
  decision to an alert (12R-7), throttled to one per `(tenant, code)` per 60s and
  **fail-open** (records even if the throttle store is down — a dropped alert is
  worse than a duplicate).

> **NOT YET LIVE:** nothing calls `FraudAlertService` at call time yet — the
> `/v1/fraud/authorize/preview` decision is a dry run and deliberately does **not**
> alert. Alerts begin flowing when the owner-gated call-authorization path (12R-8)
> is wired. `LIMIT_WARNING` (approaching a cap, pre-deny) has no producer yet.

**Severity → response.**

| Severity | Meaning | On-call response |
|---|---|---|
| CRITICAL | kill-switch active, or a usage store is down and calls are failing closed | Treat as an incident. Confirm scope (global vs one tenant), page the owner for a kill-switch; for a store outage see below. |
| WARNING | a policy breach denied a call (spend / velocity / geo-destination) | Triage: is it one tenant or many? Legitimate traffic growth, or a compromised account / unexpected destinations? |
| INFO | informational | Note; no immediate action. |

**By `code` (source → what it means → action).**

- `GLOBAL_KILL_SWITCH_ACTIVE` / `TENANT_KILL_SWITCH_ACTIVE` (`kill-switch`,
  CRITICAL) — all calling (platform-wide, or for one tenant) is halted. Expected
  during an active incident; if unexpected, find who toggled it
  (`fraud.kill_switch.*` AuditLog) and why.
- `COUNTERS_UNAVAILABLE` / `SPEND_RESERVATIONS_UNAVAILABLE` (`velocity` / `spend`,
  CRITICAL) — **Redis is unreachable**, so velocity / reserved-spend cannot be
  read and the decision is **failing closed** (denying calls for tenants that have
  those limits). This is an infrastructure incident, not fraud: restore Redis
  (check `REDIS_URL`, the host, and connectivity), confirm `GET /v1/fraud/events`
  stops emitting these, and verify calls recover. Do **not** disable the limits to
  "fix" it — that removes the fraud control.
- `PER_CALL_SPEND_EXCEEDED` / `DAILY_SPEND_EXCEEDED` / `MONTHLY_SPEND_EXCEEDED`
  (`spend`, WARNING) — the call's estimate (or the period's reserved spend) breached
  a tenant spend cap. Confirm the cap (`GET /v1/fraud/policies/spend-limits`) is
  intentional; a sudden spike in denials for one tenant suggests a compromised
  account or a dialer loop — consider the tenant kill-switch.
- `CALLS_PER_MINUTE_EXCEEDED` / `CALLS_PER_HOUR_EXCEEDED` / `CALLS_PER_DAY_EXCEEDED`
  / `CONCURRENT_CALLS_EXCEEDED` (`velocity`, WARNING) — a rate / concurrency cap was
  hit. Same triage: expected burst vs. abuse. Review the velocity limit
  (`GET /v1/fraud/policies/velocity-limits`).
- `COUNTRY_DENIED` / `PREFIX_DENIED` (`destination`, WARNING) — a call to a denied
  country / dial prefix. Repeated attempts to high-cost / premium destinations are a
  classic toll-fraud signature — check the account for compromise.
- `INVALID_DESTINATION` (`destination`, WARNING) — the dialled number did not
  normalize to E.164. Usually a client/data bug; a flood from one tenant can still
  indicate probing.

**Escalation.** A tenant kill-switch (`POST /v1/fraud/kill-switch/activate`,
`fraud.killswitch.manage`) halts one tenant's calling; the global switch
(`/v1/fraud/kill-switch/global/activate`, platform-admin) halts all of it. Both
are audited and emit a `KILL_SWITCH` event. Deactivate only once the cause is
understood.

## Fraud maintenance sweep (Phase 12R-9) — scheduled reconcile

Call authorization (12R-8) holds two resources per in-flight call: a spend
reservation and one concurrent-call gauge count. The call path returns both on
`POST /v1/fraud/authorize/complete` or `…/abandon`. When a call is authorized but
never finalized (a crash, or the engine never reports the end), those holds leak —
left alone, leaked concurrent counts would slowly wedge a tenant's concurrent-call
cap at the ceiling and deny good calls.

The sweep is the backstop. `POST /v1/fraud/maintenance/sweep` (platform-only,
`fraud.maintenance.run`) marks reservations past their TTL (6 h) as EXPIRED,
returns their spend hold, AND releases the matching concurrent-gauge count. It is
system-wide (all tenants), idempotent, and safe to run concurrently. Response:
`{ "expiredReservations": N, "concurrentReleased": N }`.
Each EXPIRED transition is one guarded UPDATE on `status = 'ACTIVE' AND expiresAt <= now` (Step 14
slice 1): a hold finalized, or whose expiry moved, between the sweep's select and its update is left
alone, so a hold is expired — and its spend gauge and slot returned — at most once.

**Schedule it externally** — the service runs no in-process timer on purpose (one
would fire on every instance of the stateless, horizontally scaled API). Point an
ops cron / k8s CronJob at the endpoint every few minutes with a platform identity:

```bash
# every 5 minutes — adjust to call volume
*/5 * * * * curl -fsS -X POST https://api.portal.telvyn.co/v1/fraud/maintenance/sweep \
  -H "Authorization: Bearer $TELVYN_PLATFORM_TOKEN" >/dev/null
```

A sweep that repeatedly reports a high `concurrentReleased` means calls are being
authorized but not finalized — check the call path's complete/abandon reporting,
not the sweep.

### Finalization and replay semantics (Wave 2, F-BC-05..F-BC-08)

Only the request that creates a hold takes a concurrent-gauge slot. Until the hold
is admitted (every cap passed) that request owns the slot and returns it itself on
any deny or failure; once admitted, the slot is returned exactly once — by the
request (or sweep) that moves the admitted hold out of ACTIVE with a status-guarded
update. Retried or duplicate `complete` / `abandon` calls are therefore safe: they
still answer `204` but return nothing a second time, and the API logs
`complete|abandon callKey finalized=<outcome> … (no slot returned)`.
A steady stream of those lines means the call path is retrying finalization —
investigate the caller, not the gauge.

| Signal | Meaning | Action |
|---|---|---|
| `409` problem `code: call_key_reused` (+ fraud event `CALL_KEY_REUSED` on `/authorize`) | a `callKey` was reused with a different destination or estimate, or a `/complete` was repeated with a different actual cost | treat as a misbehaving or compromised caller; the original hold is untouched. Retries that hit holds created before Wave 2 (no fingerprint) also get 409 — a one-off false positive during the cut-over |
| DENY `idempotency/AUTHORIZATION_IN_PROGRESS` | a retry arrived while the original authorization was still deciding | caller retries after the original answer; never treat as ALLOW. If the original process crashed mid-authorization, every retry gets this until the 6 h TTL: recover with `/abandon` for that `callKey` (or use a new `callKey`) |
| DENY `currency/CURRENCY_MISMATCH` (alerted) | the tenant's enabled spend limits use more than one currency | the tenant aligns its spend limits to one currency; no conversion is ever applied |

Spend gauges are kept per currency and per UTC window (F-S13-RR-01):
`fraud:spend:{tenantId}:{currency}:DAILY:{yyyymmdd}` and `fraud:spend:{tenantId}:{currency}:MONTHLY:{yyyymm}`.
A decision reads the keys of the current UTC day and month. A hold is counted in the windows of the
instant it was reserved, which is stored as its `SpendReservation.createdAt`; settle, release and the
sweep lower exactly those keys, so a hold reserved before 00:00 UTC (or before the 1st) and finalized
after it never lowers the new window. A window key expires one hour after its window ends; lowering a
key that has already expired is a no-op (the key is not recreated). To compare a gauge with the rows,
sum `amountMicros` of the tenant's ACTIVE holds in that currency whose `createdAt` falls in the window.
The window-less per-currency keys `fraud:spend:{tenantId}:{currency}:{DAILY|MONTHLY}` used before
F-S13-RR-01 are no longer read or written. They usually expire with the TTL they were given, but the
pre-fix decrement script's zero floor could `SET` a key without a TTL, so some may never expire. After
the drain-and-deploy, list them with `redis-cli --scan --pattern 'fraud:spend:*:DAILY'` and
`--pattern 'fraud:spend:*:MONTHLY'` (no window suffix), confirm `TTL` is `-1`, and `DEL` those keys;
they are not read by any decision, so removing them changes no admission outcome.
Keys in the pre-Wave-2 format `fraud:spend:{tenantId}:{period}` are no longer read
for decisions; holds created before Wave 2 (no fingerprint) are still returned to
that legacy key when finalized or expired, so the new per-currency gauges are never
lowered by money they did not count. The legacy keys expire with their window TTL.
A hold with no currency (the tenant has no spend limit) is counted against no spend
gauge.

**Deploying this change:** do not run pre-Wave-2 and Wave-2 API instances side by
side. An old instance releases the concurrent slot unconditionally, lowers the old
spend key for new holds, and replays un-admitted holds as ALLOW. Drain call
authorization (or stop all API instances) before starting the new version. The step-by-step
procedure covers in-flight calls, migration sequencing, restart, verification and rollback; it is
`docs/deploy/RUNBOOK_DEPLOY_ROLLBACK.md` §5A (admission drain with the global kill switch) and §7A.
Migration 54 is expand-compatible: the previous version always writes a currency. What is unsafe is
running both versions at the same time, and rolling back while new-format holds are open.

Known fail-safe residuals (over-count → extra denials, never an under-count): a
`fraud:conc:{tenantId}` decrement lost to a Redis error after the database
transition is not restored (the key has no TTL), and a process crash between
acquiring the slot and admission leaves that slot taken. If a tenant's concurrent
cap looks wedged with no live calls, compare `fraud:conc:{tenantId}` with its count
of admitted ACTIVE `SpendReservation` rows and reset the key to that count while
the tenant has no authorizations in flight.

## Authentication message delivery (TXSIG-DELIVERY-001; Phase 13-3C-V) — not deployed

The authentication service (`src/authn/main.ts`) runs `AuthnMessageDeliveryService` every
`AUTHN_OUTBOX_INTERVAL_SECONDS` (default 15, allowed 5–300).

- **State today:** `AUTHN_MAIL_TRANSPORT=disabled` is the only accepted value. The service logs at start
  `authentication message delivery is DISABLED (no transport)`, and no confirmation can be delivered, so
  funding is impossible. This is expected until an owner-approved transport exists.
- **Each iteration:**
  - delivers due messages (only with a transport);
  - redacts the codes of unsendable messages;
  - purges bodies older than 30 days (500 per run).
  The log carries counts and message ids only.
- **"authentication message <id> not delivered via <transport>":** the message stays pending and is retried
  until 15 s before its confirmation ends, then redacted. The user starts a new confirmation (which
  supersedes the old one). Never copy a message body out of the database to deliver it by hand.
- **"authentication message <id> was accepted after its confirmation or recipient changed":** a supersede
  or email change committed while the message was being sent. No action is needed for funding: the code is
  dead, or the email change revoked the actor's assignments. Investigate repeated occurrences for one user
  as a possible account-takeover attempt.
- **Diagnosis (read-only, as the authentication identity):** count unsent messages per minute:

```sql
SELECT date_trunc('minute', "createdAt") AS minute, count(*)
  FROM "AuthnMessageOutbox" WHERE "sentAt" IS NULL GROUP BY 1 ORDER BY 1 DESC LIMIT 30;
```

## Rebuilding the local `verify-clean` database (VC-REBUILD-001 procedure, 2026-12-02)

Only for the disposable `verify-clean` instance (`telvyn-verify-clean-pg`, `127.0.0.1:5436`, database
`telvyn_clean_verify`, Redis `127.0.0.1:6383`), and only with owner approval.

1. **Verify identity:**
   - container, image, port, compose project and volume;
   - the database marker `telvyn.e2e_instance = telvyn-verify-clean` and the Redis key
     `telvyn:e2e:instance-marker`;
   - no other connections;
   - synthetic data only.
   Record the `_prisma_migrations` rows.
2. **Back up:** `pg_dump -Fc` into `D:\Claude Dev\portal.telvyn-evidence\<run>\` and record its SHA-256.
3. **Drop and recreate only `telvyn_clean_verify`.** Leave every other container, volume, network and
   database alone, and do not prune.
4. **Restore the LF blobs first.** On a Windows worktree with `core.autocrlf=true`, migration files check out
   as CRLF and Prisma would record CRLF checksums. Restore them with `git cat-file blob HEAD:<path> > <path>`
   for every committed `apps/api/prisma/migrations/*/migration.sql` and `scripts/db/*.sql`.
5. **Rebuild:** run `scripts/db/ci-bootstrap-roles.sql`, `trust-roles-bootstrap.sql`,
   `ledger-migration-pre.sql`, then `prisma migrate deploy` and seed, then `ledger-migration-post.sql` and
   `ci-bootstrap-grants.sql`, then the drift and privilege checks.
6. **Re-mark the instance:** `./scripts/test/e2e-local.ps1 -Profile verify-clean -Mark`.
7. **Compare checksums:** compare every `_prisma_migrations.checksum` with the SHA-256 of the committed
   migration blob. All must be equal.

## Balances, history and statements (Phase 13-3D, ADR-0027) — not deployed

- **Migrate:** migrations 38 and 39 run inside the normal ledger migration window (`ledger-migration-pre.sql` →
  `prisma migrate deploy` → `ledger-migration-post.sql`), then the drift check must echo
  `BALANCE_READ_DRIFT_OK` and the privilege check must pass. No data is written except one policy row.
- **Enable for a user:** assign `billing.balance.read` through governance (ADR-0024 maker-checker). Never
  insert assignments by hand outside the owner bootstrap procedure.
- **"Statement could not be generated consistently" (500):** the log line `statement invariant failed
  (<check>) for billing account <id>` means opening + debits − credits ≠ closing or the lines disagree with
  the summary inside one snapshot. Treat it as a ledger integrity incident: do not retry into a
  customer-facing answer; run the drift check and compare `Σ LedgerLeg` per transaction (must be 0) before
  anything else.
- **503 `busy`:** pool exhaustion or the 5 s statement timeout. Check pool saturation first. Latency
  grows with the legs of one account (§4F); a long history is read by narrowing the period.
- **Reconciling a displayed balance (read-only, as an operator with database read access):**

```sql
SELECT a."code", SUM(l."amountMicros") AS raw_micros, -SUM(l."amountMicros") AS funded_micros
  FROM "LedgerAccount" a JOIN "LedgerLeg" l ON l."accountId" = a."id"
 WHERE a."code" = 'customer_funds:<account number>'
 GROUP BY a."code";
```

## Bank reconciliation (Phase 13-3E, ADR-0028) — not deployed

- **Migrate:** migrations 40–47 run inside the normal ledger migration window (`ledger-migration-pre.sql`
  → `prisma migrate deploy` → `ledger-migration-post.sql`). The drift check must then echo
  `BANK_RECON_DRIFT_OK` and the privilege check `PRIV_CHECK_BANK_RECON_OK`. Rows written: four policy
  rows. If a migration fails, `prisma migrate deploy` leaves an unfinished `_prisma_migrations` row and
  the E2E Gate B refuses the database (`MIGRATION_INCOMPLETE`): fix forward on a disposable copy, never
  edit or delete the row by hand on a shared database.
- **Enable for people:** assign `billing.recon.read` plus exactly one of `billing.recon.import`,
  `billing.recon.propose`, `billing.recon.approve` through governance (ADR-0024 maker-checker). Keep at
  least two approvers so no decision waits on the proposer.
- **Minimum staffing (ADR-0028 A11; enforced in the database, not configurable).** Each reconciled
  funding needs four different people: funding requester ≠ funding approver ≠ match proposer ≠ match
  checker. Neither the match proposer nor the match checker may have imported that statement or requested or
  approved that funding (`RC020` "separation of duties"). Assign statement import to the funding requester
  or approver, or to a fifth person. With fewer people, matches stay PROPOSED or cannot be proposed: open an
  exception and escalate; never share accounts or keys to get past `RC020`. For absences, keep at least two
  eligible proposers and two eligible checkers outside the funding chain.
- **Synthetic data:** statements imported in development and test are generated CSVs; they do not show
  that money reached a bank. Production use needs the bank's own statements and an operational acceptance.
- **Daily flow:** register the receiving account (maker) → approve it (checker) → preview, then import
  the bank's CSV → for each unmatched credit open candidates → propose (maker) → confirm (checker), or
  open an exception and resolve it by maker-checker. Debits are excluded automatically.
- **Symptoms:**
  - `409 file already imported`: the same bytes were imported before for this account; nothing to do.
  - Import shows conflicts: the bank sent the same transaction id with different content; an
    `IDENTITY_CONFLICT` exception is open — ask the bank which is correct, then resolve.
  - `409 stale` on a decision: the item changed after review; reload and review again.
  - `409 ledger verification failed`: the funding's posting does not match its request — treat as a
    ledger integrity incident (run the drift check; do not match).
  - Candidate `AMBIGUOUS`: two approved fundings share the amount within the window; check the reference
    before proposing.
  - `503 busy`: lock contention, timeout or finance service down; retry after `Retry-After`.
- **What reconciliation never does:** change a balance, reverse or refund a funding. A wrong funding is
  referred (`REFERRED_FOR_CORRECTION`) and corrected by the future reversal / refund workflow
  (FUND-REV-001 / FUND-REFUND-001).
- **Unresolved items per currency (read-only, database operator):**

```sql
SELECT "currency", "kind", count(*) AS unresolved, min("createdAt") AS oldest
  FROM "ReconciliationException" WHERE "status" <> 'RESOLVED'
 GROUP BY "currency", "kind" ORDER BY "currency", "kind";
```

## Rating admission estimate (Step 14 slice 4) — read the shadow counters, diagnose DENYs (not deployed)

`RATING_ADMISSION_MODE` (`off` default | `shadow` | `enforce`) and
`RATING_ADMISSION_ESTIMATE_WINDOW_SECONDS` (no default; owner-undecided) are read by the `api` at boot; an
unknown mode fails the boot. Changing either is a §5A drain (`docs/deploy/RUNBOOK_DEPLOY_ROLLBACK.md`);
`enforce` is owner-only.

- **Shadow / enforce counters** (bounded labels, per tenant per UTC day, kept 8 days, best-effort): Redis hash
  `fraud:rating:<tenantId>:<yyyymmdd>`, read-only with `HGETALL`. Fields: `<mode>:ok`,
  `<mode>:<code>:<detail>`, `<mode>:caller_estimate_divergent` (the caller's `estimatedCostMicros` differed
  from the server estimate; in `enforce` the caller value is ignored). Each evaluation also logs one line
  `rating_admission mode=… tenant=… outcome=… detail=… caller_estimate=absent|equal|divergent|unrated`
  (no amounts, no destination).
- **Enforce DENY reasons** (`reasons[0].control = "rating"`, lowercase code; a `FraudEvent` with
  `source = "rating"` is raised, throttled per tenant and code):

  | code | detail | meaning / operator action |
  |---|---|---|
  | `no_tariff_assigned` | `no_billing_account` / `no_assignment` / `tariff_not_active` / `no_version_in_effect` | no ACTIVE default billing account, no live assignment, a retired / deleted tariff, or no PUBLISHED version in effect (DRAFT, RETIRED and future versions never price). Today, with no tariffs, every call. Platform tariff management (not built) |
  | `no_rate_for_destination` | `no_rate` | the version has no live rate prefix for the destination |
  | `policy_not_published` | `policy_missing` / `policy_not_published` | the version's rating policy is not PUBLISHED |
  | `currency_mismatch` | `tariff_account_currency` / `hold_currency` | tariff ≠ billing-account currency, or ≠ the tenant's spend-limit currency (no FX, OD-C10) |
  | `overflow` | `overflow` | the estimate exceeds the ledger / hold bound — never truncated |
  | `estimate_unavailable` | `window_undecided` / `zero_rate_undecided` / `connect_fee_unset` / `billing_account_ambiguous` / `invalid_destination` / `store_unavailable` | an owner-undecided input (no window; zero rate C17-b; NULL connect fee; several default accounts) or the reader failed — fail closed |

- **Latency budget (engineering default, not commercial):** the resolver read is bounded by
  `RATING_RESOLVE_TIMEOUT_MS` (1 000 ms) and the counter write by `RATING_OUTCOME_RECORD_TIMEOUT_MS` (250 ms).
  A rise in `store_unavailable` means the database is slow or failing; in `enforce` those calls are DENIED.
- **Before enabling `enforce`** see the activation prerequisites in `docs/SECURITY.md` (uncovered
  destinations and NULL connect fees DENY; window approval; preview divergence; spend-currency DENY first).
- The fraud controls (kill switches, destination rules, spend, velocity, concurrency) always run first and
  keep their own codes. `/v1/fraud/authorize/preview` is unchanged in every mode (dry run, caller estimate).
