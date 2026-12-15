# Launch control — parallel workstream operations (C0)

Status: **IMPLEMENTED (C0, 2026-12-04)**; workstation-local. Not a deployment; no cloud resource,
credential or production access is involved. Owner decisions in force: D2 (SIP trunk through a
TELVYN-operated edge), D9 (PostgreSQL 5434 and Redis 6381 are protected), D10 (preserve every other
project's workloads). ADR-0029 is **not** accepted.

This document is the operating manual for running several Telvyn workstreams in parallel on one
workstation without sharing a database, losing a queue entry, editing a shared file concurrently or
starving the machine. Every rule below fails closed.

## 1. Workstreams, worktrees and branches

| WS | Scope (Wave 1) | Worktree (`D:\Claude Dev\…`) | Branch | Data plane |
|---|---|---|---|---|
| controller | integration, queue, leases, merges (owner merges) | `portal.telvyn-launch-control` | `chore/launch-c0-test-environments` (C0) | none of its own |
| WS-A | 13-3F financial hardening (RECON-OWNER-001 → RR-2-AUD-META → RECON-LOCK-001 → EMAIL-VERIFY-001 → ADR-0029 design) | `portal.telvyn-ws-a` | `feat/ws-a-13-3f-financial-hardening` | profile `ws-a` |
| WS-E | security baseline (advisories, route coverage, CSRF, RLS design + isolated prototype, QA reliability) | `portal.telvyn-ws-e` | `feat/ws-e-security-baseline` | profile `ws-e` |
| WS-F | provider-neutral production architecture (images, web Dockerfile, SBOM, hosting options, staging, monitoring, backup/recovery design) | `portal.telvyn-ws-f` | `feat/ws-f-production-architecture` | none (no database work) |
| WS-D | web session restore and shell (AUTH-REFRESH-001, SHELL-TENANT-001, SHELL-MOBILE-OVERFLOW-001, …) | `portal.telvyn-ws-d` | `fix/ws-d-session-restore-shell` | none allocated yet — DB-backed browser acceptance needs a controller allocation first |
| WS-B / WS-C | design only (SIP-trunk edge architecture; CDR identity contracts) when light capacity exists | not created | — | none |

Rules: one worktree per workstream; never two workstreams in one worktree; never commit in another
workstream's worktree. The original checkout `D:\Claude Dev\portal.telvyn.co` and every earlier
worktree are preserved untouched.

## 2. Protected targets and workstream data planes

Protected in every E2E profile and every script (INC-DB-001, D9): **PostgreSQL 5432, 5433, 5434**
and **Redis 6379, 6380, 6381**. The `telvyn-ledger-dev` data plane (5434/6381) is preserved and no
longer an E2E target; the former `local-isolated` profile is retired and refused by name
(`RETIRED_PROFILE`).

| Profile | Compose project / file | PostgreSQL | Redis | Markers (DB and Redis) | Secrets |
|---|---|---|---|---|---|
| `ws-a` | `telvyn-ws-a` / `docker-compose.ws-a.yml` | `127.0.0.1:5437` `telvyn_ws_a` | `127.0.0.1:6384` db 0 | `telvyn-launch/ws-a` | `.env.ws-a` |
| `ws-e` | `telvyn-ws-e` / `docker-compose.ws-e.yml` | `127.0.0.1:5438` `telvyn_ws_e` | `127.0.0.1:6385` db 0 | `telvyn-launch/ws-e` | `.env.ws-e` |

Each profile has fixed, non-overridable targets in `apps/api/test/e2e-target-guard.ts`; each refuses
the other's targets (`PORT_NOT_ALLOWED` / `DATABASE_NOT_ALLOWED`), the verification environments
(5435/5436) and every protected port. Gate B requires that profile's own database-level and Redis
markers, the restricted runtime roles and every migration applied. The marker script accepts only
the five approved (database, marker) pairs.

Restricted roles are those of CI: bootstrap superuser `telvyn` owns the database; `telvyn_migrator`
(schema owner, migrations), `telvyn_app`, `telvyn_authn`, `telvyn_finance` (restricted runtime
identities), NOLOGIN `telvyn_ledger_fn` and `telvyn_fin_gov`. Passwords are random per environment
(`ws-env.ps1 init-secrets`), set over stdin, never printed, never committed (`.env.*` is gitignored).

### Provisioning (`scripts/launch/ws-env.ps1`)

```powershell
# from the worktree that holds .env.ws-a (the env file is per worktree and gitignored)
powershell -File scripts/launch/ws-env.ps1 -Workstream ws-a -Action init-secrets   # refuses to overwrite
powershell -File scripts/launch/ws-env.ps1 -Workstream ws-a -Action up             # port-ownership + identity checks + harden-auth
powershell -File scripts/launch/ws-env.ps1 -Workstream ws-a -Action harden-auth    # install the hardened pg_hba.conf, validate, reload (idempotent)
powershell -File scripts/launch/ws-env.ps1 -Workstream ws-a -Action auth-check     # passwordless/wrong-password logins refused, own-password logins work
powershell -File scripts/launch/ws-env.ps1 -Workstream ws-a -Action bootstrap      # ONLY on an empty, never-bootstrapped DB
powershell -File scripts/launch/ws-env.ps1 -Workstream ws-a -Action migrate        # additive: pre, deploy+seed, post, grants, checks
powershell -File scripts/launch/ws-env.ps1 -Workstream ws-a -Action migrate-only   # as migrate, WITHOUT checks (run checks next)
powershell -File scripts/launch/ws-env.ps1 -Workstream ws-a -Action checks         # open-window guard + drift + privilege + migrations + marker
powershell -File scripts/launch/ws-env.ps1 -Workstream ws-a -Action stop           # this workstream's containers only; data kept
```

`up` refuses if the port is held by anything other than that workstream's own container. Every
database action first verifies container identity (image, single loopback binding, Compose project,
health) and the connected `current_database()` / `current_user` / server version. `bootstrap` refuses
unless the database has no user objects, no role settings and none of the Telvyn roles. There is no
action that drops a database, resets it or deletes a volume — those need explicit owner authorization.

Client authentication (WS-ENV-HBA-001, GOV-AUTH-001, 2026-12-15). The stock `postgres` image
trusts the Unix socket and loopback TCP for **every** role, so any process that could `docker exec`
into a workstream container, or join its network namespace, could log in as `telvyn_app`,
`telvyn_migrator` or `telvyn_finance` without a password. `harden-auth` (also run by `up`) replaces
the container's `pg_hba.conf` with `scripts/launch/ws-pg-hba.conf`:

| Connection | Rule |
|---|---|
| Unix socket, user `telvyn` | `trust` - the sanctioned admin path only (`Invoke-Admin`, `e2e-local.ps1 -Mark`: `docker exec ... psql -U telvyn`) |
| Unix socket, any other role | `scram-sha-256` |
| TCP `127.0.0.1/32`, `::1/128`, any other address | `scram-sha-256` for every role, the superuser included |
| Replication | no rule (rejected) |

The first original is kept next to it as `pg_hba.conf.pre-ws-hardening`. The file is compared
byte-exactly (md5), validated through `pg_hba_file_rules` before `pg_reload_conf()` (an invalid file
is reverted and never reloaded), and the LOADED rules are then proven by behaviour: a canary role
that does not exist must be asked for a password (scram) on both TCP and the socket - under `trust`
the server would instead report that the role does not exist, so no session is ever opened. Every
database action (`bootstrap`, `migrate`, `checks`, `status`, `auth-check`) refuses a container that
is not hardened. Data, volume and container are kept; nothing is restarted. `auth-check` reads the
passwords in-process from the env file (never printed) and must never probe a real role before the
canary proves the loaded rules (a passwordless probe under `trust` would itself be the forbidden
login).

Rule (Step 13, GOV-AUTH-001): no agent logs in as a LOGIN role through container loopback or a
sidecar sharing a container's network namespace without that role's password. If a credential is
unavailable or its read is denied, stop that operation and report it.

Migration bytes must equal the LF repository blobs: `.gitattributes` pins `migration.sql` to `eol=lf`
and `ws-env.ps1` refuses to migrate if any migration file contains a CR byte (Prisma would otherwise
apply CR bytes into function bodies and record CRLF checksums; the drift check pins `md5(prosrc)`).

Deployment windows (C0.1): at rest `telvyn_migrator` holds **no** role membership. `checks` aborts and
`status` exits 4 if any membership is still open (a temporary SET/INHERIT grant left by an interrupted
deployment). `migrate` first re-runs the idempotent ledger post step to close a window a previous run
left open, then opens its own, and always closes it in `finally`. A migration that needs extra admin
capabilities (a new definer owner, CREATE on a schema) ships committed, marker-guarded, idempotent
pre/post scripts with an always-run revoke, and its caller uses `migrate-only`, runs the post script,
then `checks`. **Never pipe `ws-env.ps1` into `Select-Object -First`**: it stops the child process
early, before the `finally` post step runs. A failed attempt leaves a rolled-back `_prisma_migrations`
row that E2E Gate B refuses (`MIGRATION_INCOMPLETE`); history rows are never edited or deleted to
pass the guard - the owner decides on a controlled rebuild of that disposable database.

To use the environment from the workstream's own worktree, copy the env file across (a file copy;
never print it): `Copy-Item ..\portal.telvyn-launch-control\.env.ws-e .\.env.ws-e`.

## 3. Coordination folder

`D:\Claude Dev\portal.telvyn-launch\` — outside every Git worktree, one copy for all workstreams
(`TELVYN_LAUNCH_HOME` overrides it only for the tooling self-test). Created on first use.

| Path | Writer | Purpose |
|---|---|---|
| `QUEUE\<stamp>-<ws>-<id>.json` | any workstream (exclusive create) | one submission per file — PR ready, migration, lease request, finding, decision request, heavy slot, hand-off |
| `QUEUE-STATUS\<id>.json` | controller (atomic replace) | decision on a submission |
| `QUEUE-INDEX.md` | controller (`consolidate`, atomic replace) | generated read-only view |
| `LEASES\<path>.json`, `LEASES\released\` | controller grants; holder or controller releases | shared-file ownership |
| `MIGRATIONS\<timestamp>.json` | allocator (exclusive create) | migration timestamp reservations |
| `locks\heavy.json`, `locks\history\` | `heavy-job.ps1` | the single heavy-job lock and its history |
| `evidence\<ws>\…` | each workstream | logs and evidence (heavy-job logs under `evidence\heavy\<ws>\`) |
| `checkpoints\` | controller | checkpoint reports |

No file is appended to by two writers: submissions, leases, allocations and locks are created with
`FileMode.CreateNew` (atomic on NTFS — exactly one concurrent creator succeeds); controller views
are rewritten through a temp file and an atomic replace. Nothing is ever deleted: released leases,
released or recovered locks are moved to history folders.

## 4. Heavy jobs and resource limits (`scripts/launch/heavy-job.ps1`)

A **heavy job** is a full E2E regression, a production build (`next build`, an image build) or a
resource-intensive focused suite. Exactly one heavy job runs on the workstation at a time.

```powershell
powershell -File scripts/launch/heavy-job.ps1 -Action status
powershell -File scripts/launch/heavy-job.ps1 -Action run -Workstream ws-a -Kind full-e2e -Label "ws-a full E2E" `
  -EstimateMB 2500 -Command "& .\scripts\test\e2e-local.ps1 -Profile ws-a"
powershell -File scripts/launch/heavy-job.ps1 -Action recover -Workstream controller   # stale lock only
```

- **Estimate first.** `-EstimateMB` is mandatory; the job is refused (exit 76, nothing started) when
  free physical memory is below it, before and again after acquisition. A full E2E needs at least
  2,500 MB — an initial floor, not a target; raise it as measurements come in.
- **Atomic acquisition** (`locks\heavy.json`, exclusive create) records workstream, kind, label, a
  token, the holder PID **and its exact process start time** (a recycled PID is never mistaken for
  the holder), the child PID and start time, acquisition time and memory.
- **Heartbeat** every 30 s while the child runs; the wrapper re-reads the lock and stops its own child
  tree if the token is no longer its own (`LOCK_LOST`, exit 78).
- **Memory pressure:** two consecutive samples below `-MinFreeMB` (default 600, minimum 300) stop
  **only the wrapper's own child tree** (`taskkill /T` on the child PID it started; exit 77). No other
  process, container or project is ever terminated.
- **Safe release:** only the token owner releases; the record moves to `locks\history` with the result.
- **Stale recovery** is explicit (`recover`) and verified: refused while the holder PID is alive with a
  matching start time, and refused while the recorded child is still running. A stale lock is never
  stolen by `run` (exit 75).
- Light work (unit tests, typecheck, lint, one or two focused E2E files) does not take the lock, but
  should not start with less than ~800 MB free, and never while a full E2E is starting.
- Agents must use `run`: every agent tool call is its own short-lived process, so a lock "held" by a
  shell that has exited would immediately be stale. There is no separate acquire/release action.

## 5. Integration queue (`scripts/launch/queue.ps1`)

```powershell
powershell -File scripts/launch/queue.ps1 -Action submit -Workstream ws-e -Kind pr-ready -Title "WS-E route coverage" -Ref feat/ws-e-security-baseline
powershell -File scripts/launch/queue.ps1 -Action list
powershell -File scripts/launch/queue.ps1 -Action set-status -Id <id> -Status accepted     # controller
powershell -File scripts/launch/queue.ps1 -Action consolidate                              # controller
```

Kinds: `pr-ready`, `migration`, `lease-request`, `finding`, `decision-request`, `heavy-slot`,
`handoff`. Statuses: `submitted`, `accepted`, `in-integration`, `merged`, `rejected`, `needs-owner`,
`closed`. Integration is serial: the controller rebases or merges one accepted entry at a time onto
current `main`, re-validates (§7) and hands the PR to the owner. The owner merges; approvals do not
chain (commit ≠ push ≠ PR ≠ merge).

## 6. Shared-file leases (`scripts/launch/lease.ps1`)

Before editing a shared file a workstream needs a **controller-issued** lease: request it through the
queue (`-Kind lease-request -Ref <path>`); the controller grants it; the workstream checks it before
editing.

```powershell
powershell -File scripts/launch/lease.ps1 -Action grant -Path docs/CHANGELOG.md -Workstream ws-a -Hours 8 -Reason "13-3F entry"  # controller
powershell -File scripts/launch/lease.ps1 -Action check -Path docs/CHANGELOG.md -Workstream ws-a    # exit 0 only for the live holder
powershell -File scripts/launch/lease.ps1 -Action release -Path docs/CHANGELOG.md -Workstream ws-a
powershell -File scripts/launch/lease.ps1 -Action list
```

Shared files (lease required): `docs/CHANGELOG.md`, `docs/PROJECT_STATE.md`, `docs/ROADMAP.md`,
`docs/SECURITY.md`, `docs/DEVOPS.md`, `docs/RUNBOOK.md`, `docs/DATABASE.md`, `docs/API.md`,
`docs/ADR/README.md`, `packages/contracts/openapi/telvyn.v1.yaml`, `apps/api/prisma/schema.prisma`,
`apps/api/prisma/seed.ts`, `scripts/db/ledger-drift-check.sql`, `scripts/db/ci-privilege-check.sql`,
`scripts/db/ci-bootstrap-grants.sql`, `.github/workflows/ci.yml`, `package.json` / `pnpm-lock.yaml`,
`apps/api/src/app.module.ts`, `apps/web/src/app/(app)/layout.tsx`. One live lease per file; a live
lease is never replaced; an expired one is replaced only with `-ReplaceExpired` by the controller.
Workstream-owned new files (own module, own ADR number, own tests) need no lease.

## 7. Migrations and ADR numbers (`scripts/launch/migration.ps1`)

Timestamps are allocated centrally from per-workstream blocks (one-minute steps), all later than
`main`'s latest migration at C0 (`20261204160000`, the 47th):

| WS | Block |
|---|---|
| WS-A | `20261210000000` … `20261210095900` |
| WS-E | `20261211000000` … `20261211095900` |
| WS-C | `20261220000000` … `20261220095900` |
| WS-B | `20261221000000` … `20261221095900` |

```powershell
powershell -File scripts/launch/migration.ps1 -Action allocate -Workstream ws-a -Name recon_owner_scope
powershell -File scripts/launch/migration.ps1 -Action validate -Workstream ws-a -Worktree "D:\Claude Dev\portal.telvyn-ws-a"
```

`validate` (fail closed, after `git fetch`) refuses: any modified or removed migration already on
`origin/main` or a changed `migration_lock.toml` (checksum preservation); an unallocated new migration
or one allocated to another workstream or name; a timestamp not later than `main`'s latest; duplicates.
It prints the sha256 of every new `migration.sql`. If `main` advances past an allocation before
integration, the controller allocates a new timestamp at queue time — an applied migration is never
renamed or edited. Never use `prisma migrate dev`, `db push`, `migrate reset` or a shadow database.

ADR numbers: 0029 WS-A reversal/refund accounting (**design only — not accepted; no reversal or
refund posting before acceptance**); 0030 WS-E RLS; 0031 WS-F hosting; 0032 WS-B delivery/edge;
0033 WS-C identities/tariffs/rating; 0034 WS-A checkpoints/reservations.

## 8. Evidence and checkpoints

- Evidence labels: EXECUTED, OBSERVED, SOURCE-INSPECTED, INFERRED, NOT RUN, DEFERRED. Real counts,
  including failures and skips.
- Evidence lives in `D:\Claude Dev\portal.telvyn-launch\evidence\<ws>\<yyyymmdd>-<topic>\` (outside
  Git); release evidence for merged PRs goes into the repository docs in the next functional PR — no
  documentation-only PR for routine evidence.
- Checkpoint reports (`checkpoints\<nn>-<yyyymmdd>.md`) list: baseline, active workstreams, completed
  work, tests with counts, queue, leases, open findings, owner decisions needed, next tasks, PR links
  and exact CI state.
- Secrets never appear in evidence, logs, memory or Git.

## 9. Limits (honest)

- Instance markers and the lock are configuration interlocks for cooperating processes, **not**
  security boundaries; a privileged operator can bypass them.
- The heavy-job lock serializes jobs that go through the wrapper only; it cannot see other projects'
  workloads — it reacts to them only through the memory floor.
- Workstation memory is shared with other projects (D10): when free memory is below an estimate the
  job waits; nothing else is stopped to make room.
