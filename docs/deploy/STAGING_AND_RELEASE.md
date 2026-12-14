# Staging, release gates, migration policy and rollback — Telvyn DID Portal PROMAX

> Status: **PROPOSED** (WS-F, companion to ADR-0031 Proposed). Needs owner approval (OD-H6) before the
> first deployment. Nothing here is deployed; no environment exists.

## 1. Environments

| Env | Purpose | Data | Telecom | Money |
|---|---|---|---|---|
| local / verify | development, guarded E2E (`DEVOPS.md`) | synthetic | none | none |
| CI | ephemeral, per run (`ci.yml`) | synthetic | none | none |
| **staging** | release rehearsal: same artifacts and procedure as production | **synthetic only** | none, or a carrier **test** trunk once WS-B allows | none (funding transport `disabled`) |
| production | `portal.telvyn.co` | real | real (Phase-gated) | real (Phase-gated) |

### 1.1 Staging definition (must hold before staging is called "staging")

1. **Same artifacts:** the API images (`api`, `authn`, `finance`) deployed to staging are the exact
   digests later promoted to production. The web image is rebuilt per environment from the same commit
   (WEB-ENV-001) and nothing else differs.
2. **Same topology:** three API processes on separate networks per ADR-0025 I10, the same mTLS and
   egress policy as production, file-injected secrets, read-only root FS, non-root.
3. **Same database shape:** PostgreSQL 18, the same bootstrap order (restricted roles →
   `trust-roles-bootstrap.sql` → pre → `migrate deploy` + seed → post → grants → drift check →
   privilege check), the same migration count as the release candidate.
4. **Isolation from production:** separate provider account/project, network, database cluster,
   Redis, secrets, backup storage and DNS zone. **No production data, ever** — not even anonymised
   copies, until an owner-approved anonymisation design exists. No production credential works in
   staging and vice versa.
5. **Inert money and telecom:** `AUTHN_MAIL_TRANSPORT=disabled` unless a sandbox transport is approved;
   empty production financial catalogue rules apply as in production; no live carrier trunk.
6. **Restore target:** staging hosts the periodic restore drills (`BACKUP_RECOVERY.md` §5) of
   *staging's own* backups; production restore drills go to a separate, temporary, isolated instance.
7. **Smaller is fine:** sizing may be smaller; behaviour may not differ.

## 2. Release gates (all mandatory, fail closed)

A release candidate (RC) is one commit on `main` and its image digests.

| # | Gate | Evidence |
|---|---|---|
| R1 | `main` CI green for the RC commit: `build-test` (unit + guarded E2E) and `audit` | CI run ids |
| R2 | Image build + SBOM + image scan: no fixable CRITICAL vulnerability; SBOM archived with the release | `IMAGES.md` §4 job or equivalent |
| R3 | Migration review: every new migration is additive / expand-compatible (§3), checksums unchanged for every migration already on `main` (`migration.ps1 validate` rules), forward-fix plan written | PR review + validate output |
| R4 | Backup precondition (production): last full backup < 24 h old and **restored successfully** in the last drill window; WAL archiving healthy (no archive failure in 1 h); PITR window ≥ 7 days | monitoring + drill record |
| R5 | Staging rehearsal: the RC deployed to staging with the production procedure; drift check (`*_DRIFT_OK`) and privilege check pass after migration; smoke tests pass (§4.3) | logs |
| R6 | Security review of the diff for auth / money / tenant / routing surfaces (constitution) | review record |
| R7 | Rollback plan recorded for this RC: previous digests, whether app rollback is schema-compatible (§3.3), forward-fix owner | release record |
| R8 | **Owner approval** for the production deploy (separate from merge approval; approvals do not chain) | written approval |
| R9 | Change window: no deploy during an open incident, a running reconciliation import, or a financial close | operator check |

A failed gate stops the release; it is never waived silently. A waiver is an explicit owner decision
recorded with the release.

## 3. Migration policy

### 3.1 Rules

- **Forward-only.** Migrations are never reversed automatically. There are no "down" migrations; no
  `prisma migrate reset`, `migrate dev`, `db push` or shadow database against any shared environment.
- **Explicit deploy step,** never on application boot. Run by an operator (or a one-shot release job)
  as `telvyn_migrator`, inside the documented window (pre → deploy + seed → post → grants → drift →
  privilege checks). The bootstrap admin credential is used only for the pre/post/grant scripts and
  only during the window.
- **Expand / contract.** Each migration must be compatible with the **currently running** application
  version (N−1) *and* the new one (N):
  - expand: add nullable columns / new tables / new functions; `CREATE OR REPLACE` keeping the old
    signature; new grants;
  - contract (drop/rename/narrow, revoke an EXECUTE the old version uses) only in a **later** release,
    after no running version uses the object.
- **Financial objects:** ledger tables stay append-only; no migration updates or deletes ledger,
  audit or imported-evidence rows. Data corrections go through governed, audited functions, never
  through ad-hoc SQL.
- **Lock budget:** DDL on hot tables uses `lock_timeout` (e.g. 5 s) and fails rather than queues;
  large backfills run as batched, resumable jobs outside the migration.
- **Checksums:** an applied migration is never edited or renamed (LF blobs; `.gitattributes` pins
  `migration.sql` to `eol=lf`).

### 3.2 Order of a production release

1. Gates R1–R9 green.
2. Take a **pre-migration restore point** (named PITR mark / on-demand snapshot) and record the WAL LSN.
3. Run the migration window (as above). If any step fails: stop. The database is left at the last
   successful migration (Prisma marks a failed migration; it is resolved by a reviewed forward-fix,
   never by editing history). The old application keeps running (expand-compatible).
4. Deploy `finance`, then `authn`, then `api`, then `web` (callees before the caller; a mixed state is
   compatible because the internal protocol is versioned by operation and fails closed with 503).
5. Smoke tests (§4.3); watch the release dashboard for 30 min.

### 3.3 Rollback — two different things

| | **Application rollback** | **Database recovery** |
|---|---|---|
| What | Redeploy the previous image digests | Recover data after loss or corruption |
| When | Bad behaviour in new code; schema is N−1-compatible (guaranteed by §3.1) | Data destroyed/corrupted; storage loss |
| How | Re-point each changed service to its previous digest, callers before callees (`web` → `api` → `authn` → `finance`, the reverse of the rollout); no database action | PITR **to a side instance**, never over the live primary (§5 and `BACKUP_RECOVERY.md`) |
| Schema | Stays at N (expand-only migrations make N−1 code work on it) | Unchanged on the live primary |
| Who decides | On-call engineer (within the release record R7) | **Owner**, with an incident declared |
| Time | minutes | hours |

**Never automatically reverse a migration.** If a migration itself is wrong:

1. If it only added objects nobody uses yet: leave it, and ship a **forward-fix migration** (new
   allocated timestamp) that corrects or neutralises it (e.g. revoke EXECUTE, replace function body).
2. If it changed behaviour that money depends on: freeze the affected financial operation first
   (disable the catalogue row — `prepaid.funding.manual` precedent in `DEVOPS.md`), then forward-fix.
3. Re-run the drift and privilege checks after every forward-fix.

## 4. Deploy mechanics (provider-neutral)

### 4.1 Artifacts

- Images by digest; SBOM per image; release record (RC commit, digests, migrations, gate evidence).
- Configuration: non-secret environment per service in version control (per environment, reviewed);
  secrets only in the environment's secret manager, mounted as files (`<NAME>_FILE`).

### 4.2 Rollout

- Health-gated: a new container must pass its healthcheck (`/healthz` api, `/readyz` authn/finance)
  before old ones stop; with one replica, accept a short blue/green overlap rather than a gap.
  **Exception:** an `api` release that changes the call-admission contract is not mixed-version
  safe. It is drained with the global fraud kill switch and the old version is stopped before the
  new one starts (RUNBOOK_DEPLOY_ROLLBACK.md §5A / §7A).
- `readyz` checks the service's **own** database identity, so a credential or `pg_hba` mistake stops
  the rollout instead of serving errors.

### 4.3 Smoke tests after deploy (read-only or synthetic)

- `GET /healthz` (api) and internal `/readyz` (authn, finance) from inside their networks.
- Sign-in with a dedicated **synthetic** smoke operator (staging: seeded; production: owner-created,
  no financial authority, MFA enrolled), read identity context, sign out.
- No money-moving or telecom-affecting smoke action in production.

## 5. Things that are explicitly forbidden

- Restoring a backup **over** a production database that has accepted financial transactions after
  the backup's recovery point.
- Running any destructive or schema-changing command outside the migration window, or with a runtime
  credential.
- Deploying an image by mutable tag, or an image without SBOM and scan evidence.
- Sharing any credential, network or backup bucket between staging and production.

## 6. Open items

- **REL-FREEZE-001:** there is no global "write freeze / maintenance mode" switch; only per-operation
  catalogue disablement exists. A release or recovery may need one (design + ADR).
- Release automation (pipeline, registry, signing) follows ADR-0031 acceptance.
- Per-role `CONNECTION LIMIT`, `pg_hba` role binding, mTLS and egress policy are ADR-0025 production
  prerequisites and gate the first production deploy.
