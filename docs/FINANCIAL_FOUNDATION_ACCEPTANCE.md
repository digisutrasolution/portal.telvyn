# Financial foundation — S9 acceptance and closure (Phase 13-2B)

Date: 2026-11-30. Baseline `main` = `b99002a` (S7 merged, PR #40). Scope: integrated verification of
slices S3, S1, S2, S4, S5, S6, S8, S7 against ADR-0022 (Amendments 1–8). Authorized by the owner's S9
instruction (2026-11-30). **Not deployed. No financial permission is assigned to a real user. Commercial
billing, live telecom and production are not activated.**

Evidence labels: **EXECUTED** (run in this slice, counts below), **CI** (GitHub Actions run, fresh
migration replay), **SOURCE-INSPECTED**, **INFERRED**.

> **Phase 13-3A update (2026-11-30, ADR-0023).** FIN-TRUST-001/002/003 were remediated as a
> **credential** boundary (three least-privilege runtime identities, owner-only protected authority,
> catalogue-keyed single-use posting authorization, mandatory posting audit). Per-finding evidence and
> the residual risks are in **§4A**; §1 and §5 carry the updated status. §4 is kept as the historical
> S9 record. Slice names in §7 are superseded: 13-3A = trust-boundary remediation (this update),
> 13-3B = maker-checker governance, 13-3C = counterparty treatment + first catalogued operation.

## 1. Verdicts

| Verdict | Result |
|---|---|
| **Financial foundation (13-2) — inert, as designed** | **ACCEPTED WITH CONDITIONS.** Every BA-01..BA-15 control required *before 13-3* exists and is verified on the normal application path. The conditions are the open trust-boundary findings below; they do not affect the foundation's correctness for an honest application, but they are mandatory gates before any money moves. |
| **Commercial activation readiness (13-3 posting / production)** | **NOT READY — BLOCKED.** FIN-TRUST-001/002/003, production RLS, SEC-DEP-001, financial-permission governance and the 13-3 posting matrix must be resolved first (§5). |
| **13-3A trust boundary (FIN-TRUST-001/002/003)** | **REMEDIATED for credential compromise (B2–B4); NOT for application-process compromise (B5, RR-1).** The production catalogue is empty and no posting can be authorized (TB-R11). Commercial activation stays **NOT READY**: maker-checker (13-3B), counterparty treatment (13-3C), TB-RR-1 decision, SEC-RLS-001, SEC-DEP-001, OPS-READ-001/OPS-POOL-001 and the owner decisions in §5 remain open. |

## 2. Requirements-to-evidence acceptance matrix

Classification: **IV** implemented and verified · **IL** implemented with limitations · **DA** deferred by
approved architecture · **OSF** open security finding · **NV** not verified · **BL** blocked.

| Req | Requirement (ADR-0022) | Class | Evidence |
|---|---|---|---|
| BA-01 | Non-null immutable tenant owner, CUSTOMER/RESELLER, FK RESTRICT; foreign id → 404 | IV | S3 guard BA001/BA004 (`BILLING_ACCOUNT_DRIFT_OK`); S8 E2E identical 404; S7 E2E foreign/unknown → `ACCOUNT_NOT_FOUND` |
| BA-02 | Unique immutable account number, label/default uniqueness, successor lineage | IV / DA | S3 partial uniques + guard; account-number *format* = open owner value (fixture format only) |
| BA-03 | Platform-only, explicit permission, step-up, atomic idempotent provisioning, same-tx audit, ledger accounts in same tx, no zero-amount posting | IL | S5 E2E + BP001–BP010; limitation: FIN-TRUST-002/003 (runtime can forge step-up/authority) |
| BA-04 | Immutable currency; linked ledger accounts share it; no JS-number money | IV | S4 link guard; S7 binding refuses other currency (E2E); `money.ts` BigInt micros (unit) |
| BA-05 | Immutable mode; PREPAID only provisioned | IV / DA | S3 guard; POSTPAID (13-4) deferred |
| BA-06 | ACTIVE/SUSPENDED/CLOSING/CLOSED; CLOSED terminal; closure checks under lock | IL | S6 E2E matrix, BA002, BL008 (zero balance); reservations / open invoices checks DA (13-3/13-7); refund-vs-forfeit open owner value |
| BA-07 | Ascending-id `FOR UPDATE`, lock before posting, re-check under lock, bounded retry | IV | S6 lock primitive (2 s, 3 retries, 503); S7 E2E: lock held for the minting tx, `55P03` → `ACCOUNT_BUSY`, concurrent lifecycle change waits and is seen by the next mint (S9 test) |
| BA-08 | Wildcard-excluded financial keys; MFA to hold; no auto-grant; governed assignment with step-up; maker-checker | IL / OSF | S1 exclusion (unit + E2E owner `*` refused); assignment path fails closed (G4/P1). **Governed assignment/delegation not implemented** (OSF-GOV-001); maker-checker DA (first manual-funding / adjustment op) |
| BA-09 | Private minting service; architecture test + lint; full authorization in the posting tx | IL | S7: single producer (arch test + ESLint probe), DB re-verification, bound single-use context, audited decision; limitation FIN-TRUST-001 (direct `ledger_post`) |
| BA-10 | `LedgerAccount.billingAccountId`, `ledger_account_open`, per-account tenant ledger accounts | IV / DA | S4 drift + E2E; platform / prepaid platform accounts DA (before 13-3) |
| BA-11 | Posting-matrix framework; entries approved per operation | DA | **No entry approved.** Production operation catalog empty (S7 arch test + E2E `UNKNOWN_OPERATION`) |
| BA-12 | SECURITY DEFINER read functions; masked projections; no runtime ledger SELECT | IL | S8 E2E 31, drift masks; balances/statements DA (before 13-3); per-caller rate limit open (OPS-READ-001) |
| BA-13 | Tenant scoping; no runtime BillingAccount privilege (Amendment 6); RLS deferred | IL / OSF | Privilege probes (S9 E2E + `PRIV_CHECK_OK`); **RLS not implemented** (SEC-RLS-001) |
| BA-14 | Append-only same-tx financial audit; fail closed; denials recorded | IL | S2/S5/S6/S7 E2E; append-only trigger; limitation: runtime can INSERT arbitrary audit rows (FIN-TRUST-003); X-R06 open |
| BA-15 | Server-side step-up bound to session/actor/tenant/purpose; single-use; TOTP replay guard | IL / OSF | S1/S5/S6/S7 E2E; **FIN-TRUST-002** (grant manufacturable by the runtime role) |
| X-1 | No `deletedAt` on BillingAccount | IV | S3 schema |
| X-4 | Fraud plane money as BigInt before billing↔fraud integration | DA | Separate task, not done |
| Ledger 13-1 | Balanced, immutable, exact micros, idempotent, one tenant per tx | IV | `LEDGER_DRIFT_OK`; ledger E2E; S9 probe: unbalanced and cross-tenant refused, direct leg UPDATE → 42501 |
| S7 | Context provenance, lifetime, single use, tx / currency / account binding | IV | Unit (posting + service) and E2E (other tx, finished tx, currency, foreign account, reuse) |
| — | Positive end-to-end posting through a minted context | NV (gate) | Impossible without an approved matrix entry and a second account category; **mandatory gate for the first 13-3 operation** |

## 3. S7 truncated-prompt reconciliation

| Omitted S7 requirement | Status | Evidence |
|---|---|---|
| Actual transaction provenance | IV | `isTrackedTransaction` + `assertLiveTransaction` before minting; binding to the exact tx client |
| Context lifetime / single use | IV | Registry delete before DB use; finished-tx and reuse refused (unit + E2E) |
| Cross-transaction / cross-operation rejection | IV | Other tx refused; operation fixed in the context and fingerprint, one context per mint |
| Deterministic account locking | IV | BA-07 primitive inside `ledger_context_authorize`; NOWAIT probe 55P03 |
| Concurrent lifecycle changes | IV (added in S9) | Concurrent status change blocks until the minting tx ends; next mint refused |
| Retry and rollback | IV / by design | Mint does not retry (outermost operation service retries per S6-D1); rollback undoes audit + grant consumption (E2E) |
| Ledger adapter integration | IL | Binding enforced before `ledger_post`; positive post deferred (gate) |
| Financial audit atomicity | IV | ALLOWED in caller tx (rolls back); DENIED own tx |
| Ledger transaction ownership (X-R06) | OSF → 13-3 | Binding limits legs to the account's ledger accounts; writer cannot verify a supplied `ledgerTransactionId` |
| Database privileges / restricted-role negatives | IV | `LEDGER_CONTEXT_DRIFT_OK`, `PRIV_CHECK_OK`, S9 privilege inventory test |
| Full regression and migration evidence | IV | §6 |
| Outstanding security register | Done | §5 |
| Absence of commercial posting callers | IV | Architecture test: no production `mintLedgerContext` / `postInTransaction` / `post(ctx` caller |

## 4. Trust-boundary assessments (EXECUTED — `test/financial-trust-boundary.e2e.test.ts`)

Threat actors: **(a) ordinary authenticated user** — HTTP only; **(b) application compromise** (code
execution in the API process) and **(c) runtime credential compromise** (`telvyn_app` password / pooled
connection) — for the database these two are equivalent: both act as `telvyn_app`.

Effective `telvyn_app` privileges (recorded by the test): EXECUTE on `billing.ledger_post`,
`billing_account_provision`, `billing_account_transition`, `ledger_context_authorize` and the S8 read
functions; INSERT on `FinancialAuditEvent`; SELECT/INSERT and UPDATE(`consumedAt`) on `StepUpGrant`; full
DML on `User` (incl. `mfaEnabled`), `Session`, `Membership`, `MembershipRole`, `Role`, `RolePermission`,
`Permission`; **no** privilege on `BillingAccount`, `BillingAccountTransition`, `LedgerAccount`,
`LedgerTransaction`, `LedgerLeg`, `IdempotencyKey`.

| ID | Finding | Severity | Who | Proven behaviour (rolled back) |
|---|---|---|---|---|
| FIN-TRUST-001 | Direct `billing.ledger_post` bypasses minting, permission, MFA, step-up and audit | **Critical for activation** (no exposure while inert: no funds, no tenant posting UI) | (b)(c) | Balanced posting between two ledger accounts of one tenant returned a transaction id with zero audit events. Still enforced: one tenant per ledger tx, balance, immutability, no direct row writes (42501). |
| FIN-TRUST-002 | Step-up grants manufacturable without TOTP (INSERT + UPDATE `consumedAt`) | **High** | (b)(c) | A manufactured grant satisfied `billing_account_transition`'s step-up check. |
| FIN-TRUST-003 *(new in S9)* | Authority tables every DEFINER re-verification reads (role, permission, membership, `mfaEnabled`) are runtime-writable | **High** | (b)(c) | Self-assigned `billing.account.suspend` + MFA flag, then a full S6 suspension incl. the runtime-written ALLOWED audit event passed every commit-time invariant (`SET CONSTRAINTS ALL IMMEDIATE`). |

None is reachable by (a): every HTTP financial path requires a TOTP-backed step-up and server-derived
authority (S5/S6/S7 suites). WeakSet provenance, TypeScript, ESLint, caller-settable GUCs and the
DEFINER re-checks do **not** mitigate (b)/(c); future RLS alone would not either, while the runtime role
can write the tables the policies read.

**Remediation architecture (PROPOSED — needs owner approval; material trust-boundary redesign, not done):**
1. **Separate financial database identity.** A dedicated login role (e.g. `telvyn_fin`) used only by a
   financial worker/service process with its own credential; `telvyn_app` loses EXECUTE on
   `ledger_post`, provisioning, transition and minting functions (FIN-TRUST-001).
2. **Step-up issuance outside the runtime role.** Grants written only by a SECURITY DEFINER issuance
   function executable by the financial identity (or an auth service identity) after TOTP verification
   in that process; `telvyn_app` loses INSERT/UPDATE on `StepUpGrant` (FIN-TRUST-002).
3. **Authority integrity.** Financial-key role assignments recorded through a governed, audited DEFINER
   path with maker-checker (also closes OSF-GOV-001); financial functions trust only assignments made by
   that path (e.g. a separate `FinancialRoleAssignment` table the runtime cannot write); MFA state changes
   for financial-key holders audited and re-verified (FIN-TRUST-003).
4. **RLS (ADR-0005)** as defence in depth once (1)–(3) remove runtime write access to what policies read.

**Acceptance criteria:** the S9 characterization tests are inverted and pass — as `telvyn_app`,
`ledger_post`, financial DEFINER functions, `StepUpGrant` writes and financial-key `RolePermission` writes
all fail with 42501; the financial identity can perform them only through the governed path; drift + CI
privilege checks encode the new ACLs; full regression green.

## 4A. Phase 13-3A remediation (EXECUTED — ADR-0023; `test/financial-trust-boundary.e2e.test.ts`)

**Architecture.** Three runtime LOGIN identities, all `NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS
NOREPLICATION NOINHERIT`, no memberships, created by `scripts/db/trust-roles-bootstrap.sql` (admin, never a
migration): `telvyn_app` (general), `telvyn_authn` (MFA state + step-up issuance), `telvyn_finance`
(financial execution + audit). Definer owner `telvyn_ledger_fn` (NOLOGIN); schema owner `telvyn_migrator`.
Migrations `20261130190000_financial_trust_boundary` and `20261130190100_trust_boundary_audit_read_scope`
(additive). This is a credential boundary inside one API process, **not** process isolation (RR-1).

**DB identity / privilege matrix (EXECUTED: drift `TRUST_BOUNDARY_DRIFT_OK`, `PRIV_CHECK_OK`, E2E):**

| Capability | `telvyn_app` | `telvyn_authn` | `telvyn_finance` | owner (`telvyn_migrator`) |
|---|---|---|---|---|
| EXECUTE `ledger_post` | — (42501) | — | yes, but LG040 without this transaction's authorization | yes (fixtures only) |
| EXECUTE `ledger_context_authorize` v2 / provision / transition | — | — | yes | — (inert S7 8-arg signature: owner only) |
| SECURITY DEFINER functions executable | the 5 S8 reads | none | exactly the 4 above | — |
| `StepUpGrant` | none | SELECT, INSERT (guard: authn only) | SELECT, UPDATE(`consumedAt`) (guard: finance only) | all |
| `FinancialAuditEvent` | none | none | INSERT only (guard) | all (append-only triggers) |
| `FinancialOperation` / `LedgerPostingAuthorization` | none | none | none | write (catalogue empty in migrations) |
| `User` MFA columns | table DML, MFA columns refused (AZ010) | UPDATE of the 4 MFA columns only | none | all |
| `MfaRecoveryCode` | DML refused (AZ011) | SELECT/INSERT/DELETE, UPDATE(`usedAt`) | none | all |
| `Permission`/`Role`/`RolePermission`/`MembershipRole`/`Membership` | DML; protected (`^billing\.`) authority refused (AZ001–AZ005) | none | none | all (governance today) |
| Ledger tables | none | none | none | owner |
| `SET ROLE` to any other role | refused | refused | refused | — |

**Per finding:**

| ID | Original evidence (S9, executed) | Corrective control | Negative regression evidence (13-3A) | Remaining limitations |
|---|---|---|---|---|
| FIN-TRUST-001 | `telvyn_app` posted a balanced transaction between two ledger accounts of one tenant via `billing.ledger_post` with self-set `app.*` settings; zero audit events. | TB-R2 revokes EXECUTE from `telvyn_app`; TB-R7 database catalogue (empty); TB-R8 authorize v2 records a single-use `LedgerPostingAuthorization` bound to `pg_current_xact_id()`, operation, actor, account, tenant, currency and ledger accounts; TB-R9 `ledger_post` requires and consumes it (LG040); TB-R10 deferred LG041 refuses COMMIT without an ALLOWED audit event referencing the transaction. `app.*` settings are secondary consistency checks only. | `telvyn_app` → 42501; `telvyn_finance` with self-set settings and a fabricated id → LG040; finance cannot insert authorization/catalogue/ledger rows or disable LG041 (42501); `prepaid.funding.manual` → LC007, production catalogue count 0; authorization from another transaction → LG040; legs outside the set, other operation, other actor, second use → LG040; authorized posting without audit → LG041 (control with audit passes `SET CONSTRAINTS ALL IMMEDIATE`); tenant/balance invariants unchanged; definer inventory per identity exact (E2E + drift). | RR-1 (a compromised process can do what the application can — but even then only through a catalogued operation, a same-transaction authorization and an audit row); platform-owned/actor-less postings cannot be authorized at all (fail closed until 13-3C); no positive authorized posting is possible (TB-R11 — ledger invariants are tested with owner fixtures in the reserved `e2e_fixture.` namespace, refused by drift on unmarked databases). |
| FIN-TRUST-002 | `telvyn_app` inserted a `StepUpGrant`, stamped `consumedAt` and satisfied `billing_account_transition`. | TB-R5: issuance only by `telvyn_authn` (privilege + `step_up_grant_issuer_guard`), after `MfaService` verifies TOTP under the replay guard; consumption only by `telvyn_finance` (`step_up_grant_consumer_guard`) inside the financial transaction; TB-R4 MFA state only by `telvyn_authn`. Recovery codes remain excluded from step-up. | `telvyn_app` insert/read/consume → 42501; finance insert → 42501; authn consume → 42501; authn executes no financial function (42501); the S9 end-to-end chain fails at every step (AZ010, AZ002, AZ003, 42501, 42501); owner-issued grant for a non-MFA, non-key user → BL001/BL002; S1 suite: real TOTP issuance on authn + consumption on finance, single use, binding, rollback, replay. | RR-2: `telvyn_finance` can consume a genuine grant issued to a real operator within its 300 s life (same actor/tenant/purpose) and write audit rows; RR-3: `telvyn_authn` can mint grants (TOTP is verified in the application — the secret is encrypted with an application key, so the database cannot verify it). Nothing `telvyn_app` can write is treated as proof of MFA. |
| FIN-TRUST-003 | `telvyn_app` created a role with `billing.account.suspend`, assigned it, set `mfaEnabled`, and passed every DEFINER re-check of a suspension incl. a runtime-written audit row. | TB-R3 guard triggers (AZ001–AZ005) refuse, for every identity but the owner, any grant of protected (`^billing\.`) authority: permission create/rename/delete, role-permission and membership-role grants, updates of key-holding roles, membership identity changes. TB-R4 AZ010/AZ011 for MFA state and recovery codes. Unit parity test: TS wildcard-excluded set ≡ `^billing\.`. No runtime assignment path until 13-3B. | Every protected write as `telvyn_app` refused with its SQLSTATE (E2E + CI priv check); authn/finance hold no authority-table write (42501); non-financial administration (role create, plain permission, assignment, rename) and removal of protected authority still work; authn can change MFA state (positive control). | RR-4: `telvyn_app` can still impersonate users for non-financial purposes (sessions, credentials) and re-activate a suspended membership/user; reaching financial authority additionally needs that real holder's TOTP. No real user holds a protected key. Maker-checker governance is 13-3B (fail closed until then). |

**Authentication / administration compatibility (EXECUTED):** login with TOTP, MFA enroll/enable/disable,
recovery-code login, step-up issuance (TOTP only), lifecycle and provisioning over HTTP, non-financial
role administration and the P1 role-escalation fix — covered by the guarded E2E run (§6, 13-3A row).
RLS is **not** claimed to fix any of the three findings (SEC-RLS-001 stays open).

## 5. Security and production-activation register

| ID | Finding | Severity | Component | Phase | Acceptance criteria | Activation impact |
|---|---|---|---|---|---|---|
| FIN-TRUST-001 | Direct `ledger_post` by runtime role | Critical (activation) | DB ACL / ledger | 13-3A | §4 criteria | **REMEDIATED (13-3A, §4A)** for B2–B4; residual RR-1 |
| FIN-TRUST-002 | Step-up grant manufacture | High | `StepUpGrant` ACL | 13-3A | §4 criteria | **REMEDIATED (13-3A, §4A)**; residual RR-2/RR-3 |
| FIN-TRUST-003 | Runtime-writable authority tables | High | authz tables / DEFINER trust | 13-3A | §4 criteria | **REMEDIATED (13-3A, §4A)** fail-closed; residual RR-4; governance = 13-3B |
| TB-RR-1 | One API process holds all three credentials + the MFA key (ADR-0023 RR-1) | High (activation) | architecture | Before commercial activation | Owner decision: separate auth/finance processes with separately held credentials (and KMS/HSM for the TOTP key), or explicit risk acceptance | **Blocks** commercial activation until decided |
| PLATFORM-POST-001 | Platform-owned / actor-less postings cannot be authorized (authorization requires tenant, account, actor) | Info (fail-closed) | ledger | 13-3C | Approved counterparty treatment + catalogue row | Blocks the first posting operation |
| OSF-GOV-001 | No governed assignment/delegation of financial keys (provision, suspend, close, 3 read keys) | High (operational) | RBAC | 13-3B | Maker-checker, step-up, audited assignment; no self-assignment; holding ≠ delegating; a DEFINER path owned by a dedicated NOLOGIN role recognised by the TB-R3 guards | **Blocks** (since 13-3A the database refuses every non-owner assignment — fail closed) |
| X-R06 / M-R07 | Audit cannot verify a supplied `ledgerTransactionId` | Medium | audit writer | First 13-3 posting op | Ledger tx id taken from the same-tx posting result only, verified in DB | Blocks that op |
| SEC-RLS-001 | Production RLS (ADR-0005) | High | DB | Before production | Policies on tenant tables; tested | **Blocks production** |
| SEC-DEP-001 | 44 advisories (4 critical, 18 high) | High | dependencies | Before Commercial Beta | No exploitable critical/high in production deps | **Blocks Beta** |
| QA-LEASE-001 | E2E lease false detection (intermittent) | Low (reliability) | test harness | Ongoing | Root cause found; no false aborts in N runs | None (CI evidence) |
| OPS-READ-001 | No per-caller rate limit on financial reads | Medium | API | Before activation | Per-actor limit, 429, tested | Blocks activation |
| OPS-POOL-001 | Connection-pool sizing unreviewed | Medium | infra | Before production | Sized pool + load test | Blocks production |
| OPS-READ-002 | Overload tested only locally (150+75 → 503, 0×500) | Low | API | Before production | Load test in staging | Production |
| LIFECYCLE-POLICY-001 | Transition-specific reason codes | Low | S6 contract | Before commercial lifecycle use | Owner-ratified edge mapping | Commercial lifecycle |
| CLOSE-OBL-001 | Closure obligations (reservations, open invoices) | Medium | S6 closure | 13-3 / 13-7 | Checked under lock | Closure of funded accounts |
| POL-REFUND-001 | Refund vs forfeit at closure | Owner decision | policy | 13-8 / Phase 15 | Owner decision recorded | Closure of funded accounts |
| CI-NODE20 | Node 20 actions deprecation | Low | CI | Maintenance | Actions upgraded | None |
| ENV-CHK-001 | Historical local-verify S4 checksum differs (applied pre-fix) | Low (env-only) | local-verify DB | None (preserved) | Not used as evidence; CI replay authoritative | None |
| M-R02 | IP / user-agent retention policy | Owner decision | audit | Before production | Decision recorded | Production |

**Checksum note (EXECUTED):** on `verify-clean` all 25 applied checksums equal the committed migration
content — 4 byte-identical to the LF blobs and 21 equal to their CRLF rendering (applied from Windows
checkouts). No migration content differs; CI replays LF blobs into an empty database.

## 6. Acceptance gate evidence (EXECUTED locally on `verify-clean`, 2026-11-30; CI below is separate)

Recorded in `PROJECT_STATE.md` with exact counts and exit codes for this slice, and in the S9 PR's CI run
(fresh migration replay). Local counts are not CI evidence.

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
authz 15; workspace typecheck, lint and production build; web 39 files / 257 tests. Skips by design (X-R08). CI evidence for 13-3A: the 13-3A PR run and its post-merge run.

## 7. Phase 13-3 plan (PROPOSED — not implemented, needs owner authorization)

**Goal:** the first prepaid money movement, behind every control above.

**Prerequisites (in order):**
1. FIN-TRUST-001/002/003 remediation (§4) — separate architecture approval + slice.
2. OSF-GOV-001 governed financial-key assignment with maker-checker.
3. Owner decisions: prepaid posting-matrix entry for the first operation (BA-11 fields), platform
   chart of accounts (category, normal balance, ownership), dual-control threshold, account-number format.
4. Verify LG004 treatment of platform counterparty legs (tenant + platform accounts in one ledger
   transaction) — architecture check before the matrix entry.
5. Balance read function (BA-12, before 13-3) and available-balance check under the account lock.

**Proposed first approved posting operation:** `prepaid.funding.manual` — platform operator records an
off-platform prepaid payment: debit a platform `cash_clearing` (ASSET) account, credit the tenant
`customer_funds` (LIABILITY) account; PLATFORM scope; new wildcard-excluded key `billing.funding.manual`;
**maker-checker** (requester ≠ approver, BA-08); step-up per action; ACTIVE or SUSPENDED (cure allowed,
BA-06); idempotency per request; reversal by a linked reversing posting; audit with the ledger tx id taken
from the same-tx result (closes X-R06 for this op). *Accounting treatment is a proposal for owner approval,
not accepted.*

**Slices:** 13-3A matrix + platform accounts (design, owner approval) → 13-3B trust-boundary remediation →
13-3C governed key assignment + maker-checker → 13-3D balance read function → 13-3E first posting operation
with the **mandatory positive end-to-end posting test** → 13-3F wallet projection (prepaid balance view) →
13-3G closure.

**V0.7 Commercial Beta prepaid critical path (PROPOSED):** 13-3B → 13-3C → 13-3A → 13-3D → 13-3E → SEC-DEP-001
→ SEC-RLS-001 → OPS-READ-001/OPS-POOL-001 → Phase 15 payment rail (or manual funding only for Beta) →
usage charging (13-5 reservations + Phase 14 rating) → staging deployment and load test.

**Estimates (INFERRED, engineering effort at the observed slice cadence, excluding owner decision time):**
13-3A 0.5–1 day · 13-3B 2–3 days · 13-3C 1.5–2 days · 13-3D 0.5–1 day · 13-3E 1.5–2 days · 13-3F 1 day ·
13-3G 0.5 day → **13-3 ≈ 8–11 working days**. V0.7 Beta additionally needs SEC-DEP-001, RLS, rate limiting,
a payment rail decision and usage charging: **≈ 5–8 weeks** total, dominated by Phase 14/15 scope.
