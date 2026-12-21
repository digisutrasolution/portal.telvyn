# Deploy and rollback runbook (DRAFT) — Telvyn DID Portal PROMAX

> Status: **DRAFT under ADR-0031 (Proposed, not accepted)**. WS-F, branch
> `feat/ws-f-production-architecture`. No provider is selected, nothing is deployed, no account or
> credential exists. This runbook is the provider-neutral procedure; the platform bindings in §10 are
> filled in only after the owner accepts ADR-0031. Policy lives in
> [`STAGING_AND_RELEASE.md`](STAGING_AND_RELEASE.md) (gates R1–R9, migration policy) and
> [`BACKUP_RECOVERY.md`](BACKUP_RECOVERY.md) (ledger-safe recovery); this file is the step-by-step
> operator procedure and must not contradict them. Where they differ, the policy documents win.

## 0. Roles

| Role | Does | May not |
|---|---|---|
| Release manager (RM) | prepares the release record, runs the procedure, decides abort | approve their own production deploy |
| Migration operator | runs the migration window with the bootstrap admin and `telvyn_migrator` credentials | use those credentials outside the window |
| On-call engineer | watches the release dashboard; may trigger **application rollback** (§7) | trigger database recovery |
| Owner | approves the production deploy (R8); declares incidents; decides **database recovery** (§9) | — |

One person may hold RM + migration operator in staging. In production the owner approval (R8) is
always a separate, written decision; approvals do not chain (merge ≠ deploy).

## 1. Release record (written before anything runs)

One record per release candidate (RC), stored with the release evidence:

| Field | Content |
|---|---|
| RC commit | full SHA on `main` |
| Images | for each of `api`, `authn`, `finance`, `web`: repository, **digest** (`sha256:…`), SBOM file + sha256, Trivy report + date of the vulnerability DB |
| Previous images | the digests currently running, per service (the application-rollback target) |
| Migrations | list of new migration directories; for each: expand-only? (yes/no), touches financial objects? (yes/no), lock-sensitive tables |
| Rollback compatibility | "previous digests run on schema N" — yes / no (must be **yes**, otherwise the release is not expand-compatible and stops at R3) |
| Mixed-version safety | can the previous and the RC `api` serve at the same time? yes / no, with the reason. **No** for any release that changes the call-admission contract (first case: Wave 2 fraud remediation, PR #59, migration 54). "No" selects the §5A admission drain and forbids the §5 overlap for `api`; it also needs the §7A rollback path |
| Forward-fix owner | named person for a failed or wrong migration |
| Gate evidence | R1–R9 links (CI run ids, staging rehearsal logs, backup drill record, review record, owner approval) |
| Window | start/end UTC; confirmation that no incident, reconciliation import or financial close is running (R9) |

## 2. Pre-flight (T-24 h → T-0)

1. **Gates.** Verify R1–R9 in `STAGING_AND_RELEASE.md` §2, each with its evidence. Any red gate →
   stop. A waiver is an explicit owner decision written into the record.
2. **Image identity.** For each image, resolve the digest in the registry and compare it with the
   release record. Deploy **by digest only**, never by tag.
3. **Scan freshness.** The Trivy report is from the RC image digest (not an earlier build) and shows no
   fixable CRITICAL (R2). The SBOM is archived with the record.
4. **Staging rehearsal (R5)** used the same digests and the same procedure, including the migration
   window, drift check and privilege check.
5. **Backup precondition (R4, production).** Last full backup < 24 h; last restore drill passed; WAL
   archiving healthy (no failure in the last hour); PITR window ≥ 7 days.
6. **Communication.** Change notice to operators; on-call confirmed.

## 3. Restore point (T-0)

1. Create a **named restore point / on-demand snapshot** on the primary.
2. Record the current WAL LSN and timestamp in the release record.
3. If the snapshot or restore-point step fails → **abort** (nothing has changed yet).

## 4. Migration window (only if the RC has migrations)

The order is the one documented in `docs/DEVOPS.md` for every environment; the scripts are in
`scripts/db/`:

| # | Step | Credential | Abort if |
|---|---|---|---|
| 4.1 | `trust-roles-bootstrap.sql` (idempotent role assertions) with `-v confirm_target=1 -v db_name=<db>` and the environment's server-identity declaration `-v env_identity=env/<staging\|production> -v server_port=<port> -v other_dbs=<list> -v system_id=<id>` from the environment record (`DEVOPS.md` "Bootstrap server identity") | bootstrap admin | any assertion fails, including an identity refusal (wrong server / port / marker / databases / system identifier): stop, nothing has changed |
| 4.2 | `ledger-migration-pre.sql` (opens the window; asserts role state) | bootstrap admin | any assertion fails |
| 4.3 | `prisma migrate deploy` from `apps/api` (+ `prisma db seed` where the release requires it) | `telvyn_migrator` | any migration fails |
| 4.4 | `ledger-migration-post.sql` (**always**, also after a failed 4.3 — closes the window) | bootstrap admin | membership or elevation remains |
| 4.5 | grants script for the environment | bootstrap admin | error |
| 4.6 | `ledger-drift-check.sql` — expect every `*_DRIFT_OK` line | bootstrap admin | any missing OK line |
| 4.7 | `ci-privilege-check.sql`-equivalent as each runtime role — expect `PRIV_CHECK_*_OK` | runtime roles | any failure |

Rules:

- The application containers **never** run migrations; the images contain no Prisma CLI and no
  migration files (IMAGE_REVIEW.md §Layer contents).
- If 4.3 fails: run 4.4, stop. The database stays at the last successful migration. The old
  application keeps running (expand-compatible). **Do not** edit, delete or mark-rolled-back any
  migration; the forward-fix owner writes a new migration (§8).
- The bootstrap admin credential is withdrawn when the window closes.

## 5. Rollout

Order: **`finance` → `authn` → `api` → `web`** (callees before callers).

For each service:

1. Start the new container(s) from the RC digest with the environment's non-secret config and
   file-mounted secrets (`<NAME>_FILE`). Runtime flags: non-root `1000:1000`, read-only root
   filesystem, `tmpfs /tmp`, all capabilities dropped, `no-new-privileges`.
2. Wait for **healthy**: `finance` / `authn` `GET /readyz` (real `SELECT 1` as the service's own DB
   identity), `api` `GET /healthz`, `web` `GET /` status < 500. Timeout 120 s.
3. Only then drain and stop the old container(s). With one replica, accept a short blue/green
   overlap rather than a gap — **except** for `api` when the release record says mixed-version safety
   is **no**: then `api` follows §5A (stop the old version first; a short admission gap is the
   intended, fail-closed behaviour).
4. If the new container exits at start: read its log — a missing-variable or foreign-secret refusal
   prints **names only** — fix the configuration, never the image. The old container is still
   serving.

Abort criteria during rollout: a service does not become healthy within the timeout; error rate or
latency alarms fire (MONITORING_ALERTING.md); any authz/tenant anomaly. Abort = §7 (application rollback) for the services
already switched.

## 5A. Admission drain (releases that are not mixed-version safe)

Why: call admission keeps shared state in PostgreSQL (`SpendReservation`) and Redis
(`fraud:conc:{tenant}`, `fraud:spend:…`). Two `api` versions with different admission rules on the same
state can return a concurrent slot twice, lower the wrong spend key, or replay an un-admitted hold as
ALLOW (RUNBOOK.md "Finalization and replay semantics"). So both versions must never serve call
authorization at the same time.

The drain uses the existing **global kill switch** (no global write-freeze exists yet, REL-FREEZE-001).
Every version honours it, it fails closed, it is audited (`fraud.kill_switch.*`) and it emits a
CRITICAL `KILL_SWITCH` alert, which is expected during the window. `complete` / `abandon` and the
maintenance sweep keep working while it is active.

| # | Step | Abort / note |
|---|---|---|
| D1 | Record the planned window in the release record and notify on-call (the CRITICAL alert is planned) | — |
| D2 | Platform admin activates the global kill switch: `POST /v1/fraud/kill-switch/global/activate` (audited; step-up as configured). New authorizations now DENY `GLOBAL_KILL_SWITCH_ACTIVE`; replays of already admitted calls still answer from their hold | activation fails → abort, nothing has changed |
| D3 | **In-flight calls.** Wait for live calls to finish: count `SpendReservation` rows with `status = 'ACTIVE'` (read-only query by the migration operator or the reconcile report). Calls keep finalizing through `complete` / `abandon` on the old version | waiting beyond the window → abandon the remaining holds through the **old** version, call by call, or accept that the sweep expires them after the 6 h TTL (fail-safe: their slots stay counted until then) |
| D4 | Stop **every** old `api` instance. Do not start the new one yet | any old instance still serving → do not continue |
| D5 | Migration window (§4), if the RC has migrations | as §4 |
| D6 | Start the new `api` from the RC digest; health gate as §5 | not healthy → §7A |
| D7 | Verify (read-only): `/healthz`; a fraud preview (`POST /v1/fraud/authorize/preview`) for the synthetic smoke tenant answers DENY `GLOBAL_KILL_SWITCH_ACTIVE`; `fraud:conc:{tenant}` equals the count of admitted ACTIVE holds per tenant (RUNBOOK.md residuals) | mismatch → reset per RUNBOOK.md before reopening, or keep the kill switch on and escalate |
| D8 | Platform admin deactivates the global kill switch; watch admission DENY/ALLOW rates, `CALL_KEY_REUSED`, `AUTHORIZATION_IN_PROGRESS` and 5xx on `/v1/fraud/authorize*` for 30 minutes (§6) | anomaly → reactivate the kill switch, then §7A |

**F-S13-RR-01 (window-stamped spend gauges) is not mixed-version safe either.** The new version
counts holds in `fraud:spend:{tenant}:{cur}:{period}:{window}` and lowers the window of each hold's
`createdAt`. A hold created by the previous version was counted in the window-less key, so if the new
version finalizes or sweeps it, it lowers a window key that holds only new-version holds (under-count).
For this release D3 must reach **zero** `ACTIVE` holds with a `requestFingerprint` before D4: abandon
the remainder through the old version; the "let the 6 h sweep expire them" fallback does not apply.
Rollback (§7A) has the same requirement in the other direction (drain new-version holds first).

**Step 14 slice 1 (sweeper expiry re-check) is mixed-version safe** and needs no drain by itself: it only
adds `expiresAt <= now` to the sweep's guarded UPDATE, and no version moves `expiresAt` after creation, so
old and new instances expire the same holds; concurrent sweeps stay status-guarded. A later release that
lets `expiresAt` move (renewal) must not run beside a version without this re-check (§5A drain).

**Step 14 slice 4 (server-computed admission estimate, migration 57, `RATING_ADMISSION_MODE`).** Shipping
the release with the mode at its default **`off`** is mixed-version safe: `off` is today's behaviour
byte-for-byte (same decisions, holds, v1 fingerprints, responses), and migration 57 only adds a read-only
function and column grants to its owner. **Changing the mode is a call-admission contract change and is NOT
mixed-version safe**, in either direction:
- every instance must run the same mode (two instances in different modes give one call two different
  answers; `enforce` holds carry a v2 fingerprint, so a retry reaching an `off` / `shadow` instance — or a
  v1 hold retried on an `enforce` instance — is 409 `call_key_reused`);
- so every mode change (`off` ↔ `shadow` ↔ `enforce`) follows §5A in full: D2 global kill switch, D3 drain to
  **zero** `ACTIVE` holds with a `requestFingerprint` (abandon the remainder through the running version; the
  6 h sweep fallback does not apply), D4 stop every instance, D6 start every instance with the new value,
  D7–D8 verify and reopen;
- **`enforce` is owner-only.** It must not be set in any shipped config, compose file or environment
  template. With no tariff assigned, `enforce` DENIES every call `no_tariff_assigned`, and without an
  owner-approved `RATING_ADMISSION_ESTIMATE_WINDOW_SECONDS` every call is `estimate_unavailable`
  (`window_undecided`); that is the intended fail-closed state, not an outage;
- rollback from `enforce` (or `shadow`) to `off` is §7A: kill switch, drain the new-mode holds through the
  same mode, stop, restart with `off`. A code rollback of this release itself while the mode is `off` is a
  plain §7 rollback; migration 57 stays (expand-only).

Callers must retry `complete` / `abandon` on 5xx/connection errors during D4–D6. If they don't, the
sweep expires the holds after the TTL; the result is over-counting, never extra calls.

## 6. Smoke and observation

1. Post-deploy smoke (`STAGING_AND_RELEASE.md` §4.3): health/readiness from inside each network;
   synthetic smoke operator signs in (MFA), reads identity context, signs out. **No money-moving or
   telecom-affecting action in production.**
2. Watch the release dashboard for 30 minutes: 5xx rate, p95 latency, auth failures, finance 503s,
   ledger posting errors, queue depth.
3. Close the release record: final digests, timings, evidence labels.

## 7. Application rollback (on-call may trigger)

Use when: new code misbehaves and **data is fine**.

1. Announce the rollback in the incident/change channel.
2. Re-point each switched service to its **previous digest** from the release record, in reverse
   order: **`web` → `api` → `authn` → `finance`**. Same health gate as §5.
3. **No database action.** The schema stays at N; the previous code runs on it because every
   migration in the release is expand-only (verified at R3).
4. Re-run the §6 smoke.
5. Record the cause; the fix ships as a new RC through all gates.

If the previous digests do **not** run on schema N (should be impossible after R3): do **not**
reverse the migration. Freeze the affected operation (disable the financial catalogue row, the
`prepaid.funding.manual` precedent in `docs/DEVOPS.md`), keep the new version running where safe,
and forward-fix. Escalate to the owner.

## 7A. Rollback of a release that is not mixed-version safe

The §7 rollback alone is not enough. The previous `api` misreads holds the new one created: it lowers
the wrong spend key, replays un-admitted holds as ALLOW, and does not expect a NULL hold currency.
Rolling back also re-opens the defects the release fixed (for Wave 2: F-BC-05..F-BC-08).

1. Activate the global kill switch (§5A D2) and keep it active.
2. Let holds created by the new version finish, or abandon them through the **new** version, until no
   `ACTIVE` hold with a `requestFingerprint` remains.
3. Stop the new `api`, then start the previous digest (no overlap). No database action.
4. **Owner decision:** reopening admission on the previous version re-exposes the fixed defects. The
   default is to keep the kill switch on and forward-fix (§8).

## 8. Wrong migration (data fine)

1. Stop further rollout.
2. If the migration only added unused objects: leave it; ship a **forward-fix migration** with a new
   timestamp (revoke EXECUTE, replace a function body, add a corrected object).
3. If money depends on the changed behaviour: freeze the affected financial operation first, then
   forward-fix.
4. After every forward-fix: drift check and privilege checks (4.6, 4.7).
5. Never: `migrate reset`, `migrate dev`, `db push`, a shadow database, editing an applied migration,
   or a "down" script.

## 9. Database recovery (owner decides; incident declared)

Use only when data is lost or corrupted. Follow `BACKUP_RECOVERY.md` §4 and §6:

1. Freeze the affected operations.
2. PITR **to a side instance** (new, isolated, no application connected) at the point just before
   the event (the §3 restore point / LSN is the usual candidate).
3. Compare; forward-fix non-financial rows by a reviewed script; financial differences become
   reconciliation exceptions. Until ADR-0029 is accepted, there is no compensating-posting path:
   the operation stays frozen and the case goes to the owner.
4. **Never restore over a primary that has accepted financial transactions after the recovery
   point.** Full replacement only when the primary is lost or unusable (BACKUP_RECOVERY.md §4 item 5).

Application rollback (§7) and database recovery (§9) are independent: rolling back images never
touches data, and recovering data never implies rolling back images.

## 10. Platform bindings (filled after ADR-0031 is accepted)

| Item | Needed from the platform decision |
|---|---|
| Registry and digest lookup | registry, signing / provenance verification command |
| Service update | how a service is re-pointed to a digest with a health-gated rollout |
| Secret mounting | secret-manager file mount for `<NAME>_FILE` |
| Restore point / PITR | named restore point or snapshot command; side-instance restore command |
| Migration job | one-shot job or operator host with network access to the primary only during the window |
| Dashboard and alerts | the release dashboard and alert routes from MONITORING_ALERTING.md |

Each binding is written as a real, copy-paste-runnable command with real hosts when the platform
exists (constitution: no placeholder paths). Until then, this runbook is exercised only as a
**tabletop** walk-through and in the local disposable smoke (`scripts/deploy/image-smoke.ps1`).

## 11. Open items

- REL-FREEZE-001: no global write-freeze switch; only per-operation catalogue disablement. Call
  admission is drained with the global fraud kill switch (§5A).
- DEPLOY-DRAIN-001: §5A / §7A are tabletop-only until a staging environment exists; rehearse them
  at R5 before the first release that carries PR #59.
- REL-RECORD-001: release-record template and storage location (with the evidence store).
- DR-DRILL-001: drill tooling with the platform.
- The first production deploy is additionally gated by the ADR-0025 production prerequisites
  (mTLS, egress policy, `pg_hba` role binding, per-role connection limits).
