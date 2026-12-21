# DEVOPS.md — Telvyn DID Portal PROMAX

> Status taxonomy: see PROJECT_STATE.md.

## Current state — EXISTING

**Nothing provisioned.** No git repo initialized, no CI, no Dockerfiles, no
hosting, no DNS/TLS configured for portal.telvyn.co.

## Principles — PLANNED (locked by constitution)

- Everything containerized; environment parity
- CI on every push: lint → typecheck → tests → build; no red-main merges
- Migrations run as an explicit, logged deploy step — never auto on boot in prod
- Zero secrets in the repo; `.env.example` documents every variable
- Ops commands documented with REAL paths/hosts — copy-paste runnable

## Environments — PROPOSED

| Env | Purpose | Host |
|---|---|---|
| local | development, one-command bootstrap via docker compose | dev machine |
| staging | pre-prod verification | UNKNOWN |
| production | portal.telvyn.co | UNKNOWN |

## UNKNOWN

- Hosting target (VPS/cloud/k8s) and deploy pattern
- DNS/TLS/CDN posture (note: only the HTTP control plane may sit behind a
  CDN/proxy — any future SIP/RTP must not; see TELECOM.md)
- CI provider (follows git hosting choice)

## Isolated ledger dev/test environment (Phase 13-1) — EXISTING

A dedicated, **non-production, localhost-only** data plane for Ledger Foundation
work (Phase 13-1, ADR-0022). Completely separate from any other environment: its
own Compose project (`telvyn-ledger-dev`), network and named volume. Ports:
PostgreSQL 18 on `127.0.0.1:5434`, disposable Redis on `127.0.0.1:6381`.
Databases: `telvyn_ledger_dev` (baseline) and disposable `telvyn_ledger_e2e`.

> **Protected since launch C0 (2026-12-04, owner decision D9):** PostgreSQL 5434 and Redis 6381 are
> refused by every E2E profile, and the `local-isolated` profile that targeted `telvyn_ledger_e2e` is
> retired (`RETIRED_PROFILE`). This environment is preserved as it is; it is not modified, reset or
> removed. The procedure below is historical.

**Secrets** live only in gitignored files (never committed): copy
`.env.ledger-dev.example` → `.env.ledger-dev` and set a strong `POSTGRES_PASSWORD`;
the least-privilege role credentials live in `.env.ledger-dev.roles`.

```bash
# From the repo root (D:\Claude Dev\portal.telvyn.co)

# 1. Provision the isolated PG18 + disposable Redis
docker compose -p telvyn-ledger-dev -f docker-compose.ledger-dev.yml \
  --env-file .env.ledger-dev up -d

# 2. Bootstrap least-privilege roles + database/schema grants (run as the
#    isolated bootstrap admin; pass the target DB via -v db_name=...).
#    telvyn_migrator = DDL/owner, telvyn_ledger_fn = NOLOGIN (future fn owner),
#    telvyn_app = restricted runtime. Scripts are fail-closed + idempotent.
Get-Content scripts/db/ledger-dev-bootstrap.sql | docker exec -i telvyn-ledger-dev-pg \
  psql -U telvyn_ledger_admin -d telvyn_ledger_dev -v db_name=telvyn_ledger_dev -v ON_ERROR_STOP=1 -f -

# 3. Apply the baseline migrations + seed AS telvyn_migrator, then the runtime grants
#    (set DATABASE_URL to the migrator URL from .env.ledger-dev.roles)
cd apps/api
npx prisma migrate deploy      # 16 baseline migrations
npx prisma db seed             # permission catalog + system roles
cd ../..
Get-Content scripts/db/ledger-dev-grants.sql | docker exec -i telvyn-ledger-dev-pg \
  psql -U telvyn_ledger_admin -d telvyn_ledger_dev -v db_name=telvyn_ledger_dev -v ON_ERROR_STOP=1 -f -
```

**Guarded E2E regression** (hardened by INC-DB-001B, see `docs/incidents/INC-DB-001.md`)
runs the suite against an approved disposable data plane - `local-verify`, `verify-clean`, the
launch workstream profiles `ws-a` / `ws-e`, or `ci-ephemeral` in CI - with the app as `telvyn_app`,
the trust identities as `telvyn_authn` / `telvyn_finance` and the fixtures as `telvyn_migrator`. It
runs **only** through the guarded E2E lane:

- **Gate A** (before any connection) requires `TELVYN_E2E_PROFILE` plus explicit
  `DATABASE_URL`, `E2E_FIXTURE_DATABASE_URL` and `REDIS_URL` matching the profile allowlist.
- **Gate B** (after connecting, read-only) verifies the server identity and the
  instance markers before any test file runs.
- **One run per instance.** An exclusive PostgreSQL advisory-lock lease is taken after
  Gate B. A second concurrent run on the same instance is refused with
  `INSTANCE_BUSY`; wait for the other run to finish. A crashed run's lease is freed
  when its session ends.
- The wrapper exits with the lane's real exit code (non-zero on refusal or failure).
- Ports 5432/5433/5434 and 6379/6380/6381 are refused in every profile (5434/6381 since
  launch C0, owner decision D9). There is no `.env` or default fallback, and the wrapper has
  no default profile (`-Profile` is mandatory).

```powershell
# From the repo root. Once per Redis container start (the disposable Redis is
# non-persistent) and once after provisioning: apply the markers.
powershell -File scripts/test/e2e-local.ps1 -Profile ws-a -Mark
# Full guarded E2E lane (reads .env.ws-a; never prints credentials). A full lane is a
# heavy job: run it through scripts/launch/heavy-job.ps1 (docs/LAUNCH_CONTROL.md).
powershell -File scripts/test/e2e-local.ps1 -Profile ws-a
# Selected files (use the call operator so the list stays an array)
& .\scripts\test\e2e-local.ps1 -Profile ws-a -Files test/auth.e2e.test.ts,test/authz.e2e.test.ts
```

Equivalent manual form (from `apps/api`): set `TELVYN_E2E_PROFILE=ws-a`,
`DATABASE_URL` → `telvyn_app@127.0.0.1:5437/telvyn_ws_a`,
`E2E_FIXTURE_DATABASE_URL` → `telvyn_migrator@127.0.0.1:5437/telvyn_ws_a`,
`AUTHN_DATABASE_URL` / `FINANCE_DATABASE_URL` → `telvyn_authn` / `telvyn_finance` on the same target,
`REDIS_URL=redis://127.0.0.1:6384/0`, then run `pnpm test:e2e`.

`pnpm test` and a bare `vitest run` are the **unit lane only**: they include no E2E
file and pin unresolvable `.invalid` data-plane sentinels. A bare `vitest run` cannot
reach any database or Redis.

Markers:
- DB: `scripts/db/e2e-instance-marker.sql` sets `telvyn.e2e_instance` with
  `ALTER DATABASE` (database level). It accepts only
  the local-verify pair (`telvyn_safety_verify`, `telvyn-inc-db-001b-local-verify`), the
  verify-clean pair (`telvyn_clean_verify`, `telvyn-verify-clean`), the launch pairs
  (`telvyn_ws_a`, `telvyn-launch/ws-a`) and (`telvyn_ws_e`, `telvyn-launch/ws-e`), and the CI
  pair. The retired local-isolated pair is no longer accepted. Gate B refuses
  the marker if it is also set at role or cluster level. Never set it with
  `ALTER ROLE`.
- Redis: `pnpm --filter @telvyn/api e2e:mark-redis` runs Gate A first, then writes the
  single key `telvyn:e2e:instance-marker`.

Remote CI runs the same guarded lane with the `ci-ephemeral` profile against its
ephemeral service containers (see below).

**Safety-verification environment — profile `local-verify`** (INC-DB-001B-PRE2). A
dedicated, disposable, loopback-only data plane used to verify the E2E safety
controls end to end. It is separate from `telvyn-ledger-dev` and never uses the
ports 5432/5433/5434 or 6379/6380/6381.

| Item | Value |
|---|---|
| Compose project / file | `telvyn-inc-db-001b-verify` / `docker-compose.local-verify.yml` |
| PostgreSQL | `telvyn-inc-db-001b-verify-pg`, `postgres:18-alpine`, `127.0.0.1:5435`, DB `telvyn_safety_verify`, bootstrap superuser `telvyn` (owns the DB) |
| Redis | `telvyn-inc-db-001b-verify-redis`, `redis:7-alpine`, `127.0.0.1:6382`, DB 0, no persistence |
| Volume / network | `telvyn_inc_db_001b_verify_pgdata` / `telvyn-inc-db-001b-verify_net` |
| Secrets | gitignored `.env.inc-db-001b-verify` at the repo root: `POSTGRES_PASSWORD`, `MIGRATOR_PASSWORD`, `APP_PASSWORD`, `JWT_ACCESS_SECRET`, `APP_ENCRYPTION_KEY` — random per environment, never printed or committed |
| Markers | DB `telvyn.e2e_instance = telvyn-inc-db-001b-local-verify` (database level only); Redis key `telvyn:e2e:instance-marker` |

Provisioning order (repo root; the bootstrap reuses the unmodified CI scripts against
this cluster, run as `telvyn` through `docker exec` into the verify container):

1. `docker compose --env-file .env.inc-db-001b-verify -p telvyn-inc-db-001b-verify -f docker-compose.local-verify.yml up -d`
2. Confirm `telvyn_safety_verify` is empty (no user objects, no `pg_db_role_setting` rows).
3. `ALTER DATABASE telvyn_safety_verify SET telvyn.env_identity = 'verify/local-verify'`, then
   `scripts/db/ci-bootstrap-roles.sql` (`-v ci_ephemeral=1 -v db_name=telvyn_safety_verify
   -v env_identity=verify/local-verify -v server_port=5432`), then
   `ALTER ROLE … PASSWORD` for `telvyn_migrator` / `telvyn_app` from the env file.
4. `scripts/db/ledger-migration-pre.sql` (`-v db_name=telvyn_safety_verify -v allow_ci=1`).
5. `prisma migrate deploy` and `prisma db seed` from `apps/api` with `DATABASE_URL` = the
   `telvyn_migrator` URL on 5435.
6. `scripts/db/ledger-migration-post.sql` (always), `scripts/db/ci-bootstrap-grants.sql`,
   `scripts/db/ledger-drift-check.sql` (admin), `scripts/db/ci-privilege-check.sql` (as `telvyn_app`).
7. `powershell -File scripts/test/e2e-local.ps1 -Profile local-verify -Mark`
8. `powershell -File scripts/test/e2e-local.ps1 -Profile local-verify` (full lane) or
   `… -Profile local-verify -Files test/auth.e2e.test.ts`.

Never point `prisma migrate diff --shadow-database-url` (or any shadow-database option)
at a verification database: Prisma resets the shadow database. Changing the database
owner and back (`ALTER DATABASE … OWNER`) folds the previous owner's explicit CONNECT
grant into the owner entry; re-grant `CONNECT` to `telvyn_migrator` after such a drill.

Lease drills (local-verify only): `TELVYN_E2E_LEASE_DRILL=loss` or `setup-fail` with
`-Files test/e2e-lease-drill.e2e.test.ts`. For `loss`, terminate the lease session
(`application_name = 'telvyn-e2e-lease'`) or a worker fence session
(`'telvyn-e2e-fence'`) **inside `telvyn-inc-db-001b-verify-pg` only**. The drill file is
skipped in every other profile and when the variable is unset.

Retention: the environment is retained until the owner authorizes cleanup. Proposed
cleanup (not executed; requires explicit authorization):

```powershell
docker compose --env-file .env.inc-db-001b-verify -p telvyn-inc-db-001b-verify -f docker-compose.local-verify.yml down
docker volume rm telvyn_inc_db_001b_verify_pgdata
```

**Clean verification environment — profile `verify-clean`** (Phase 13-2B S5). A second disposable,
loopback-only data plane built from an empty database, so migration checksums can be verified exactly
(the retained `local-verify` database keeps its known S4 checksum mismatch and is not modified).

| Item | Value |
|---|---|
| Compose project / file | `telvyn-verify-clean` / `docker-compose.verify-clean.yml` |
| PostgreSQL | `telvyn-verify-clean-pg`, `postgres:18-alpine`, `127.0.0.1:5436`, DB `telvyn_clean_verify`, bootstrap superuser `telvyn` |
| Redis | `telvyn-verify-clean-redis`, `redis:7-alpine`, `127.0.0.1:6383`, DB 0, no persistence |
| Volume / network | `telvyn_verify_clean_pgdata` / `telvyn-verify-clean_net` |
| Secrets | gitignored `.env.verify-clean` at the repo root (same keys as `.env.inc-db-001b-verify`) — never printed or committed |
| Markers | DB `telvyn.e2e_instance = telvyn-verify-clean` (database level only); Redis key `telvyn:e2e:instance-marker` |

Provisioning order: identical to `local-verify` steps 1–8 above, with `-p telvyn-verify-clean -f
docker-compose.verify-clean.yml --env-file .env.verify-clean`, `db_name=telvyn_clean_verify`, port 5436 and
`-Profile verify-clean`:

```powershell
docker compose --env-file .env.verify-clean -p telvyn-verify-clean -f docker-compose.verify-clean.yml up -d
powershell -File scripts/test/e2e-local.ps1 -Profile verify-clean -Mark
powershell -File scripts/test/e2e-local.ps1 -Profile verify-clean
```

Later migrations are applied additively (pre → `prisma migrate deploy` + seed → post → grants → drift →
privilege check); never reset. Retention: kept until the owner authorizes cleanup (`docker compose … down`
and `docker volume rm telvyn_verify_clean_pgdata`, not executed).

**Launch workstream environments - profiles `ws-a` / `ws-e`** (launch C0, 2026-12-04;
`docs/LAUNCH_CONTROL.md`). One disposable, loopback-only data plane per database-owning launch
workstream, never shared, provisioned and checked only through `scripts/launch/ws-env.ps1`.

| Item | `ws-a` | `ws-e` |
|---|---|---|
| Compose project / file | `telvyn-ws-a` / `docker-compose.ws-a.yml` | `telvyn-ws-e` / `docker-compose.ws-e.yml` |
| PostgreSQL | `telvyn-ws-a-pg`, `postgres:18-alpine`, `127.0.0.1:5437`, DB `telvyn_ws_a` | `telvyn-ws-e-pg`, `postgres:18-alpine`, `127.0.0.1:5438`, DB `telvyn_ws_e` |
| Redis | `telvyn-ws-a-redis`, `redis:7-alpine`, `127.0.0.1:6384` db 0, no persistence | `telvyn-ws-e-redis`, `redis:7-alpine`, `127.0.0.1:6385` db 0, no persistence |
| Volume / network | `telvyn_ws_a_pgdata` / `telvyn-ws-a_net` | `telvyn_ws_e_pgdata` / `telvyn-ws-e_net` |
| Secrets | gitignored `.env.ws-a` (`init-secrets`; 7 random values, never printed) | gitignored `.env.ws-e` |
| Markers | `telvyn-launch/ws-a` (database level + Redis key) | `telvyn-launch/ws-e` |
| Client auth (WS-ENV-HBA-001) | `scripts/launch/ws-pg-hba.conf`: socket `trust` for `telvyn` only; `scram-sha-256` for every other socket and all TCP | same |

```powershell
powershell -File scripts/launch/ws-env.ps1 -Workstream ws-e -Action init-secrets
powershell -File scripts/launch/ws-env.ps1 -Workstream ws-e -Action up          # also runs harden-auth
powershell -File scripts/launch/ws-env.ps1 -Workstream ws-e -Action auth-check  # negative + positive login probes
powershell -File scripts/launch/ws-env.ps1 -Workstream ws-e -Action bootstrap
powershell -File scripts/launch/ws-env.ps1 -Workstream ws-e -Action checks
& .\scripts\test\e2e-local.ps1 -Profile ws-e -Files test/auth.e2e.test.ts
```

`bootstrap` runs the CI order against a verified-empty database: the server-identity marker
(`launch/ws-a` / `launch/ws-e`), `ci-bootstrap-roles.sql` (`ci_ephemeral=1`), `trust-roles-bootstrap.sql`
(`confirm_target=1`), both with `env_identity` + `server_port=5432`, login passwords over stdin,
`ledger-migration-pre.sql` (`allow_ci=1`), `prisma migrate deploy` + `db seed` as `telvyn_migrator`,
`ledger-migration-post.sql` (always), `ci-bootstrap-grants.sql`, drift and privilege checks, then the
instance markers. Later migrations: `-Action migrate` (additive; never a reset). A full regression is a
heavy job and runs only through `scripts/launch/heavy-job.ps1` (one at a time on the workstation).

**Line endings.** `.gitattributes` pins `apps/api/prisma/migrations/**/migration.sql` to `eol=lf`.
Under `core.autocrlf=true` a Windows checkout previously wrote CRLF migrations; Prisma then applies CR
bytes into function bodies (the drift check pins `md5(prosrc)`, e.g. the R15 bank-state rule) and
records CRLF checksums. `ws-env.ps1` refuses to migrate while any migration file contains a CR byte.

## CI restricted-role bootstrap (Phase 13-1A.7A) — EXISTING

Ordinary remote CI (`.github/workflows/ci.yml`) spins a **fresh ephemeral**
`postgres:18-alpine` with only its bootstrap admin (`telvyn`). To exercise the
same least-privilege model as the isolated dev cluster — and so the future
financial migration's role-specific DDL works in CI — the workflow bootstraps the
ledger roles before migrating. No financial ledger objects are created in this
slice; `ledger_post` and the four ledger models remain Phase 13-1B+C.

The privileged bootstrap target is **constructed explicitly** (`CI_PG_ADMIN_URL`),
not a job-wide `DATABASE_URL`, so ordinary test/build steps cannot connect as the
bootstrap admin. A **Verify CI database target** step asserts PostgreSQL ≥ 18 +
`current_database=telvyn` + `current_user=telvyn` + GitHub-Actions context before
bootstrapping, and the bootstrap script additionally fails closed on a missing
`ci_ephemeral=1` flag, a mismatched DB name, an already-migrated database
(`_prisma_migrations` present), or a pre-existing role with unexpected
attributes/memberships. (A SQL script cannot itself establish Docker/GitHub
service identity — that is the workflow's responsibility.)
*Update 2026-12-19 (PR #74 follow-up):* `ci-bootstrap-roles.sql` also refuses any cluster that
holds a database not named `telvyn*` (other than `postgres` / `template0` / `template1`), because
the roles it creates are cluster-wide. Every documented caller (CI, `ws-env.ps1`, local-verify,
verify-clean and its `telvyn_*` scratch databases) already targets a Telvyn-only cluster, so no
command changes. It is a name rule that refuses another project's cluster, not proof of isolation.
`trust-roles-bootstrap.sql` is unchanged (it also runs on long-lived databases before a release).
*Superseded 2026-12-20 by PR #80:* both scripts now carry the server-identity guard below.

### Bootstrap server identity (S13 bootstrap-identity slice, 2026-12-20)

Both role bootstraps (`ci-bootstrap-roles.sql`, `trust-roles-bootstrap.sql`) now start with the same
**server-identity guard** (byte-identical block, pinned by `apps/api/test/rls-lane-static.unit.test.ts`).
Before any `CREATE ROLE` / `ALTER ROLE` / `GRANT` it refuses (`RAISE EXCEPTION`, `ON_ERROR_STOP`) unless:

| Check | Declared per invocation | Compared with |
|---|---|---|
| administrator | — | `current_user` is SUPERUSER or CREATEROLE |
| environment | `-v env_identity=<class>/<name>`, class `ci` / `launch` / `verify` / `env` | database-level marker `telvyn.env_identity` of the connected database |
| server port | `-v server_port=<port>` | `current_setting('port')` (the server's own port, not a published one) |
| databases | `-v other_dbs=a,b` (default: none) | every database besides `postgres` / `template0` / `template1` and the target; an undeclared or a missing one refuses |
| data directory | `-v system_id=<id>` — **required for class `env`** (staging / production) | `pg_control_system().system_identifier` |

The marker is set once by the environment's administrator, **before** the first bootstrap:
`ALTER DATABASE <db> SET telvyn.env_identity = '<class>/<name>'`. It is an interlock against a
misdirected run (wrong server, port, database or cluster), not a security boundary: whoever can set
the marker can also declare it.

| Caller | Marker / declaration |
|---|---|
| `ci.yml`, `web-acceptance.yml` | `ci/ephemeral`, `server_port=5432` |
| `rls-verification.yml` (rls-gates) | `ci/rls`, `server_port=5432` |
| `ws-env.ps1 -Action bootstrap` | `launch/ws-a` / `launch/ws-e`, `server_port=5432` (set after the empty-database check) |
| local-verify / verify-clean (runbooks above) | `verify/local-verify` / `verify/clean`, `server_port=5432`, scratch databases in `other_dbs` |
| staging / production (`deploy/RUNBOOK_DEPLOY_ROLLBACK.md` 4.1) | `env/staging` / `env/production`, the recorded port, `other_dbs` and `system_id` from the environment record |

For a deployed environment, record at provisioning: the marker value, `SHOW port`, the database list
and `SELECT system_identifier FROM pg_control_system()`. Re-record after any cluster replacement or
`pg_upgrade` (a new initdb gets a new identifier). A physical restore or a promoted standby keeps the
identifier, so a restore-drill instance is told apart only by its port, marker and databases.
Existing long-lived databases (verify-clean, local-verify, `ws-a`, `ws-e`) need the one-time marker
before `trust-roles-bootstrap.sql` is run on them again. Executable tests: `guard-negative` job, case I
(`scripts/db/rls-verification/guard-negative.sh case-bootstrap-identity`).

Limits (independent review, 2026-12-20):
- **Self-set markers.** For callers that set the marker immediately before declaring it (CI, web
  acceptance, `ws-env.ps1`, the verify runbooks), the marker check proves nothing by itself. There the
  protection is the port, the exact database set and the existing empty-database checks. The port is
  5432 inside every Docker cluster, so ws-a and ws-e are told apart by `Assert-Identity` and the
  container name, not by this guard. The marker matters only where it is set once beforehand
  (long-lived and `env/*` environments).
- **Partial `ws-env.ps1 -Action bootstrap`.** The marker is written before the role bootstraps, so if
  a bootstrap fails, a re-run is refused (settings count 1, not 0). This fails closed. Recovery is the
  owner-authorized guarded rebuild of that workstream database (see the ws-a rebuild evidence pattern),
  never a manual marker removal.

CI sequence (`build-test` job):
1. After `ALTER DATABASE telvyn SET telvyn.env_identity = 'ci/ephemeral'`,
   `scripts/db/ci-bootstrap-roles.sql` (as `telvyn` admin, `-v ci_ephemeral=1 -v db_name=telvyn
   -v env_identity=ci/ephemeral -v server_port=5432`) creates `telvyn_migrator` (LOGIN, owns schema objects),
   `telvyn_ledger_fn` (NOLOGIN, future SECURITY DEFINER function owner — no
   privileges yet), `telvyn_app` (restricted runtime); fail-closed on unexpected
   role state; PUBLIC hardened; no blanket/default future-table grants.
2. Per-run **ephemeral** passwords (`openssl rand -hex`, GitHub-masked) are set on
   the login roles; restricted connection strings are exported (masked).
3. `prisma migrate deploy` + `db seed` run **as `telvyn_migrator`**.
4. `scripts/db/ci-bootstrap-grants.sql` grants `telvyn_app` the runtime matrix
   (SELECT/INSERT/UPDATE/DELETE on business tables; SELECT+INSERT only on
   audit/event tables; nothing on `_prisma_migrations`).
5. `scripts/db/ci-privilege-check.sql` runs **as `telvyn_app`** and fails closed
   if the runtime role is over-privileged (SQLSTATE-precise negatives).
6. **Mark ephemeral E2E instance** (INC-DB-001B):
   `scripts/db/e2e-instance-marker.sql` (`-v db_name=telvyn -v
   marker=telvyn-e2e/ci-ephemeral -v ci_ephemeral=1`) and
   `pnpm --filter @telvyn/api e2e:mark-redis`.
7. `pnpm -r test` runs the **unit lane only** (no data-plane variables).
8. `pnpm --filter @telvyn/api test:e2e` runs the guarded E2E lane:
   - `TELVYN_E2E_PROFILE=ci-ephemeral`;
   - `DATABASE_URL`=`telvyn_app` and `E2E_FIXTURE_DATABASE_URL`=`telvyn_migrator`
     (app = restricted runtime, setup/teardown = migrator fixture; no
     bootstrap-admin fallback);
   - Gate A requires `GITHUB_ACTIONS=true` + `CI=true` and the published ports;
   - Gate B requires the markers from step 6, the restricted-role attributes and
     all migrations applied.

The CI services publish PostgreSQL on **55432** and Redis on **56379**; the
container ports stay 5432/6379. No CI target ever names a protected native port.

This whole sequence is validated against a **faithful fresh disposable cluster**
(`postgres:18-alpine`, db/user `telvyn`) that mirrors the CI service — local
CI-equivalent verification; it has **not** yet run in an actual GitHub Actions
execution (that requires a push). No financial ledger objects exist yet.

**Future financial-migration ownership transfer (13-1B+C), proven on PG 18:** a
`SECURITY DEFINER` function is transferred to `telvyn_ledger_fn` by (a) granting
`telvyn_ledger_fn TO telvyn_migrator WITH INHERIT FALSE, SET TRUE` (required —
`ALTER FUNCTION … OWNER TO` needs SET-membership; this is a *privileged deployment*
capability that the runtime role must never receive), (b) granting the fn owner
**temporary** `CREATE` on its schema (PG requires the new owner to have schema
CREATE to receive ownership) plus persistent `USAGE`, (c) transferring ownership,
(d) revoking the temporary `CREATE`, (e) managing the ACL (`REVOKE EXECUTE FROM
PUBLIC`, `GRANT EXECUTE TO telvyn_app`) as the owner. The `WITH SET TRUE`
membership is established just-in-time for the migration window and removed by the
bootstrap admin afterward; the runtime role (`telvyn_app`) never holds it.

## Financial trust-boundary identities (Phase 13-3A, ADR-0023) — EXISTING

Two more least-privilege runtime LOGIN roles join `telvyn_app`: **`telvyn_authn`** (MFA state +
step-up issuance) and **`telvyn_finance`** (financial functions, grant consumption, financial
audit). They are created by the admin script `scripts/db/trust-roles-bootstrap.sql` (never by a
migration) **before** `prisma migrate deploy` reaches `20261130190000_financial_trust_boundary`,
which fails closed (`ledger-migration-pre.sql` too) if they are missing or elevated. All table,
column and function privileges are granted by that migration and drift-checked
(`TRUST_BOUNDARY_DRIFT_OK`). The API refuses to boot without `AUTHN_DATABASE_URL` and
`FINANCE_DATABASE_URL` (one Prisma client per identity — three connection pools, OPS-POOL-001).

- **CI** (`.github/workflows/ci.yml`): after the restricted-role bootstrap, the workflow generates
  masked per-run `AUTHN_PW` / `FINANCE_PW`, runs `trust-roles-bootstrap.sql`
  (`-v confirm_target=1 -v db_name=telvyn -v env_identity=ci/ephemeral -v server_port=5432`), sets the passwords and exports
  `CI_AUTHN_DATABASE_URL` / `CI_FINANCE_DATABASE_URL`. They are mapped to
  `AUTHN_DATABASE_URL` / `FINANCE_DATABASE_URL` **only** in the E2E-marker and E2E steps; the unit
  lane and the build never see a data-plane credential.
- **Guarded E2E lane:** Gate A additionally parses `AUTHN_DATABASE_URL` / `FINANCE_DATABASE_URL`
  (same host/port/database as `DATABASE_URL`, users `telvyn_authn` / `telvyn_finance`;
  `SPLIT_TARGET` otherwise) and Gate B verifies both identities are the expected restricted roles
  on the same server (`SPLIT_SERVER`, `RUNTIME_ROLE_NOT_RESTRICTED`). `scripts/test/e2e-local.ps1`
  builds them from `AUTHN_PASSWORD` / `FINANCE_PASSWORD` in the profile's gitignored env file
  (`local-verify`, `verify-clean`, `ws-a`, `ws-e`), never prints them and clears them afterwards.
- **Ledger fixtures:** positive ledger-invariant tests run as the schema owner with operation keys
  in the reserved `e2e_fixture.` namespace (`test/ledger-authorization-fixture.ts`); the drift
  check accepts such catalogue rows only on a database carrying the admin-set
  `telvyn.e2e_instance` marker.

## Financial governance owner `telvyn_fin_gov` (Phase 13-3B, ADR-0024) — IMPLEMENTED + VERIFIED (not deployed)

**Bootstrap order now creates `telvyn_fin_gov`.** `scripts/db/trust-roles-bootstrap.sql` (admin, never a
migration) creates — or refuses to adopt an elevated or member — `telvyn_fin_gov`: `NOLOGIN NOSUPERUSER
NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT`, no membership, `USAGE ON SCHEMA public`
only. It owns the `billing.fin_gov_*` functions; it never logs in and no runtime identity can `SET ROLE`
to it. Order per environment (CI, verify, any future environment):

1. Restricted-role bootstrap (`ci-bootstrap-roles.sql` in CI / `ledger-dev-bootstrap.sql` locally).
2. `trust-roles-bootstrap.sql` — `telvyn_authn`, `telvyn_finance` **and `telvyn_fin_gov`**.
3. `ledger-migration-pre.sql` — the pre/post window now also covers `telvyn_fin_gov`: it asserts the role
   exists unelevated, then grants `telvyn_fin_gov TO telvyn_migrator WITH INHERIT FALSE, SET TRUE` and
   asserts ADMIN FALSE / SET TRUE / INHERIT FALSE.
4. `prisma migrate deploy` as `telvyn_migrator` — `20261130210000` fails closed if the role is missing,
   elevated, or the window is not open; `20261130210100` asserts the function ACLs.
5. `ledger-migration-post.sql` — revokes the `telvyn_fin_gov` membership and fails closed if it remains or
   if the role gained LOGIN / SUPERUSER / BYPASSRLS.
6. Grants scripts (`ci-bootstrap-grants.sql` / `ledger-dev-grants.sql`) — classify the four governance
   tables and keep only the migration-defined `telvyn_app` column read of `FinancialPermissionAssignment`.
7. `ledger-drift-check.sql` (`FIN_GOV_DRIFT_OK`, extended TB-R2 allow-list) and `ci-privilege-check.sql`
   (`PRIV_CHECK_GOVERNANCE_OK`).

No new credential or environment variable: governance actions run on the existing `telvyn_finance` pool
(`FINANCE_DATABASE_URL`; still three pools, OPS-POOL-001). Governance keys for real people are provisioned
only through `scripts/db/fin-gov-bootstrap.sql` (`RUNBOOK.md`) — **not authorized for production users in
13-3B**. Process isolation (TB-RR-1) is implemented by ADR-0025 — see the next section.

## Process isolation topology (TB-RR-1, ADR-0025) — IMPLEMENTED + VERIFIED, merged (PR #44); not deployed

Three processes from one image (`apps/api/Dockerfile`), each with only its own secrets:

| Process | Command | DB identity | Secrets (`<NAME>_FILE` under `/run/secrets`) | Network(s) | Pool default (size / timeout s) |
|---|---|---|---|---|---|
| api | `node -r @swc-node/register src/main.ts` | `telvyn_app` | `DATABASE_URL`, `REDIS_URL`, `JWT_ACCESS_SECRET`, `APP_ENCRYPTION_KEY`, `API_CALLER_SIGNING_KEY` | `edge` (published 127.0.0.1:3311), `internal-authn`, `internal-finance`, `db-api` | 10 / 5 |
| authn | `node -r @swc-node/register src/authn/main.ts` | `telvyn_authn` | `AUTHN_DATABASE_URL`, `MFA_ENCRYPTION_KEY`, `ATTESTATION_SIGNING_KEY`, (`MFA_LEGACY_DECRYPTION_KEY` only during the migration window); public: `API_CALLER_PUBLIC_KEY` | `internal-authn`, `db-authn` | 4 / 5 |
| finance | `node -r @swc-node/register src/finance/main.ts` | `telvyn_finance` | `FINANCE_DATABASE_URL`; public: `ATTESTATION_PUBLIC_KEY(S)`, `API_CALLER_PUBLIC_KEY` | `internal-finance`, `db-finance` | 6 / 5 |

- **Boot refusal.** Each process refuses to start on a missing secret, on `<NAME>` and `<NAME>_FILE`
  together, and on ANY secret of another process or a non-runtime credential (`MIGRATOR_DATABASE_URL`,
  `E2E_FIXTURE_DATABASE_URL`). Errors name the variable, never the value. No entry point auto-loads a
  shared `.env` (`TELVYN_ENV_FILE` is an explicit development opt-in, refused in production).
- **Container hardening (`docker-compose.isolation.yml`).** `user: node` (non-root), `read_only: true` root
  filesystem with a small `tmpfs` `/tmp`, `cap_drop: [ALL]`, `security_opt: no-new-privileges`, no Docker
  socket, no host mount except each service's own secret files; `authn` and `finance` share no network.
  The image keeps application code and dependencies owned by root (the `node` runtime user cannot modify
  them even where a read-only root filesystem is not enforced). **Egress is not restricted** in this local
  topology (`db-*` are ordinary bridge networks so an external data plane is reachable); a production
  deployment needs an egress policy limiting `authn` and `finance` to their database endpoint.
- **Health.** `GET /healthz` (liveness, no dependency) and `GET /readyz` (a `SELECT 1` on the service's OWN
  database identity) on each internal service; the api keeps its existing health route. Graceful shutdown:
  Nest shutdown hooks close the HTTP server and the Prisma pool on SIGTERM.
- **Local run.** `node scripts/dev/isolation-secrets.mjs` (generates the Ed25519 pairs and the TOTP key into
  git-ignored `.secrets/isolation/`, mode 0600, never printed, never a DB credential); the owner writes the
  four connection-string files for a NON-protected data plane; then
  `docker compose -p telvyn-isolation -f docker-compose.isolation.yml up --build`.

### Host-administrator trust boundary

Isolation holds against compromise of ONE runtime process. Whoever administers the host, the container
runtime / orchestrator, or the secret store can read every service's secret files and process memory and
is inside the trust boundary; so is anyone holding two of the three service identities. This is stated in
ADR-0025 I11 and not claimed otherwise.

### Credential and key rotation

All rotations are performed by the owner, one service at a time; no step prints a secret.

1. **Database passwords** (`telvyn_app` / `telvyn_authn` / `telvyn_finance`): `ALTER ROLE … PASSWORD` as the
   owner, write the new connection-string file for THAT service only, restart that service; the others are
   unaffected. Existing sessions of the old password end at restart.
2. **Caller-assertion key** (api → authn/finance): generate a new Ed25519 pair; install the new PUBLIC key on
   authn and finance, then the new PRIVATE key on the api, restart in that order (assertions live ≤ 30 s, so
   the overlap is one restart). A key mismatch fails closed (503), never open.
3. **Attestation key** (authn → finance): finance accepts a `kid`-indexed list (`ATTESTATION_PUBLIC_KEYS`):
   add the new public key with a new `kid` to finance, restart finance; switch authn to the new private key
   and `kid`, restart authn; after 300 s (the attestation lifetime) remove the old public key from finance.
4. **TOTP key** (`MFA_ENCRYPTION_KEY`): put the current key into `MFA_LEGACY_DECRYPTION_KEY` and a new key into
   `MFA_ENCRYPTION_KEY` on authn only; secrets are re-encrypted on each user's next successful proof; remove
   the legacy key when no `mfaSecretEnc` remains outside the current envelope (count by the owner).
5. **Before commercial activation:** every legacy (`APP_ENCRYPTION_KEY`-encrypted) TOTP ciphertext is
   re-encrypted and `MFA_LEGACY_DECRYPTION_KEY` removed; `APP_ENCRYPTION_KEY` then protects telecom
   credentials only.

### Connection budget (OPS-POOL-001)

Every pool is bounded (`DB_POOL_SIZE` 1..50, `DB_POOL_TIMEOUT_SECONDS` 1..30 → Prisma `connection_limit` /
`pool_timeout`); pool exhaustion answers 503, never an unbounded queue. The budget a deployment must
satisfy:

```
Σ_replicas(api_pool + authn_pool + finance_pool)   -- in-process workers (fraud sweeper) use the api pool
  + migration (1 during deploy windows)
  + monitoring / readiness (≤ 2)
  + administrative sessions (≤ 3, owner)
  + superuser_reserved_connections (3 by default)
  ≤ max_connections
```

With the defaults and one replica each: 10 + 4 + 6 + 1 + 2 + 3 + 3 = **29 ≤ 100** (`max_connections` of the
verification instance). These defaults are development values; **production sizing needs measured
workload evidence and is not set here.** Per-role `CONNECTION LIMIT` on the three runtime roles is a
production prerequisite (roles currently have none). OPS-READ-001/002 and GOV-RATE-001 remain open.

### Verification-harness fix (QA-LEASE-001)

Root cause demonstrated: the E2E run lease and the per-worker fence each hold a session-scoped advisory
lock on a Prisma client pinned to ONE connection (`connection_limit=1`). Prisma's
`max_idle_connection_lifetime` (default 300 s) retires that connection even while it is in use for
health probes, and the replacement backend does not hold the lock — so "lock not held by this run" after
~5 minutes was a TRUE loss, not a false detection (probe: backend PID changed at t = 301 s with
`held = false`; with the lifetime raised the same session held the lock past 380 s). Fix:
`test/e2e-run-lease.ts` `pinnedSessionUrl()` sets `max_idle_connection_lifetime=86400` (and the
`application_name`) on the lease and fence clients only. The lease protection itself is unchanged.

**QA-LEASE-001 stays OPEN (narrowed).** After this fix, full runs 3 and 4 completed in one uninterrupted
run each, but runs 1 and 2 (same day, before the stall diagnostics) still aborted fail-closed with
"heartbeat stalled" (no successful lease check for > 3 s); one of them also showed a 30 s timeout in the
governance HTTP-surface test. The cause is NOT demonstrated. `watch()` now reports whether a check was in
flight and the maximum timer lag, so the next occurrence distinguishes a blocked event loop from a slow
lease query. Guarded batches remain the fallback evidence and are never reported as a full pass.

## Prepaid funding delivery prerequisite (Phase 13-3C, ADR-0026) — not deployed

- **TXSIG-DELIVERY-001:** confirmation codes are queued in `AuthnMessageOutbox`, readable only by
  `telvyn_authn`. A sender must run **in the authentication trust domain** (authn network and credential,
  its own SMTP secret) and stamp `sentAt`; the general API's `EmailOutbox` / mailer must never carry these
  messages. *13-3C-V:* the worker exists (below); the production transport is not connected, so funding is
  still impossible outside tests (fail-closed).
- No new process, port or secret: the confirmation MAC key is derived (HKDF) from the authn service's
  existing `MFA_ENCRYPTION_KEY`; rotating that key invalidates open confirmations (≤ 300 s), nothing else.
- Emergency stop: soft-delete or disable the `prepaid.funding.manual` catalogue row (owner migration);
  every funding action then fails with FN014 / 409 `operation_unavailable`.

## Authentication message delivery configuration (Phase 13-3C-V) — not deployed

| Variable (authn service only) | Values | Default | Meaning |
|---|---|---|---|
| `AUTHN_MAIL_TRANSPORT` | `disabled` | `disabled` | Only value accepted. Any other value (`smtp`, `ses`, `log`, `console`, …) refuses boot. A real transport is a future owner-approved change. |
| `AUTHN_OUTBOX_INTERVAL_SECONDS` | 5–300 | 15 | Delivery / sweep interval of `AuthnMessageDeliveryService`. |

- **TXSIG-DELIVERY-001 status:** PARTIAL. The worker exists in the authentication trust domain and is
  verified with an in-memory E2E transport.
- **Production transport prerequisites (owner-gated):**
  - provider choice;
  - sender domain with SPF / DKIM / DMARC;
  - the transport secret mounted only into the authn container (`<NAME>_FILE`, never the API or finance);
  - egress from authn limited to the provider;
  - alerting on the "not delivered" and "accepted after … changed" log lines.
- The general API's `EmailOutbox` / mailer must never carry confirmation messages.

## To fill in as they land

Dockerfiles / production compose · deploy runbook (RUNBOOK.md) · staging/prod hosting

## Balances and statements (Phase 13-3D) — not deployed

- No new service, environment variable, queue or secret. The read functions run in the general API
  (`telvyn_app`) with the existing 5 s read statement timeout.
- Migrations 38 and 39 add or replace functions only; rollback is a forward migration that revokes EXECUTE and drops them.
- Capacity signal: per-account read latency (§4F of `FINANCIAL_FOUNDATION_ACCEPTANCE.md`). Revisit with
  balance checkpoints (new ADR) before usage charging posts per call.

## Bank reconciliation (Phase 13-3E) — not deployed

- No new service, environment variable, queue or secret. Reads run in the general API (`telvyn_app`);
  writes run in the existing finance service (`telvyn_finance`).
- Body limits: the API accepts up to 1,536 KiB JSON on `/v1/platform/bank-reconciliation/imports*`
  only; the internal API → finance link accepts up to 2 MiB for the import / preview operations only.
  A reverse proxy in front of the API must allow at least 1,536 KiB on that path (and keep its default
  elsewhere).
- Timeouts: import / preview transaction 12 s, other reconciliation writes 10 s, API → finance call 15 s.
- `express` is now a direct dependency of `@telvyn/api` (pinned to the version already installed).
- Migrations 40–47 add tables, functions and policy rows only; rollback is a forward migration that
  revokes EXECUTE (ADR-0028 R16). Imported evidence is never deleted.
- Capacity signal: statements are capped at 2,000 rows (a 5,000-row import exceeded its 12 s budget under
  load); a 2,000-row preview + import takes ~2.2–2.8 s locally; summary ≤ 0.6 s at ~15,000 bank
  transactions with reader JIT off (§4G). The drift check also fails if `jit=off` appears on any function
  other than the ten readers (acceptance §4H); the server-wide `jit` setting stays `on`.

## Browser acceptance + axe lane (WS-D, WEB-E2E-001) — test tooling only; not deployed

- **CI:** `.github/workflows/web-acceptance.yml`, triggered by `pull_request` and `workflow_dispatch`.
  - It is separate from `ci.yml` (unchanged). The owner approved it (Step 10, 2026-12-11) as a release check
    to be made required; the ruleset change itself still needs separate owner authorization.
  - Setup: ephemeral PG18 (55432) and Redis (56379) services, with the same restricted-role bootstrap,
    ledger grants, drift and privilege checks and `ci-ephemeral` markers as `ci.yml`. It then builds the web
    to `.next-acceptance` with the API at `127.0.0.1:3411`, and installs Playwright Chromium with OS deps.
  - Guards: the guarded lane runs under `TELVYN_E2E_PROFILE=ci-ephemeral` (Gate A + Gate B).
  - Hardening: actions pinned to commit SHAs, `persist-credentials: false`, `permissions: contents: read`, no
    repository secrets.
  - Runtime: **Node 22** in this job only (`@axe-core/playwright` 4.14 requires >= 22.12); `ci.yml` stays on 20.
  - Output: **axe critical and serious violations fail the job** (owner policy, Step 10, 2026-12-11), as
    does a missing `axe/summary.json` or zero scans. Moderate and minor findings are reported but do not
    block. No axe rule is disabled or excluded to pass. The job summary states the scan count and the
    critical / serious / moderate / minor counts. The artifact `web-acceptance-<run>-<attempt>` holds the per-spec
    Playwright JSON results, `axe/summary.json` and layout screenshots (synthetic data only). Playwright's
    per-test output directory is not uploaded.
- **Locally:** run `scripts/test/web-acceptance-local.ps1 -Profile <profile> -OutDir <outside the repo>` as a
  heavy job (`scripts/launch/heavy-job.ps1`, estimate 2000 MB). The command and evidence layout are in
  `docs/launch/WS-D-PLAYWRIGHT-LANE.md`.
- **Fixed ports:** the API listens on 127.0.0.1:3411 and `next start` on 127.0.0.1:3421. The harness refuses
  to start if either port is in use.
- **CSRF:** the lane sets `WEB_ORIGIN=http://127.0.0.1:3421`, which is the auth surface's allowed origin; the
  CSRF middleware itself is unchanged.
- **Data:** the harness creates run-scoped synthetic tenants and users and writes a 0600 manifest to the OS
  temp directory. At teardown it deletes the manifest and revokes the run's sessions and fixture assignments.
  Nothing is deleted from financial or governance tables.
- No new service, production environment variable, queue, secret or migration.

## 13-3F WS-A financial hardening — not deployed

- **Bootstrap prerequisite.** `scripts/db/trust-roles-bootstrap.sql` (admin, idempotent; refuses to adopt an
  elevated or member role) now also creates `telvyn_recon_fn` and `telvyn_identity_fn`. Run it once more on
  every long-lived database before migrating this release; `ledger-migration-pre.sql` fails closed if either
  role is missing or elevated. CI already runs it before migrating (`ci.yml`; SOURCE-INSPECTED).
- **Migration window.** `ledger-migration-pre.sql` grants both roles to `telvyn_migrator` with
  `INHERIT FALSE, SET TRUE` and asserts the shape; `ledger-migration-post.sql` revokes them and fails closed
  if a membership remains. Run `ws-env migrate` (or the pre → deploy → post sequence) without truncating its
  output (for example never pipe it into `Select-Object -First`), so the post step always runs.
- **Order:** restricted-role bootstrap → `trust-roles-bootstrap.sql` → `ledger-migration-pre.sql` →
  `prisma migrate deploy` (48–53) → `ledger-migration-post.sql` → grants scripts → drift and privilege checks.
- No new service, environment variable, queue or secret. Email verification runs on the existing
  `telvyn_app` pool; the search on the general API.
- `ci-bootstrap-grants.sql` no longer grants `telvyn_app` UPDATE on `User.emailVerifiedAt`.
- Rollback: forward migration only (ADR-0028 R16 for reconciliation).

## Rating admission estimate rollout switch (Step 14 slice 4) — not deployed

| Variable | Process | Values | Default | Notes |
|---|---|---|---|---|
| `RATING_ADMISSION_MODE` | `api` | `off` \| `shadow` \| `enforce` (exact, lowercase) | `off` | unknown value = boot failure. Set in no shipped config, compose file or template; **`enforce` is owner-only** |
| `RATING_ADMISSION_ESTIMATE_WINDOW_SECONDS` | `api` | integer 1..21600 (≤ the 6 h fraud hold TTL) | **none** | the admission window is OWNER-UNDECIDED (ADR-0033 Q3 / Q10); unset = every estimate fails closed (`window_undecided`). Not set anywhere |

Changing either value is a call-admission contract change → `docs/deploy/RUNBOOK_DEPLOY_ROLLBACK.md` §5A
drain (all instances stopped and restarted with the same value) and §7A to roll back. Migration 57
(`20261216000200_rating_admission_estimate_reader`) runs inside the migration window like every definer
migration. Operator reads: `docs/RUNBOOK.md` "Rating admission estimate".
