# PROJECT_STATE.md — Telvyn DID Portal PROMAX

> **The living status document. Read this first, every session; update it at the
> end of every session.**

## Status taxonomy (used across ALL docs)

| Tag | Meaning |
|---|---|
| **EXISTING** | Verifiably present in this repository today |
| **PLANNED** | Committed by the constitution (`CLAUDE.md`) or an Accepted ADR — not yet built |
| **PROPOSED** | Recommendation on the table; needs an ADR/owner decision to become PLANNED |
| **UNKNOWN** | Cannot be determined from the repository; needs owner input |

## Identity

| Attribute | Value | Status |
|---|---|---|
| Product | Telvyn DID Portal PROMAX | EXISTING (per constitution) |
| Domain | portal.telvyn.co | EXISTING (decision) / not yet live |
| Repository | D:\Claude Dev\portal.telvyn.co | EXISTING |
| Lineage | Fully independent product & codebase — ADR-0001 | EXISTING (Accepted) |
| Started | 2026-08-26 | — |

## Current phase

> **Step 13 (in progress, 2026-12-15) — Launch Control; nothing deployed; Commercial Beta NOT READY.**
> Not authorized: production deployment, live carrier traffic, real charging or transfers, production RLS.
> - **Current `main` (2026-12-20 docs sync):** `c71e2c6` (PR #78 merged 2026-12-19T21:06Z), **55
>   migrations** (migration 55 `20261216000000_funding_correction_nonposting_prereqs`, inert). Runtime
>   images stay Debian 12 `bookworm-slim`; distroless is **not** accepted (#68 unmerged).
> - **Merged in Step 13 (owner merges; automatic post-merge CI = `CI` on push, all success):**
>   - #70 `3d74230` docs accuracy + ADR numbering map — CI 49563290888.
>   - #71 `8656ee9` telecom slice plan TS-01..TS-12 (Proposed, design only) — CI 49581442297.
>   - #73 `4b8cd58` web nav / permission audit fixes F-01..F-04 — CI 49608927203.
>   - #75 `1f421b8` F-S13-RR-01 window-stamped spend gauges (deploy needs a full admission drain,
>     `docs/deploy/RUNBOOK_DEPLOY_ROLLBACK.md` §5A / §7A) — CI 49616884573.
>   - #76 `789c4a0` WS-ENV-HBA-001 SCRAM for ws-a / ws-e PostgreSQL logins (launch tooling) — CI 49619206002.
>   - #74 `b5996b0` RLS verification lane (verification only) — CI 50535199672.
>   - #67 `85394d6` ADR-0029 directions + accountant package + ADR-0028 amendment (Proposed; E4 accepted) —
>     CI 50535957492.
>   - #69 `1eaf656` rating / renewal design (Proposed; Q9 equality NOT accepted; values pending) — CI 50536690232.
>   - #77 `58b9b93` TEL-06 routing target validation — CI 50537286840.
>   - #72 `720cc11` non-posting funding-correction prerequisites, migration 55 (inert) — CI 50539050196.
>   - #78 `c71e2c6` RLS lane test-env auth + `ci-bootstrap-roles.sql` guard — CI 50539757920.
> - **Manual RLS verification (`workflow_dispatch`; the workflow has no push trigger; not a required
>   check):** run 50535232794 on `b5996b0` (54 checksums; guard-negative reported 154 / 0 / 1 observation)
>   and run 50539799909 on `c71e2c6` (55 checksums; `RLS_LANE_AUTH_OK trust_rules=0`; guard-negative reported
>   163 / 0 / 1 observation) — both success. These verify an ephemeral CI database only.
> - **Still open:** **#68** (draft) distroless runtime images — needs owner acceptance of the base image, a
>   named image owner, staging, encrypted managed-database connectivity, staging E2E, a rollback rehearsal
>   and the final image / SBOM; EXC-OS-001..006 undecided; no vulnerability exception approved. **#65**
>   (draft) base-image evaluation — evaluation only, **never merges**.
> - **`main` at slice 4 branch point (2026-12-22, verified with `git log origin/main`):** `a4324d2`, **56
>   migrations** — Step 14 merges #81 `f651efe` (slice 1 fraud expiry re-check), #82 `016aab6` (TS-03/04/05
>   contracts, Proposed), #84 `53827ed` (slice 8 harness skeleton), #83 `a4324d2` (slice 3 tariff foundation,
>   migration 56). The "Current `main`" line above is the 2026-12-20 snapshot; the slice 3 / slice 8 bullets
>   below predate their merges.
> - **Step 14 slice 4 (2026-12-22, DRAFT PR, not merged, not deployed; owner "Authorize, default-off"):**
>   server-computed admission estimate + no-tariff DENY behind `RATING_ADMISSION_MODE = off | shadow |
>   enforce` (default **off** = unchanged; unknown value fails boot); migration 57
>   `20261216000200_rating_admission_estimate_reader` (read-only definer `billing.rating_admission_resolve`,
>   EXECUTE `telvyn_app` only; no runtime tariff-table privilege). `main` will have **57 migrations** after
>   merge. The estimate window has **no default** (owner-undecided, Q3 / Q10), every tariff value stays
>   PENDING, and `enforce` is owner-only behind the §5A drain; nothing enables it. Open owner decisions: the
>   window, C17-b zero-rate meaning, OD-C10 currency rule (incl. multi-currency default accounts), OD-C03 /
>   OD-C04 for final rating, whether `shadow` itself must drain (documented as yes), and enforce activation.
> - **Step 14 slice 3 (2026-12-20, PR open, not merged):** customer tariff foundation schema, migration 56
>   `20261216000100_customer_tariff_foundation` — inert and value-free (no rows, no default tariff, no
>   commercial value; ADR-0033 Q13 / Q14). `main` will have **56 migrations** after merge. Every
>   CUSTOMER-SELL-TARIFF-FOUNDATION §9 parameter stays PENDING VALUE.
> - **Step 14 slice 8 (2026-12-20, draft PR, value-free):** synthetic rating / renewal harness **skeleton**
>   (`apps/api/test/harness/rating-renewal/`); synthetic values only; the §13 Q10 benchmark is **NOT RUN**.
> - *Historical baseline (2026-12-15):* `main` `81a0ec6` (PR #64; ADR-0034 Accepted), 54 migrations;
>   post-merge CI run 49521268885: success. At that time #67 and #69 were open (both since merged, above).
> - **GOV-AUTH-001 (finding, 2026-12-15):** the 2026-12-14 RECON-LOCK-001 part 2 evaluation logged in as
>   a LOGIN role through container-loopback `trust` after its credential path was denied. That workaround
>   is **barred** for Step 13: if a credential is unavailable or denied, the operation stops and is
>   reported. Evidence reclassified: privilege / authorization evidence **INVALIDATED**; lock-ordering
>   evidence **RETAINED**; timings **INCOMPLETE** (re-run on a quiet host with real restricted LOGIN
>   sessions). No protected environment was accessed and no secret was exposed. Latent
>   **WS-ENV-HBA-001** (medium, dev/test only): workstream PostgreSQL containers trust loopback for every
>   role; a `scram-sha-256` fix is proposed and needs an infra authorization. Source:
>   `portal.telvyn-launch\checkpoints\STEP13-AUTH-GOVERNANCE-FINDING-2026-12-15.md`.
>   *Update:* WS-ENV-HBA-001 remediated for ws-a / ws-e by PR #76 (`789c4a0`); `verify-clean` /
>   `local-verify` are not covered (follow-up).
> - **Fraud-plane findings (from the PR #69 design work):** **F-S13-RR-01 (Medium)** — the
>   spend gauge key carried no date, so a hold released after a day or month rollover under-counted the
>   new period — **fixed by PR #75 (`1f421b8`)**; FRAUD-GAUGE-RECONCILE-001 and R6 sweeper liveness remain
>   open. **F-S13-RR-02 (Low)** — a stale kill-switch comment — open.
> - **Step 14 slice 1 (2026-12-20, owner-authorized value-free slice; draft PR, not merged, not
>   deployed):** fraud `SpendReservation` sweeper expiry re-checks `expiresAt <= now` atomically in the
>   guarded UPDATE (RESERVATION-RENEWAL-DESIGN §5.4 / §12 row 1). No migration, no fraud-policy value
>   changed, mixed-version safe.
> - **Scratch databases dropped 2026-12-15 (owner-authorized):** `telvyn_ws_e_reval54` (ws-e, 5438) and
>   `telvyn_reconlock_eval` (ws-a, 5437), each after a sha256-recorded dump. Evidence:
>   `portal.telvyn-launch\evidence\s13-scratch-cleanup\`. The ws-a cluster again holds only `telvyn_ws_a`
>   (53 migrations); ws-e holds `telvyn_ws_e` (49 migrations, RLS-experimental). Neither is at 54.
> - **RLS:** ADR-0030 is **Proposed, not accepted**; the ADR-0005 deferral stays in force. RLS is **not
>   active** on `main`, in CI or in any deployed environment. The only RLS policies that exist are the
>   unmerged prototype's (`feat/ws-e-rls-prototype` `88967e2`) inside the experimental test DB
>   `telvyn_ws_e`, which is not a regression baseline. The 54-migration revalidation (gates 7.1–7.3 in
>   the now-dropped scratch DB) left gates 7.4 / 7.5 **NOT RUN**. The corrected A1 amendment and the
>   transaction / tenant-context draft (reserved **ADR-0037**) are owner decisions, not accepted.
>   *Update 2026-12-19:* PRs #74 / #78 added a **verification-only** CI lane that applies an A1-shaped
>   policy set to an ephemeral CI database; it does not activate RLS on `main`'s runtime, in the CI
>   application lanes or in any deployed environment. Gates 7.4 / 7.5 (HTTP) remain BLOCKED, 7.6 NOT RUN;
>   `trust-roles-bootstrap.sql` server-identity guard is a proposal only (ADR-0030 §11.9).
> - **Migration 55 environments:** ws-a is at 53 migrations and never applied migration 55; ws-e is at 49.
> - **ADR numbering:** the planned billing-gate ADR is reserved as **ADR-0035** (it was cited as
>   "ADR-0034"); 0036 (optional rating policy) and 0037 (RLS draft) are also reserved — see
>   `docs/ADR/NUMBERING.md`. No ADR file was renamed.
> - **Still open (not accepted):** ADR-0029 D3, D6, D8–D12 (D11 gates acceptance); rating OD-C01 / C05 /
>   C06 / C17 and the remaining OD-B / OD-C rows; ADR-0030 A1; ADR-0031 hosting; ADR-0032 / ADR-0033;
>   the base image; RECON-LOCK-001 part 2.
>   *Update 2026-12-20:* owner answers of 2026-12-19 are recorded (ADR-0029 D3 / D6 Form 2 / D8 / D9 /
>   D10 / D12 with OPEN sub-questions; ADR-0028 E4 accepted; rating Q1–Q14 statuses), but ADR-0029,
>   ADR-0030 and ADR-0033 stay **Proposed** and **D11 accountant sign-off is not obtained**. No reversal or
>   refund capability exists. Commercial Beta **NOT READY**.
>
> **Launch C0 (2026-12-04) — parallel-workstream foundation; not a product phase.** Branch
> `chore/launch-c0-test-environments` (worktree `D:\Claude Dev\portal.telvyn-launch-control`) from `main`
> `f32a378` (PR #50). No migration (47), no application code, nothing deployed; Commercial Beta NOT READY.
> Adds the `ws-a` / `ws-e` E2E profiles and Compose environments, protects 5434/6381 (D9), retires
> `local-isolated`, and adds the launch-control tooling (heavy-job lock, integration queue, shared-file
> leases, migration allocation) and `.gitattributes` LF pinning for migrations — see
> `docs/LAUNCH_CONTROL.md`. Wave 1 (WS-A 13-3F hardening, WS-E security baseline, WS-F production
> architecture; WS-D queued) starts from C0's merge. ADR-0029 is not accepted: no reversal or refund
> posting is implemented.
>
> **WS-B/WS-C design drafts (2026-12-07, PR #52, commits `d3a9061` and `2eeefc3`) are PROPOSED, not
> PLANNED.**
> - ADR-0032 covers the SIP edge; ADR-0033 covers call identity, CDRs, tariffs and rating; there are
>   also contract proposals in `docs/contracts/proposals/`.
> - No code, schema, migration or infrastructure; no live carrier traffic and no public SIP.
> - Open items:
>   - prerequisites P-1..P-6 (market, carrier, hosting, billing gate, fraud thresholds, edge threat
>     model);
>   - owner decisions OD-B01..B12 and OD-C01..C17;
>   - findings F-BC-01..08, of which F-BC-05 is HIGH: retried call finalization can defeat the
>     concurrent-call cap. F-BC-05..08 need a separately authorized fraud-plane fix before any live
>     traffic or billing↔fraud integration. **Fixed 2026-12-14 by PR #59 (`17487db`)** — see
>     "Wave 2 — fraud remediation F-BC-05..F-BC-08".
> - Phase 14 build is gated on OD-C01, DB-005 and the planned WS-A usage-reservation ADR, reserved as
>   **ADR-0035** (it was cited as "ADR-0034" in the WS-B/C docs; 0034 is the Accepted Next.js 16 ADR).
>   See `docs/ADR/NUMBERING.md`.

**Phase 13-1B+C MERGED (`main`, PR #21) — atomic financial ledger foundation
IMPLEMENTED + VERIFIED; NOT deployed to production.** Implements
ADR-0022 (Accepted) / `LEDGER_FOUNDATION.md` (LF-01..LF-10, R1..R6). One additive migration
`20261125163000_ledger_foundation`: four models (`LedgerAccount`/`LedgerTransaction`/`LedgerLeg`/
`IdempotencyKey`) + 3 enums (Prisma), plus raw-SQL `billing` schema, `NULLS NOT DISTINCT` uniques,
amount CHECK (±1e15, MIN-BIGINT rejected), deferred balancing/completeness constraint triggers,
immutability triggers, and the restricted **`billing.ledger_post` SECURITY DEFINER** function
(owner `telvyn_ledger_fn`, hardened search_path, PUBLIC EXECUTE revoked, EXECUTE→`telvyn_app` only).
Trusted-context authorization (`app.tenant_id`/`app.is_platform`/`app.actor_id`), claim→complete
idempotency with concurrent `ON CONFLICT` + fingerprint replay/409. Runtime has **EXECUTE on
`ledger_post` only** (no ledger DML/SELECT). Ownership-transfer deployment lifecycle
(`ledger-migration-pre/-post.sql`) + drift check (`ledger-drift-check.sql`), wired into CI.
Verified on the isolated PG18 env: **43/43 ledger DB tests**, drift green, typecheck/lint green.
**Deferred / NOT built:** BillingAccount, Wallet, CreditProfile, UsageReservation, locking, CDR/
rating, invoicing, payments, UI, public posting API, live charging; **RLS deferred (ADR-0005),
NOT active.** Generic balancing never implies sufficient funds (13-3+).

**Phase 13-1D+E MERGED (`main`, PR #22; incl. CI-002 fix `0b0d33e`).** Application
integration (`apps/api/src/billing/`): exact **money utility** (BigInt micros, strict decimal
parse/serialize, no floats), typed posting contract + **canonical SHA-256 idempotency fingerprint**,
the unforgeable **TrustedLedgerContext** authorization boundary, and the internal
**`LedgerPostingService`** (the only app path to `ledger_post`; transaction-local `app.*` GUCs;
no public endpoint/commercial action; inert until authorized). Honest trust limit: GUCs are
caller-settable by the runtime role — not RLS. **13-1E hardening done:** trusted-context provenance via
a module-private **WeakSet registry + frozen fields** (forgery proven rejected), full fingerprint
sensitivity coverage, `pg_blocking_pids`-verified real-PG concurrency (blocked-writer replay / waiting-writer
rollback — direct lock evidence, not timing), uncertain-commit recovery, single-connection GUC isolation
(full matrix incl. direct tenant-A→tenant-B, reverts after commit+rollback), and fresh `LEDGER_DRIFT_OK`
+ ledger privilege negatives on e2e. Residual (reported, not closed): which
operations/owners may post = DEFERRED commercial RBAC; the service is inert. Verified: **53 unit + 17
integration** + unchanged 43 ledger DB tests; post-merge CI `45684728547` **API 619/2-skip, web 257, build 19/19**
(613 at `9ed2c04`; +6 CI-002 portability tests in `0b0d33e`); typecheck/lint green; no DB/migration/CI/privilege
change. Phase 13-1 was **technically accepted** at `main` `68d4da2` (PR #22).

**Phase 13-1 CLOSED AND ACCEPTED (2026-11-26).** **13-1F** documentation closure **merged in PR #23**
(`df774ca`; merge commit `d24a142`). Final accepted baseline: `main` =
`d24a142f11cb947a4d691088acb194240ebaa018`. CI evidence (historical — not re-run by the 2026-11-26
DOC-013 reconciliation): post-merge run `45684728547` above is the PR #22 (`68d4da2`) evidence; the
post-merge run for `d24a142` is **reported** as `45704231153` = SUCCESS (owner/session report; its logs
were not inspected during DOC-013). **NOT deployed to production.** The ledger adapter is implemented but
inert: `BillingModule` is registered, yet no commercial production caller and no posting endpoint exist;
trusted-context provenance is **not** commercial authorization; runtime DB restrictions (EXECUTE-only on
`ledger_post`) are unchanged. **No commercial billing exists** — the ledger foundation is not a prepaid or
postpaid billing system; no wallet/credit exposure authorization and no billing activation. Fraud
`SpendReservation`s remain distinct from future billing `UsageReservation`s. RLS remains deferred
(ADR-0005) and is a **production prerequisite**.
**Phase 13-2A design gate COMPLETE (2026-11-26).** The BillingAccount, financial-authorization and
chart-of-accounts architecture (BA-01..BA-15, OB-1, OB-2) is **OWNER-APPROVED** and recorded in
**ADR-0022 Amendment 5** (summary in `ROADMAP.md`). Design only — no schema, migration, code,
privilege or endpoint change; source-inspected at `main` `b6f812c`, no tests run, no database accessed.
Key consequence (OB-2 dependency gates): Phase 13-2 now includes financial RBAC (wildcard-excluded
high-risk permissions, maker-checker, `wallet.credit` retired), same-transaction append-only financial
audit and server-side step-up MFA with a TOTP replay guard. Owner values still open: account-number
format, timeouts/retries, step-up TTLs, dual-control thresholds, refund/forfeit at closure, export rules.
**Phase 13-2B IN PROGRESS (2026-11-26).** Slice register S1–S9 and order S3 → S1 → S2 → S4 → S5 →
S6 → S8 → S7 → S9 OWNER-APPROVED (`ROADMAP.md`); each slice needs its own authorization.
**S3 — BillingAccount inert DB foundation — MERGED (`main`, PR #27, merge `6fea9fa`; post-merge CI #58
`45830151416` observed green); NOT deployed.** Migration
`20261126120000_billing_account_foundation` (details `DATABASE.md`): tenant-owned (CUSTOMER/RESELLER),
immutable identity (BA001), CLOSED terminal (BA002), insert ACTIVE (BA003), tenant-type guard (BA004),
DB-maintained `statusChangedAt`, partial uniques for default-per-(tenant, currency) and open labels,
same-tenant successor lineage; `telvyn_app` holds **no** privilege on it (owner decision E). No
endpoint, service, caller, rows or ledger change.
**S1 — financial authorization foundation — MERGED (`main`, PR #28, merge `032ee95`; post-merge CI
`45845463595` observed green); NOT deployed.** Owner decisions G1–G4 (300 s grant,
migration + narrow grant, no financial key named yet, assignment fails closed). Migration
`20261127090000_financial_authz_foundation`: `StepUpGrant`, `User.mfaLastTotpStep`, `wallet.credit` retired.
Wildcard exclusion + MFA-for-finance in the RBAC core; TOTP replay guard on every TOTP path; inert
`StepUpService`. No endpoint, no financial grant to any role, no money movement.
**S2 — financial audit foundation — MERGED (`main`, PR #31, merge `fd0c3d1`; post-merge CI #66 observed
green); NOT deployed.** Owner decisions F1–F7 (2026-11-27). Migration
`20261127120000_financial_audit_foundation`: dedicated append-only `FinancialAuditEvent` (guard triggers
FA001–FA005, format/size CHECKs, runtime SELECT + INSERT only) and the internal `FinancialAuditWriter`
(caller's transaction only, fail closed, no fallback client, no retry). **Inert:** the operation catalog is
empty (F1). No endpoint, no caller, no financial grant, no money movement — a foundation, not active
commercial billing.
**Security gates carried forward (not S2):** the `setMemberRoles` escalation gap — **RESOLVED by P1**
(2026-11-28, see below); the S1 choice to exclude recovery codes from financial step-up — **ratified by the
owner (O1, 2026-11-28)**.
**P1 — role-escalation correction — MERGED** (`main`, PR #33, merge `28179a4`; pre-S5 mandatory
prerequisite): `setMemberRoles` runs in one transaction that locks the tenant row and re-derives the actor's
authority from the database; refuses self-modification, assigning a role that confers any permission the actor
lacks, modifying a member who holds any permission the actor lacks (an admin cannot demote/strip an owner) and
removing the last active owner; wildcard-excluded keys stay unassignable (G4). Custom-role deletion requires the
actor to hold every permission the role confers. Behaviour change: the system `admin` role can no longer assign
`operator`/`auditor` (they carry `wallet.read`/`cdr.read`, which `admin` lacks); owners assign any role.
**INC-DB-001B MERGED** (PR #29, merge `e7c1e39`; post-merge CI #62 green) and **AUTO-001 MERGED** (PR #30,
merge `ac7d361`; post-merge CI #64 green) — see `docs/incidents/INC-DB-001.md`.
**S4 — chart of accounts foundation — MERGED (`main`, PR #32, merge `cf62d55`); NOT deployed.** (Inert in
S4; S5 below is now its only caller.) Owner decisions
D1–D6 (2026-11-28). Migration `20261128090000_chart_of_accounts_foundation`: immutable nullable
`LedgerAccount.billingAccountId` (composite FK `(billingAccountId, tenantId, currency)` → `BillingAccount`,
RESTRICT/RESTRICT), link guard (LA001–LA007), one account per (BillingAccount, taxonomy), and the restricted
`billing.ledger_account_open` (SECURITY DEFINER, owner `telvyn_ledger_fn`, platform context, row lock).
Exactly one taxonomy: `customer_funds` (LIABILITY / CREDIT, PREPAID only) — **not** the complete commercial
chart of accounts. **Inert:** `telvyn_app` cannot execute it; no caller, no endpoint, no posting, no
platform account. Details: `DATABASE.md`, `BILLING.md`, `SECURITY.md`.
**S2 review registers reconciled** two ways in `BILLING.md` (X-R07/X-R08 closed; the rest stay open on
their S5/S7/S8 gates).
**QA-LEASE-001 (OPEN, reliability):** 5 full E2E attempts on `local-verify` around the S2 release gave 3
passes and 2 lease aborts ("lock not held by this run"); read-only sampling saw no missing lock on the
single lease session. Evidence points to a false detection, root cause unconfirmed — see `SECURITY.md`.
**S5 — atomic idempotent platform BillingAccount provisioning — IMPLEMENTED + VERIFIED (clean isolated
`verify-clean` env), MERGED (`main`, PR #34, merge `e6e06ef`; PR and post-merge CI green);
NOT deployed; commercial billing NOT activated.** Owner decisions O1–O7 (2026-11-28). Migration
`20261128150000_billing_account_provisioning`. New endpoints `POST /v1/auth/step-up` (TOTP-only, 300 s,
single-use grant bound to user/session/tenant/purpose) and `POST /v1/platform/billing-accounts`
(platform-only, explicit wildcard-excluded `billing.account.provision` + MFA + fresh step-up grant, mandatory
Idempotency-Key). One transaction creates the PREPAID BillingAccount (`BA-YYYY-XXXXXXXXXXXX`), its
`customer_funds` ledger account and the ALLOWED financial audit event; the step-up grant is consumed in that
transaction. Authority is re-verified in the database by the SECURITY DEFINER
`billing.billing_account_provision`; a deferred constraint (BP010) refuses COMMIT of an account lacking
its ledger account or ALLOWED audit event. The proposed direct `BillingAccount` INSERT grant for
`telvyn_app` was **rejected** (it would bypass every provisioning invariant): the runtime still holds no
BillingAccount privilege. Runtime SELECT on `FinancialAuditEvent` is **revoked** (O7, INSERT only); no IP or
user agent in financial audit (O6). Denied attempts are recorded in their own transaction. No money
movement, no opening balance, no wallet, no UI. **Open owner decision before any activation:** the governed
mechanism (and who holds delegation authority) for assigning `billing.account.provision` — S5 has no runtime
assignment path; G4 keeps every API path fail-closed. Details: `BILLING.md`, `DATABASE.md`, `SECURITY.md`,
`API.md`.
**S6 — ordered account locking + BillingAccount lifecycle transitions — IMPLEMENTED + VERIFIED
(`verify-clean`), MERGED (`main`, PR #35, merge `cd06bb3`, 2026-11-30; PR CI job 141675546414 and post-merge CI job 141678520853 green); merged by the owner. NOT deployed; commercial billing NOT activated.** Owner decisions S6-D1..D4 recorded as
**ADR-0022 Amendment 6** (supersedes the BA-13 runtime column-UPDATE clause). Migration
`20261128180000_billing_account_lifecycle`: append-only `BillingAccountTransition` history (BL011 guard,
deferred BL010 completeness against the ALLOWED audit event), ordered lock primitive
`billing.billing_account_lock_ordered` (ascending id, `lock_timeout` 2 s) and SECURITY DEFINER
`billing.billing_account_transition` (platform + per-edge permission + same-transaction step-up re-checked;
matrix BL007; zero-balance closure BL008; default conflict BL009). New endpoint
`POST /v1/platform/billing-accounts/{id}/transitions` (idempotent; 201/200 replay/409 conflict; 503 after
3 retries, i.e. at most 4 attempts, each rolled back before the next). New wildcard-excluded keys `billing.account.suspend` / `billing.account.close`; step-up purpose
`billing_account.transition`. `telvyn_app` still holds no BillingAccount privilege. Evidence (EXECUTED
2026-11-28): 23/23 migration checksums match; every drift block incl. `BILLING_ACCOUNT_LIFECYCLE_DRIFT_OK` and `PRIV_CHECK_OK`; S6 E2E 23/23; full E2E lane 35 files passed / 3 skipped, 392 tests passed / 3 skipped; API unit 50 files / 606 passed; web 39 / 257 passed; typecheck, lint and production build green. The eight reason codes are owner-approved (2026-11-30);
they are not scoped per edge and confer no authority. Zero-balance closure is NOT commercial
account-closure readiness: reservation, invoice, unsettled-usage and other financial-obligation checks and
the refund-vs-forfeit decision (13-8 / Phase 15) remain mandatory before commercial closure activation.
**S8 — restricted financial metadata reads — IMPLEMENTED + VERIFIED (`verify-clean`); released through
the S8 PR; NOT deployed; commercial billing NOT activated.** Decisions recorded as **ADR-0022 Amendment 7**
(S8-R1..R8, under the owner's S8 authorization). Migration `20261130090000_financial_read_foundation`: five
SECURITY DEFINER read functions (`billing.billing_account_read_list`, `billing_account_read`,
`billing_account_ledger_accounts_read`, `billing_account_transitions_read`, `financial_audit_read`) and two
owner-only INVOKER helpers; runtime EXECUTE on the five only; **no table SELECT restored** (X-R03 closed).
Endpoints: tenant `GET /v1/billing-accounts`, `/{id}`, `/{id}/transitions` (own tenant only); platform
`GET /v1/platform/billing-accounts`, `/{id}`, `/{id}/transitions`, `/v1/platform/financial-audit-events`
(audited in `AuditLog`). New wildcard-excluded, MFA-only keys `billing.account.read`,
`billing.lifecycle.read`, `billing.audit.read`, assigned to no role. Masked projections; keyset pagination
(25 / 100); READ ONLY + 5 s statement timeout. **Metadata only:** balances / statements (before 13-3) and
exports are not part of S8. Merged as PR #37 (`c36d84f`); its post-merge CI
(job 141723682366) failed one S8 E2E test on a test-harness connection reset (`ECONNRESET`, concurrent
supertest requests against a non-listening server); fixed test-only in the follow-up PR (the suite listens once). A second follow-up maps read capacity
exhaustion (P2024 / P2028 / 57014 / 53300) to 503 instead of 500.
Evidence: EXECUTED 2026-11-30 on `verify-clean`: 24/24 migration checksums match the committed migration files; every drift block incl. `FINANCIAL_READ_DRIFT_OK` and `PRIV_CHECK_OK`; S8 E2E 27/27; full E2E lane 36 files passed / 3 skipped, 419 tests passed / 3 skipped (no lease abort); API unit 51 files / 622 passed; web 39 / 257 passed; typecheck, lint, production build and `prisma validate` green.
**Tracked security gates:** financial-permission assignment/delegation governance (provision, suspend,
close and the three S8 read keys — no real-user assignment); runtime-role `StepUpGrant` insertion weakness;
runtime-trust limit of the S8 read functions (claimed actor re-verified, caller not authenticated);
QA-LEASE-001; SEC-DEP-001; production RLS (ADR-0005); commercial closure obligations; LIFECYCLE-POLICY-001
(transition-specific reason codes — proposed commercial activation gate); Node 20 CI maintenance.
**Phase 13-2B S7 — trusted ledger-context minting (2026-11-30, ADR-0022 Amendment 8):** implemented and
verified under the owner's S7 authorization; inert (empty production operation catalog, no posting caller,
no endpoint); NOT deployed. See `BILLING.md` / `SECURITY.md` / `DATABASE.md`. The runtime `StepUpGrant`
insertion weakness was assessed (S7-R8: does not widen S7; stays OPEN). X-R06 moves to the first posting
caller (13-3).
Evidence: EXECUTED 2026-11-30 on `verify-clean`: migration `20261130150000` applied (checksum equals the committed file); every drift block incl. `LEDGER_CONTEXT_DRIFT_OK` and `PRIV_CHECK_OK`; S7 E2E 20/20 through the restricted runtime role; full E2E lane 37 files passed / 3 skipped, 443 tests passed / 3 skipped (no lease abort); API unit 54 files / 686 passed; web 39 / 257 passed; typecheck, lint (incl. the new import rule, probe-verified), production build and `prisma validate` green.
**Phase 13-2B S9 — financial foundation closure (2026-11-30, ADR-0022 Amendment 9):** integrated verification
recorded in `FINANCIAL_FOUNDATION_ACCEPTANCE.md` (requirements matrix, S7 reconciliation, trust-boundary
assessments, activation register, 13-3 plan). **Foundation: ACCEPTED WITH CONDITIONS. Commercial activation:
NOT READY** — FIN-TRUST-001/002/003 (runtime-role `ledger_post`, step-up manufacture, writable authority tables;
proven with rolled-back probes in `test/financial-trust-boundary.e2e.test.ts`), financial-key governance,
RLS and SEC-DEP-001 block it. S9 adds tests and docs only (no migration, no product-code change).
S9 evidence (EXECUTED 2026-11-30, `verify-clean`, exit codes 0 unless stated): `prisma validate` (with a
placeholder `DATABASE_URL`; validate does not connect) + `prisma generate`; migration checksums 25/25 equal the
committed content (4 byte-identical LF, 21 CRLF renderings applied from Windows checkouts); migrate deploy: no
pending migration; all 9 drift blocks incl. `LEDGER_CONTEXT_DRIFT_OK`; `PRIV_CHECK_OK`; trust-boundary probes 4/4;
S7 suite 21/21; full guarded E2E **attempt 1 aborted by the run lease ("lease LOST", QA-LEASE-001 recurrence,
216 tests passed before the abort, no test failure)**, attempt 2: 38 files passed / 3 skipped, 448 tests passed /
3 skipped (skips by design, X-R08); API unit 54 files / 690; web 39 / 257; workspace typecheck, lint and
production build. Correction: the S7 unit count (686) was taken before the S7 E2E file existed;
`e2e-safety-static.unit.test.ts` adds a guard test per E2E file, so the S7 commit has 688.
**Phase 13-3A — financial trust-boundary remediation (2026-11-30, ADR-0023; ADR-0022 Amendment 10):** executed
under the owner's 13-3A authorization; NOT deployed. FIN-TRUST-001/002/003 **remediated for credential
compromise** (three runtime identities `telvyn_app` / `telvyn_authn` / `telvyn_finance`; owner-only protected
authority; empty database operation catalogue; single-use same-transaction posting authorization `LG040`;
mandatory posting audit `LG041`); **not** for a compromised API process (TB-RR-1 — owner decision on process
isolation required before commercial activation). Per-finding record: `FINANCIAL_FOUNDATION_ACCEPTANCE.md` §4A.
Production catalogue empty; no funding, payment, refund, posting operation or wallet activation.
13-3A evidence (EXECUTED 2026-11-30 on `verify-clean`, exit 0 unless stated): migrations `20261130190000` +
`20261130190100` applied after `trust-roles-bootstrap.sql`; 27/27 applied, both new checksums equal the committed
files; all 10 drift blocks incl. `TRUST_BOUNDARY_DRIFT_OK`; `PRIV_CHECK_OK`; `prisma validate`; API typecheck +
lint; API unit 54 files / 699 tests; full guarded E2E **attempt 1 (pre-rework inventory) aborted by the run
lease ("lease LOST", QA-LEASE-001 recurrence) with failures in not-yet-converted suites; attempt 2: 1 failed /
477 passed / 3 skipped — a test defect (the `SET ROLE` probe targeted each identity itself; a direct psql
probe confirmed every cross-role `SET ROLE` is refused and no telvyn role has a membership), fixed; attempt 3:
38 files passed / 3 skipped, 478 tests passed / 3 skipped, no lease abort** — incl. trust-boundary 22,
financial-authorization 24, financial-authz-foundation 22, financial-audit-foundation 22, ledger-foundation 48,
ledger-posting 12, ledger-posting-concurrency 12, lifecycle 24, provisioning 32, financial-read 31, auth 12,
authz 15; workspace typecheck, lint and production build; web 39 files / 257 tests. Skips by design (X-R08).
*Next after 13-3A (historical, superseded by the 13-3B entry below):* 13-3B maker-checker governance for
financial-key assignment (OSF-GOV-001); TB-RR-1 decision; then 13-3C counterparty treatment + first catalogued
operation. 13-3A was merged as PR #42 (`main` = `5f7f10e`); NOT deployed.
**Phase 13-3B — financial permission governance and maker-checker (2026-11-30, ADR-0024; ADR-0022 Amendment 11
pointer) — MERGED (PR #43, `main` `7962fcd`), NOT deployed.** Owner-authorized. Worktree
`D:\Claude Dev\portal.telvyn-13-3b`, branch `feat/phase-13-3b-financial-governance` from `main` `5f7f10e`.
Migrations `20261130210000_financial_permission_governance` (policy catalogue, requests, assignments, append-only
events with deferred FG090; effective-authority helper and provisioning BP002 resolve `billing.*` keys only from
ACTIVE assignments; twelve `billing.fin_gov_*` functions owned by the new NOLOGIN role `telvyn_fin_gov`, six entry
points executable by `telvyn_finance`; automatic revocation on membership / user / MFA loss) and
`20261130210100_financial_permission_governance_acl` (additive correction of the function ACLs, caught by the drift
check before commit), `20261130210200_step_up_expiry_enforcement` (SG004) and
`20261130210300_financial_permission_governance_hardening` (independent security-review fixes M1–M3, L1, L3; TENANT_INACTIVE; AZ012; residual GOV-RATE-001). API: eight `/v1/platform/financial-permission-*` operations (maker-checker, step-up per
action, emergency revoke, audited reads); `TenantGuard` / `TenancyService` share `membershipAuthority`; RFC 7807
problems gain an optional `code`. Admin script `scripts/db/fin-gov-bootstrap.sql` provisions governance keys
(OWNER_ONLY) — **not authorized for production users in 13-3B**. Design-only: `docs/design/TB-RR-1-process-isolation.md`
(**PROPOSED, not implemented**). OSF-GOV-001: remediated by 13-3B **with gate evidence**
(`FINANCIAL_FOUNDATION_ACCEPTANCE.md` §4B). Facts: nothing deployed; **no real-user financial permission assigned**;
production posting catalogue still **empty**; **TB-RR-1 mandatory before commercial activation**; **Commercial Beta
NOT READY**. New open item **UI-GOV-001** (governance web UI deferred — deviation from the constitution's "API and
UI screens" definition of done).
13-3B evidence (`verify-clean` + CI): EXECUTED (verify-clean rebuilt from empty with owner approval, 2026-11-30): 31/31 migrations applied after `trust-roles-bootstrap.sql`, none failed or rolled back; checksums 31/31 byte-exact (no tracked migration modified); 11/11 drift blocks incl. `FIN_GOV_DRIFT_OK` (G-R1..G-R9); `PRIV_CHECK_OK` + `PRIV_CHECK_GOVERNANCE_OK`; API unit 56 files / 769 tests; full guarded E2E (run alone): 4 sequential guarded batches (each with its own run lease and Gate A/B, 31 migrations) covering all 42 files: 39 files passed / 3 skipped, 522 tests passed / 3 skipped — single-process full runs aborted fail-closed on run-lease loss (QA-LEASE-001: the pinned lease connection is transparently re-established after a local TCP reset; guard not weakened); governance suite 39/39 (incl. security-review cases SR-M1, SR-M3a, SR-M3b, SR-L1); web 39 files / 257 tests; typecheck, lint, `prisma validate`, production build green; gitleaks 0 findings (53 changed files). An earlier pre-hardening run (30 migrations) lost its run lease while build/unit ran concurrently and aborted fail-closed (QA-LEASE-001; lease not weakened). CI — EXECUTED — PR #43 (commit `cd55f2a`): required job 142059516235 + advisory dependency audit 142059515588 green; merged to `main` as `7962fcd`; post-merge required job 142064473134 + audit 142064472345 green.
**NEXT (owner-gated):** review, commit, PR and merge of 13-3B (each needs its own approval); then **13-3C**
counterparty treatment + first catalogued operation (proposed `prepaid.funding.manual`) — **NOT authorized**;
TB-RR-1 implementation — **NOT authorized** (design PROPOSED). Open gates preserved: TB-RR-1, RR-2 (now incl.
governance), RR-3, RR-4, PLATFORM-POST-001, UI-GOV-001, X-R06, SEC-RLS-001, SEC-DEP-001, QA-LEASE-001,
OPS-READ-001/-002, OPS-POOL-001 (three pools), LIFECYCLE-POLICY-001, CLOSE-OBL-001, POL-REFUND-001, CI-NODE20,
ENV-CHK-001, M-R02. Owner values open: dual-control thresholds, assignment re-certification, governance-event
retention, production holders of `billing.governance.revoke`, refund/forfeit at closure, export rules.

**Phase 13-3E — bank reconciliation and financial exception management (2026-12-03, ADR-0028 Accepted) — CURRENT
PHASE: MERGED (PR #49) and acceptance-closed (§4H), NOT deployed, NOT commercially active.** Owner authorization "Phase
13-3E" (AUTO-001; routine commit, push, PR, CI, conditional merge authorized). Worktree
`D:\Claude Dev\portal.telvyn-13-3e`, branch `feat/phase-13-3e-bank-reconciliation` from `main` `34660f1` (13-3D
merged via PR #48; PR CI 143616479517 + audit 143616479830, post-merge CI 143628427361 + audit 143628426893, all
green — recorded in acceptance §4G).

- **What exists:**
  - eight additive migrations 40–47: five evidence tables (insert-only imports and bank transactions), four
    governed PLATFORM-only keys `billing.recon.read|import|propose|approve`, ten finance-only writer definers and
    nine `telvyn_app` read definers; follow-ups 41 (set-based import), 42 (history columns), 43 (set-based reader
    state), 44 (evidence-producer segregation of duties), 45 (readers without JIT), 46 (statements ≤ 2,000 rows),
    47 (by-id receiving-account reader, the tenth reader);
  - API `/v1/platform/bank-reconciliation/…` (summary, receiving accounts, statement preview / import,
    transactions, candidates, fundings, matches incl. reopen, exceptions, history);
  - web `/reconciliation` (Overview, Import, Matching, Exceptions, History), PLATFORM only.
- **Guarantees:** no ledger, funding or balance write (drift-checked; ledger snapshot unchanged in E2E A1 and in
  the browser run); maker-checker with TOTP step-up bound to the reviewed evidence; the statement importer and
  the funding requester / approver cannot reconcile that evidence; only APPROVED, ledger-verified funding is
  matchable; one-to-one, never automatic; audit atomic with each change.
- **Verified:** full guarded E2E 635 (632 / 3 skipped); API unit 976; web 284; builds green; drift 18 / 18 and
  privilege OK on `verify-clean` and on clean replay `telvyn_trust_scratch_22` (47 migrations, checksums 47 / 47); browser checks
  OBSERVED (axe NOT RUN, no screen-reader test); independent security review 0 critical / 0 high (medium SoD gap
  fixed). Evidence: acceptance §4G, `D:\Claude Dev\portal.telvyn-evidence\13-3e\`.
- **Open:**
  - new: RECON-LOCK-001 (import holds the platform governance lock; medium, availability), RECON-RATE-001,
    RECON-OWNER-001, AUTH-REFRESH-001 (reload signs the user out — pre-existing since the Express 5 upgrade),
    SHELL-TENANT-001 (static platform label), axe / screen-reader checks for 13-3D and 13-3E screens;
  - FUND-RECON-001 is IMPLEMENTED for manual CSV evidence; production still needs real approved bank evidence
    and an operational acceptance;
  - unchanged: TXSIG-DELIVERY-001, FUND-REV-001, FUND-REFUND-001, UI-FUND-001, UI-GOV-001, RR-2-AUD-META,
    EMAIL-VERIFY-001, GOV-DL-001, FUND-ID-001, RR-3..RR-5, GOV-RATE-001, SEC-RLS-001, SEC-DEP-001,
    OPS-READ-001/-002, OPS-POOL-001, LIFECYCLE-POLICY-001, CLOSE-OBL-001, QA-LEASE-001, CI-NODE20, ENV-CHK-001,
    M-R02, balance checkpoints before Phase 14, and the ADR-0025 production prerequisites.
- **Merged:** PR #49, `main` `32094dd` (PR CI 144247144871 + audit 144247145337 green; post-merge attempt 1
  144254943312 failed one unchanged test, S6-D1 `ECONNRESET` (CI-FLAKE); re-run 144264850914 + audit 144264854954
  green).
- **Acceptance closure (2026-12-03, branch `feat/phase-13-3e-acceptance-closure`, no migration; acceptance §4H,
  ADR-0028 A11):** E2E C9 proves segregation of duties at the database boundary (direct definer calls, revoked
  authority, concurrency); drift rule keeps `jit=off` to the ten readers (before / after plans: 3,249.5 ms with
  2,395.5 ms JIT → 188.6 ms on 48,402 transactions); minimum staffing four people per reconciled funding; responsive
  fixes to the Import and Exceptions forms; browser re-check incl. customer denial on `/reconciliation`. Full E2E
  636 (633 / 3 skipped); unit 976; web 284; drift 21 / 21 and privilege 5 / 5 on `verify-clean` and scratch 22;
  checksums 47 / 47. All reconciliation evidence is synthetic: not live bank verification, not commercial readiness.
  FUND-RECON-001 ACCEPTED for development scope. New open item: SHELL-MOBILE-OVERFLOW-001 (low, UX).
- **Next (owner-gated):** 13-3F (proposed: RECON-LOCK-001 / RECON-OWNER-001 hardening, then reversals and refunds
  FUND-REV-001 / FUND-REFUND-001) — not started. **Commercial Beta NOT READY.**

**Phase 13-3D — financial balances, transaction history and on-demand statements (2026-12-02, ADR-0027
Accepted) — PREVIOUS PHASE: MERGED (PR #48, `main` `34660f1`; PR and post-merge CI green), NOT deployed, NOT commercially active.** Owner
authorization "Phase 13-3D" (AUTO-001). Worktree `D:\Claude Dev\portal.telvyn-13-3d`, branch
`feat/phase-13-3d-financial-statements` from `main` `4eecc99` (13-3C-V merged via PR #47; PR CI 143024281130 +
audit 143024280587, post-merge CI 143031431211 + audit 143031430739, all green).

- **Read-only and ledger-derived.** No projection, wallet table, cache or new index. Balances are
  `Σ LedgerLeg` per `customer_funds` account and are computed on read.
- **Migrations:**
  - 38 `20261203090000_financial_balances_statements`: policy `billing.balance.read` plus five SECURITY
    DEFINER read functions;
  - 39 `20261203100000_financial_history_cursor_resolution`: history cursor resolved once; platform entry
    counts per transaction.
- **Drift and privilege:** drift block `BALANCE_READ_DRIFT_OK` (17 blocks); the privilege check covers the
  five functions.
- **API:** `/v1/billing-balances`, `/v1/billing-accounts/{id}/balance|ledger-entries|ledger-entries/{tx}|statement`,
  the same under `/v1/platform/…`, and `/v1/platform/ledger-balances`.
- **Balance fields:** raw, normal-side and funded balances are exact micros strings. `availableToSpend`,
  `reserved` and `outstandingExposure` are `not_supported`; tenant-scope pending funding is `not_available`.
- **Web:** the Billing page is gated on `billing.balance.read`. It has an overview, history with filters,
  keyset paging and an entry detail, an on-demand statement and a platform ledger panel. It is read-only.
- **Evidence (EXECUTED):**
  - E2E `financial-balances` A1–A6 / S1–S10, including the USD 2,500.00 example;
  - query plans at 1 / 2,000 / 20,000 transactions: a cursor regression was found and fixed (≈ 0.9 s →
    53–82 ms);
  - independent security review: no critical / high / medium findings; L2, L3, I1, I2 and I4 fixed.
  Details are in acceptance §4F.
- **Regression:** replays `telvyn_trust_scratch_16` / `_17` 39 migrations, drift 17/17, privilege OK; verify-clean 39 / 0 failed, checksums 38 + 39 equal the LF files; full guarded E2E on the final code 46 files (43 / 3 skipped), 609 tests (606 passed / 3 skipped), 462 s, no lease loss; API unit 67 / 909; web 41 / 270; typecheck, lint, `prisma validate`, both builds, gitleaks clean.
- **Open:**
  - new: UX-006 for these screens (in-browser responsive / theme / axe checks not run), balance
    checkpoints before Phase 14, refused-platform-read audit (L1), and a rate limit for authenticated
    financial reads;
  - unchanged from 13-3C-V: TXSIG-DELIVERY-001, FUND-RECON-001, FUND-REV-001, FUND-REFUND-001, UI-FUND-001,
    UI-GOV-001, RR-2-AUD-META, EMAIL-VERIFY-001, GOV-DL-001, FUND-ID-001, RR-3..RR-5, GOV-RATE-001,
    SEC-RLS-001, SEC-DEP-001, OPS-READ-001/-002, OPS-POOL-001, LIFECYCLE-POLICY-001, CLOSE-OBL-001,
    QA-LEASE-001, CI-NODE20, ENV-CHK-001, M-R02, and the ADR-0025 production prerequisites.
- **Next (owner-gated):** 13-3E bank reconciliation (FUND-RECON-001), which is not started. **Commercial
  Beta NOT READY.**

**Phase 13-3C-V — prepaid funding verification and completion (2026-12-02) — PREVIOUS PHASE: MERGED (PR #47,
`main` `4eecc99`), NOT deployed, NOT commercially active.** Owner authorization "13-3C-V" (AUTO-001).
Worktree `D:\Claude Dev\portal.telvyn-13-3c-v`, branch `feat/phase-13-3c-v-funding-verification` from
`main` `1e7f1f5` (13-3C merged via PR #46; PR CI 142943462223 + audit 142943462972, post-merge CI
142954306929 + audit 142954307610, all green).

- **VC-REBUILD-001 CLOSED.** Only `telvyn_clean_verify` was dropped and recreated, after the identity,
  marker, data and connection checks and a `pg_dump` backup (evidence
  `D:\Claude Dev\portal.telvyn-evidence\vc-rebuild-13-3c-v-20261202\`). It was replayed from the LF blobs
  with checksums equal to git, then rebuilt again with migration 37. Protected environments were untouched.
- **Migration 37** `20261202120000_funding_delivery_lock_order_audit_binding`:
  - `telvyn_authn` reads `User.emailVerifiedAt`;
  - outbox 30-day purge plus a partial retention index;
  - DL-1 sorted advisory pre-lock in `prepaid_funding_request_approve`;
  - FA007 deferred change-bound audit for ALLOWED provisioning / transition rows (tenant-bound).
- **TXSIG-DELIVERY-001 PARTIAL.** `AuthnMessageDeliveryService` is in the authentication service, delivers
  only to the current verified address, uses `SKIP LOCKED`, a timeout, the same code on retry, redaction
  and purge, and logs ids only. `AUTHN_MAIL_TRANSPORT=disabled` is the only value; the production
  transport is owner-gated.
- **Verification (EXECUTED).** `prepaid-funding-verification.e2e` V1–V6, 19 tests:
  - positive posting of 2,500.00 USD: debit `cash_clearing:USD` +2,500,000,000 micros, credit
    `customer_funds` −2,500,000,000 micros, one posting, atomic audit;
  - delivery, substitution, concurrency, lost-response, rollback, refusal and audit-integrity cases.
- **Requirements R1–R15** are reconciled in acceptance §4E: 12 VERIFIED, 3 PARTIAL.
- **Independent security review:** no critical / high; low findings fixed or recorded (EMAIL-VERIFY-001,
  GOV-DL-001, RR-2-AUD-META).
- **Regression:** replay `telvyn_trust_scratch_14` 37 / drift 16 / privilege OK; verify-clean 37/37 checksums; full guarded
  E2E run 3 on the final code 45 files (42 / 3 skipped), 591 tests (588 passed / 3 skipped), no lease loss;
  API unit 66 / 894; web 39 / 257; typecheck, lint, `prisma validate`, both builds, gitleaks clean.
- **Open:** TXSIG-DELIVERY-001 (production transport), FUND-RECON-001, FUND-REV-001, FUND-REFUND-001,
  UI-FUND-001, UI-GOV-001, RR-2-AUD-META, EMAIL-VERIFY-001, GOV-DL-001, FUND-ID-001, plus RR-3, RR-4, RR-5,
  GOV-RATE-001, SEC-RLS-001, SEC-DEP-001, OPS-READ-001/-002, OPS-POOL-001, LIFECYCLE-POLICY-001,
  CLOSE-OBL-001, QA-LEASE-001, CI-NODE20, ENV-CHK-001, M-R02 and the ADR-0025 production prerequisites.
- **Closed:** VC-REBUILD-001, FUND-DL-001 (funding cross-approval deadlock), RR-2-AUD (orphan / duplicate
  ALLOWED rows).
- **Next (owner-gated):** the sequence in ROADMAP "Remaining funding scope". (13-3D followed.)
  **Commercial Beta NOT READY.**

**Phase 13-3C — prepaid manual funding (2026-12-02, ADR-0026 Accepted) — EARLIER PHASE: MERGED (PR #46, `main`
`1e7f1f5`), NOT deployed, NOT commercially active.** Owner-authorized (13-3C authorization, AUTO-001; approved
policy: `prepaid.funding.manual`, verified bank transfer, PREPAID only, maker-checker for every amount,
independent transaction-bound authorization, no self-approval, refund-not-forfeit, debit platform
`cash_clearing` / credit tenant `customer_funds`). No separate 13-3C master prompt was found in the repository;
the slice follows the constitution, the approved policy and `FINANCIAL_FOUNDATION_ACCEPTANCE.md` §7. Worktree
`D:\Claude Dev\portal.telvyn-13-3c`, branch `feat/phase-13-3c-prepaid-funding` from `main` `8ec3621`.
Migration `20261201120000_prepaid_manual_funding` (36th): RR-2 closed for money movement and authority changes
(database recomputes the operation digest; `_core` wrappers for the seven existing writers); RR-TXSIG-001
closed for money movement (out-of-band confirmation of DB-rendered details: `StepUpConfirmation`,
`AuthnMessageOutbox`, SG005, `EMAIL_CHANGED` revocation); `PrepaidFundingRequest` + four SECURITY DEFINER
workflow functions; `cash_clearing:<CUR>` platform accounts; catalogue row `prepaid.funding.manual`
(`DEDICATED`, LC008); FA006 definer-only ALLOWED funding audit. API: `POST /v1/auth/step-up/confirmations`,
step-up `confirmationId`/`confirmationCode`, `/v1/billing/funding-requests` (create, list, get, approve,
reject, cancel); contract + web types regenerated. Independent security review: no critical / high; F1–F4 fixed
(confirmation rendering gated on funder eligibility, atomic attempt reservation, code redacted on delivery,
separator-insensitive bank references). Evidence (EXECUTED): replay from empty on
`telvyn_trust_scratch_12` (final migration; 11 before the review fixes) — 36 migrations + seed, 15/15 drift blocks (`PREPAID_FUNDING_DRIFT_OK`), privilege
checks OK (`PRIV_CHECK_FUNDING_OK`); TS/SQL digest parity; typecheck, lint, API unit 65 files / 884 tests, web
39 / 257, web production build. **Local E2E NOT RUN:** `verify-clean` holds two rolled-back attempts of this
migration (the precondition first assumed an empty catalogue; nothing was applied) and Gate B correctly
refuses it (VC-REBUILD-001, owner-approved rebuild needed; guard not changed, history not edited); the E2E
suite (incl. `prepaid-funding.e2e` [1]–[19]) runs in CI's ephemeral lane. Deferred: UI-FUND-001.
**Open:** TXSIG-DELIVERY-001 (authn-domain sender — funding impossible until it exists), RR-2-AUD,
FUND-RECON-001, FUND-REV-001, FUND-REFUND-001, UI-FUND-001, VC-REBUILD-001, plus RR-3, RR-4, RR-5,
GOV-RATE-001, UI-GOV-001, SEC-RLS-001, SEC-DEP-001, OPS-READ-001/-002, OPS-POOL-001, LIFECYCLE-POLICY-001,
CLOSE-OBL-001, QA-LEASE-001, CI-NODE20, ENV-CHK-001, M-R02 and the ADR-0025 production prerequisites.
Closed: PLATFORM-POST-001, POL-REFUND-001 (owner decision), X-R06 for this operation. **Commercial Beta NOT
READY.**

**TB-RR-1 — authentication and financial process isolation (2026-12-01, ADR-0025 Accepted) — PREVIOUS PHASE:
IMPLEMENTED + VERIFIED + MERGED (PR #44, `main` `2c243b4`), NOT deployed.** Owner-authorized (TB-RR-1 authorization, AUTO-001). Worktree
`D:\Claude Dev\portal.telvyn-tb-rr-1`, branch `feat/tb-rr-1-process-isolation` from `main` `7962fcd`. Three
processes from one codebase / one image: general API (`src/main.ts`, `telvyn_app`), authentication service
(`src/authn/main.ts`, `telvyn_authn`, TOTP key, attestation signing key) and financial service
(`src/finance/main.ts`, `telvyn_finance`, public keys only). Per-process zod config with `<NAME>_FILE` secrets,
refusal of foreign and non-runtime secrets, bounded pools (api 10/5, authn 4/5, finance 6/5). Internal calls:
Ed25519 caller assertions (aud, op, body SHA-256, single-use jti, ≤ 30 s), 16 KiB cap, timeouts authn 5 s /
finance 15 s, generic 500 relayed, 503 + `Retry-After` otherwise. Step-up: `operation` details →
`StepUpGrant.operationDigest` + authn-signed attestation verified by finance (recomputed digest). Migrations
`20261201090000_process_isolation`, `20261201090100_governance_actor_serialization` (approval-vs-revocation race
serialized in the database; proven with `pg_blocking_pids` in RACE-1..4) and
`20261201090200_general_runtime_totp_isolation` (critical finding during implementation: `telvyn_app` could read
`User.mfaSecretEnc`, and legacy ciphertext is decryptable with the API's `APP_ENCRYPTION_KEY` — closed by column
grants + named selects), and `20261201090300_governance_lock_order_and_totp_write_isolation` (independent
security review: actor's platform-tenant key first — no approve-each-other deadlock, RACE-5; per-column `User`
UPDATE without the MFA columns — closes an AZ010 equality oracle). Other review fixes: byte-exact operation
digest (no NFC normalization), `TELVYN_ENV_FILE` re-check after load, root-owned image code; MFA re-binding
refuted (auto-revocation); residuals documented in ADR-0025 I11. Public contract change: `POST /v1/auth/step-up` requires `operation` and returns
`attestation`; the seven financial write bodies require `stepUpAttestation`. Container topology
(`docker-compose.isolation.yml`, `apps/api/Dockerfile`): non-root, read-only root FS, `cap_drop: ALL`,
no-new-privileges, no Docker socket, per-service DB networks, health checks; rotation, host-admin trust
boundary and the OPS-POOL-001 budget formula in DEVOPS.md. Evidence (EXECUTED): replay from empty 35/35;
verify-clean 31 → 35; checksums 35/35; 14/14 drift blocks; privilege checks OK; API unit 62 / 831; web 39 / 257;
typecheck, lint, `prisma validate`, builds clean; image built (non-root, root-owned code, boot refusal); full
guarded E2E on the final code, single uninterrupted run: 43 files (40 passed / 3 skipped), 550 tests (547
passed / 3 skipped); process-isolation 11/11 (three spawned processes); governance 45/45. CI — EXECUTED — PR #44 (commit `e276eee`): required job 142650652779 + advisory dependency audit 142650653240 green (Gate A+B ran against 35 migrations; per-test CI counts not read); merged to `main` as `2c243b4`; post-merge required job 142678677918 + audit 142678677234 green. Acceptance: `FINANCIAL_FOUNDATION_ACCEPTANCE.md` §4C. **TB-RR-1 verdict: SATISFIED for the documented
threat model (single compromised runtime process); not a protection against host administrators, two
compromised identities, or a compromised trusted service acting within its own authority.** Facts: nothing
deployed; no real-user financial permission; production posting catalogue empty; **Commercial Beta NOT READY**.
**QA-LEASE-001 OPEN (narrowed):** connection-recycle root cause demonstrated and fixed; full runs 3 and 4
uninterrupted, but runs 1 and 2 aborted fail-closed with "heartbeat stalled" (cause not demonstrated; diagnostics added; intermittent
governance HTTP-surface 30 s timeout observed in one of them). Open: RR-2 (finance + governance service
compromise), RR-3, RR-4, RR-5, RR-TXSIG-001, GOV-RATE-001, UI-GOV-001, PLATFORM-POST-001, X-R06, SEC-RLS-001,
SEC-DEP-001, OPS-READ-001/-002, OPS-POOL-001 (production sizing + per-role `CONNECTION LIMIT`),
LIFECYCLE-POLICY-001, CLOSE-OBL-001, POL-REFUND-001, CI-NODE20, ENV-CHK-001, M-R02. Production prerequisites:
compiled image, mTLS / network policy, `pg_hba` per identity, KMS-backed secrets, cross-replica jti cache and
TOTP failure limiter (both per-process today), re-encryption of every legacy TOTP secret.
**NEXT:** superseded — 13-3C authorized 2026-12-01 and implemented (block above).
**SEC-DEP-001 (mandatory before commercial Beta):** CI dependency audit reports 44 advisories (4 critical,
18 high); unresolved exploitable critical/high production vulnerabilities block commercial deployment.
**CI maintenance (separate, not S1):** CI #58 shows a GitHub Actions Node.js 20 deprecation warning
(dependency-audit job) — upgrade the affected actions in a dedicated task. RLS (ADR-0005)
remains deferred and a production prerequisite.

---

**Phase 12M COMPLETE — real Kamailio engine adapter delivered and LIVE-PROVEN.** The
`KamailioJsonRpcConnector` was validated end-to-end against the disposable Kamailio 6.1.5
test engine (dedicated VPS `167.114.98.53`) with no mocks: vault decrypt →
`NodeHttpsEngineTransport` (mTLS + rebinding recheck) → nginx mTLS gateway (`wg0:8443`)
over WireGuard → Kamailio JSONRPC `core.version` → **HEALTHY** (~750ms). Default remains
`NullEngineConnector` (no egress) until `ENGINE_CONNECTOR=kamailio`. Management plane is
PRIVATE; SIP/RTP stay closed. Opt-in live test + ops script committed; RUNBOOK documents
the full procedure. **API 255/255 (+1 opt-in live PASS, skipped by default), web 13/13**,
typecheck ✓, lint ✓, build ✓.

**Phase 12N IN PROGRESS — engine↔resource assignment model** (the prerequisite for a
real `applyConfiguration`). Sub-phases: **12N-1 (DONE)** additive schema —
`EngineResourceAssignment` (engine + sip-trunk/DID/routing-profile + tenant FKs; DB CHECK
exactly-one-resource-matching-kind; per-kind unique; `enabled`+soft-delete) + ADR-0012;
**12N-2 (DONE)** assignment service + platform API (`/v1/telecom/engines/:id/assignments`,
PlatformGuard) + RBAC + audit + server-derived tenantId + reactivate-on-reassign; **12N-3
(DONE)** wire assignments into `buildConfigurationIntent` (non-empty intent / real fingerprint;
live `desired` preview on `GET :id/status`); **12N-4a (DONE)** applied-version persistence +
reconciliation state machine (APPLIED / PENDING_RECONCILIATION-on-timeout / FAILED; snapshot
route, no migration, no engine mutation); **12N-4b (DONE — mechanism; live mutation gated)**
the real `applyConfiguration` = Kamailio **htable diff-and-apply** (dump→diff→sets/delete→
re-dump verify) per **ADR-0013 Accepted**, off by default (`NullEngineConnector`), unit-tested
via a fake transport + an opt-in live mutating test. After 12N-4b: **API 291/291, web 13/13**,
typecheck ✓, lint ✓. **LIVE-VALIDATED 2026-11-17** (operator-authorized) against the
disposable Kamailio 6.1.5 VPS: apply → verify → idempotent (0-op) → rollback-to-empty, htable
left clean. **Phase 12N COMPLETE.** Production stays on `NullEngineConnector` (`ENGINE_CONNECTOR`
unset).

**Phase 12O MERGED to `main` @`c295fe9` (PR #2, 60 commits, CI green) — NOC frontend enablement; plus
S-1 auth-frontend follow-up @`67dca00` (PR #3). All buildable-now 12O software is DONE (full slice log
below); node health goes green once ops deploy a real inbound mTLS terminator.** **12O-1 (DONE — planning/inspection only)**
confirmed the frontend has no auth/session/API-client/data layer (only `SHELL_CONFIG` seams) and
that the single hard prerequisite for permission-aware UI was a server endpoint exposing the
session's `tenantType` + permission set (none existed: `/v1/auth/me` is identity-only,
`/v1/permissions` is the catalog). **12O-2a (DONE)** delivers that prerequisite: read-only
`GET /v1/me/context` → `{ userId, tenantId, tenantType, roles[], permissions[] }` from the
server-derived tenant context (ADR-0004, **ADR-0014 Accepted**). No `@RequirePermissions` (called
at bootstrap before permissions are known); JwtAuthGuard + TenantGuard still require a live active
membership; permissions are expanded/concrete/sorted (owner's `*` resolved, never raw). Additive
only — no schema/migration/DI-default/API-auth change. **API 296/296 (+2 skipped), web 13/13,
typecheck ✓.** **12O-2b (DONE)** — the web app's first data layer, **client + session foundation
only** (NO UI, NO CSP change, NOT yet mounted into the shell). Contract-first per ADR-0002: added
`openapi-typescript` (web devDep) + a `gen:contracts` script generating
`apps/web/src/lib/contracts/schema.ts` from the canonical `telvyn.v1.yaml` (committed, never
hand-edited). New modules under `apps/web/src/lib/`: `api/client.ts` (centralized typed `fetch` —
bearer attach, `credentials:include` for the later refresh cookie, timeout + caller cancellation on
one AbortSignal, non-2xx → typed `ApiError` carrying RFC 7807 `problem+json`, **no auto-retry**);
`api/token-store.ts` (**in-memory** access token only — never localStorage, XSS defense);
`api/problem.ts`; `session/session-context.tsx` (`SessionProvider`/`useSession` loading
`GET /v1/me/context`, exposing `status`/`isPlatform`/`hasPermission`-family/`reload`, loader
injectable for tests; permission helpers are **UX-only**, server guards stay authoritative).
**ADR-0015 Accepted. web 13 → 33 tests, typecheck ✓, lint ✓.** `next build` deferred to the mount
slice (modules not imported by any route yet; a dev server also holds `.next`). Production stays on
`NullEngineConnector`. **12O-2c (DONE)** — auth frontend: the session layer is **mounted** and the
app now **requires authentication**. New `<AuthBoundary>` gates the shell on session status
(authenticated → app; unauthenticated → sign-in; forbidden → no-workspace; error → retry; loading);
`ThemeProvider`/`TooltipProvider` hoisted from `AppShell` into a new `<AppProviders>`. `LoginScreen`
(email+password → `/v1/auth/login`, MFA code → `/v1/auth/mfa/verify`) stores the access token in
memory and reloads the session; `SessionProvider` gained **refresh-on-bootstrap** (`/v1/auth/refresh`
via the httpOnly cookie restores the session on reload — token never stored) and `signOut`
(`/v1/auth/logout`, wired into the account menu). CSP `connect-src` += API origin (from
`NEXT_PUBLIC_API_URL`). First form primitives: `Input`/`Label`/`Field` (v0.1 tokens). `distDir`
env-overridable (`NEXT_DIST_DIR`) for building beside a live dev server. **No backend/API/schema/DI
change** — server authn/z stays the authority (gate is UX only). **ADR-0016 Accepted. web 33 → 53
tests, typecheck ✓, lint ✓, `next build` ✓**, live browser check passed (gate render + graceful
API-down state, no console errors). **12O-2d (DONE)** — password reset + email verification flows.
New **public** routes `/reset-password` + `/verify-email` (reached from emailed `?token=` links)
render themed but **bare** — no session provider, gate, or shell; the decision lives in
`<AppProviders>` via a tested `isPublicAuthPath(usePathname())` helper. `ResetPasswordScreen`
(request mode: non-enumerating 202; token mode: client-validate ≥12 + match → confirm, server revokes
all sessions) reached from a "Forgot password?" link; `VerifyEmailScreen` confirms on mount
(StrictMode-guarded) → success/failure. 4 new `auth-actions`; shared `AuthCard`/`messageFor` adopted
by sign-in too. Email-verification *resend* action exists but its in-app trigger is deferred (needs
`emailVerified`, absent from `/v1/me/context`). Contract already covered these endpoints (no change).
`.next-build/` added to eslint ignores. **No backend/API/schema/DI change.** **web 53 → 69 tests,
typecheck ✓, lint ✓, `next build` ✓**; routes render-verified bare in the browser. ADR-0016 addendum.
Production stays on `NullEngineConnector`. **12O-2e (DONE)** — permission-aware nav + route gating.
`NavItem` gains a `permission` key (real catalog keys, owner-approved map): Numbers/Porting →
`did.read`, Billing/CDRs → `wallet.read` (CDRs provisional, no `cdr.read` yet), Admin → `member.read`,
Operations landing unguarded. `useVisibleNavItems()` hook filters the sidebar, mobile sheet, and
command palette from one source; a central `<RouteGuard>` wraps the shell `<main>` and gates every
module route by `requiredPermissionForPath` (page when allowed, else "Access restricted"). **UX gating
only** — API re-checks every request. **ADR-0017 Accepted. web 69 → 77 tests, typecheck ✓, lint ✓,
`next build` ✓** (nav/guard behavior is unit-tested + build-verified; end-to-end per-role needs the API
up + a signed-in member). **12O-2f (DONE)** — first NOC screen: read-only **Engines overview** +
telecom read contract. Contract-first: authored `GET /v1/telecom/engines` + `Engine`/`EngineHealth`/
`EngineCapabilities` into `telvyn.v1.yaml` from the real `EnginesService.view` (begins closing the
OpenAPI /v1/auth-only debt), regenerated types. New `useResource(fetcher)` hook (native fetch, load +
`reload()`, abort, RFC 7807 error — no react-query), `listEngines()` action, `<EnginesView>` table
(status/health badges, honest loading/empty/error; health `UNKNOWN` for stubs, never fabricated).
Platform-aware nav: `NavItem.platform` flag; `useVisibleNavItems` + `RouteGuard` require the platform
tenant for such items on top of the permission. New "Infrastructure" nav + `/infrastructure` route
(`platform:true` + `telecom.read`) — matches API PlatformGuard. **UX-gated; API re-checks.** **ADR-0018
Accepted. web 77 → 91 tests, typecheck ✓, lint ✓, `next build` ✓** (unit + build; end-to-end needs API
up + platform sign-in). **No backend/API/schema/DI change.** Production stays on `NullEngineConnector`
(health reads UNKNOWN). **12O-2g (DONE)** — NOC engine detail + live status. Contract-first: authored
`GET /v1/telecom/engines/{id}` (→ `Engine`) + `/{id}/status` (→ `EngineStatus` + `EngineConnection`/
`EngineVersionPosture`/`EngineDesiredPreview`) from the real `EnginesController.status` composition,
regenerated types. `getEngine`/`getEngineStatus`; `/infrastructure/[id]` → `<EngineDetailView>` (two
`useResource` calls → Health / Connectivity / Configuration-version / Desired-config cards); engines
table name links to detail. Honest UNKNOWN health / UNCONFIGURED connection with Null connector.
**Read-only** (health-check/sync POSTs not wired). **ADR-0018 addendum. web 91 → 95 tests, typecheck ✓,
lint ✓, `next build` ✓** (both /infrastructure routes). **No backend/API/schema/DI change.** Production
stays on `NullEngineConnector`. **12O-2h (DONE)** — NOC nodes + regions + section sub-nav. Contract-
first: authored `GET /v1/telecom/regions` (→ `Region`) + `/v1/telecom/nodes` (→ `Node` + `NodeHealth`)
from the real service views, regenerated types. `listRegions`/`listNodes`; `<RegionsView>` +
`<NodesView>` read-only tables (honest UNKNOWN health). New `app/infrastructure/layout.tsx` + `<InfraTabs>`
(Engines/Nodes/Regions sub-nav); nodes/regions = static sibling routes, engines at `/infrastructure`
(detail `[id]`). Platform-gated. **ADR-0018 addendum. web 95 → 107 tests, typecheck ✓, lint ✓,
`next build` ✓** (all four /infrastructure routes). **No backend/API/schema/DI change.** Production
stays on `NullEngineConnector`. Next (await owner go): mutating NOC actions (health-check POST
:id/health-check, sync POST :id/sync — first NOC mutations, need confirm/step-up); then MFA
enroll/manage + email-unverified banner + `cdr.read`; carrier/sip-trunk/did/routing/lcr read endpoints
still absent from the contract (author per-screen); backend read gaps (HealthEvent/config-version
history) stay separately approval-gated.

**12O-2i (DONE)** — NOC's first mutating actions. Contract-first: authored the three POST endpoints
(`/v1/telecom/engines/{id}/health-check`→`EngineHealthReport`; `/{id}/sync` + `/{id}/sync/rollback`→
`SyncOutcome`) into `telvyn.v1.yaml`, regenerated types. New `<EngineActions>` on the engine detail
page: permission-gated buttons (Check-health=`telecom.health.read`; Sync/Rollback=`telecom.manage`),
**confirm dialog** before sync/rollback, **no auto-retry**, **honest results** (successful `SyncOutcome`
as `outcome — syncState`; expected `501` under Null connector shown neutrally; 409/5xx/400 as warnings);
each action refreshes engine + status. Server re-checks every call (gate is UX only). **ADR-0019
Accepted. web 107 → 115 tests, typecheck ✓, lint ✓, `next build` ✓.** **No backend/API/schema/DI change.**
Production stays on `NullEngineConnector` (sync/rollback → NOT_IMPLEMENTED). **12O-2j (DONE)** —
email-unverified banner. `<EmailVerificationBanner>` in the shell (below topbar) reads identity from
the already-contracted `GET /v1/auth/me` (new `getMe` action; `emailVerified` isn't on `/me/context`)
and resends via the existing `requestEmailVerification`; shows email + "Resend email" → "sent" when
unverified, renders nothing while loading/on-error/once-verified, session-dismissible. No contract
change. **web 115 → 120 tests, typecheck ✓, lint ✓, `next build` ✓. No backend/API/schema/DI change.**
**12O-2k (DONE)** — MFA enroll/manage. New `/account` (Account & security) page, reached from the user
menu, with no module permission (self-service for any authenticated member; the API still authorizes).
`<MfaSettings>` reads the authoritative `mfaEnabled` from `GET /v1/auth/me` and drives the
already-contracted TOTP lifecycle: enroll (new `enrollMfa` → otpauth URI, base32 key shown for manual
entry) → prove a 6-digit code to enable (new `enableMfa`) → one-time recovery codes → step-up disable
(new `disableMfa`) in a confirm dialog needing the current password AND a TOTP/recovery code. No QR
dependency; response types aliased from the generated `operations` (no contract change). **web 120 →
129 tests, typecheck ✓, lint ✓, `next build` ✓. No backend/API/schema/DI change.**
**12O-2l (DONE)** — type-to-confirm guard on engine sync/rollback (ADR-0019 addendum). The Sync and
Roll back confirm dialogs now require typing the exact engine name (case-sensitive, trimmed) before the
CTA enables — a mis-click guard for when a real connector is wired (both still return the honest
`501 NOT_IMPLEMENTED` under the Null connector today). `EngineActions` gained an `engineName` prop from
the detail view; Check-health stays direct; the typed value resets on open/close. UX only — the API
re-checks permission + platform. **web 129 → 131 tests, typecheck ✓, lint ✓, `next build` ✓. No
contract/backend/API/schema/DI change.**
**12O-2m (DONE)** — `cdr.read` permission (RBAC catalog). Added a dedicated `cdr.read` (resource `cdr`,
action `read`, billing group) so CDRs stop borrowing `wallet.read`. Granted to the billing-visible roles
— owner (via `*`), operator, auditor — so CDR visibility is unchanged (admin still has neither
`wallet.read` nor `cdr.read`). The seed is catalog-driven + idempotent: the key and role links land on
the next `prisma db seed` (no migration — permissions are seeded rows). Frontend: the CDRs nav/route
gate re-points from `wallet.read` to `cdr.read`. No contract change (`MeContext.permissions` is a
free-form `string[]`; no CDR route exists yet — Phase 14). **API unit 186 → 187 (catalog +1), web 131,
typecheck ✓, lint ✓, `next build` ✓.** API e2e NOT run here (test DB :5433 down; change is additive,
data-only, unit-covered — no controller/guard/route touched); owner re-seeds to apply.
**12O-2n (DONE)** — QR-code render for MFA enrollment. The setup step now shows a scannable QR of the
`otpauth://` URI above the manual setup key (relabelled the "can't scan?" fallback). New dependency
`qrcode.react@4.2.0` (pinned exact; zero transitive deps; React 19 peer; SVG output). QR drawn
dark-on-white with a quiet zone regardless of theme so it always scans, with an accessible `<title>`.
Frontend-only; no contract/backend change. **web 131 (enroll test asserts the QR gets the full otpauth
URI; manual key remains the fallback), typecheck ✓, lint ✓, `next build` ✓ (`/account` 5.2 → 11.3 kB).**
**12O-2o (DONE)** — carriers read screen (contract-first). First tenant-connectivity screen: read-only
`/carriers` list of the session's visible carriers (own + system), gated on `carrier.read` (not
platform). Contract-first (ADR-0002): authored `GET /v1/telecom/carriers` (cursor pagination +
`status`/`regionId`/`scope`/`q`) and `Carrier`/`CarrierCredentialRef`/`CarrierHealth`/`CarrierPage` into
`telvyn.v1.yaml` from the real backend view, regenerated `schema.ts`. Honest UNKNOWN health; secrets
never appear (credential reference only). `carriers-actions.ts` (`listCarriers`), `<CarriersView>`
(first page + Load more; loading/empty/error states), `/carriers` page, and a **Carriers** nav item
(phase 10). Only the list endpoint was contracted (per-screen as consumed); `…/{id}` + mutations stay
for later. **web 131 → 135, typecheck ✓, lint ✓, `next build` ✓. No backend/API change** (carrier API
already existed + documented).
**12O-2p (DONE)** — SIP trunks read screen (contract-first). Read-only `/sip-trunks` list of the
tenant's own trunks, gated on `sip_trunk.read` (tenant-scoped). Contract-first (ADR-0002): authored
`GET /v1/telecom/sip-trunks` (cursor pagination + `status`/`direction`/`transport`/`carrierId`/`q`) and
`SipTrunk`/`SipTrunkPage`/`SipTrunkCredentialRef`/`SipTrunkHealth`/`CarrierSummary` into `telvyn.v1.yaml`
from the real backend view, regenerated `schema.ts`. Control-plane only — honest UNKNOWN health;
secrets never appear (credential reference + carrier summary only). `sip-trunks-actions.ts`
(`listSipTrunks`), `<SipTrunksView>` (first page + Load more; loading/empty/error), `/sip-trunks` page,
and a **SIP trunks** nav item (phase 11). Only the list endpoint was contracted (per-screen as
consumed); `…/{id}` + mutations stay for later. **web 135 → 139, typecheck ✓, lint ✓, `next build` ✓.
No backend/API change** (SIP-trunk API already existed + documented).
**12O-2q (DONE)** — DIDs (Numbers) read screen (contract-first). The `/numbers` placeholder is replaced
by the real DID inventory — read-only list of the tenant's own numbers + lifecycle status, gated on
`did.read` (the Numbers nav item already existed; no nav change). Contract-first (ADR-0002): authored
`GET /v1/telecom/dids` (cursor pagination + `status`/`carrierId`/`sipTrunkId`/`routingProfileId`/
`regionId`/`country`/`q`) and `Did`/`DidPage`/`DidHealth` into `telvyn.v1.yaml` from the real backend
view, regenerated `schema.ts`. Control-plane only — honest UNKNOWN health; the DID API returns reference
ids only, so carrier/trunk render as short refs. `dids-actions.ts` (`listDids`), `<NumbersView>` (first
page + Load more; loading/empty/error), `/numbers` page swapped from `ModuleGate`. Only the list
endpoint was contracted (per-screen as consumed); `…/{id}` + mutations stay for later. **web 139 → 143,
typecheck ✓, lint ✓, `next build` ✓. No backend/API change** (DID API already existed + documented).
**12O-2r (DONE)** — routing profiles read screen (contract-first). Read-only `/routing` list of the
tenant's own routing profiles, gated on `routing.read` (tenant-scoped). Contract-first (ADR-0002):
authored `GET /v1/telecom/routing-profiles` (cursor pagination + `status`/`direction`/`strategy`/`q`) and
`RoutingProfile`/`RoutingPolicy`/`RoutingRule`/`RoutingProfilePage` into `telvyn.v1.yaml` from the real
backend view (list returns full policy + ordered rules), regenerated `schema.ts`. Declarative config
only — nothing executed. `routing-actions.ts` (`listRoutingProfiles`), `<RoutingView>` (per-profile
summary: direction/status/strategy/failover/rule-count/version; first page + Load more; loading/empty/
error), `/routing` page, and a **Routing** nav item (phase 12). Full rules → detail drawer (deferred).
Only the list endpoint was contracted (per-screen as consumed); `…/{id}` + mutations stay for later.
**web 143 → 147, typecheck ✓, lint ✓, `next build` ✓. No backend change** (routing API already existed;
API.md gained the `strategy` filter it had omitted).
**12O-2s (DONE)** — LCR policies read screen (contract-first). Read-only `/lcr` list of the tenant's own
least-cost-routing policies, gated on `routing.read` (LCR is part of the routing domain). Contract-first
(ADR-0002): authored `GET /v1/telecom/lcr-policies` (cursor pagination + `enabled`/`strategy`/`q`) and
`LcrPolicy`/`LcrRoute`/`LcrPolicyPage` into `telvyn.v1.yaml` from the real backend view (list returns
route candidates in deterministic selection order; `costMicros` JSON-safe integer), regenerated
`schema.ts`. Declarative selection only — nothing executed/rated/billed. `lcr-actions.ts`
(`listLcrPolicies`), `<LcrView>` (per-policy summary: strategy/enabled/candidate-count/version; first
page + Load more; loading/empty/error), `/lcr` page, and an **LCR** nav item (phase 12). Ordered
candidates → detail drawer (deferred). Only the list endpoint was contracted (per-screen as consumed);
`…/{id}` + mutations stay for later. **web 147 → 151, typecheck ✓, lint ✓, `next build` ✓. No
backend/API change** (LCR API already existed + documented). **This completes the telecom read-screen
set: carriers, SIP trunks, numbers (DIDs), routing, LCR.**
**12O-2t (DONE)** — carrier detail drawer (contract-first). First read-screen detail view: a "View"
action per carriers row opens a drawer with the full carrier fetched fresh by id. Contract-first
(ADR-0002): authored `GET /v1/telecom/carriers/{id}` (reusing the existing `Carrier` schema; 404 for
foreign/removed, IDOR-safe), regenerated `schema.ts`. `getCarrier(id)` action; `<CarrierDetailDrawer>`
(keyed by id → refetch per open; loading/error/404) shows scope/type/country/status/health/priority/
codecs/caps/credential-ref/timestamps. Read-only; `carrier.read` re-checked server-side. **web 151 →
152, typecheck ✓, lint ✓, `next build` ✓. No backend/API change** (endpoint already existed +
documented). Sets the detail-view pattern for trunks/DIDs/routing/LCR.

**12O-2u (DONE)** — SIP trunk detail drawer (contract-first). Applies the 2t pattern to SIP trunks: a
"View" action per `/sip-trunks` row opens a drawer with the full trunk fetched fresh by id. Contract-first
(ADR-0002): authored `GET /v1/telecom/sip-trunks/{id}` (reusing the existing `SipTrunk` schema; 404 for
foreign/removed, IDOR-safe), regenerated `schema.ts` (additive). `getSipTrunk(id)` action;
`<SipTrunkDetailDrawer>` (keyed by id → refetch per open; loading/error/404) shows carrier summary/
direction/endpoint/port/transport+TLS/auth-mode/allowed-IPs/codecs/SRTP/DTMF/caps/status/health (honest
UNKNOWN)/credential-ref/timestamps. Read-only; `sip_trunk.read` re-checked server-side; secrets never
rendered. **web 152 → 153 (full suite ✓), `next build` ✓. No backend/API change** (endpoint already
existed + documented in `API.md`).

**12O-2v (DONE)** — DID (number) detail drawer (contract-first). Applies the 2t/2u pattern to the Numbers
inventory: a "View" action per `/numbers` row opens a drawer with the full DID fetched fresh by id.
Contract-first (ADR-0002): authored `GET /v1/telecom/dids/{id}` (reusing the existing `Did` schema; 404
for foreign/pool/removed, IDOR-safe), regenerated `schema.ts` (additive). `getDid(id)` action;
`<NumberDetailDrawer>` (keyed by id → refetch per open; loading/error/404) shows country/status/health
(honest UNKNOWN)/carrier/trunk/routing-profile/region as full reference ids (the DID API returns ids only,
never embedded objects)/assigned/timestamps. Read-only; `did.read` re-checked server-side. **web 153 →
154 (full suite ✓), `next build` ✓ (clean retry after the known transient `next/font` fetch failure). No
backend/API change** (endpoint already existed + documented in `API.md`).

**12O-2w (DONE)** — routing profile detail drawer (contract-first). Applies the pattern to Routing and
surfaces what the 2r list summarized: a "View" action per `/routing` row opens a drawer with the full
profile — complete selection/failover **policy** + **ordered rule set** (priority ASC) — fetched fresh by
id. Contract-first (ADR-0002): authored `GET /v1/telecom/routing-profiles/{id}` (reusing the existing
`RoutingProfile` schema; 404 foreign/removed, IDOR-safe), regenerated `schema.ts` (additive), added
`RoutingRule`/`RoutingPolicy` aliases to `contracts/index.ts`. `getRoutingProfile(id)` action;
`<RoutingDetailDrawer>` (keyed by id → refetch per open; loading/error/404) shows direction/status/
description/strategy/failover+conditions/attempt+timeout caps/version/timestamps and each rule (priority/
destination type+value/enabled/optional weight+timeout+failover) in priority order. Declarative config
only — nothing executed. Read-only; `routing.read` re-checked server-side. **web 154 → 155 (full suite ✓),
`next build` ✓ (fixed a missing `RoutingRule` export via the index alias, then clean). No backend/API
change** (endpoint already existed + documented in `API.md`).

**12O-2x (DONE)** — LCR policy detail drawer (contract-first). Completes the read-screen detail-drawer set
(carriers, SIP trunks, DIDs, routing, LCR). A "View" action per `/lcr` row opens a drawer with the full
policy + its route candidates in the server's deterministic selection order (NOT re-sorted —
strategy-dependent), fetched fresh by id. Contract-first (ADR-0002): authored `GET
/v1/telecom/lcr-policies/{id}` (reusing the existing `LcrPolicy` schema; 404 foreign/removed, IDOR-safe),
regenerated `schema.ts` (additive), added the `LcrRoute` alias to `contracts/index.ts`. `getLcrPolicy(id)`
action; `<LcrDetailDrawer>` (keyed by id → refetch per open; loading/error/404) shows strategy/state/
description/version/timestamps and each candidate (priority/prefix+country/cost-from-micros+currency/
enabled/optional weight+effective-window). Declarative selection only — nothing executed, rated or billed.
Read-only; `routing.read` re-checked server-side. **web 155 → 156 (full suite ✓), `next build` ✓. No
backend/API change** (endpoint already existed + documented in `API.md`).
**12O-2y (DONE)** — list filters: shared primitive + carriers screen (contract-first). First filter
sub-phase. New reusable `useDebouncedValue` hook + `<ListFilters>` primitive (debounce-ready search +
accessible native `<select>`s + Clear, `role="search"`), wired into the Carriers screen: search (`q`,
300 ms debounce), status, scope → the list endpoint's already-contracted params. **No contract/schema
change** (pure UI→existing-param wiring). Filter changes reset pagination + refetch (memoized params;
Load-more carries filters); a filter returning nothing shows an honest "No carriers match your filters."
state (distinct from "none configured") with Clear. `regionId` omitted (no region picker yet). Read-only;
server authoritative + auto-scoped. **web 156 → 165 (full suite ✓, 33 files): +3 hook / +3 primitive / +3
carriers. `next build` ✓.** Sets the filter pattern for the other read screens.
**12O-2z (DONE)** — list filters: SIP trunks screen. Applies the 2y pattern (`<ListFilters>` +
`useDebouncedValue`) to the SIP trunks read screen: search (`q`, 300 ms debounce), status, direction,
transport → the list endpoint's already-contracted params. **No contract/schema change** (pure
UI→existing-param wiring; verified `sip-trunks.service.ts` genuinely applies all four `where` filters, so
none is a dishonest no-op). Filter changes reset pagination + refetch; a filter returning nothing shows an
honest "No SIP trunks match your filters." state with Clear. `carrierId` omitted (no carrier picker yet).
Read-only; server authoritative + tenant-auto-scoped. **web 165 → 169 (full suite ✓, 33 files): +4
(status / direction / debounced search / no-matches + Clear). `next build` ✓ (/sip-trunks 5.79 kB).** No
new reusable code — reuses the 2y primitive.
**12O-2aa (DONE)** — list filters: numbers (DIDs) screen. Applies the 2y pattern (`<ListFilters>` +
`useDebouncedValue`) to the Numbers read screen: search (`q`, 300 ms debounce — substring on canonical
E.164) + status (7-value DID lifecycle enum) → the list endpoint's already-contracted params. **No
contract/schema change** (pure UI→existing-param wiring; verified `dids.service.ts` genuinely applies both
`where.status` + `where.e164 contains`, so neither is a dishonest no-op). Filter changes reset pagination +
refetch; a filter returning nothing shows an honest "No numbers match your filters." state with Clear. The
id-based filters + `country` are omitted (no pickers; `country` has no canonical option source and a
400-prone 2-char DTO — `q` covers it). Read-only; server authoritative + tenant-auto-scoped. **web 169 →
172 (full suite ✓, 33 files): +3 (status / debounced search / no-matches + Clear). `next build` ✓
(/numbers 5.36 kB).** No new reusable code — reuses the 2y primitive.
**12O-2ab (DONE)** — list filters: routing profiles screen. Applies the 2y pattern (`<ListFilters>` +
`useDebouncedValue`) to the Routing read screen: search (`q`, 300 ms debounce — case-insensitive name) +
status + direction (inbound/outbound) + strategy (priority/weighted/round-robin/simultaneous) → the list
endpoint's already-contracted params. **No contract/schema change** (pure UI→existing-param wiring;
verified `routing.service.ts` genuinely applies all four `where.status`/`direction`/`selectionStrategy` +
`name contains`, so none is a dishonest no-op). Filter changes reset pagination + refetch; a filter
returning nothing shows an honest "No routing profiles match your filters." state with Clear. Declarative
config only — nothing executed. Read-only; server authoritative + tenant-auto-scoped. **web 172 → 176
(full suite ✓, 33 files): +4 (status / strategy / debounced search / no-matches + Clear). `next build` ✓
(/routing 5.74 kB).** No new reusable code — reuses the 2y primitive.
**12O-2ac (DONE)** — list filters: LCR policies screen (+ backend `enabled`-filter bug fix). **Completes
the read-screen filter set** (carriers / SIP trunks / numbers / routing / LCR). Applies the 2y pattern
(`<ListFilters>` + `useDebouncedValue`) to the LCR read screen: search (`q`, 300 ms debounce — name) +
strategy (lowest-cost/highest-priority/weighted/quality-first) + tri-state state (enabled/disabled) → the
list endpoint's already-contracted params. **No contract change.** **Backend bug fix** (the one deviation
from frontend-only): list-query `enabled` was `z.coerce.boolean()` (`Boolean("false")===true`), silently
inverting `enabled=false`; replaced with an explicit string→boolean parse in `lcr.dto.ts` + new
`lcr.dto.test.ts` (5 tests) proving both directions. Verified `lcr.service.ts` applies
`where.enabled`/`selectionStrategy` + `name contains`. UI maps state→real boolean. Filter changes reset
pagination + refetch; honest "No LCR policies match your filters." empty state. Declarative selection only;
`costMicros` stays integer. Read-only; server authoritative + tenant-auto-scoped. **web 176 → 180 (full
suite ✓, 33 files): +4. API unit 187 → 192 (20 files): +5 (DTO coercion). `next build` ✓ (/lcr 5.48 kB);
API tsc/eslint ✓.** No `API.md` change (contract already declared `enabled: boolean`; impl now honours it).
**12O-2ad (DONE)** — Admin / Members read screen (contract-first). Replaces the `/admin` ModuleGate
placeholder with a real read-only members list — the last NOC/admin read surface. The endpoint already
existed (`GET /v1/members`, `member.read`, `authz.controller.ts` → `tenancy.listMembers()`); this phase
**authored it into the contract** (new `Member` schema + path, regenerated `schema.ts` additively, `Member`
alias) and built the screen. The endpoint returns a plain **array** (small team — no pagination/query
params), so `<MembersView>` loads via `useResource` (no Load-more). Columns: name / email / membership
status (ACTIVE·SUSPENDED) / account status (ACTIVE·INVITED·DISABLED) / role-name badges; honest
loading/empty/error; no secrets. Route already gated: nav `member.read` + `RouteGuard` (not platform-only).
Read-only — member management (invite / role changes) is a later phase. **web 180 → 183 (full suite ✓, 34
files): +3. `next build` ✓ (/admin now a real 3.73 kB route). No backend change** (endpoint +
tenant-scoping already existed + e2e-covered). `API.md` updated.
**12O-2ae (DONE)** — carrier create / edit / delete (FIRST WRITE SLICE, contract-first). The carrier
POST/PATCH/DELETE endpoints already existed (`carrier.create`/`update`/`delete`, scope server-derived,
audited with a credential reference only); this phase **authored them into the contract** (`CreateCarrier`
/ `UpdateCarrier` / `InlineCredentialInput` + POST/PATCH/DELETE paths), regenerated `schema.ts` (additive),
added aliases + `createCarrier`/`updateCarrier`/`deleteCarrier`. New `<CarrierForm>` modal (create+edit:
name/type/status/country/priority/maxCps/maxConcurrent/codecs with client validation); detail drawer got
Edit/Delete (gated `carrier.update`/`delete`); carriers-view got a New-carrier button (gated
`carrier.create`) + soft-delete confirm; mutations reload the list. **Deferred (optional, still on the
API):** `regionId` (no picker) + credential attachment (secret handling). UX-only gating; server
re-validates + re-checks every call. **web 183 → 186 (full suite ✓, 34 files): +3. `next build` ✓
(/carriers 5.69 kB); eslint ✓. No backend change** (endpoints + audit + tenant-scoping pre-existed,
e2e-covered). `API.md` updated. Sets the write pattern for the other resources.
**12O-2af (DONE)** — SIP trunk create / edit / delete (SECOND WRITE SLICE, contract-first). Rolls the 2ae
pattern to SIP trunks. The trunk POST/PATCH/DELETE endpoints already existed (`sip_trunk.create`/`update`/
`delete`; ownership server-derived, `carrierId` scope-validated, endpoint values SSRF-validated, audited
with a credential reference only); this phase **authored them into the contract** (`CreateSipTrunk` /
`UpdateSipTrunk` / `InlineSipCredentialInput` + POST/PATCH/DELETE paths), regenerated `schema.ts` (additive),
added aliases + `createSipTrunk`/`updateSipTrunk`/`deleteSipTrunk`. New `<SipTrunkForm>` modal (create+edit:
name, **required carrier picker** via `listCarriers` first page — seeded with the current carrier in edit,
direction, host, SIP URI, port, transport, TLS/SRTP, auth mode, allowed-IPs textarea, maxCps/maxConcurrent,
DTMF, codecs; client range validation). Detail drawer got Edit/Delete (gated `sip_trunk.update`/`delete`);
sip-trunks-view got a New-trunk button (gated `sip_trunk.create`) + soft-delete confirm; mutations reload
the list. **Deferred (optional, still on the API):** credential attachment (secret handling); `authMode`
still settable. UX-only gating; server re-validates + re-checks every call + stays tenant/scope-authoritative.
**web 186 → 189 (full suite ✓, 34 files): +3. `next build` ✓ (/sip-trunks 7.08 kB); eslint ✓. No backend
change** (endpoints + audit + tenant-scoping + SSRF validation pre-existed, e2e-covered). `API.md` updated.
**12O-2ag (DONE)** — DID (Numbers) create / edit / delete (THIRD WRITE SLICE, contract-first). Rolls the
pattern to Numbers. DID POST/PATCH/DELETE already existed (all gated by the single `did.manage`; ownership
server-derived, `number` normalized to E.164 + `country` derived server-side, relationship refs scope/existence
validated with a carrier↔trunk consistency rule, dup number → 409, audited with reference ids only). Authored
into contract: `CreateDid` / `UpdateDid` schemas + POST/PATCH/DELETE paths; regenerated `schema.ts` (additive);
`CreateDid` / `UpdateDid` aliases + `createDid`/`updateDid`/`deleteDid`. New `<NumberForm>` modal (create: raw
number + status + carrier/trunk/routing **pickers** — each first-page + seeded-by-id since the DID API returns
ids only; edit: number read-only/immutable, status + three refs, clearing a picker sends null to detach).
Detail drawer got Edit/Delete (gated `did.manage`); numbers-view got a New-number button (gated `did.manage`) +
soft-delete confirm; mutations reload. **Deferred (optional, still on API):** `regionId` picker. **Constitution
gap surfaced (pre-existing, not introduced here):** the 12G service does NOT enforce status-*transition* rules —
`status` is a free field, so the UI is a plain select, not a guarded state machine (flagged for a future backend
slice). UX-only gating; server re-checks + re-normalizes + re-validates relationships every call. **web 189 →
192 (full suite ✓, 34 files): +3. `next build` ✓ (/numbers 5.61 kB); eslint ✓. No backend change** (endpoints +
audit + tenant-scoping + E.164 normalization + relationship validation pre-existed, e2e-covered). `API.md`
updated.
**12O-2ah (DONE)** — routing profile create / edit / delete, PROFILE + POLICY ONLY (FOURTH WRITE SLICE,
contract-first; owner chose the bounded scope). Manages the profile envelope (name/direction/description/status)
+ selection/failover policy; the ordered RULES EDITOR is a dedicated later slice (12O-2ai). POST/PATCH/DELETE
pre-existed (12H/12I, single `routing.manage` perm; declarative config only — nothing executed; dup name → 409;
atomic optimistic concurrency via `expectedVersion`; destinations SSRF/E.164/owned-trunk validated). Authored
into contract: `CreateRoutingProfile`/`UpdateRoutingProfile` + `RoutingRuleInput`/`RoutingScheduleInput` (full
`rules[]` described even though this UI omits it); regenerated schema.ts (additive); aliases +
`createRoutingProfile`/`updateRoutingProfile`/`deleteRoutingProfile`. New `<RoutingForm>` (profile fields +
Policy fieldset; client range validation + "failover ⇒ ≥1 condition"). **CRITICAL safety: rules never sent —
create omits → empty set; edit omits → backend PRESERVES existing rules (only replaces when `rules` present), so
a policy edit can't wipe rules.** Edit sends `expectedVersion` → concurrent change = 409. Detail drawer got
Edit/Delete (gated `routing.manage`); routing-view got New-profile button (gated `routing.manage`) +
soft-delete confirm (notes rules go with it); mutations reload. UX-only gating; server re-checks + re-validates
every call. **web 192 → 195 (full suite ✓, 34 files): +3. `next build` ✓ (/routing 6.25 kB; one `next/font`
fetch-flake retry); eslint ✓. No backend change** (endpoints + audit + tenant-scoping + optimistic concurrency +
destination validation pre-existed, e2e-covered). `API.md` updated.
**12O-2ai (DONE)** — routing RULES EDITOR (FRONTEND ONLY — no contract/backend change; completes the routing
write surface 2ah deferred). New `<RoutingRulesEditor>` opened by an "Edit rules" drawer footer action (gated
`routing.manage`); loads the full rule set, PATCHes the COMPLETE `rules` array via existing
`updateRoutingProfile` + `expectedVersion` (409 on concurrent change). **Replace-semantics safety: advanced
per-rule options NOT exposed here (carrier tag, typed failover, schedule) are PRESERVED verbatim on existing
rules ("+ advanced preserved" chip) so editing can't drop them.** Editable: destination type+value (per-type
hint), priority/order, enabled, weight, timeout, retries; add/remove; client range validation; server validates
destinations per type (authoritative). Empty set removes all rules. Contract already had RoutingRuleInput/
RoutingScheduleInput (from 2ah) → pure UI. **web 195 → 198 (full suite ✓, 34 files): +3. `next build` ✓
(/routing 8.03 kB); eslint ✓. No backend/contract change.** `API.md` updated. **Routing write surface COMPLETE
(profile + policy + rules).**
**12O-2aj (DONE)** — LCR policy create / edit / delete, POLICY ONLY (FIFTH WRITE SLICE, contract-first;
owner-chosen bounded scope mirroring routing 2ah). Manages the policy envelope (name/description/selectionStrategy/
enabled); the ROUTES EDITOR — carrying integer `costMicros` money-handling (owner chose RAW-MICROS entry) — is a
later slice (12O-2ak). POST/PATCH/DELETE pre-existed (12J, single `routing.manage` perm — LCR reuses routing's
perms; declarative route SELECTION only, nothing executed/rated/billed; costMicros integer/BigInt; dup name →
409; atomic optimistic concurrency via `expectedVersion`; carrier-accessible + trunk-owned validated). Authored
into contract: `CreateLcrPolicy`/`UpdateLcrPolicy` + `LcrRouteInput` (full routes[] described w/ costMicros
integer even though this UI omits it); regenerated schema.ts (additive); aliases +
`createLcrPolicy`/`updateLcrPolicy`/`deleteLcrPolicy`. New `<LcrForm>` (name/description/strategy/enabled).
**CRITICAL safety: routes never sent — create omits → empty set; edit omits → backend PRESERVES existing routes
(and their money values), only replaces when `routes` present.** Edit sends `expectedVersion` → concurrent
change = 409. Detail drawer got Edit/Delete (gated `routing.manage`); lcr-view got New-policy button (gated
`routing.manage`) + soft-delete confirm (notes routes go with it); mutations reload. UX-only gating; server
re-checks + re-validates every call. **web 198 → 202 (full suite ✓, 34 files): +4. `next build` ✓ (/lcr 5.09 kB);
eslint ✓. No backend change** (endpoints + audit + tenant-scoping + optimistic concurrency + costMicros integer
handling + carrier/trunk validation pre-existed, e2e-covered). `API.md` updated.
**12O-2ak (DONE)** — LCR ROUTES EDITOR (FRONTEND ONLY — no contract/backend change; completes the LCR write
surface 2aj deferred). New `<LcrRoutesEditor>` opened by an "Edit routes" drawer footer action (gated
`routing.manage`); loads the full route set, PATCHes the COMPLETE `routes` array via existing `updateLcrPolicy`
+ `expectedVersion` (409 on concurrent change). **MONEY (owner-chosen): `costMicros` entered as RAW non-negative
INTEGER micros — NO float (string→int whole-number parse).** **Replace-semantics safety: non-exposed per-route
fields (sipTrunkId, effectiveFrom/To) PRESERVED verbatim on existing routes ("+ advanced preserved" chip) so
editing can't drop them.** Editable: carrier (required — picker from listCarriers first page, seeded-by-id since
LCR API returns ids only), prefix (required `^\+?[0-9]{1,15}$`), cost (required int micros), currency (required
select USD/EUR/GBP/INR/AUD/CAD/JPY), priority, weight, country (ISO-2), enabled; add/remove; server validates
carrier-accessible + trunk-owned (authoritative). Empty set removes all routes. Contract already had
LcrRouteInput (from 2aj) → pure UI. **web 202 → 205 (full suite ✓, 34 files): +3. `next build` ✓ (/lcr 7.45 kB);
eslint ✓. No backend/contract change.** `API.md` updated. **LCR write surface COMPLETE (policy + routes).**
**12O-2al (DONE)** — member management write = ROLE ASSIGNMENT (contract-first; frontend only). **Honest scope:
the ONLY member mutation the backend exposes is `PUT /v1/members/:id/roles` (`member.manage`) — NO invite /
suspend / remove endpoint, so the UI offers only role assignment.** Endpoint pre-existed (12B authz surface,
`authz.controller.ts`; scoped membership → 404 foreign, validates roleIds valid-for-tenant → 409, atomic
replace, returns full member list). Authored into contract: `PUT /v1/members/{id}/roles` w/ `SetMemberRoles`
`{roleIds uuid[] max20}` → `Member[]`, + `GET /v1/roles` (`role.read`) → `Role[]` {id,key,name,description,
isSystem,permissions[]}. Regenerated schema.ts (additive); aliases `TenantRole` (new contract `Role`; the
existing `Role` alias is MeContext's own role shape) + `SetMemberRoles`. New `listRoles`/`setMemberRoles` actions
(put). New `<MemberRolesDialog>` (loads assignable roles, pre-checks current, Save sends COMPLETE set = replace
semantics; empty-set warning; server authoritative). `<MembersView>` got a `member.manage`-gated "Manage roles"
action per row + reloads from authoritative refetch on save. **web 205 → 207 (full suite ✓, 34 files): +2.
`next build` ✓ (/admin 2.7 kB); eslint ✓. No backend change** (endpoints + audit + tenant-scoping + role
validation pre-existed, e2e-covered). `API.md` updated. **NOC/ADMIN WRITE SURFACE COMPLETE** (carriers · SIP
trunks · numbers · routing profile+policy+rules · LCR policy+routes · member roles).
**12O-2am (DONE)** — carrier INLINE CREDENTIAL (FRONTEND ONLY — no contract/backend change; fills the credential
half 2ae deferred). `<CarrierForm>` got an optional Credential fieldset creating+attaching inline `credential`
{type(SIP_PASSWORD/CARRIER_API/ENGINE_API), label, hint?, secret}. **SECRET write-only (type=password,
autoComplete=off, never pre-filled) → straight to vault; carrier returns only non-secret ref.** All-or-nothing
when engaged (type+label+secret required); NOT engaged → body omits `credential` → edit leaves it unchanged.
Edit shows current cred as ref + "Replace credential" toggle; create "Attach a credential". **NOT offered:
attach-existing-by-credentialId (NO credentials-list endpoint → picker would be dishonest; field stays on API),
detach (API has no null), regionId (no picker).** Contract already had InlineCredentialInput + credential (2ae);
`createCarrier`/`updateCarrier` already carry it → pure UI, no new action. Cred field labels "Credential type"/
"Credential label" to avoid collision w/ carrier Type. +3 tests (create-with-inline-cred asserting exact
{type,label,secret} + Secret input type=password / secret-required-once-engaged blocks submit / edit-without-
touching-cred omits credential+credentialId) → web **210** (34 files); isolated `next build` REAL_EXIT=0 FIRST
try (/carriers 5.69→6.7 kB); eslint 0. 2 files (form+test) +~200, NO apps/api, NO contracts.
**12O-2an (DONE)** — SIP trunk INLINE CREDENTIAL (FRONTEND ONLY — no contract/backend change; fills the
credential half 2af deferred; same pattern as carrier 2am). `<SipTrunkForm>` got an optional Credential
fieldset — but the SIP inline cred has **NO `type` field** (forced SIP_PASSWORD server-side) so only label +
hint? + secret. **SECRET write-only (type=password, autoComplete=off, never pre-filled) → vault; trunk returns
only non-secret ref {label,type}.** All-or-nothing when engaged (label+secret required); NOT engaged → omits
`credential` → edit leaves unchanged. Edit shows current cred ref + "Replace credential"; create "Attach a
credential". NOT offered: attach-existing-by-credentialId (no list endpoint), detach (no null). Contract already
had InlineSipCredentialInput + credential (2af); createSipTrunk/updateSipTrunk carry it → pure UI. +3 tests
(create-with-inline-cred asserts {label,secret} + NO type key + Secret type=password / secret-required blocks /
edit-without-touching omits credential+credentialId) → web **213** (34 files); isolated `next build` REAL_EXIT=0
FIRST try (/sip-trunks 7.08→7.88 kB); eslint 0. 2 files (form+test), NO apps/api, NO contracts.
**12O-2ao (DONE)** — DID REGION picker (FRONTEND ONLY — no contract/backend change; fills the regionId 2ag
deferred). 4th relationship picker ("Region") on `<NumberForm>` via same useOptions pattern, loaded from
`listRegions` (plain array `GET /v1/telecom/regions`), labelled `name (code)`, edit seeded by DID's current
region id (shown by id until list loads). Create sends selected region; edit sends regionId id-or-null (clear =
detach, matches other refs). regionId authored into CreateDid/UpdateDid in 2ag → pure UI, no contract/action.
+2 tests (create-with-region asserts regionId in body / edit-clears-region sends regionId:null) → web **215**
(34 files); isolated `next build` REAL_EXIT=0 FIRST try (/numbers 5.61→6.21 kB); eslint 0. 2 files (form+test),
NO apps/api, NO contracts.
**12O-2ap (DONE)** — routing-rule FAILOVER + SCHEDULE editing (FRONTEND ONLY — no contract/backend change; makes
the 2ai preserved-but-read-only fields editable). `<RoutingRulesEditor>` per rule card: Failover sub-section
(type select "— none" + destination [disabled until type] + after-seconds 1-600) + Schedule sub-section behind
"Restrict to a schedule" checkbox (timezone text, 7 day checkboxes Sun-Sat, 2 `<input type=time>` From/To).
Times `HH:MM`↔minutes-of-day via integer math (hhmmToMinutes/minutesToHHMM, NO float); existing rules hydrated
from stored minutes. Validation: failover dest+type together (both/neither), after 1-600; schedule all-or-nothing
(tz req, ≥1 day, start<end). Replace-semantics save + expectedVersion unchanged; server validates dest-per-type +
IANA tz + rejects self-failover. **ONLY field still not editable: per-rule `carrierId` tag (no picker yet) —
carried through verbatim, "+ carrier preserved" chip.** RoutingRuleInput/RoutingScheduleInput authored 2ah → pure
UI. GOTCHA: failover labels "Failover type"/"Failover destination" (distinct from rule's own Destination fields).
+2 tests (add-failover+schedule asserts exact failover* + schedule{tz,daysOfWeek:[1],startMinute:540,endMinute:1020}
/ failover-type-without-dest blocks; existing round-trip test still green) → web **217** (34 files); isolated
`next build` REAL_EXIT=0 FIRST try (/routing 8.03→9.2 kB); eslint 0. 2 files (editor+test), NO apps/api, NO contracts.
**12O-2aq (DONE)** — LCR per-route SIP TRUNK + EFFECTIVE-DATE editing (FRONTEND ONLY — no contract/backend
change; makes the 2ak preserved fields editable). `<lcr-routes-editor.tsx>` per route: 2nd picker SIP trunk
(loaded once from `listSipTrunks`, seeded by route trunk ids, "— none" option — same pattern as carrier picker)
+ 2 `<input type=datetime-local>` effectiveFrom/To. **Times local-tz↔ISO instants: `localInputToIso` = new
Date(local).toISOString(), `isoToLocalInput` hydrates back (minute precision, NO float).** Validation: both
effective sides optional, both-set → from<to (server enforces too). **"+ advanced preserved" chip REMOVED —
every per-route field now editable, nothing carried-through-unseen.** Replace-semantics + expectedVersion +
costMicros raw-int unchanged. LcrRouteInput already had sipTrunkId/effectiveFrom/To (2aj) → pure UI. GOTCHA
avoided: test mocks `sip-trunks-actions.listSipTrunks` (editor now loads it). +1 test (edit-route-set-trunk+window
asserts sipTrunkId + local→ISO via tz-robust `new Date(local).toISOString()`; round-trip test still green) → web
**218** (34 files); isolated `next build` REAL_EXIT=0 FIRST try (/lcr 7.45→8.16 kB); eslint 0. 2 files
(editor+test), NO apps/api, NO contracts.
**12O-2ar (DONE)** — friendlier LCR DECIMAL COST entry (FRONTEND ONLY — no contract/backend; LAST deferred
slice). Cost field raw-integer-micros → decimal "Cost / min" (currency units, e.g. 0.012). **EXACT string math,
NO float: `decimalToMicros` = Number(whole)*1_000_000 + Number(fracPaddedTo6) [regex `^(\d+)(?:\.(\d{1,6}))?$`,
>6 dp or non-decimal → INVALID_COST error]; `microsToDecimal` inverse via string slicing (padStart 7, split last
6, trim trailing zeros) → existing micros shown back as decimal, round-trips exactly e.g. 1500⇄"0.0015".** Live
hint "= N micros" keeps the stored integer visible. Stored/validated value unchanged (integer costMicros,
bounded ≤1e12). EditRoute `costMicros:string` → `cost:string`. Pure UI. +2 tests (>6-dp rejected+not-saved /
hydrate-as-decimal+round-trip-exact; 2 prior cost tests updated to decimals asserting exact micros 0.012→12000,
0.05→50000) → web **220** (34 files); isolated `next build` REAL_EXIT=0 (one next/font retry) (/lcr 8.16→8.37
kB); eslint 0. 2 files (editor+test), NO apps/api, NO contracts.
**🎉 ALL Phase 12O deferred FRONTEND enhancement slices COMPLETE — NOC/admin write surface + all polish done.**
**12O-2as (DONE)** — engine HEALTH-EVENT HISTORY (read; **FIRST BACKEND slice this run**, owner-approved as the
backend read-gap feature). `GET /v1/telecom/engines/:id/health-events` (platform + `telecom.health.read`,
cursor-paginated newest-first). **NO schema change** — HealthEvent model existed; added `EngineHealthService.history`
(shared cursorArgs/toPage over uuidv7 id) + controller endpoint (engines.get→404 then health.history) + contract
`HealthEvent`/`HealthEventPage`. **Safe view: {id, fromStatus(null-first), toStatus, reason, correlationId,
createdAt} — never entityType/entityId/tenantId.** Frontend: `listEngineHealthEvents` action + self-contained
`<EngineHealthHistory>` "Health history" timeline on engine detail (/infrastructure/[id]), own load/error/Load-more,
from→to+reason+time. +3 API unit (192→195, engine-health.service.test — scoped query + safe-view-no-leak + nextCursor
+ cursor-passthrough) + 4 web (220→224, engine-health-history.test). API tsc✓ eslint✓ unit 195✓ (21 files); web
build✓ (/infrastructure/[id] 3.23→4.36 kB) eslint✓ suite 224✓. e2e (platform gating/404/ordering) CI-only. 11 files
(2 api + 1 api-test + contract/schema + 4 web + ...). Docs updated.
**12O-2at (DONE)** — engine CONFIG-VERSION HISTORY (read; SECOND BACKEND read-gap slice, mirrors 2as). `GET
/v1/telecom/engines/:id/config-versions` (platform + `telecom.health.read`, consistent w/ status version posture,
cursor-paginated newest-first). **NO schema change** — TelecomConfigVersion existed (written by
`EngineSyncService.record` on sync/rollback; entityType="engine"; newConfig=VersionSnapshot{kind,fingerprint,
short,summary}, previousConfig={fingerprint}). Added READ: `EngineSyncService.history` (shared cursorArgs/toPage
uuidv7 id) + controller endpoint (engines.get→404 then syncSvc.history). Contract: `ConfigVersion`/`ConfigVersionPage`.
**SAFE PROJECTION: {id, changeType(CREATE/UPDATE/DELETE/STATUS_CHANGE), kind(desired/applied/reconcile_pending|null),
version(=snapshot.short), previousVersion(=shortFingerprint(prev.fingerprint)|null), summary(counts|null), actorId,
correlationId, createdAt} — only fingerprint+counts, NEVER raw config body or entityType/entityId/tenantId.**
Frontend: `listEngineConfigVersions` + `<EngineConfigHistory>` timeline on engine detail below health history
(change/kind badges, prev→version short fps, summary counts). +3 API unit (195→198, engine-sync.history.test) + 4
web (224→228, engine-config-history.test). API tsc✓ eslint✓ unit 198✓ (22 files); web build✓ (/infrastructure/[id]
4.36→4.71 kB) eslint✓ suite 228✓ (34 files). e2e CI-only. 12 files + 3 new, NO prisma change. (46th commit; feature
tip now <2at>; integration branch @5fcd64e now 27 behind.) **Engine detail now carries BOTH read-gap histories
(health + config-version).**
**12O-2au (DONE)** — node HEALTH PROBE (health-framework foundation; owner chose operator-probe over heartbeat).
**Discovery first: "node/carrier health history" CANNOT be built honestly — NOTHING writes NODE/CARRIER HealthEvent
rows (engine health service is the only writer; node health = unpopulated 1:1 snapshot, not a log). Surfaced it;
owner chose to build the framework, operator-probe model (nodes have NO auth surface → heartbeat-ingest would need
new node-identity/auth = ADR-worthy, deferred).** `POST /v1/telecom/nodes/:id/health-check` (platform +
`telecom.health.read`), mirrors engine probe. New `NodeHealthService.probe` — **honest posture, NEVER fabricated
HEALTHY (no node liveness connector): DISABLED(admin)/UNCONFIGURED(no hostRef)/UNVERIFIED→UNKNOWN** — updates NodeHealth
snapshot (latencyMs null, lastHeartbeatAt untouched — probe≠heartbeat), records NODE HealthEvent on transition (so NODE
events now get produced → future NODE history read non-empty). **NO schema change** (reuses NodeHealth + HealthEvent
which already supports NODE). Wired NodeHealthService into telecom.module; endpoint audits telecom.node.health_checked.
Contract: path + `NodeHealthReport` {nodeId,status,reachability(UNCONFIGURED/DISABLED/UNVERIFIED),detail,correlationId,
checkedAt}. Frontend: `checkNodeHealth` + `telecom.health.read`-gated per-row "Check" button on `<NodesView>` (probes+
reloads; NodesView now wraps useSession → test needs SessionProvider). +5 API unit (198→203, node-health.service.test:
posture mapping + first-transition + no-event-unchanged + 404; stub prisma w/ $transaction) + 2 web (228→230,
nodes-view.test). API tsc✓ eslint✓ unit 203✓ (23 files); web build✓ (/infrastructure/nodes 5.36 kB) eslint✓ suite 230✓
(36 files). e2e CI-only. 7 files + 2 new (service + its test), NO prisma. (47th commit; feature tip now <2au>;
integration branch @5fcd64e now 28 behind.) **Node health now REAL (operator-probed honest UNKNOWN).**
Next (await owner go): NODE health-history read + UI (now has data); carrier health still has NO writer (would need a
carrier probe first); a real node reachability connector or heartbeat/dead-man's-switch (ADR); or LAND THE STACK (owner
provides GitHub remote → push `integration/phase-12o-complete` FF'd to feature tip → CI → PR). **NOTE: stack now spans
frontend + THREE backend endpoints (2as health-events read, 2at config-versions read, 2au node health-check write);
refresh the PR draft accordingly.**

**12O-2av (DONE)** — node HEALTH-EVENT HISTORY (read; consumes the NODE events the 2au probe now produces → the
follow-up promised in 2au). `GET /v1/telecom/nodes/:id/health-events` (platform + `telecom.health.read`; nodes.get→404
then history). New `NodeHealthService.history(nodeId, {limit, cursor})` — scoped `where {entityType: NODE, entityId}`,
shared `cursorArgs`/`toPage`, same safe view `{id, fromStatus, toStatus, reason, correlationId, createdAt}` (NEVER
echoes entityType/entityId/tenantId) as the engine history. **Identical shape+semantics to 12O-2as**, newest-first,
cursor-paginated (`HealthEventPage`). **NO schema change, NO new contract schema** — reuses the `HealthEvent` model +
`HealthEventPage`; contract adds the path only. Frontend: `listNodeHealthEvents` + `<NodeHealthHistoryDialog>` (nodes
have NO detail page → shown as a dialog from the Nodes list), per-row `telecom.health.read`-gated **"History"** button on
`<NodesView>`. +3 API unit (203→206, node-health.service.test: scoped-query + safe-view-no-leak + nextCursor/cursor
pass-through) + 4 web (dialog: renders/empty/load-more/error) + 2 web (nodes-view: History opens dialog, hidden w/o perm)
(230→236). API tsc✓ eslint✓ telecom 173✓; web build✓ eslint✓ suite 236✓ (37 files). e2e CI-only. 8 files + 2 new (dialog
+ its test), NO prisma. (48th commit; feature tip now <2av>; integration branch @5fcd64e now 29 behind.) **Node health
history now REAL — the probe writes NODE events, this reads them back.**
Next (await owner go): carrier health history still has NO writer (would need a carrier probe first, mirroring 2au→2av);
a real node reachability connector or heartbeat/dead-man's-switch (ADR); or LAND THE STACK (owner provides GitHub remote
→ push `integration/phase-12o-complete` FF'd to feature tip → CI → PR). **NOTE: stack now spans frontend + FOUR backend
endpoints (2as health-events read, 2at config-versions read, 2au node health-check write, 2av node health-events read);
refresh the PR draft accordingly.**

**12O-2aw (DONE)** — carrier HEALTH PROBE (write; event-only — the carrier analogue of 2au, unblocking carrier history 2ax).
**DISCOVERY corrected my own framing: NOT a clean mirror of 2au.** Carriers have NO health snapshot table (unlike `NodeHealth`),
and the carrier read's `health` was a HARDCODED literal `{UNKNOWN, "no health check configured"}` (carriers.service.ts). So I
STOPPED and surfaced the fork (schema change for a `CarrierHealth` table vs event-only); **owner chose EVENT-ONLY (no schema
change)**. `POST /v1/telecom/carriers/:id/health-check` (`telecom.health.read`; tenant-scoped via `@CurrentTenant`, NOT platform —
carriers are dual-nature). New `CarrierHealthService.probe(ctx, id, correlationId)` — scope-resolves the carrier (own + system →
404 foreign/unknown), **honest posture NEVER fabricated HEALTHY: DISABLED(admin) / UNCONFIGURED(no CarrierSipEndpoint) /
UNVERIFIED→UNKNOWN** — records a CARRIER HealthEvent on transition (carrier's tenantId; null for system). Carrier `health` now
**DERIVED** from the latest CARRIER event, replacing the literal: list computes per-page in **two bounded queries (groupBy newest
id → one fetch; NO N+1)**, get in one findFirst; `deriveHealth` → `{status, "last operator health probe"}` or `{UNKNOWN, "not yet
probed"}`. `@HttpCode(200)` (contract says 200; NOTE: node 2au health-check has no @HttpCode → 201 at runtime vs its contract's
200 — pre-existing node drift, left for a later node-align slice). **NO schema change** (reuses HealthEvent CARRIER entity).
Wired CarrierHealthService into telecom.module; audits `telecom.carrier.health_checked`. Contract: path + `CarrierHealthReport`
{carrierId,status,reachability,detail,correlationId,checkedAt}; `CarrierHealth` description refreshed. Frontend: `checkCarrierHealth`
+ per-row `telecom.health.read`-gated **"Check"** button on `<CarriersView>` (probes + reloads so the existing Health column
reflects it). +10 API unit (173→183: carrier-health.service posture/transition/unchanged/404/tenantId + carriers.service health
derivation get/list/no-N+1/empty) + 2 web (236→238 carriers-view: Check probes+reloads, hidden w/o telecom.health.read) + e2e
added to telecom-carrier.e2e (probe posture, derived health, DISABLED, 404 — **CI-only, NOT run here**, tsc-compiled). API tsc✓
eslint✓ telecom unit 183✓; web build✓ eslint✓ suite 238✓ (37 files). 10 files + 3 new (service + 2 tests), NO prisma.
(49th commit; feature tip now <2aw>; integration branch @5fcd64e now 30 behind.) **Carrier health now REAL (operator-probed honest
posture, derived from events).**
Next (await owner go): carrier health-history read + UI (2ax — now has data, mirrors 2av; carriers have no detail page → dialog
from the Carriers list) / a real node OR carrier reachability connector or heartbeat (ADR) / LAND THE STACK (owner provides GitHub
remote → push `integration/phase-12o-complete` FF'd to feature tip → CI → PR). **NOTE: stack now spans frontend + FIVE backend
endpoints (2as/2at/2au/2av + 2aw carrier health-check write); refresh the PR draft accordingly.**

**12O-2ax (DONE)** — carrier HEALTH-EVENT HISTORY (read; consumes the CARRIER events 2aw produces — completes the carrier
health pair, mirror of node 2av). `GET /v1/telecom/carriers/:id/health-events` (`telecom.health.read`; controller
scope-gate `await carriers.get(ctx, id)` → 404 foreign/unknown, then `health.history(id, query)`). New
`CarrierHealthService.history(carrierId, {limit, cursor})` — scoped `where {entityType: CARRIER, entityId}`, shared
`cursorArgs`/`toPage`, same safe view `{id, fromStatus, toStatus, reason, correlationId, createdAt}` (NEVER echoes
entityType/entityId/tenantId). **Identical shape+semantics to node 2av / engine 2as**, newest-first, cursor-paginated
(`HealthEventPage`). **NO schema change, NO new contract schema** — reuses the `HealthEvent` model + `HealthEventPage`
(aliases already existed from the node slices, so contracts/index.ts untouched); contract adds the path only. Frontend:
`listCarrierHealthEvents` + `<CarrierHealthHistoryDialog>` (carriers have NO detail page → dialog from the Carriers list),
per-row `telecom.health.read`-gated **"History"** button beside "Check" on `<CarriersView>`. +2 API unit (183→185:
history scoped-query + safe-view-no-leak + nextCursor/cursor pass-through) + 5 web (dialog renders/empty/load-more/error +
carriers-view History-opens-dialog; hidden test now asserts both Check & History hidden w/o perm) (238→243) + e2e added to
telecom-carrier.e2e (empty-before-probe, reads-back-transition safe-view, 404 — **CI-only, NOT run here**, tsc-compiled).
API tsc✓ eslint✓ telecom unit 185✓; web build✓ eslint✓ suite 243✓ (38 files). 9 files + 2 new (dialog + its test), NO
prisma. (50th commit; feature tip now <2ax>; integration branch @5fcd64e now 31 behind.) **Carrier health pair COMPLETE
(2aw probe writes CARRIER events, 2ax reads them back).**
Next (await owner go): a real node OR carrier reachability connector or heartbeat/dead-man's-switch (ADR — no node/carrier
auth surface today) / align node 2au health-check to 200 (@HttpCode) — pre-existing 201-vs-contract drift / LAND THE STACK
(owner provides GitHub remote → push `integration/phase-12o-complete` FF'd to feature tip → CI → PR). **NOTE: stack now
spans frontend + SIX backend endpoints (2as/2at/2au/2av/2aw + 2ax carrier health-events read); refresh the PR draft
accordingly — it predates 2ad-2ax.**

**12O-2ay (DONE)** — operator-action POST **HTTP 200 alignment** (contract-conformance fix). Owner asked to align the node
2au health-check (201 at runtime vs its contract's 200); DISCOVERY found the **same drift systemic** — the engine health-check
e2e even asserted `res.status===201` while the contract says 200, and `sync`/`rollback` share it on their success path (all
declare 200). Fixing node alone would create a NEW node-vs-engine inconsistency, so (surfaced, then) aligned the whole
operator-action family: added `@HttpCode(200)` to `POST /nodes/:id/health-check`, `/engines/:id/health-check`, `/engines/:id/sync`,
`/engines/:id/sync/rollback`. These are **actions, not resource creations** → 200 is correct (carrier 2aw/2ax already did this).
**Genuine resource-creation POSTs (engine/node/carrier/DID/trunk/routing/LCR) keep 201** — untouched. Failure mappings
(501/504/503/409/400) are thrown HttpExceptions → unaffected; sync/rollback success path is unreached with stubs so only the
latent success status changes (correct for when a real connector lands). **NO contract change** (contracts already declared 200),
NO schema, NO web change (clients handle any 2xx uniformly). e2e: corrected `telecom-engine-runtime` assertion 201→200 + added a
node health-check→200 assertion in `telecom-infra` (both CI-only, NOT run here; tsc-compiled). API tsc✓ eslint✓ telecom unit
185✓ (status is e2e-covered, not unit — count unchanged). 4 files (2 controllers + 2 e2e), NO new files, NO prisma. (51st commit;
feature tip now <2ay>; integration branch @5fcd64e now 32 behind.) **Operator-action POSTs now contract-conformant at 200.**
Next (await owner go): resolve/Accept ADR-0020 → implement liveness slices / LAND THE STACK (owner provides GitHub remote →
push `integration/phase-12o-complete` FF'd to feature tip → CI → PR; refresh stale phase-12o-PR.md — predates 2ad-2ay, spans
frontend + SIX backend endpoints + the 2ay conformance fix; ADR-0020 is a separate branch).

**12O-2az (DONE)** — node-agent credential SCHEMA (ADR-0020 slice 1 — FIRST schema change since 12N; ADR-0020 now ACCEPTED
b775dc1). Additive migration `node_agent_credential_ref` mirroring `engine_credential_ref` (12M-1): `TelecomCredentialType`
gains **NODE_AGENT** (mTLS client cert for the node heartbeat agent, vault-only); `TelecomNode` gains nullable `credentialId`
FK→TelecomCredential (ON DELETE SET NULL) + `TelecomNode_credentialId_idx` + `nodes` back-relation on TelecomCredential. **THREE
additive ops, ZERO destructive** (TelecomNode 0 rows). CAUGHT + fixed a leak: the carrier inline-credential DTO used
`z.nativeEnum(TelecomCredentialType)` → adding NODE_AGENT would have silently let it be attached to a carrier (unwanted
behaviour change); **FROZE** that DTO to an explicit allow-list `[SIP_PASSWORD, CARRIER_API, ENGINE_API]` — today's accepted set
preserved, NODE_AGENT excluded. **Schema-capable only, NO behaviour change** (no endpoint, node read-surface unchanged — doesn't
expose credentialId; heartbeat ingest + dead-man cron are slices 2-3). NO contract, NO web change. Migration **applied to the dev
DB + verified** (`migrate status` → "Database schema is up to date!"; ADD VALUE + ADD COLUMN + INDEX + FK all valid); reaches
other envs via `prisma migrate deploy`. +3 API unit (carriers.dto.test: NODE_AGENT rejected, carrier set accepted, bogus
rejected) → API unit 188 telecom / 220 full; tsc✓ eslint✓ prisma generate✓. 2 files modified (schema + carriers.dto) + 2 new
(migration + dto test). (52nd commit; feature tip now <2az>; integration branch @5fcd64e now 33 behind.) GOTCHA: `ALTER TYPE ADD
VALUE` + other DDL in one migration tx is fine in PG17/18 because the new value isn't USED in the same tx (mirrors 12M-1).
Next = ADR-0020 slice 2 (heartbeat ingest POST /nodes/:id/heartbeat, mTLS identity-bound rate-limited audited) then slice 3
(dead-man cron evaluator) / LAND THE STACK (owner remote → push → CI → PR; refresh stale phase-12o-PR.md — now also includes the
2az migration + ADR-0020-Accepted on its own branch).

**12O-2ba (DONE)** — node HEARTBEAT INGEST (ADR-0020 slice 2). Machine endpoint `POST /v1/telecom/nodes/:id/heartbeat` — NOT
behind JWT/tenant/permission (node agents have no JWT); its ONLY auth is the node's NODE_AGENT mTLS client cert via a single
`HeartbeatAuthenticator` seam (inbound analogue of ADR-0011 EngineConnector). **FAIL-CLOSED**: default `NullHeartbeatAuthenticator`
returns no identity (no inbound mTLS terminator exists — app is plain-HTTP behind a proxy; only OUTBOUND engine gateway is mTLS),
so EVERY beat is 401 today — never trusts a spoofable header/body; real terminator (app-terminated socket cert OR gateway-forwarded
verified fingerprint) is a drop-in. **Identity-bound**: verified cert fingerprint must equal the node's NODE_AGENT credential `hint`
(non-secret fingerprint, no per-beat vault decrypt) → a node reports only its own health; node lookup happens ONLY after auth (no
existence oracle). NODE_AGENT wrong-type/missing/mismatch → 403, unknown node → 404, 202 on accept. **Rate-limited** per node
(`node-heartbeat` bucket 120/60s, RateLimitService reused — added to TelecomModule providers), fail-closed on Redis outage → 503.
Accepted beat stamps `NodeHealth.lastHeartbeatAt` ONLY — **NO status transition** (slice 3 evaluator owns HEALTHY/UNKNOWN). **NOT
audited** (AuditService is actor/tenant/human-based → a machine beat has no honest actor + 30s cadence would firehose the OLTP
audit table per ADR-0010) → structured logger instead (accept=log, reject=warn, w/ nodeId+correlationId), same path as engine/node
health. Contract-first: `nodeAgentMTLS` mutualTLS security scheme + `NodeHeartbeat`/`HeartbeatAck` schemas + path; gen:contracts run
(web won't consume — machine endpoint, no frontend action). NO prisma change (uses 2az NODE_AGENT + TelecomNode.credentialId). NO
web source change (only generated schema.ts grew additively; web tsc✓). New files: heartbeat/{heartbeat-authenticator, node-heartbeat.service,
node-heartbeat.controller, node-heartbeat.service.test}. +7 API unit (ingest: fail-closed-no-oracle/404/403-no-cred/403-wrong-type/
403-mismatch/accept-stamps-only + NullAuthenticator-null) → telecom 195 / full 227; e2e added to telecom-infra (beat→401 fail-closed,
lastHeartbeatAt unchanged; CI-only NOT run). API tsc✓ eslint✓ web tsc✓. GOTCHA: two controllers share `v1/telecom/nodes` prefix
(NodesController guarded, NodeHeartbeatController unguarded) — fine, distinct routes. **PROVISIONING GAP (honest): nothing creates a
NODE_AGENT credential / sets node.credentialId yet** (no attach endpoint) → endpoint is end-to-end fail-closed today even if a
terminator existed. (53rd commit; feature tip now <2ba>; integration branch @5fcd64e now 34 behind.)
Next = ADR-0020 slice 3 (dead-man cron evaluator: compares lastHeartbeatAt to TTL 90s → HEALTHY/UNKNOWN HealthEvent transitions) +
a NODE_AGENT provisioning path (attach endpoint) / LAND THE STACK.

**12O-2bb (DONE)** — node HEALTH EVALUATOR / dead-man's-switch (ADR-0020 slice 3 — the slice that makes node health REAL).
`NodeHealthEvaluatorService`: pure static `decideTarget(status, lastHeartbeatAt, now, ttlMs)` — DISABLED→DISABLED / within-TTL→
HEALTHY / else→UNKNOWN (**caps at UNKNOWN**, no DEGRADED/UNHEALTHY-from-silence, boundary `<=` inclusive). `sweep()`: Redis SET-NX
lock (purpose-built inline, NOT the engine namespace; compare-and-delete release) → **FAIL-CLOSED** (Redis throw → skipped
`lock-unavailable`; held → skipped `locked`; never a racing double-write) → findMany non-deleted nodes w/ health → per CHANGED node a
`$transaction([nodeHealth.update(status), healthEvent.create(NODE, from→to, correlationId)])` (append-only, transition ONLY on genuine
change). TTL from env `NODE_HEARTBEAT_TTL_MS` default 90000 (floor 1000). Trigger `POST /v1/telecom/nodes/health/evaluate` on
NodesController (PLATFORM + telecom.manage, @HttpCode(200)); **audited ONLY when transitioned>0** (bounded — idle ~90s ticks would
firehose; per-node detail is in HealthEvent) via real ops ctx; returns `NodeHealthEvaluation {skipped,reason?,evaluated,transitioned,
correlationId}`. **NO scheduler dependency added** (owner-conservative default: triggered endpoint + external cron; in-process
@nestjs/schedule is a thin follow-up if wanted — evaluator logic is mechanism-agnostic). NO schema change (reuses NodeHealth +
HealthEvent), NO web source change (schema.ts additive, web tsc✓). Contract: path + `NodeHealthEvaluation` schema; gen:contracts.
New files: heartbeat/{node-health-evaluator.service, .service.test}. +9 API unit (decideTarget 6 + sweep: locked-skip / Redis-down-
skip / transition-only-changed+append-event+lock-release / HEALTHY→UNKNOWN-caps) → telecom 204 / full 236; e2e added to telecom-infra
(default-DISABLED node → evaluate → health UNKNOWN→DISABLED + HealthEvent; CI-only NOT-run). API tsc✓ eslint✓ web tsc✓. GOTCHA:
`sweep(correlationId: string = randomUUID())` — MUST annotate `: string` (randomUUID() return type is a uuid template-literal that
rejects plain strings); also `tsc | tail` masks tsc's exit code → check `$?` explicitly. **NODE LIVENESS PIPELINE COMPLETE: schema
(2az) → ingest (2ba) → evaluator (2bb).** But reads UNKNOWN end-to-end until BOTH a NODE_AGENT provisioning path (attach cert + set
node.credentialId) AND a real inbound mTLS terminator exist (a DISABLED node already transitions correctly, proving the evaluator).
(54th commit; feature tip now <2bb>; integration branch @5fcd64e now 35 behind.)
Next = NODE_AGENT provisioning/attach path (admin endpoint: create NODE_AGENT cred w/ cert + fingerprint-as-hint, set node.credentialId)
— the last piece before node health can go green with a real terminator / carrier health projection (later) / LAND THE STACK.

**12O-2bc (DONE)** — NODE_AGENT credential PROVISIONING (ADR-0020 — closes the provisioning gap). `POST /v1/telecom/nodes/:id/credential`
(PLATFORM + telecom.manage, @HttpCode(200)) attaches/rotates: body `{certificate PEM, label?}` = node's **PUBLIC** client cert (private
key NEVER sent); server `certFingerprint()` via `node:crypto` X509Certificate → normalized lowercase-no-colons SHA-256 (matches 2ba
authenticator format), vaults the PEM as NODE_AGENT (vault.create, scope platform→system/null cred), sets node.credentialId; **rotation**
soft-deletes the prior cred (one active identity). `DELETE /v1/telecom/nodes/:id/credential` (@HttpCode(204)) detaches idempotent +
soft-deletes. Invalid PEM → 400. **Node read now exposes a safe `credential` ref** {id,type,label,hint(=fingerprint),scope}|null —
NEVER secretEnc (NODE_INCLUDE select omits it); added to list/get/create/update views. NodesService now injects TelecomCredentialService.
Audited credential_attached/_detached (fingerprint non-secret, no secret). Contract: `AttachNodeCredential` + `NodeCredentialRef` +
`Node.credential` + 2 paths; gen:contracts. **NO schema change** (reuses 2az credentialId), **NO web source change** (schema.ts additive,
web tsc✓; NOC NodesView does not yet show the credential — optional FE follow-up). New files: nodes.service.test (baked throwaway cert
fixture, fingerprint computed in-test via X509Certificate not hardcoded). +6 API unit (attach: fingerprint+vault+link / invalid-PEM-400 /
rotate-soft-deletes-old / 404; detach: clears+soft-deletes / no-op) → node 29 / telecom 210 / full 242; e2e attach→200+credential/rotate/
400/detach→204 added to telecom-infra (CI-only NOT-run). API tsc✓ eslint✓ web tsc✓. GOTCHA: openssl IS on the box (/ucrt64/bin) — mint
test certs into the scratchpad (cd into a temp dir resets the shell); MSYS needs `//CN=` (double slash) in -subj. **NODE LIVENESS NOW
FULLY WIRED IN SOFTWARE: schema(2az)→ingest(2ba)→evaluator(2bb)→provisioning(2bc)** — only a real inbound mTLS terminator (ops/infra,
not code) stands between here and node health going green. (55th commit; feature tip now <2bc>; integration branch @5fcd64e now 36 behind.)
Next = carrier health projection (later ADR-0020, needs engine/media or CDR — not buildable now) / optional NOC FE: show node credential +
a "rotate cert" affordance / LAND THE STACK (owner remote; refresh stale phase-12o-PR.md — predates 2ad-2bc + ADR-0020 branch).

**12O-2bd (DONE)** — node-agent credential UI (NOC FRONTEND; consumes 2bc contract, NO backend/contract/schema change). NodesView:
new per-row **"Credential"** button gated `telecom.manage` (alongside health-read Check/History); Actions column now shows for
`telecom.health.read` OR `telecom.manage` (`showActions`), each button self-gated. New `<NodeCredentialDialog>`: shows current
identity (label + cert fingerprint `hint`, non-secret) or "none attached"; textarea to paste the node's PUBLIC cert (never private
key) → Attach/Rotate; Detach if one exists; empty-cert blocked client-side; server 400 (invalid PEM) surfaced, dialog stays open;
on success `reload()`. New actions `attachNodeCredential`/`detachNodeCredential` in telecom-actions. +8 web (dialog 6: no-cred/
empty-blocked/attach+reload+close/existing-rotate+detach-shown/detach/API-error; nodes-view 2: Credential shown w/ manage+opens,
hidden w/o manage) → web suite 251; eslint✓ isolated build✓ (/infrastructure/nodes 4.4 kB). Web-only: nodes-view + its test +
telecom-actions modified, node-credential-dialog + its test new. NO prisma, NO contract (schema.ts untouched), NO API doc change.
(56th commit; feature tip now <2bd>; integration branch @5fcd64e now 37 behind.)
Next = LAND THE STACK (owner git remote; refresh stale phase-12o-PR.md — now predates 2ad-2bd + ADR-0020 branch) / carrier health
projection (later, needs engine/media or CDR). **All buildable-now 12O software is DONE; node health goes green once ops deploy a
real inbound mTLS terminator.**

**STACK LANDED — Phase 12O MERGED to `main` @`c295fe9`** (PR #2, 60 commits, CI green on
`github.com/digisutrasolution/portal.telvyn`; local branches cleaned up to `main` only).

**S-1 (DONE) — auth-frontend UX fix (post-12O follow-up, MERGED to `main` @`67dca00`, PR #3).**
A logged-out visitor saw **"Can't reach the server"** instead of the sign-in screen. Root cause:
the session bootstrap exchanges the httpOnly refresh cookie for an access token before loading
`GET /v1/me/context`, but the backend returns **HTTP 400** (not 401) when there is no valid refresh
cookie, and `SessionProvider` mapped only 401 → `unauthenticated`, everything else → `error`.
Fix (frontend-only, `apps/web/src/lib/session/session-context.tsx`): new exported
`UnauthenticatedError` sentinel; `defaultSessionLoader` wraps `refresh()` so a refresh `ApiError` of
**400 or 401** throws it while **5xx / network / aborted propagate unchanged**; the provider catch
maps `UnauthenticatedError` (or `ApiError` 401) → `unauthenticated`, 403 → `forbidden`, everything
else stays `error`. The 400 response itself is unchanged — genuine connectivity/server errors keep
the "Can't reach the server" state; gating is component-level so no redirect loops and post-login
navigation is preserved. **+6 tests → web suite 257, typecheck ✓, lint ✓, `next build` ✓**; verified
live (`POST /v1/auth/refresh → 400` now renders the Sign-in screen). **No backend/API/DB/RBAC/
contract/dependency change.** CI's first attempt failed on the known transient `next/font` Google-font
fetch flake (`layout.tsx`, unrelated); re-run passed clean.

**ROADMAP Phase 12 — TOLL-FRAUD RAILS (SEC-002) — IN PROGRESS.** The first call-affecting
capability, built in narrow additive slices (12R-n) off the design in the Phase-12R plan +
**ADR-0021 (Accepted)**. Every slice so far is **authoring/foundation only — NO enforcement**
(no call authorization, spend/velocity/geo/destination evaluation, kill-switch, reservation,
or balance gate; the engine-enforcement boundary stays owner-gated on the delivery model).
- **12R-1 (DONE — MERGED `main` @`a59c6d8`, PR #5)** — fraud-event foundation. Append-only,
  immutable, tenant-scoped `FraudEvent` store (`TENANT_SCOPED_MODELS`, deny-by-default,
  IDOR-safe; no mutable status → tamper-evident) + a read-only `GET /v1/fraud/events`
  (cursor-paginated, type/severity filters, safe view, **no creation endpoint**). Permission
  `fraud.events.read` (new `fraud` group; owner/admin/auditor only; no `fraud.*` wildcard →
  no escalation). `FraudEventsService.record` writes one `AuditService` entry only for an
  actor-driven event — system-raised events skip the AuditLog firehose (ADR-0010) — with
  bounded metadata validation. Additive migration (zero destructive). +9 unit +5 e2e.
- **12R-2a (DONE — MERGED `main` @`71cbd1a`, PR #6)** — spend-limit authoring. `SpendLimit`
  model + `SpendLimitPeriod` enum (PER_CALL/DAILY/MONTHLY); full tenant-scoped CRUD. Money is
  **integer micros** (`BigInt`), currency-tagged, never float; optimistic concurrency
  (`version`/`expectedVersion`); soft-delete; at most one active limit per (tenant, period)
  (409). Permissions `fraud.policy.read` (owner/admin/auditor) + `fraud.policy.manage`
  (owner/admin only, not auditor/operator); every mutation audited.
  `GET`/`POST /v1/fraud/policies/spend-limits` + `GET`/`PATCH`/`DELETE /{id}` (tenant-scoped,
  no PlatformGuard; `period` immutable). Additive migration (zero destructive). +5 unit +6 e2e.
  Full API suite 382 passed / 2 skipped; API tsc/eslint/build + web tsc clean.
- **12R-2b/2c/3 (DONE — MERGED `main` @`3f9f9f6`, PR #8)** — three stacked slices landed
  together, all **authoring/state only, no enforcement**:
  - **12R-2b velocity-limit authoring** — `VelocityLimit` + `VelocityMetric` (CALLS_PER_MINUTE/
    HOUR/DAY, CONCURRENT_CALLS; integer `limit`); tenant-scoped CRUD; one-active-per-metric;
    reuses `fraud.policy.*`. +5 unit +6 e2e.
  - **12R-2c geo/destination-rule authoring** — `DestinationRule` unifies geo + destination:
    match by COUNTRY (ISO-3166-1 alpha-2) or dial PREFIX; ALLOW/DENY + risk class; match value
    normalized; cross-field validation; one-active-per-(matchType, matchValue); reuses
    `fraud.policy.*`. +6 unit +6 e2e.
  - **12R-3 kill-switch state** — `KillSwitch` with GLOBAL (platform-only, PlatformGuard) +
    TENANT scopes; toggle audited + emits a `KILL_SWITCH` FraudEvent; new permission
    `fraud.killswitch.manage` (owner/admin only); step-up MFA on activation deferred. +4 unit
    +4 e2e. **This completes the Phase-12R policy-authoring + kill-switch set.**
  All additive migrations (zero destructive). Full API suite **413 passed / 2 skipped**; API
  tsc/eslint/build + web tsc clean; **31 permissions**.
- **12R-4/5/6 (DONE — MERGED `main` @`3722a7c`, PR #9)** — three stacked slices landed together
  (merge commit preserves `ab7e01f`→`ab5c2cf`→`132b173`), the **Authorization Decision**. The
  decision now consumes **every** policy input for real, each **fail-closed** — but it is still
  exposed **only** as a dry-run preview (`POST /v1/fraud/authorize/preview`, `fraud.policy.read`)
  with **NO call-time enforcement**: nothing places a reservation, increments a counter, or gates
  a live call yet (that is the owner-gated engine hook, 12R-8), and no engine/routing/SIP is
  touched.
  - **12R-4 Authorization Decision Service** — a **pure** `decideFraud` evaluator (zero I/O):
    ordered short-circuit kill-switch GLOBAL→TENANT → E.164 normalization → geo/destination rules
    (most-specific-match-wins) → spend (per-call + period) → velocity → ALLOW. The single place
    the toll-fraud decision is expressed; later stateful slices reuse it unchanged.
    `FraudAuthorizationService.preview` assembles the tenant's policy snapshot + kill-switch and
    runs it. No new permission/migration/contract beyond the preview route.
  - **12R-5 live velocity counters** — `VelocityCounterService` (Redis fixed-window rate counters
    CPM/CPH/CPD + a concurrent-call gauge, reusing the auth rate-limiter's INCR + first-hit EXPIRE
    pattern). `read()` **fail-closed** (throws on Redis error, never silently zero). `decideFraud`
    gains `countersAvailable`; a velocity limit + unavailable counters → DENY `COUNTERS_UNAVAILABLE`.
    Increment side (`recordCall`/`acquireConcurrent`/`releaseConcurrent`) built + tested, **inert**
    until the call path. Redis-only, no schema/migration/permission change.
  - **12R-6 spend-reservation ledger** — durable `SpendReservation` rows (source of truth, audit,
    idempotency, lifecycle) + a Redis per-period reserved-micros gauge; added to
    `TENANT_SCOPED_MODELS`. `readReserved()` **fail-closed**; `reserve()` **idempotent**
    (`@@unique(tenantId, idempotencyKey)`; P2002 race → winner) + fail-closed (undoes the hold if
    the gauge can't be raised; atomic Lua INCRBY + first-hit window TTL to UTC day/month end);
    `settle`/`release`/`expireDue` (cross-tenant TTL sweeper) built + tested, **inert**.
    `decideFraud` gains `reservationsAvailable`; a period cap fails closed with
    `SPEND_RESERVATIONS_UNAVAILABLE`. One additive migration (zero destructive). Settled actuals
    fold into the billing ledger (Phase 13); until then a period cap reflects in-flight
    reservations only.
  Full API suite **469 passed / 2 skipped**; API tsc/eslint/build + web tsc + **web production
  build** clean; CI green on PR #9. Permissions unchanged at **31**.
- **12R-7 (DONE — MERGED `main` @`ca3748f`, PR #11)** — fraud alerting: the "alert → RUNBOOK"
  path (SEC-002). `FraudAlertService.alertOnDecision` turns a toll-fraud decision **DENY** into
  an append-only `AUTHORIZATION_DENIED` `FraudEvent` (mapped from the decisive reason: source =
  control, code, safe message, bounded non-PII metadata); **records only, enforces nothing**.
  Severity: kill-switch + the fail-closed store-outage codes (`COUNTERS_UNAVAILABLE` /
  `SPEND_RESERVATIONS_UNAVAILABLE`) → CRITICAL, else WARNING. **Throttled** one alert per
  (tenant, code) per 60s (`SET NX EX`) so a flood of identical denials can't firehose the store;
  **FAIL-OPEN** (the deliberate inverse of the enforcement path — a throttle-store outage records
  the alert anyway; a dropped fraud signal is worse than a duplicate). System-raised → `FraudEvent`
  only (no per-event AuditLog firehose, ADR-0010). `docs/RUNBOOK.md` gained a **"Toll-fraud
  alerts"** section (type/code → severity → on-call response, incl. the Redis-down fail-closed
  incident path + kill-switch escalation). **Inert**: nothing calls it at decision time yet — the
  preview is a dry run and deliberately does NOT alert; alerts flow when 12R-8 wires the call path.
  No schema/migration/contract/permission change (`FraudEventType` already has `AUTHORIZATION_DENIED`;
  Redis + existing `FraudEvent` store). Full API suite **478 passed / 2 skipped**; CI green on PR #11.
- **12R-8 + 12R-9 (DONE — MERGED `main` @`eb85f73`, PR #13)** — enforcement + operational hardening,
  the capstone of the toll-fraud program:
  - **12R-8 call authorization** — the FIRST ENFORCING slice. `CallAuthorizationService` runs the
    decision AND, on ALLOW, commits the side effects that make the limits real (reserve + acquire
    the concurrent gauge + record the call); on DENY it alerts. `POST /v1/fraud/authorize`
    (+ `/complete`, `/abandon`), gated by new `fraud.call.authorize`. **Policy-only** (kill-switch +
    geo/destination + spend + velocity; NO wallet/balance gate — DB-003/Phase 13). **Race-safe**
    (concurrent gauge checked post-`acquire`, period spend post-`reserve`, breach compensates),
    **fail-closed** (Redis outage → deny after compensation — the inverse of the fail-open alert
    path), **idempotent** on `callKey` (the reservation row is the auth record + retry guard), with
    the settle/release lifecycle. Reuses the inert 12R-5/6/7 primitives unchanged (extracts a shared
    `FraudAuthorizationService.decide`). **NOT wired to a live SIP call** — no engine contacted; an
    SBC/softswitch calls it once the delivery model (TELECOM #2) + media plane land.
  - **12R-9 maintenance sweeper** — `FraudSweeperService.sweep()` expires overdue ACTIVE
    reservations AND releases their leaked concurrent-gauge counts (so an unfinalized call can't
    wedge a tenant's concurrent cap). `POST /v1/fraud/maintenance/sweep`, PLATFORM-only +
    `fraud.maintenance.run`; no in-process timer (scheduled externally — RUNBOOK). `expireDue` now
    returns swept tenantIds.
  No schema/migration/contract change; two new seeded permissions. Full API suite **500 passed /
  2 skipped**; CI green on PR #13. **The toll-fraud program (12R-1 → 12R-9) is complete.**
- **NEXT — the remaining items are all owner-decision-gated (nothing further is buildable without a
  decision):** (a) **wire enforcement to a live call path** — needs the media/SIP plane + the
  delivery model (TELECOM #2); (b) **Phase 13 — Billing** — needs DB-003 (prepaid wallet vs postpaid)
  before the wallet/invoice model + the 12R-8 balance gate can be built. Other open decisions:
  default thresholds, high-risk destination source, kill-switch maker-checker + step-up MFA.

### (superseded) sub-phase plan

**Phase 12M — real engine adapter (Kamailio first), built in additive review-gated sub-phases.** A disposable Kamailio 6.1.5 test engine is provisioned
(dedicated VPS 167.114.98.53, Ubuntu 24.04; management plane private behind
WireGuard + mTLS, Kamailio stopped/disabled, SIP ports closed; verified only SSH +
WireGuard exposed). Sub-phase plan: **12M-1 (DONE)** additive schema — `ENGINE_API`
credential type + `TelecomEngine.credentialId` vault reference (FK, SET NULL); **12M-2**
per-endpoint private-net SSRF allowlist **(DONE)**; **12M-3 (DONE)** real `KamailioJsonRpcConnector`
(read-only JSONRPC `core.version` health over mTLS, client cert from vault, honest health,
injectable transport, env-gated DI default-off); **12M-4** live plane bring-up on the VPS +
real integration test + flip `ENGINE_CONNECTOR=kamailio` (needs owner server steps — no SSH
from here); applied-version/`PENDING_RECONCILIATION` persistence deferred until a real
`applyConfiguration` (no engine↔resource model yet). After 12M-3: **API 255/255, web 13/13**,
typecheck ✓, lint ✓, build ✓. Next: await authorization for **Phase 12M-4** (live integration).

## EXISTING (the complete, verified inventory of this repository)

- `CLAUDE.md` — PROMAX Enterprise Engineering Constitution + Master Development Prompt
- `docs/` — this documentation set (13 documents + `ADR/`)
- `docs/ADR/0001-independent-product.md` — Accepted

**Nothing else exists.** No application code, no package manifest, no database,
no migrations, no tests, no CI, no Dockerfiles, no git repository initialized.

## PLANNED (committed by constitution/ADR, not yet built)

- Clean-architecture, API-first, contract-first system (OpenAPI authored before code)
- PostgreSQL datastore; UUIDv7 PKs; soft deletes; FKs everywhere; migrations-only schema changes
- Integer-minor-unit money on an append-only double-entry ledger; idempotent money posts
- argon2id auth, access+rotating-refresh tokens, TOTP MFA, deny-by-default RBAC, audit logs
- DID lifecycle as a guarded, audited state machine; day-one toll-fraud limits
- Real-backend-only slices with tests; docs + CHANGELOG updated per change

## PROPOSED (awaiting decision)

- Build strategy: contract-first vertical slices (DB+auth first, then DID core,
  then billing spine, then telecom integrations)
- Dev data plane via Docker compose; `git init` + remote for this repo

## UNKNOWN (needs owner input — Phase 1 blockers)

1. Technology stack (frontend / backend framework / ORM) → ADR-0002
2. Tenancy model: single-operator vs multi-customer/reseller hierarchy → ADR
3. User roles & personas (admin / customer / reseller?)
4. DID supply chain: which carrier(s)/provider(s), API vs manual ordering
5. Billing model: prepaid wallet vs postpaid invoicing; payment rails
6. Launch market(s) → regulatory surface (SHAKEN, emergency services, KYC)
7. Hosting target & deploy pattern
8. Expected scale (customers, DIDs, CDR volume)

## Next actions

1. Owner answers the UNKNOWN list (or asks for grounded proposals per item)
2. Lock ADR-0002 (stack) + ADR-0003 (tenancy)
3. Initialize git; scaffold repo; then Phase-1 vertical (DB + auth + first DID API + portal shell)

## Session log

| Date | Summary |
|---|---|
| 2026-08-26 | Workspace inspected — confirmed greenfield (zero Telvyn code anywhere). Docs skeleton + ADR-0001 created. |
| 2026-08-26 | Root CLAUDE.md constitution created. Docs revised to EXISTING/PLANNED/PROPOSED/UNKNOWN taxonomy. |
| 2026-08-26 | Full 16-domain architecture audit performed; ARCHITECTURE.md rewritten with per-component failure modes, scaling, and security risks. |
| 2026-08-26 | Database audit: no DB artifacts exist; findings DB-001…008 registered (CRITICAL gate: isolation mechanism DB-002; HIGH: billing model DB-003, ORM lane DB-004). |
| 2026-08-26 | Security audit: repo scan clean (no secrets/PII); findings SEC-001…009 registered (CRITICAL: isolation SEC-001; HIGH: toll-fraud spec SEC-002, no git/CI enforcement SEC-003). |
| 2026-08-26 | UI/UX audit: no UI exists; owner locked the PROMAX design mandate (NOC + fintech + premium SaaS, NOT generic dashboard) — codified in UI_UX.md with 25-area acceptance contract; design phase (brand + direction boards) is now a gate before first screen. |
| 2026-08-26 | Telvyn PROMAX Design System v0.1 designed: ink+Signal palette, Space Grotesk/IBM Plex pairing, 3-mode theming, WCAG 2.2 AA, 20 component contracts. Reference sheet at docs/design/telvyn-design-system.html — awaiting owner approval (UX-002 gate). |
| 2026-08-26 | Owner locked the 20-phase master build program — recorded in docs/ROADMAP.md with per-phase gates + dependency spine. Phase 5 (design system) is furthest along (v0.1 awaiting approval); Phase 1 blocked only on ADR-0002 stack. |
| 2026-08-26 | Owner APPROVED design system v0.1 (UX-002 gate closed). Phase 5 now waits only on ADR-0002 stack for component implementation. |
| 2026-08-26 | **Phase 1 frontend shell SHIPPED** (commit 2b18890): ADR-0002 accepted (Next.js 15/Tailwind v4/shadcn-style), monorepo + git initialized, full application shell on approved tokens, 13 tests + typecheck + build green, runtime-verified incl. dark mode + mobile. Dev server: `npx pnpm@9 --dir "D:/Claude Dev/portal.telvyn.co" --filter @telvyn/web dev` → http://localhost:3211. Next: backend-stack ADR + tenancy decision → Phases 2/3. |
| 2026-08-27 | **Phase 2 Authentication foundation IMPLEMENTED.** ADR-0003 (NestJS + Prisma + PG18 + Redis). Contract-first OpenAPI (telvyn.v1.yaml). Full auth: login (+no-enumeration), JWT access + rotating refresh w/ reuse detection, sessions/devices/revocation/logout-all, TOTP MFA + recovery codes + step-up, password reset + email verification (EmailOutbox seam), rate limiting (Redis, fail-closed) + progressive lockout, SecurityEvent/LoginAttempt audit + owner history endpoints, argon2id, RFC7807 errors, secure httpOnly SameSite=Strict refresh cookie. No migration needed (only prior "auth" was the null-session shell seam). Verified: typecheck clean, 7 unit tests, prisma generate + schema valid, build → dist/main.js, env fail-fast. **13-scenario e2e suite written but NOT run here** (no docker/DB access in this env). |
| 2026-08-27 | **Phases 3+4 Authorization foundation IMPLEMENTED.** ADR-0004 resolves DB-002/SEC-001 (CRITICAL) — tenant isolation server-enforced (session-derived tenant, scoped Prisma extension deny-by-default, RLS defense-in-depth SQL). Tenant/Membership/Role/Permission/PermissionGroup/RolePermission/MembershipRole/AuditLog models; system roles owner/admin/operator/auditor + tenant custom roles + wildcard grants; deny-by-default @RequirePermissions guard; audit on all authz mutations. Endpoints: tenant, members, member roles, roles CRUD, permission catalog, audit-logs. Access token gains `tid`; Session gains tenantId (additive). Verified: typecheck, **26 API unit tests**, build, web 13/13. **e2e (cross-tenant/IDOR/priv-esc/unauth/client-tenant-ignored) written, NOT run here** (no DB access). Seed + create-tenant CLI + RLS SQL are the deploy steps. |
| 2026-08-27 | **Auth + authz e2e GREEN (48/48) against real Postgres+Redis.** First live run surfaced 3 real bugs, all fixed (commit 0bbf140): (1) Nest DI under Vitest needed SWC to emit decorator metadata; (2) tenant context was lost guard→handler — now seeded by TenantContextMiddleware + filled by guard (AsyncLocalStorage); (3) ProblemFilter surfaced generic status name over the real message. Local dev runs on the machine's PostgreSQL 17 (no Docker) via a `uuidv7()` polyfill (`apps/api/prisma/pg17-uuidv7.sql`) + `.env` at localhost:5432/6379; compose path still targets PG18. DB `telvyn`/role `telvyn` created; migration `20260826204653_init` applied; catalog seeded. |
| 2026-08-27 | **Session saved.** API verified running live on real PG17+Redis: login→me→tenant→bad-password all correct (token issued, RBAC route works). Runtime fixes landed: dotenv auto-load (no more $env: needed), self-contained uuidv7 migration, CLI `--` tolerance, dev/start via `node -r @swc-node/register` (emits decorator metadata + resolves `@/`). Working tree clean at 1c36757. **Resume point:** build the Phase-2 frontend screens (login/MFA/session) against the proven API, OR Phase 6 admin console (tenant/roles/members endpoints ready). Backend Phases 1–4 complete + e2e green (48/48). |
| 2026-08-29 | **Phase 1–11 completion audit (independent).** Verified: backend auth + tenancy + RBAC are real, well-architected, and covered by comprehensive tests. Executed this session: 26 unit tests PASS, typecheck clean (both apps). NOT executed: 22 integration/e2e tests (local PG :5432 + Redis :6379 down — environment, not code; previously 48/48 green). **Status corrections:** roadmap Phases 2–4 (auth/tenant/RBAC backend) = COMPLETE (pending e2e re-run); **Phase 5 (Auth FRONTEND) = NOT IMPLEMENTED** (web is a static shell with zero backend calls, honest `session.user=null` seam — not fake auth); Phases 6–11 = NOT STARTED. **Gaps to fix before proceeding:** (1) re-run e2e green vs live services; (2) no CI/CD (SEC-003 open); (3) no HTTP security headers (helmet/CSP/HSTS); (4) RLS written but not operative (app-layer scope active+tested). No P0/P1 defects. Verdict: **NOT READY for next phase** until 1–3 land. |
| 2026-08-29 | **P1 blockers fixed & verified** (audit follow-up; P0/P1 only, no new features). **P1-1 (SEC-003, no CI/lint) RESOLVED:** added ESLint flat config + lint scripts (both apps + root, all clean) and `.github/workflows/ci.yml` — on every push/PR it runs prisma generate, typecheck, lint, migrate+seed, the FULL suite (unit + e2e vs postgres:18 + redis service containers), and the web production build, plus an advisory `pnpm audit` job. **P1-2 (e2e unverified) RESOLVED:** stood up the local data plane and ran the full suite **48/48 green** (all 22 e2e: cross-tenant, IDOR, priv-esc, client-supplied-tenantId-ignored, auth/MFA/refresh-reuse); CI now runs e2e on every push (durable). No application or security code changed — guards/tenant-scoping/auth untouched; only lint/CI config + a stale eslint-disable removal. Verified locally: typecheck ✓, lint ✓, 48/48 ✓, web build ✓ (commit 3c2537b). **Remaining before Phase 12 (P2, out of this scope):** HTTP security headers (helmet), RLS operative, Phase-5 auth frontend. |
| 2026-08-29 | **Pre-Phase-12 security hardening (P2 items 1–4).** API helmet (JSON-tuned CSP `default-src 'none'`, DENY, no-referrer, CORP same-site, Permissions-Policy, prod-only HSTS) + header regression tests. Web nonce-based CSP (prod-only middleware; `script-src` nonce+strict-dynamic, no unsafe-eval; style unsafe-inline documented for Radix) + Permissions-Policy + prod-only HSTS; nonce wired to next-themes. **Verified live** on the production build (all scripts nonced, theme inline script executed, hydrated, 0 CSP violations) + 3 API header tests. **RLS DEFERRED** (ADR-0005) with a 5-step staged activation plan — app-layer scoped client stays the tested isolation control; not forced. **Auth frontend: INCOMPLETE**, documented as the next phase (null-session seam intact, no fake auth). Regression clean: **API 51/51, web 13/13**, typecheck ✓, lint ✓, web prod build ✓. Remaining before Phase 12: build the auth frontend; activate RLS per ADR-0005 before multi-worker/prod. |
| 2026-08-29 | **Phase 12A COMPLETE — telecom control-plane architecture + domain boundaries** (docs/ADRs only; no schema/code, per one-sub-phase-at-a-time). Added ADR-0006..0010 (control/data plane; provider-neutral engine abstraction w/ honest NOT-IMPLEMENTED adapters; carrier platform-vs-tenant + system-or-tenant read mode; TelecomCredential secret vault; node config-vs-runtime + health model). Expanded TELECOM.md (15 boundaries, table-vs-deferred split, security model, RBAC keys). Owner-approved decisions locked: 12K = reusable UI components only (no API-wired screens, no auth-frontend dependency); Endpoint/CodecPolicy/NumberingPlan/FailoverPolicy = fields for now; Registration/CallSession = runtime not persisted; dedicated credential vault. **No code touched — baseline preserved (API 51/51, web 13/13).** Next: await authorization for **Phase 12B (database foundation)**. |
| 2026-08-29 | **Phase 12B COMPLETE — telecom database foundation.** Additive migration `20260829002712_telecom_foundation`: 15 enums + 14 tables (Region, TelecomEngine, EngineCapability, TelecomNode, NodeHealth, HealthEvent, Carrier, CarrierSipEndpoint, SipTrunk, Did, RoutingProfile, RoutingRule, TelecomCredential vault, TelecomConfigVersion) + 27 indexes + 20 FKs. **Safety: reviewed via `--create-only` before apply — zero destructive ops, zero changes to existing tables** (Tenant back-relations are virtual). Applied to dev + client regenerated + 14 tables verified. RBAC: +14 permissions in new `telecom` group, admin/operator/auditor grants updated (owner `*` auto-covers; `telecom.manage` owner-only), seed re-synced (26 perms, 4 roles). **No services/APIs yet.** Regression clean: **API 51/51**, typecheck ✓, lint ✓; web untouched (13/13). Next: await authorization for **Phase 12C — Telecom Engine Abstraction**. |
| 2026-08-29 | **Phase 12C COMPLETE — telecom engine abstraction (ADR-0007).** Added `TelecomEngineAdapter` interface, `EngineRegistryService` (type→adapter map), and honest stub adapters `KamailioAdapter`/`AsteriskAdapter`/`FreeSwitchAdapter` — `implemented=false`, `healthCheck()` returns UNKNOWN (never fake HEALTHY), static capability profiles reflect real software facts (Kamailio declares no RTP/media; Asterisk/FreeSWITCH media-capable). `TelecomModule` wired into AppModule (providers only — no controllers, no DB access yet). 7 pure unit tests (no DB). **No schema/migration/API changes.** Regression clean: **API 58/58** (51 + 7 new), typecheck ✓, lint ✓; web untouched (13/13). Next: await authorization for **Phase 12D — Region + Node model** (services + APIs for platform infra). |
| 2026-08-29 | **Phase 12D COMPLETE — platform telecom infrastructure (Region/Engine/Node).** Added `/v1/telecom/{regions,engines,nodes}` services+controllers (CRUD + engine capability config + node health read) on the 12B tables. **New `PlatformGuard`** + `tenantType` on TenantContext (loaded by TenantGuard) — platform infra is restricted to PLATFORM-tenant members; a CUSTOMER owner holding `*` is refused (403), proven by e2e. Zod validation, referential-integrity checks, all mutations audited via existing AuditService, honest health (UNKNOWN) + honest adapter metadata (implemented=false, software vs enabled capabilities). 4 e2e tests. **No schema/migration changes.** Regression clean: **API 62/62** (58 + 4), typecheck ✓, lint ✓; web untouched (13/13). Next: await authorization for **Phase 12E — Carrier foundation** (incl. the system-or-tenant scope helper + TelecomCredential vault service). |
| 2026-08-29 | **Phase 12E COMPLETE — carrier foundation.** `/v1/telecom/carriers` CRUD + `TelecomCredentialService` vault, on the 12B tables (**no schema/migration change**). Dual-nature system/tenant scope (ADR-0008) via new tested `systemOrTenantWhere`/`authorizeDualNatureWrite`/`ownerTenantIdForCreate` helpers in tenant-scope.ts; added `tenantType`-derived `isPlatform`. Secrets (ADR-0009): vault-only AES-256-GCM, credential `select` omits `secretEnc`, never in response/list/audit/logs, decrypt only in `revealForAdapter`; cross-tenant attach → 404, system attach by tenant → 403 (all e2e-proven, incl. secret-string-absent assertions). Cursor pagination + filters. RBAC reuses 12B carrier.* (owner=*, admin=carrier.*, operator/auditor=carrier.read). Soft delete. Honest health UNKNOWN. **Regression: API 73/73 (62 + 11), web 13/13, typecheck ✓, lint ✓.** Routing note: `/v1/telecom/carriers` (12D convention) not `/v1/carriers`. OpenAPI YAML debt preserved. Next: await authorization for **Phase 12F — SIP trunk foundation**. |
| 2026-08-29 | **Phase 12F COMPLETE — SIP trunk foundation** (control-plane config only; NO SIP/RTP runtime, no live connectivity). Additive migration `sip_trunk_carrier_link` (`SipTrunk.carrierId` required FK + index; --create-only reviewed, table 0 rows → safe). `/v1/telecom/sip-trunks` CRUD; **SipTrunk added to TENANT_SCOPED_MODELS** (first telecom model on the auto-scoping client → deny-by-default + IDOR-safe reads/create; update/delete raw-by-id after scoped ownership check since Prisma unique-where can't be AND-wrapped). Carrier must be caller-accessible (own/system via systemOrTenantWhere, else 400); credential ownership + SIP_PASSWORD type enforced (foreign→404, system→403, wrong-type→400, deleted→404); secrets vault-only, never in response/list/audit (asserted). SSRF/CRLF-hardened host/sipUri validation (no control chars, sip(s): scheme only); **no outbound connections** — future probing needs egress allowlisting (documented). RBAC reuses 12B sip_trunk.*. Soft delete, honest health UNKNOWN, mass-assignment safe. **Regression: API 84/84 (73 + 11), web 13/13, typecheck ✓, lint ✓, build ✓.** Next: await authorization for **Phase 12G — DID foundation**. |
| 2026-08-29 | **Phase 12G COMPLETE — DID foundation** (control-plane only; NO SIP/RTP/routing runtime). Additive migration `did_sip_trunk_link` (`Did.sipTrunkId` nullable FK SetNull + indexes sipTrunkId/routingProfileId/regionId/country; --create-only reviewed, no destructive ops). `/v1/telecom/dids` CRUD; **Did added to TENANT_SCOPED_MODELS** (auto-scoped tenant isolation + IDOR). **E.164 via libphonenumber-js** (new dep): canonical store, country derived from number (not client). **Uniqueness = GLOBAL plain @unique on e164** (12B kept; duplicate incl. alt-format → 409; partial-unique recycle-after-soft-delete deferred, no data conflict). DID=tenant-owned (nullable-tenantId platform pool NOT exposed by API — no system DIDs invented). Relationship auth: carrier accessible (systemOrTenantWhere), trunk/profile same-tenant, region exists; carrier↔trunk consistency; foreign/deleted → 400. Soft delete, SET NULL relations (no cascade to carrier/trunk/profile/region), honest health UNKNOWN, mass-assignment safe (create strips unknowns, update .strict()). RBAC reuses did.read/did.manage. **Regression: API 95/95 (84 + 11), web 13/13, typecheck ✓, lint ✓, build ✓.** ENV NOTE: pgsql cluster lost seed data mid-session (down/reset) → re-seeded (26 perms); **verify `prisma db seed` after any local cluster restart**. Next: await authorization for **Phase 12H — Routing profile foundation**. |
| 2026-08-29 | **Phase 12H COMPLETE — routing profile foundation** (declarative config only; NO SIP/webhook/failover/LCR/CDR runtime). Additive migration `routing_rule_config` (new enum RoutingDestinationType; RoutingRule + destinationType NOT NULL [empty table] + timeoutSeconds/retryCount/schedule JSONB; --create-only reviewed, no destructive ops). `/v1/telecom/routing-profiles` CRUD with **embedded rules** (PATCH `rules` replaces atomically); **RoutingProfile joined TENANT_SCOPED_MODELS**. Typed destinations (SIP_TRUNK owned-trunk validated / PHONE_NUMBER canonical E.164 / EXTENSION / VOICEMAIL / **WEBHOOK https-public SSRF-validated, never called**); **deterministic ordering priority ASC then id ASC**; bounded retry(0-10)/timeout(1-600); schedule timezone IANA-validated via Intl (no server-local assumption). Carrier ref accessible-checked. Duplicate name→409. Soft delete, no cascade, mass-assignment safe. RBAC reuses routing.read/routing.manage. **Regression: API 105/105 (95 + 10), web 13/13, typecheck ✓, lint ✓, build ✓.** Next: await authorization for **Phase 12I — Health framework**. |
| 2026-08-29 | **Phase 12I COMPLETE — routing policy + failover foundation** (declarative config only; NO SIP/webhook/failover/LCR/CDR runtime). Additive migration `routing_policy_failover` (enums RoutingSelectionStrategy + RoutingFailoverCondition; **RoutingProfile** policy fields selectionStrategy/failoverEnabled/failoverConditions[]/maxAttempts/overallTimeoutSeconds + **version** for optimistic-concurrency; **RoutingRule** weight + failoverDestinationType — all NOT NULL cols have defaults, safe; **NO new FailoverPolicy table** — policy is 1:1 with profile). Extends 12H (not rebuilt): typed failover destinations (validated like primary), declarative failover conditions (failoverEnabled requires ≥1 condition), **loop protection** (self-failover rejected incl. normalized phone numbers; bounded maxAttempts 1-20/retry 0-10/timeouts), **atomic optimistic-concurrency updates** (PATCH expectedVersion → 409 on mismatch via atomic updateMany WHERE version; version auto-increments; rule replacement all-or-nothing, validation before txn). WEIGHTED strategy uses rule.weight (config). Deterministic order unchanged. Future engine adapter (ADR-0007) will consume this config → data plane. **Regression: API 111/111 (105 + 6), web 13/13, typecheck ✓, lint ✓, build ✓.** Next: await authorization for **Phase 12J** (API integration / OpenAPI). |
| 2026-08-29 | **Phase 12J COMPLETE — routing decision + LCR policy foundation** (declarative route SELECTION only; NO execution/rating/billing/wallet/SIP/CDR). Additive migration `lcr_policy`: enums **Currency** (first; USD/EUR/GBP/INR/AUD/CAD/JPY, not USD-only) + **LcrSelectionStrategy**; tables **LcrPolicy** (tenant-owned, strategy + version) + **LcrRoute** (candidates: carrier(req)/trunk(opt) refs, prefix, country, **costMicros BigInt micro-units [no float]**, currency, priority, weight, enabled, effectiveFrom/To). `LcrPolicy` joined TENANT_SCOPED_MODELS. `/v1/telecom/lcr-policies` CRUD (embedded routes, replace-on-PATCH). **Deterministic candidate ordering** per strategy via pure `orderCandidates` (LOWEST_COST/HIGHEST_PRIORITY/WEIGHTED/QUALITY_FIRST; stable id tie-break; QUALITY_FIRST honest fallback — no health subsystem). Carrier accessible (systemOrTenantWhere) + trunk owned; cost non-negative/bounded/no-NaN; effectiveFrom<To; overlap NOT constrained (LCR needs multiple candidates). Atomic optimistic-concurrency (version/expectedVersion→409); mass-assignment safe; no secrets in LCR. **LCR selection ≠ rating ≠ billing (separate/future); no FX in LCR.** RBAC reuses routing.read/routing.manage (no new perms). Future decision contract documented (→ engine adapter). **Regression: API 124/124 (111 + 13), web 13/13, typecheck ✓, lint ✓, build ✓.** Next: await authorization for **Phase 12K**. |
| 2026-09-01 | **Phase 12K COMPLETE — telecom engine foundation + engine abstraction** (control-plane abstraction only; NO SIP/RTP/engine runtime, no carrier connectivity, no CDR/billing). **No migration** — reuses the 12C `TelecomEngineAdapter`/`EngineRegistryService` and the 12D engine/node/health model + 12E-0009 credential vault. New provider-neutral `engine.types.ts`: `EngineCapabilities` *operation* profile (health/routing/registration/activeCalls/originate/configuration — distinct from `EngineCapability` feature rows), `EngineHealthResult`, `EngineContext` (correlationId + bounded timeout), `EngineStatus`, normalized `EngineErrorCode`/`EngineError`, `EngineOperationResult`, and **secret-free** `EngineConfigurationIntent` (credentials → `credentialRef` id only). Adapters gained explicit `capabilities()` — **honest per class: Kamailio `originate:false` (SIP router); Asterisk/FreeSWITCH `originate:true` (B2BUA/softswitch)** — and `applyConfiguration()` throwing `NOT_IMPLEMENTED` (no fake success, health stays UNKNOWN). New **`EngineService`**: registry-resolved adapters only (unsupported rejected; never dynamic instantiation / tenant-controlled class names), **bounded-timeout guard** (default 5s, hard cap 30s, never infinite) via Promise.race, correlation IDs, structured **secret-free** logging, uniform `normalizeError` (unknown-error detail suppressed — no leakage), pure `buildConfigurationIntent`. Platform-only endpoints (PlatformGuard): `GET /v1/telecom/engines/:id/status` (explicit capabilities + honest UNKNOWN health + correlationId) and `POST /v1/telecom/engines/:id/sync` (→ **HTTP 501 NOT_IMPLEMENTED**, always audited `telecom.engine.sync_attempted`; NOT_IMPLEMENTED→501/TIMEOUT→504/else 503). Customer tenant 403 even as owner; unauth 401; nonexistent 404. RBAC reuses telecom.health.read/telecom.manage (no new perms). ADR-0007 addendum added; no new ADR. +10 tests (6 unit + 4 e2e incl. secret-absent asserts). **Regression: API 134/134 (124 + 10), web 13/13, typecheck ✓, lint ✓, build ✓.** Next: await authorization for **Phase 12L** (real engine adapter / live SIP — NOT started). |
| 2026-09-01 | **Phase 12L COMPLETE — engine runtime integration foundation** (secure integration seams ONLY; NO live SIP/RTP/engine runtime, **no network egress**). Discovery: **no real telecom engine exists** (Postgres+Redis only) → adapters stay honest, connector is a no-egress `NullEngineConnector`. **No migration** — reuses `TelecomConfigVersion` (append-only versioning) + `HealthEvent` (transitions). New `engines/runtime/`: **canonical SSRF egress policy** (`engine-endpoint.ts` — http(s)+public-host only; blocks loopback/RFC1918/CGNAT/link-local+cloud-metadata/ULA/multicast/reserved/IPv4-mapped+NAT64/alt-representations; connect-time DNS-rebinding recheck) wired as the active gate on engine `endpoint` config (create/update→400) AND pre-connect; `connection-profiles.ts` (typed per-provider mgmt mechanism — Kamailio JSONRPC/Asterisk ARI/FreeSWITCH mod_xml_rpc, NO raw ESL/AMI — + bounded timeout/retry/backoff); `EngineConnector`+`NullEngineConnector`; `EngineConnectionManager` (normalized reachability UNCONFIGURED/DISABLED/BLOCKED/UNVERIFIED/REACHABLE/UNREACHABLE, BLOCKED refused before any connector call); `EngineHealthService` (honest health mapping, HealthEvent only on transition); `EngineSyncService` (deterministic SHA-256 **fingerprint** of secret-free intent = desired version; append-only history; **idempotent** decideSync; **stale-safe rollback** decideRollback re-proposes prior version never deletes; fail-closed Redis `SET NX` **concurrency mutex**; apply delegates to adapter → honest NOT_IMPLEMENTED so **appliedVersion never advances/stays null** — persisting applied state deferred to first real adapter per ADR-0011). Platform-only endpoints (reuse telecom.health.read/telecom.manage): richer `GET :id/status` (+connection+version posture), `POST :id/health-check` (audited telecom.engine.health_checked), versioned `POST :id/sync` (concurrent→409, lock-outage→503, honest 501), `POST :id/sync/rollback` (no-previous→400, audited). Typed operations only — NO command/dialplan/XML injection; secrets never leave the vault. **New ADR-0011**; UI deferred (honest UNKNOWN/UNAVAILABLE, no auth frontend to host a NOC view, no fake metrics). +56 tests (49 unit incl. exhaustive SSRF + 7 e2e). **Regression: API 190/190 (134 + 56), web 13/13, typecheck ✓, lint ✓, build ✓.** Next: await authorization for **Phase 12M** (real engine adapter / live SIP — NOT started). |
| 2026-10-15 | **Phase 12M-A COMPLETE — engine sync mutex fail-closed coverage** (test-only; no production change). Verdict READY-FOR-INFRASTRUCTURE (real-engine gate still unmet — `NullEngineConnector` remains the only connector). Added `engine-lock.service.test.ts` (+6 unit, fake Redis): own-token compare-and-delete release, TTL floor ≥1000ms, `EngineLockBusy` on contention, **fail-closed `EngineLockUnavailable` on Redis outage**, release-on-throw. **Regression: API 196/196 (190 + 6), web 13/13, typecheck ✓, lint ✓.** (commit 62dd530). Next: await authorization for **Phase 12M** (real engine adapter). |
| 2026-11-16 | **Phase 12M-1 COMPLETE — engine credential reference (additive schema).** First sub-phase of the real Kamailio adapter. Disposable Kamailio 6.1.5 test engine provisioned on dedicated VPS 167.114.98.53 (Ubuntu 24.04; mgmt plane private behind WireGuard + mTLS; Kamailio stopped/disabled; SIP closed; only SSH + WireGuard exposed — verified). Additive migration `engine_credential_ref` (reviewed `--create-only`, **zero destructive ops**, TelecomEngine 0 rows): `TelecomCredentialType.ENGINE_API`; `TelecomEngine.credentialId` nullable FK → `TelecomCredential` `ON DELETE SET NULL` + index; `TelecomCredential.engines` back-relation. Reference only — secrets stay vault-encrypted (ADR-0009), decrypted solely at the adapter boundary; applied-version persistence will use the append-only snapshot-flag route (no column) per the ADR-0011 addendum. **No behavior/DI/egress change** (`NullEngineConnector` still the only connector). +3 integration tests (ENGINE_API usable; engine↔credential link; SET NULL on credential delete). **Regression: API 199/199 (196 + 3), web 13/13, typecheck ✓, lint ✓.** Next: await authorization for **Phase 12M-2** (per-endpoint private-net SSRF allowlist). |
| 2026-11-17 | **Phase 12M-2 COMPLETE — engine management private-network SSRF allowlist.** Extends the canonical egress policy (`engine-endpoint.ts`) so a real engine can be reached over a PRIVATE transport (WireGuard + mTLS gateway) while RFC1918 stays denied by default. Narrow explicit allowlist from platform env `ENGINE_MGMT_ALLOWLIST` (`CIDR@port[;port…]`): authorizes a **specific IP + port individually** — IPv4 `/24..32` (blanket `10/8`·`172.16/12`·`192.168/16` rejected), IPv6 exact `/128`, port mandatory, matched on the **IP address only** (a hostname can never be allowlisted → DNS-rebinding defeated); enforced at config time AND the connect-time `assertResolvedIpAllowed` recheck. Malformed entries dropped (fail-closed); **unset = prior strict public-only policy, unchanged** (all 49 existing SSRF tests pass untouched). NO egress (`NullEngineConnector` still wired), NO schema/DI change. +37 unit tests. ADR-0011 addendum + SECURITY.md + `.env.example` updated. **Regression: API 236/236 (199 + 37), web 13/13, typecheck ✓, lint ✓, build ✓.** Next: await authorization for **Phase 12M-3** (real `KamailioJsonRpcConnector` + applied-version persistence + env-gated DI). |
| 2026-11-17 | **Phase 12M-3 COMPLETE — real Kamailio management connector (read-only health).** First real engine connector: a JSONRPC `core.version` **health probe** over the private mTLS gateway, **off by default**. New `KamailioJsonRpcConnector` (honest health — valid version→HEALTHY, answered-but-not-OK→UNHEALTHY, unreachable→UNKNOWN; transport failures mapped to a safe fixed vocabulary, no raw provider/TLS text), single injectable network seam `EngineHttpTransport` + real `NodeHttpsEngineTransport` (https+mTLS, server-cert verified, **connect-time rebinding recheck** via the 12M-2 allowlist, bounded timeouts, capped body), **env-gated DI factory** (`ENGINE_CONNECTOR=kamailio` engages it; unset/other→`NullEngineConnector`). mTLS client cert = vault `ENGINE_API` credential, decrypted only at the boundary (`revealForAdapter`), never cached/logged/returned (test-proven the key never leaks into a `detail`). `credentialId` threaded engine→health→connection→probe; engine view now surfaces non-secret `credentialId`. **No migration; default behavior unchanged** (NullEngineConnector wired with flag off → all existing e2e pass). Applied-version/`PENDING_RECONCILIATION` persistence deferred (only meaningful once `applyConfiguration` does real network work — no engine↔resource model yet). +19 unit tests (connector logic, env-gated selection, transport https guard; the live network path is integration-tested in 12M-4). ADR-0011 addendum + SECURITY.md + `.env.example` updated. **Regression: API 255/255 (236 + 19), web 13/13, typecheck ✓, lint ✓, build ✓.** Next: await authorization for **Phase 12M-4** (live plane bring-up on the VPS + real integration test + flip `ENGINE_CONNECTOR=kamailio`; needs owner server steps). |
| 2026-11-17 | **Phase 12M-4 COMPLETE — live Kamailio engine integration PROVEN; Phase 12M DONE.** Brought the private management plane live on the VPS (`167.114.98.53`): Kamailio JSONRPC on loopback `:8000` (xhttp + jsonrpcs, `/RPC`, localhost-only), nginx **mTLS gateway** on `wg0:8443` → `127.0.0.1:8000/RPC`, CA + server(SAN IP:10.9.0.1) + client certs, and a **WireGuard** tunnel (VPS `10.9.0.1` ↔ dev host `10.9.0.2`). The client key was generated on the dev host (never transited chat); the VPS CA signed its CSR. Ran the REAL `KamailioJsonRpcConnector` (no mocks) — vault decrypt → `NodeHttpsEngineTransport` (mTLS + connect-time rebinding recheck via the 12M-2 allowlist) → gateway → `core.version` → **HEALTHY, `reachable — kamailio 6.1.5`, ~750ms**. Committed `scripts/probe-live-engine.ts` + **opt-in** `test/telecom-engine-live.e2e.test.ts` (skipped unless `ENGINE_LIVE_MTLS_DIR` set → baseline unaffected). RUNBOOK.md + SECURITY.md + ADR-0011 updated with the real procedure and gotchas (wg-quick dropping the wg0 Address; stale-apt 404 from a 101-day hung lock; MITM-antivirus TLS interception on the dev host → `UNABLE_TO_VERIFY_LEAF_SIGNATURE`; Windows schannel can't load PEM client certs). No production-code change (connector/transport shipped in 12M-3). **Regression: API 255/255 (+1 opt-in live PASS, 1 skipped by default), web 13/13, typecheck ✓, lint ✓, build ✓.** Applied-version persistence remains deferred (needs a real `applyConfiguration` + engine↔resource model). Next: await owner direction. |
| 2026-11-17 | **Phase 12N-1 COMPLETE — engine↔resource assignment model (additive schema).** First sub-phase of making an engine's desired config non-empty. Additive migration `engine_resource_assignment` (ADR-0012; reviewed, no existing table changed): `enum EngineResourceKind` (SIP_TRUNK/DID/ROUTING_PROFILE) + `EngineResourceAssignment` — `engineId` FK (Cascade), denormalized `tenantId` FK (Cascade; null = platform), three explicit nullable resource FKs (`sipTrunkId`/`didId`/`routingProfileId`, each Cascade) — real FKs, NOT a polymorphic id (constitution: no FK-less tables). **DB CHECK** enforces exactly-one-resource-matching-kind; per-kind `@@unique([engineId,<resourceId>])` bars double assignment; `enabled` + soft delete. Carriers are NOT directly assignable (implied by trunks). Platform-managed (API in 12N-2); no service/API/behavior change. +4 integration tests (assign each kind; unique; CHECK rejects zero/two/kind-mismatch; cascades on engine + resource delete). ADR-0012 + DATABASE.md + ADR index. **Regression: API 259/259 (255 + 4), web 13/13, typecheck ✓, lint ✓.** Next: await authorization for **Phase 12N-2** (assignment service + platform API + RBAC + audit). |
| 2026-11-17 | **Phase 12N-2 COMPLETE — engine resource assignment service + platform API.** `EngineAssignmentsService` + `EngineAssignmentsController` under `/v1/telecom/engines/:engineId/assignments` (PlatformGuard — customer 403, unauth 401). `POST {kind, resourceId}` validates the resource against the table implied by `kind` (missing → 404) and derives `tenantId` from the resource's owner (**never client-supplied**); already-assigned → **409**; re-assigning a previously-unassigned resource **reactivates** it (soft-delete preserved, no unique conflict). `GET` lists active assignments (+ non-secret resource label); `PATCH :id {enabled}` toggles; `DELETE :id` soft-unassigns (204). RBAC reuses telecom.read/telecom.manage (no new perms); every mutation audited (`telecom.engine.resource_{assigned,assignment_updated,unassigned}`). No schema change; no config pushed (feeds the desired intent in 12N-3). +7 e2e (assign/list, 409 double, 404 missing, DID+profile, enable→unassign→reactivate, customer 403 + unauth 401). API.md updated. **Regression: API 266/266 (259 + 7), web 13/13, typecheck ✓, lint ✓.** Next: await authorization for **Phase 12N-3** (wire assignments into buildConfigurationIntent). |
| 2026-11-17 | **Phase 12N-3 COMPLETE — desired config intent from assignments.** `EngineSyncService.desiredIntent` now builds the intent from the engine's ENABLED, non-deleted assignments via new `EngineAssignmentsService.buildConfigurationSource` (secret-free: trunks/DIDs/routing-profile-rules → intent; carriers derived from assigned trunks'/DIDs' carriers, priority 0 — no per-engine carrier ordering yet; soft-deleted/disabled resources excluded; deterministic order) — so the config **fingerprint is now meaningful** (was always empty). `GET :id/status` gains a live read-only `desired` preview (`{version, summary{carriers,trunks,dids,routes}}`); `POST :id/sync` records the non-empty desired version. **No config pushed** (connector still honest NOT_IMPLEMENTED until 12N-4); no schema change. `EngineSyncService` gained an `EngineAssignmentsService` dep (its unit test updated). +3 e2e (empty→populated→disabled: counts + fingerprint change). API.md updated. **Regression: API 269/269 (266 + 3), web 13/13, typecheck ✓, lint ✓.** Next: await authorization for **Phase 12N-4** (real applyConfiguration + applied-version persistence). |
| 2026-11-17 | **Phase 12N-4a COMPLETE — applied-version persistence + reconciliation state machine** (no engine mutation). Implements the applied-version route ADR-0011 deferred. Pure `decideApplyOutcome`: success → **APPLIED** (append `applied` snapshot, advance applied version); **TIMEOUT → PENDING_RECONCILIATION** (append `reconcile_pending` snapshot; engine state UNKNOWN, applied NEVER advanced); other failure → **FAILED** (no snapshot, retryable). Wired into `EngineSyncService.sync`/`rollback` via `recordApplyOutcome`; `posture()` + `GET :id/status.version` + `POST :id/sync` + sync audit surface `syncState`. Append-only snapshot route — **no migration**. Adapter still a stub → every real apply `NOT_IMPLEMENTED → FAILED`, applied stays `null` (honest); machinery complete + tested. **ADR-0013 (Proposed)** records the real apply mechanism (Kamailio htable-via-RPC) for 12N-4b — mutates a live engine, needs owner approval + a one-line VPS `kamailio.cfg` addition. +5 unit tests (decideApplyOutcome; APPLIED/PENDING_RECONCILIATION/FAILED paths; posture lifecycle). ADR-0011 addendum + API.md. **Regression: API 274/274 (269 + 5), web 13/13, typecheck ✓, lint ✓.** Next: owner approves ADR-0013 → **Phase 12N-4b** (the real mutating apply). |
| 2026-11-17 | **Phase 12N-4b COMPLETE (mechanism; live mutation operator-gated) — real Kamailio htable config apply, ADR-0013 Accepted.** The first state-changing engine op — **off by default**. Pure `htable-config.ts` (validated/bounded entries, namespaced non-numeric keys, values from safe fields only, malformed set rejected whole before egress; deterministic idempotent `diffEntries` deleting stale MANAGED keys only — foreign keys untouched; defensive `parseDumpEntries`). `KamailioJsonRpcConnector.applyConfiguration` = dump→diff→bounded `htable.sets`/`htable.delete`→**re-dump verify** (OK only when matched; else APPLY_INCOMPLETE; TIMEOUT→PENDING_RECONCILIATION). `EngineConnector` contract += `applyConfiguration` (`NullEngineConnector`→NOT_IMPLEMENTED); `EngineConnectionManager.applyConfiguration` (SSRF guard); `EngineSyncService` routes apply through the connector boundary (ADR-0011) with `credentialId` threaded from the controller; `NOT_IMPLEMENTED→501` preserved for the Null default. Only the `telvyn` htable is named; mTLS cred revealed at boundary never logged; Redis mutex intact. No schema change. +17 unit tests (validation/diff/parse; connector cycle via fake htable transport incl. idempotency, foreign-key isolation, verify-mismatch, timeout, error, no-egress, secret hygiene) + opt-in live mutating test (`telecom-engine-apply-live.e2e.test.ts`, skipped). **Live mutation NOT executed** — Phase-5 gate (VPS `telvyn` htable via `loadmodule htable.so`+`modparam`, RUNBOOK; operator confirmation before first mutation). Production on `NullEngineConnector`. ADR-0013 Accepted + SECURITY.md + RUNBOOK.md + API.md. **Regression: API 291/291 (274 + 17), web 13/13, typecheck ✓, lint ✓** (2 opt-in live tests skipped). Next: operator sets up the htable + confirms → run the opt-in live apply. |
| 2026-11-17 | **Phase 12N-4b LIVE-VALIDATED — Phase 12N COMPLETE.** Operator declared the `telvyn` htable on the VPS (`loadmodule htable.so` + `modparam telvyn=>size=8`), verified it (empty dump `[]`; real non-empty dump shape `result:[{entry,size,slot:[{name,value,type}]}]` confirmed + pinned in a test, commit ba29e4f), and explicitly authorized the opt-in live apply. Ran it from the dev host over WireGuard+mTLS against the disposable Kamailio 6.1.5 engine: **before `[]` → reset (0/0) → apply desired (2 set, VERIFIED via re-dump: `did:+14155550123`=`<trunkId>`, `trunk:<id>`=`UDP`) → idempotent re-apply (0 set/0 del) → rollback-to-empty (2 del) → `[]`**. Formal opt-in test PASS (1/1). Only the `telvyn` htable touched; left clean. Added `scripts/live-apply-evidence.ts` (interleaves apply + raw dumps) + fixed a benign transport connect-listener accumulation (keep-alive socket reuse). **Production remains on `NullEngineConnector`** (`ENGINE_CONNECTOR` unset). ADR-0013 live-validated. Next: await owner direction. |
| 2026-11-25 | **Phase 13-1A infrastructure MERGED** (PR #16 → `main` @`c3ca6e5`). Isolated, non-production Ledger Foundation data plane — **infra + test-harness only, no ledger code**. `docker-compose.ledger-dev.yml`: PostgreSQL 18 (`127.0.0.1:5434`) + disposable Redis (`127.0.0.1:6381`, no persistence), Compose project `telvyn-ledger-dev`; databases `telvyn_ledger_dev` + disposable `telvyn_ledger_e2e`. Least-privilege roles via `scripts/db/ledger-dev-bootstrap.sql` + `ledger-dev-grants.sql` (fail-closed identity + whitelist guard, idempotent): `telvyn_migrator` (DDL/owner), `telvyn_ledger_fn` (NOLOGIN, future SECURITY DEFINER owner, no privileges yet), `telvyn_app` (restricted runtime — SELECT/INSERT/UPDATE/DELETE on business tables, SELECT+INSERT only on audit/event tables, no `_prisma_migrations`, no schema CREATE/ownership, no SET ROLE path); **no blanket future-table grants**. E2E separation: `apps/api/vitest.e2e.config.ts` + fail-closed `test/setup-e2e.ts` guard + `test/fixture-db.ts` (app=`telvyn_app`, fixtures=`telvyn_migrator`; CI falls back to `DATABASE_URL`, unaffected). Local vs the isolated cluster: 16/16 migrations, unit **338/338**, E2E **24f/162t** (2 opt-in live-Kamailio skips), restricted-role negatives **12/12**, typecheck/lint/build + **remote CI green**. FK note carried forward: `FraudEvent→Tenant` CASCADE / `LoginAttempt`,`SecurityEvent`→`User` SET NULL — benign for the runtime role (app soft-deletes only); weigh RESTRICT/archival for audit-bearing tables in 13-1B+C. **Ledger models + `ledger_post` remain Phase 13-1B+C (ADR-0022), owner-gated.** Ops recipe: `docs/DEVOPS.md`. |
| 2026-11-26 | **Phase 13-2A COMPLETE — commercial billing architecture OWNER-APPROVED (docs only).** Owner reviewed the BA-01..BA-15 / OB-1 / OB-2 / FIX-03..05 / X-1..X-4 decision register in session and approved it; recorded as **ADR-0022 Amendment 5** + `ROADMAP.md` 13-2A gate + `BILLING.md`. Highlights: tenant-owned BillingAccount (non-null, immutable, no `deletedAt`); platform-only provisioning with explicit permission + step-up + same-tx audit, idempotent, no zero-amount ledger tx; lifecycle ACTIVE/SUSPENDED/CLOSING/CLOSED (CLOSED terminal, CLOSING→ACTIVE allowed); D3 ordered `FOR UPDATE` lock before ledger idempotency; wildcard-excluded financial permissions + maker-checker + `wallet.credit` retired; private ledger-context minting; COA via `LedgerAccount.billingAccountId` + `billing.ledger_account_open` (INSERT grant for `telvyn_ledger_fn` approved at design level only); SECURITY DEFINER read functions; dedicated append-only financial audit; server-side step-up grant + TOTP replay guard; OB-2 dependency gates supersede "before 13-9". ADR-0010 citation relabelled (node/health ADR, no-firehose principle only). Brand accent confirmed as the repo v0.1 tokens (`#0E7490`/`#22D3EE`). No source/test/schema/migration/privilege/CI change; no tests run. **Next: Phase 13-2B implementation — owner authorization required.** |
| 2026-11-26 | **Phase 13-2B S3 — BillingAccount inert DB foundation IMPLEMENTED + VERIFIED locally (not committed).** Owner approved the S1–S9 slice register + order S3→S1→S2→S4→S5→S6→S8→S7→S9 and S3 decisions S3-D1..D4/E, then authorized S3. Branch `feat/phase-13-2b-s3-billing-account-foundation` from `main` `f174394`. Migration `20261126120000_billing_account_foundation` (Prisma model + 2 enums; raw SQL: 2 CHECKs, 2 partial uniques incl. the repo's first expression index, `billing.billing_account_guard` trigger BA001–BA004, REVOKE ALL from PUBLIC/`telvyn_app`); grant scripts exclude the table (`no_runtime_tables`); drift + privilege checks extended; `BillingAccount` added to `TENANT_SCOPED_MODELS`. EXECUTED on the isolated PG18 env (`127.0.0.1:5434`): migration applied to `telvyn_ledger_e2e` + `telvyn_ledger_dev`; `LEDGER_DRIFT_OK` + `BILLING_ACCOUNT_DRIFT_OK` on both; `PRIV_CHECK_OK` as `telvyn_app` on e2e (CI-only `SET ROLE telvyn` probe substituted in-pipe with the local admin — that role exists only in CI); new e2e suite 27/27; full isolated e2e **28 files passed / 2 skipped, 255 tests passed / 2 skipped**; API unit **44 files / 393 passed**; typecheck, build typecheck, lint, `prisma validate` clean; `prisma migrate diff` DB→schema empty. Remote CI NOT RUN (not pushed); web not re-run (untouched). Docs: DATABASE, BILLING, ROADMAP (slice register), CHANGELOG, LEDGER_FOUNDATION ADR-0010 cite. **Next: owner authorization to commit / push / PR S3.** |
| 2026-11-26 | **Phase 13-2B S3 MERGED; S1 financial authorization foundation IMPLEMENTED + VERIFIED locally (not committed).** S3: PR #27 merged (`b36759b` → merge `6fea9fa`); PR CI `45828254359` and post-merge CI #58 `45830151416` observed Success (logs/counts not read). S1: owner approved G1–G4 after a pre-implementation HOLD (grant TTL, migration/privileges, permission identifiers, S1/S2 split). Branch `feat/phase-13-2b-s1-financial-authz` from `6fea9fa`. Code: `wildcardExcluded` flag + enforcement in `grantCovers`/`isAuthorized`/`expandGrants`, `effectivePermissions` (MFA-for-finance) in `TenantGuard`, fail-closed `assertNoWildcardExcludedAssignment` in custom-role creation and member role assignment, `wallet.credit` retired, TOTP replay guard (`User.mfaLastTotpStep`), inert `StepUpService` + `StepUpGrant` (300 s, single-use, DB guard SG001–SG003). Migration `20261127090000_financial_authz_foundation`; grant scripts (`step_up_tables`), drift (`FINANCIAL_AUTHZ_DRIFT_OK`) and privilege checks extended. Existing tests adjusted for the approved behaviour change: `auth.e2e` (login uses the next TOTP step, disable uses a recovery code, new replay assertion), `authz.e2e` (overreach uses `wallet.read`; new: retired `wallet.credit` → 400). EXECUTED on the isolated PG18 env (`127.0.0.1:5434`): migration on `telvyn_ledger_e2e` + `telvyn_ledger_dev`; LEDGER/BILLING_ACCOUNT/FINANCIAL_AUTHZ drift OK on both; `PRIV_CHECK_OK` as `telvyn_app` (CI-only `SET ROLE telvyn` probe substituted in-pipe); new S1 e2e 22/22; full isolated e2e **29 files passed / 2 skipped, 278 tests passed / 2 skipped**; API unit **44 files / 405 passed**; web **39 files / 257 passed**; `pnpm -r typecheck` + `pnpm -r build` (web 19/19 pages) + lint + `prisma validate` clean; `prisma migrate diff` DB→schema empty. Remote CI NOT RUN (not pushed). **Next: owner diff review + S1 commit authorization.** |
| 2026-11-27 | **INC-DB-001 — E2E suite reached native PG 5432 / Redis 6379; INC-DB-001A investigated (read-only), INC-DB-001B fail-closed test safety IMPLEMENTED + VERIFIED locally (not committed).** A bare `vitest run` (default config included E2E with no guard; Prisma `.env` auto-load + `??=` fallbacks) connected to the legacy native services. Owner accepted 001A with qualifications: unauthorized connections confirmed; no pre-existing data loss observed, but reconstruction is incomplete (equal counters do not prove row identity); FMC not inspected; no production impact reported. **13 test tenants left untouched; legacy DB not retired; no recovery authorized.** 001B: unit-only default lane; two-stage guard (Gate A pre-connection allowlist, Gate B post-connection identity + markers); fallbacks removed; guarded `fixture-db`; run-scoped cleanup; CI profile `ci-ephemeral` (ports 55432/56379, marker step). Record: `docs/incidents/INC-DB-001.md`; controls: `SECURITY.md` §E2E target safety, `DEVOPS.md`. Safety-only evidence (INC-DB-001B-PRE, EXECUTED in the separate worktree `fix/inc-db-001b-test-environment-safety` at base `032ee95`, with its own frozen-lockfile install and a freshly generated Prisma client that has no S2 model): API typecheck and lint clean; API unit lane 47 files / 507 tests passed; web 39 files / 257 tests passed; workspace typecheck, lint and production build clean; Gate A refusals of the E2E lane run live (missing profile, protected PostgreSQL and Redis ports, spoofed CI profile, retired override; no socket opened, no test executed). Guarded E2E, clean migration replay, privilege and drift checks, and live lease and marker checks of this change alone: NOT RUN — no approved E2E profile targets a separate disposable instance (owner decision pending). Earlier live guard checks were run from a working tree that also held an uncommitted, separately gated slice and are not counted here. CI changes NOT RUN in GitHub Actions (needs a push). |
| 2026-11-27 | **INC-DB-001B-PRE2 — independent safety-only verification (worktree `fix/inc-db-001b-test-environment-safety`, base `032ee95`; not committed).** Owner authorized a strict `local-verify` profile, one disposable environment and the N2/L1/N1/L11 corrections. N2: worker execution fence (shared advisory lock + per-second lease-session check; SIGKILL on loss because Vitest stubs `process.exit` in workers) and drain refusal of a new run while an earlier run's workers are connected; `pool: "forks"` pinned. N1: Gate B refuses test-role membership in the DB owner role. L1: Gate A refuses URL fragments and repeated query parameters. L11: incident wording corrected. Disposable Compose project `telvyn-inc-db-001b-verify` (PG18 `127.0.0.1:5435` `telvyn_safety_verify`, Redis `127.0.0.1:6382`). EXECUTED locally: clean replay from empty (19 migrations applied, 0 failed, no S2 migration or FinancialAuditEvent), LEDGER/BILLING_ACCOUNT/FINANCIAL_AUTHZ drift OK, PRIV_CHECK_OK, `prisma migrate diff` DB→schema no difference; guarded E2E 30 files passed / 3 skipped, 280 tests passed / 3 skipped; 11 live Gate B / lease negatives refused with unchanged row counts; lease drills A–I + worker-only fence loss passed (bounded post-loss writes: 1 within 136 ms, 4 within 774 ms). An operator error reset the disposable DB once (Prisma shadow-database option); it was recreated and replayed with owner approval. GitHub Actions NOT RUN (no push). Environment retained. |
| 2026-11-27 | **Phase 13-2B S2 reconciled onto `main` (`ac7d361`) and released through PR.** The original S2 working tree (branch `feat/phase-13-2b-s2-financial-audit`, HEAD `032ee95`) was preserved unmodified and checkpointed as `refs/checkpoints/s2-pre-reconcile-20261127`; the S2-only files and documentation hunks were carried into a clean worktree on `feat/phase-13-2b-s2-financial-audit-release`, taking the merged INC-DB-001B (#29) and AUTO-001 (#30) versions of every shared file. Owner decisions F1–F7; open items recorded in `SECURITY.md` / `BILLING.md`. Local evidence (EXECUTED, `local-verify` 127.0.0.1:5435 / `telvyn_safety_verify`): additive migration applied (20 migrations), LEDGER / BILLING_ACCOUNT / FINANCIAL_AUTHZ / FINANCIAL_AUDIT drift OK, PRIV_CHECK_OK, DB→schema `migrate diff` empty (no shadow database); API unit 48 files / 572; web 39 / 257; guarded e2e 31 files passed / 3 skipped, 299 tests passed / 3 skipped (S2 suite 19/19); typecheck, lint, build clean. **Harness finding (follow-up, not S2):** the first full e2e run aborted with `run lease LOST (lock not held by this run)` after 30 of 34 files, with no server-side termination logged; the guard failed closed as designed and an immediate re-run passed. Root cause unconfirmed (suspected client-side reconnect of the pinned lease session). |
| 2026-11-28 | **Phase 13-2B S4 — chart of accounts foundation** implemented on `feat/phase-13-2b-s4-chart-of-accounts` (worktree from `main` `fd0c3d1`) under owner decisions D1–D6 and AUTO-001; verified on the disposable `local-verify` environment and in CI; inert (no runtime EXECUTE). QA-LEASE-001 investigation recorded (false detection suspected, unconfirmed); S2 review registers reconciled. |
| 2026-11-28 | **Phase 13-2B S5 — platform BillingAccount provisioning IMPLEMENTED + VERIFIED** (owner decisions O1–O7). P1 merged first (PR #33). New clean isolated verification profile `verify-clean` (PG 127.0.0.1:5436 / Redis 6383; the retained `local-verify` env with its S4 checksum mismatch left untouched). Migration `20261128150000_billing_account_provisioning`; SECURITY DEFINER `billing.billing_account_provision` with DB-side authority checks + deferred completeness BP010; direct BillingAccount INSERT grant rejected; runtime audit SELECT revoked. EXECUTED on verify-clean: 22/22 migration checksums, all drift blocks + PRIV_CHECK_OK, new S5 E2E 31/31, full E2E lane 34 files passed / 3 skipped, 369 tests passed / 3 skipped, API unit 49 files / 593, web 39 / 257, typecheck, lint, build. Not deployed. |
| 2026-11-28 | **Phase 13-2B S6 — BillingAccount lifecycle + ordered locking IMPLEMENTED + VERIFIED locally** (owner decisions S6-D1..D4 → ADR-0022 Amendment 6). Branch `feat/phase-13-2b-s6-billing-account-lifecycle` from `main` `e6e06ef` (S5 merged, PR #34). Migration `20261128180000_billing_account_lifecycle`; endpoint `POST /v1/platform/billing-accounts/{id}/transitions`; permissions `billing.account.suspend` / `billing.account.close`. EXECUTED on `verify-clean`: 23/23 migration checksums match; every drift block incl. `BILLING_ACCOUNT_LIFECYCLE_DRIFT_OK` and `PRIV_CHECK_OK`; S6 E2E 23/23; full E2E lane 35 files passed / 3 skipped, 392 tests passed / 3 skipped; API unit 50 files / 606 passed; web 39 / 257 passed; typecheck, lint and production build green. QA-LEASE-001: the first full E2E attempt (15:41–15:46) aborted fail-closed with "run lease LOST" after 17 of 38 files, none failing; unit tests and a production build were running on the same machine in that window, but **no evidence links the abort to that load** — cause not established. The guard was not bypassed; the re-run (15:49, nothing else running) passed. Both logs preserved with SHA-256 in `D:\Claude Dev\portal.telvyn-evidence\qa-lease-001\2026-11-28-s6\`. 2026-11-30: owner approved the reason codes and authorized commit / push / PR / PR CI (not merge). |
| 2026-11-30 | **Phase 13-2B S6 MERGED** — PR #35 (commits `75500a1` + `8315ac9`) merged by the owner at 06:41 UTC, `main` = `cd06bb3`. PR CI `typecheck · lint · test · build` job 141675546414 success (4m03s); post-merge CI job 141678520853 success (2m55s); dependency audit (advisory) green on both. Status lines reconciled in a docs-only follow-up. NOT deployed; commercial billing NOT activated; S8 not started. |
| 2026-11-30 | **Phase 13-2B S8 — restricted financial metadata reads IMPLEMENTED + VERIFIED** (ADR-0022 Amendment 7, owner S8 authorization). Worktree `D:\Claude Dev\portal.telvyn-s8`, branch `feat/phase-13-2b-s8-financial-reads` from `main` `0013f12`. Migration `20261130090000_financial_read_foundation` (5 SECURITY DEFINER read functions + 2 owner-only helpers; no table SELECT restored; X-R03 closed); 7 GET endpoints (tenant own-tenant, platform cross-tenant audited); 3 wildcard-excluded MFA-only read keys assigned to no role. Evidence: EXECUTED 2026-11-30 on `verify-clean`: 24/24 migration checksums match the committed migration files; every drift block incl. `FINANCIAL_READ_DRIFT_OK` and `PRIV_CHECK_OK`; S8 E2E 27/27; full E2E lane 36 files passed / 3 skipped, 419 tests passed / 3 skipped (no lease abort); API unit 51 files / 622 passed; web 39 / 257 passed; typecheck, lint, production build and `prisma validate` green. NOT deployed. |
| 2026-11-30 | **Phase 13-3B — financial permission governance + maker-checker IMPLEMENTED + VERIFIED** (ADR-0024 Accepted; ADR-0022 Amendment 11 and ADR-0023 pointers). Worktree `D:\Claude Dev\portal.telvyn-13-3b`, branch `feat/phase-13-3b-financial-governance` from `main` `5f7f10e`. Migrations `20261130210000` + `20261130210100` (ACL correction); NOLOGIN owner `telvyn_fin_gov`; eight governance endpoints; `fin-gov-bootstrap.sql`; TB-RR-1 process-isolation design PROPOSED. Docs updated (ADR index, acceptance §4B + register incl. UI-GOV-001, SECURITY, DATABASE, BILLING, API, DEVOPS, RUNBOOK, ROADMAP, CHANGELOG). Gate evidence EXECUTED (see 13-3B evidence above). Merged via PR #43 (`main` `7962fcd`; PR and post-merge CI green); not deployed; no real-user financial permission; production catalogue empty; Commercial Beta NOT READY. |
| 2026-12-01 | **TB-RR-1 — process isolation IMPLEMENTED + VERIFIED + MERGED** (ADR-0025 Accepted). Worktree `D:\Claude Dev\portal.telvyn-tb-rr-1`, branch `feat/tb-rr-1-process-isolation` from `7962fcd`. Three processes (api / authn / finance), caller assertions, operation-bound step-up attestation, migrations `20261201090000` / `090100` (governance actor serialization) / `090200` (general-runtime TOTP read isolation) / `090300` (security-review fixes: lock order, per-column `User` UPDATE), hardened isolation compose + Dockerfile + secrets script. EXECUTED: replay 35/35, checksums 35/35, 14/14 drift, privilege OK, API unit 62/831, web 39/257, builds, image probe, full guarded E2E single run 547 passed / 3 skipped (runs 1–2 aborted fail-closed — QA-LEASE-001 open), process-isolation 11/11, governance 45/45 incl. RACE-1..5. Acceptance §4C. Merged via PR #44 (`main` `2c243b4`; PR CI 142650652779 + post-merge CI 142678677918 green). Not deployed. |
| 2026-12-02 | **Phase 13-3C — prepaid manual funding IMPLEMENTED** (ADR-0026 Accepted). Worktree `D:\Claude Dev\portal.telvyn-13-3c`, branch `feat/phase-13-3c-prepaid-funding` from `8ec3621`. Migration `20261201120000_prepaid_manual_funding` (36): RR-2 + RR-TXSIG-001 closed for money movement, maker-checker `prepaid.funding.manual` (debit `cash_clearing`, credit `customer_funds`). Security review F1–F4 fixed. Scratch 12 replay 36/36, 15 drift blocks, privilege OK; API unit 884, web 257, builds green. Local E2E not run (verify-clean Gate B refuses two rolled-back attempts — VC-REBUILD-001); E2E in CI. Not deployed. |
| 2026-12-02 | **Phase 13-3C-V — funding verification and completion IMPLEMENTED + VERIFIED.** Worktree `D:\Claude Dev\portal.telvyn-13-3c-v`, branch `feat/phase-13-3c-v-funding-verification` from `1e7f1f5`. verify-clean rebuilt (VC-REBUILD-001 closed; checksums equal git). Migration 37: delivery read grant + retention, DL-1, FA007. Authn-domain delivery worker (TXSIG-DELIVERY-001 PARTIAL, transport `disabled`). V1–V6 verification E2E incl. positive posting. PR #46 CI ids recorded. Full E2E 591 (588 / 3 skipped), unit 894, web 257, builds green; security review no critical / high. Not deployed. |
| 2026-12-02 | **Phase 13-3D — financial balances, history and statements IMPLEMENTED + VERIFIED** (ADR-0027 Accepted). Worktree `D:\Claude Dev\portal.telvyn-13-3d`, branch `feat/phase-13-3d-financial-statements` from `4eecc99`. Migrations 38 (policy + five read definers) and 39 (cursor resolution, platform transaction counts). Governed `billing.balance.read`; web Billing screens. Query plans at 1 / 2k / 20k transactions (acceptance §4F). PR #47 CI ids recorded. Full E2E 609 (606 / 3 skipped), unit 909, web 270, builds green. Security review: no critical / high / medium. Not deployed. |
| 2026-12-03 | **Phase 13-3E — bank reconciliation and financial exception management IMPLEMENTED + VERIFIED** (ADR-0028 Accepted, FUND-RECON-001). Worktree `D:\Claude Dev\portal.telvyn-13-3e`, branch `feat/phase-13-3e-bank-reconciliation` from `34660f1`. Migrations 40–47 (tables, governed PLATFORM keys, definers; set-based import, SoD, readers without JIT, 2,000-row cap, by-id account read). PR #48 CI ids recorded (acceptance §4G). Full E2E 635 (632 / 3 skipped), unit 976, web 284, builds green, scratch 22 replay 47/47. Security review 0 critical / 0 high; medium SoD fixed; RECON-LOCK-001 / RATE / OWNER deferred. Browser OBSERVED; axe NOT RUN. Not deployed. |
| 2026-12-03 | **Phase 13-3E acceptance closure** (ADR-0028 A11, acceptance §4H). Branch `feat/phase-13-3e-acceptance-closure` from `32094dd`; no migration. E2E C9 (DB-boundary SoD), JIT-scope drift rule with before / after plans, staffing minimum, responsive fixes, browser re-check, PR #49 CI ids (incl. post-merge flake). Full E2E 636 (633 / 3 skipped), unit 976, web 284. Evidence synthetic; not deployed. |
| 2026-12-04 | **Launch C0 — test environments and launch control.** PR #50 release verified (`main` `f32a378`; post-merge CI 144966532458 + audit 144966531931 green). Branch `chore/launch-c0-test-environments`: guard protects 5434/6381, retires `local-isolated`, adds `ws-a`/`ws-e` profiles + Compose files + `ws-env.ps1`; `heavy-job.ps1`, `queue.ps1`, `lease.ps1`, `migration.ps1`; `.gitattributes` LF for migrations. EXECUTED: guard unit 78/78, static safety 106/106, API typecheck + lint; tooling self-test 33/33; live guard negatives 16/16 + Gate B MISSING_DB_MARKER on unmarked ws-a; ws-e bootstrapped from empty (47 migrations, checksums 47/47 vs LF blobs, drift 18/18 sections, privilege 5/5), focused E2E 20/20. `telvyn_ws_a` was migrated from a CRLF checkout before the fix (drift R15 fails there) — rebuild needs owner authorization. Full regression NOT RUN (free memory below the 2,500 MB floor). Not deployed. |
| 2026-12-08 | **WS-A 13-3F financial hardening IMPLEMENTED + VERIFIED** (launch Wave 1). Worktree `D:\Claude Dev\portal.telvyn-ws-a`, branch `feat/ws-a-13-3f-financial-hardening` from `6e6a12e`, `main` `3261644` merged in. Migrations 48–53 (`20261210000000`…`000500`): RECON-OWNER-001, receiving-account search, RR-2-AUD-META (FA008 / FA009), RECON-LOCK-001 part 1, EMAIL-VERIFY-001. ADR-0028 A12; ADR-0029 Proposed. EXECUTED: API unit 1,080, web 284, drift 21/21, privilege 6 OK, checksums 53/53, full guarded E2E 669 / 0 failed / 3 skipped. New residuals RR-2-AUD-TESTOP, EMAIL-VERIFY-002. Not deployed. |

## Launch Wave 1 — WS-E security baseline (2026-12-04)

Branch `feat/ws-e-security-baseline` (worktree `portal.telvyn-ws-e`, base `main` `f32a378`); not merged, not
deployed; no migration (still 47).
- DONE (unit-verified): in-range dependency remediation (`pnpm audit` 48 → 14; `next build` passed); fail-closed
  `PermissionGuard` + explicit `@Public` + global `ExplicitAccessGuard`; seven-class route table (210 handlers);
  `/v1/auth` CSRF middleware; trusted-proxy client-IP resolver (`TRUSTED_PROXY_CIDRS`, default none; required in
  production; /8 and /32 breadth limits; IPv6 rate-limit key /64 — reconciled with WS-F's contract);
  S6-D1 ECONNRESET harness fix; ADR-0030 RLS **Proposed**.
- Tests: API unit 1,072 passed / 0 failed (after merging C0 6e6a12e); web unit 284 passed; typecheck + lint clean.
  E2E on profile `ws-e` (EXECUTED 2026-12-04): focused 89/89; full regression 646 passed / 3 skipped (649).
- NEXT (owner/controller-gated): controller integration (WS-E first); RLS prototype (ADR-0030 §9.1).
- *Status update 2026-12-15 (Step 13 docs accuracy):* this branch merged as PR #53 (`3261644`,
  2026-12-08). ADR-0030 has no §9.1; the rollout steps are §9 "Rollout". The RLS prototype was built on
  the separate, unmerged branch `feat/ws-e-rls-prototype` (`88967e2`), and its policies exist only in the
  experimental test DB `telvyn_ws_e`. ADR-0030 stays **Proposed**; RLS is not active on `main`, in CI or
  in any deployed environment. Current RLS state: "Step 13" under "Current phase".
- OPEN: SEC-RLS-001, SEC-DEP-001 (zod 4 / vitest 4 / minimatch 11 majors), F-06 (13 E2E files share the
  ECONNRESET pattern), F-09 (carrier health-check under a read permission), per-environment
  `TRUSTED_PROXY_CIDRS` (WS-F).

## Launch Wave 1 — WS-A 13-3F financial hardening (2026-12-08)

Branch `feat/ws-a-13-3f-financial-hardening` (worktree `portal.telvyn-ws-a`, base `main` `6e6a12e`, `main`
`3261644` merged in); not merged, not deployed. Migrations 47 → 53 (`20261210000000`…`20261210000500`, additive).
- CLOSED on this branch (the 13-3E "Open" list above is historical; these entries close when this branch merges):
  - RECON-OWNER-001 — reconciliation definers owned by NOLOGIN `telvyn_recon_fn`;
  - RR-2-AUD-META — for provision / transition / mint (FA008 / FA009). Documented, not closable in the
    database: `correlationId` is free text; the mint row's `accountStatus` is range-checked, not bound;
  - RECON-LOCK-001 part 1 — import item locks (E2E F4);
  - EMAIL-VERIFY-001 — verification bound in the database (`telvyn_identity_fn`, EV001–EV003).
- Added: keyset receiving-account search for the reconciliation selector (WS-D).
- ADR-0029 (reversal and refund accounting) **Proposed**; owner decisions D1–D12 open; FUND-REV-001 /
  FUND-REFUND-001 not implemented. *Update 2026-12-14:* the owner decided D5 = (c) (originating
  account by default, governed alternative destination as the only exception), D2 = (a) (refuse when
  funds are spent) and D4 = (a) (two-step `refund_payable` + ledger-owned settlement decision); see
  ADR-0029 §"Owner decisions recorded". Also decided: D1 = (a) (full reversal only; wrong amounts are
  reversed and re-funded) and D7 (V1/V4 segregation rules plus (s1)–(s3); a funding's approver may not
  approve its reversal; maker-checker on every amount). D3, D6, D8–D12 stay open; D11 gates
  acceptance; nothing is implemented.
- Tests (EXECUTED 2026-12-08, profile `ws-a`, after merging `3261644`): API unit 1,080 (76 files); web unit 284;
  typecheck and lint clean; DB and Redis markers, 53/53 checksums, drift 21/21, privilege 6 OK; full guarded E2E
  51 files (48 passed / 3 skipped), 672 tests (669 passed / 0 failed / 3 skipped), 372.6 s. Focused E2E
  (2026-12-07, before the merge): 258/259, the one failure (definer pin) fixed in `dcb3be1`, rerun 28/28.
- Deploy prerequisite: rerun `scripts/db/trust-roles-bootstrap.sql` on every long-lived database
  (`telvyn_recon_fn`, `telvyn_identity_fn`) before migrating.
- OPEN (new): RECON-LOCK-001 part 2 (owner decision, ADR-0028 A12; option (a) shared-mode actor locks
  recommended), RR-2-AUD-TESTOP (low), EMAIL-VERIFY-002 (low). Unchanged: RECON-RATE-001, GOV-RATE-001 and the
  rest of the 13-3E open list.
- NEXT (owner-gated): the owner opens the PR; required CI runs the full guarded E2E.

## Wave 2 — fraud remediation F-BC-05..F-BC-08 (2026-12-14)

Owner-authorized (Step 11). Branch `fix/wave2-fraud-fbc-05-08` (worktree `portal.telvyn-fraud-fbc`, base `main`
`52e7e78`), PR #59; not merged, not deployed, no live traffic. Migration 54
`20261214090000_fraud_hold_currency_fingerprint` (additive).
- Before evidence (EXECUTED, CI job 151584792958 on the test-only commit `f1eb90a`): the new regression suite
  `fraud-call-lifecycle-hardening.e2e.test.ts` failed 10/10 against unmodified main code (full E2E 10 failed /
  672 passed / 3 skipped).
- Remediation: creator-owned slot until admission + guarded two-phase transitions (F-BC-05/06), atomic spend
  raise before the row exists (ambiguous creates retired), request fingerprint + 409 `call_key_reused` (F-BC-07),
  currency-carrying holds and per-currency gauges with `CURRENCY_MISMATCH`, legacy holds returned to the legacy
  key (F-BC-08). Independent security review findings 1–6 addressed in the same branch.
- Residual / deferred: response bodies stay as built (`204` for complete/abandon) until OD-C15/OD-C16 decide the
  contract; the routes are still absent from `telvyn.v1.yaml` (F-BC-01); a gauge-release that fails on a Redis
  outage after the database transition leaves the gauge over-counted (fail-safe: more denials); spend keys roll
  with their window, but `fraud:conc:{tenant}` has no TTL, so a lost concurrent decrement persists until an
  operator resets it (RUNBOOK) — an automatic reconcile from admitted ACTIVE holds is a follow-up; a crash
  between slot acquisition and admission also leaves that slot taken (fail-safe); the estimate stays optional on this route (OD-C17
  direction applies to the future prepaid admission gate, not yet built).

## IMG-BASE-001 — PR #60 (Debian 13 slim) reverted (2026-12-14)

- **Merged, then reverted:** PR #60 merged as `d8f2a21` against the owner's hold instruction, and the owner decided
  to revert it.
- **Current base:** `main` is back on the Debian 12 `bookworm-slim` base.
- **Open decisions:** the base image stays an owner decision (distroless evaluation in draft PR #65). EXC-OS-001..006
  are undecided, and no vulnerability exception is approved.
- **Details:** `docs/deploy/IMAGE_REVIEW.md` § "IMG-BASE-001 — merged, then reverted".

## WEB-NEXT16-001 — Next.js 16 upgrade (WS-D, 2026-12-14; MERGED PR #62 `960c131`; ADR-0034 Accepted; not deployed)

- **Status update (2026-12-14):** PR #62 merged 2026-12-14T14:34:23Z as `960c131`; post-merge CI run
  49310512737 passed. The owner accepted ADR-0034 on 2026-12-14, after the merge; the ADR's status line is
  corrected in a docs-only PR, with an acceptance record and the verification evidence.

Branch `feat/ws-d-next16-upgrade` (worktree `portal.telvyn-ws-d-next16`, base `main` `5869730`, 54 migrations; no
migration). ADR-0034 (Proposed) supersedes only the version clause of ADR-0002.
- **Upgrade:**
  - `next` 15.5.29 → **16.5.1** (exact pin);
  - React / React DOM 19.2.8 → 19.3.1;
  - `@types/react` 19.3.3, `@types/react-dom` 19.3.0;
  - `postcss` 8.4.31 → 8.5.23, which closes the four SEC-IMG-POSTCSS-001 advisories in the toolchain.
- **CSP:** `src/middleware.ts` → `src/proxy.ts` (Node.js runtime). The CSP is pinned by the new
  `src/csp.test.ts` and `e2e/csp.spec.ts`.
- **Config:** tracing-exclude keys `"/**"` and `"next-server"`.
- **CI:** `ci.yml` moves from Node 20 (EOL) to Node 22.
- **Evidence and gates:** see `portal.telvyn-launch/checkpoints/WS-D-NEXT16-UPGRADE-2026-12-14.md`. Merge needs
  the 4 required checks and owner acceptance of ADR-0034.

## Step 13 P1 — funding reversal / refund non-posting prerequisites (WS-A, 2026-12-15; PR #72 merged 2026-12-19 as `720cc11`; not deployed)

- **Scope (owner authorization):** only non-posting prerequisites that assume no open accounting policy.
  Branch `feat/s13-fin-nonposting-prereqs` (worktree `portal.telvyn-s13-fin-impl`, synced with `main` after
  PR #67 merged 2026-12-19).
- **Implemented (inert), migration 55 `20261216000000`:**
  - N2: one reversal per original (unique partial index).
  - N3, structural part: `funding_reversal_original_check`.
  - N5: the D7 separation-of-duty helpers (reversal, refund, (s1)–(s3)).
  - N6: the four provisional reversal / refund purposes need an out-of-band confirmation in the database;
    core digest without the reason / evidence fields (Q12.2 open); not public purposes.
  - The helpers have no caller and no runtime EXECUTE.
- **Skipped:**
  - N4: `billing.funding.reverse` / `billing.refund.manual` are named only in Proposed ADR text.
  - FA006 extension: it touches the live audit guard on the funding path.
- **Still blocked:**
  - N1 (D11).
  - N3b (blocked on Q12.2, Q3.5 and, for refunds, Q6.3).
  - N4b (owner approval of names).
  - N7 / N8 (D6).
  - N9 / N10 (acceptance of E1 / E4).
  - N11 (D9).
  - Every posting slice (D11 and ADR-0029 Accepted).
  - The purpose names await owner confirmation of the ADR-0029 V1 naming.
- **State:** no reversal or refund capability exists. When PR #72 merges, `main` has 55 migrations.
  *Update 2026-12-20:* merged as `720cc11` (post-merge CI 50539050196: success); `main` has 55 migrations.
- **Pending:** the SECURITY.md purpose-list update. `docs/SECURITY.md` is leased to ws-e; the text is in the
  PR #72 body. *Update 2026-12-20:* added by the Step 13 docs-sync PR (SECURITY.md, prepaid manual funding
  section, RR-TXSIG-001).

## TEL-06 — routing target validation (Step 13, 2026-12-19; PR #77 merged 2026-12-19 as `58b9b93`; not deployed)

- Owner authorization: investigation + minimal remediation consistent with accepted routing policy
  (`STEP13-OWNER-DECISIONS-2026-12-19.md` § TEL-06).
- **Remediated (PROPOSED contract + EXISTING input validation):** edge-control proposal targets are htable
  references only (`uri` dropped, `targetRef` bounded, E.164 `egressNumber`); SIP trunk `host`/`sipUri`
  reject never-routable hosts, URI headers and userinfo passwords. No migration (still 54 at the time; migration 55 later came from PR #72); no API shape change.
- **Open:** F-S13-TEL-08 (per-target fraud evaluation of the effective routed destination; TS-09 design
  requirement, implemented with the edge-gateway slice), F-S13-TEL-09 (private-range trunk endpoints —
  owner decision; also re-validate stored trunk hosts where engine/htable config is compiled). No SIP
  edge exists; nothing is dialled; Commercial Beta NOT READY.

## Step 14 contracts — call identity, lifecycle, CDR (TS-03/04/05; 2026-12-20; PROPOSED, not implemented)

- Owner authorized Step 14 value-free slices on 2026-12-20. Contract-first proposals only:
  `docs/contracts/proposals/call-identity.v1.proposal.yaml`, `call-lifecycle.v1.1.asyncapi.yaml`,
  `cdr-events.v1.1.asyncapi.yaml`; CI guard `apps/api/src/telecom/call-cdr-contracts-proposal.guard.test.ts`.
- Not in `telvyn.v1.yaml`, no generated client, no runtime code, no migration. ADR-0032 / ADR-0033 stay Proposed.
- Pending parameters (named, no value): `TELVYN_LEG_NS` (+ separator, F-S13-TEL-07), `EVENT_GAP_BUFFER_WINDOW`
  (OD-B05), `CDR_CLOCK_SKEW_TOLERANCE`, `LATE_RECORD_WINDOW` / `LATE_RECORD_PERIOD_CLOSE_TREATMENT` (OD-C09),
  `MAX_CALL_DURATION` (Q11), `RESERVATION_WINDOW` (Q3/Q10, OD-C05/OD-B06), `CDR_RETENTION` (OD-C13),
  `SPOOL_HIGH_WATER_MARK` (P-6), `SIP_ATTRIBUTE_DIGEST_INPUT` (ADR-0033 §1 / TS-01 lab).
