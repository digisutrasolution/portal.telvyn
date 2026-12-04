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
>
> **Phase 13-3B update (2026-11-30, ADR-0024).** Financial permission governance and maker-checker are
> **implemented + verified on branch `feat/phase-13-3b-financial-governance`** — not deployed. Every
> `billing.*` key is now effective only through an ACTIVE `FinancialPermissionAssignment`; OSF-GOV-001 is
> remediated by this slice **with gate evidence** (§4B). No financial permission is assigned to a real
> user; the production posting catalogue is still empty; TB-RR-1 remains mandatory before commercial
> activation; Commercial Beta is NOT READY.
>
> **TB-RR-1 update (2026-12-01, ADR-0025).** Authentication and financial process isolation is
> **implemented + verified and merged (PR #44, `main` `2c243b4`; PR and post-merge CI green)** — not deployed (§4C). Commercial
> Beta remains NOT READY.
>
> **Phase 13-3C update (2026-12-02, ADR-0026).** The first catalogued money-moving operation,
> `prepaid.funding.manual` (maker-checker manual funding of a PREPAID account from a verified bank
> transfer), is **implemented** on branch `feat/phase-13-3c-prepaid-funding` — not deployed, not
> commercially active (§4D). RR-2 and RR-TXSIG-001 are closed for money movement; PLATFORM-POST-001,
> POL-REFUND-001 and X-R06 (for this operation) are closed. Commercial Beta remains NOT READY.

>
> **Phase 13-3C-V update (2026-12-02).** 13-3C merged (PR #46, `main` `1e7f1f5`; PR CI 142943462223, post-merge
> CI 142954306929). Verification and completion (§4E): `verify-clean` rebuilt (VC-REBUILD-001 closed); the
> authentication-domain delivery worker (TXSIG-DELIVERY-001 PARTIAL — production transport owner-gated);
> DL-1 deterministic approval lock order; FA007 change-bound audit (RR-2-AUD narrowed). Positive posting and
> 19 negative / concurrency / rollback cases EXECUTED through real services. Not deployed; Commercial Beta
> remains NOT READY.
>
> **Phase 13-3D update (2026-12-02, ADR-0027).** 13-3C-V merged (PR #47, `main` `4eecc99`; PR CI 143024281130,
> post-merge CI 143031431211). Read-only ledger-derived balances, transaction history and on-demand statements
> behind the governed key `billing.balance.read` (§4F). Not deployed; Commercial Beta remains NOT READY.
>
> **Phase 13-3E update (2026-12-03, ADR-0028).** 13-3D merged (PR #48, `main` `34660f1`; PR CI 143616479517,
> post-merge CI 143628427361). Bank reconciliation and financial exception management: manual CSV bank evidence
> matched one-to-one, by maker-checker, to APPROVED, ledger-verified funding, with no ledger effect (§4G). Not
> deployed; Commercial Beta remains NOT READY.
## 1. Verdicts

| Verdict | Result |
|---|---|
| **Financial foundation (13-2) — inert, as designed** | **ACCEPTED WITH CONDITIONS.** Every BA-01..BA-15 control required *before 13-3* exists and is verified on the normal application path. The conditions are the open trust-boundary findings below; they do not affect the foundation's correctness for an honest application, but they are mandatory gates before any money moves. |
| **Commercial activation readiness (13-3 posting / production)** | **NOT READY — BLOCKED.** FIN-TRUST-001/002/003, production RLS, SEC-DEP-001, financial-permission governance and the 13-3 posting matrix must be resolved first (§5). |
| **13-3C prepaid manual funding (ADR-0026)** | **IMPLEMENTED (§4D); NOT deployed, NOT commercially active.** First catalogued money-moving operation `prepaid.funding.manual` behind governed authority, maker-checker for every amount, two TOTPs, two out-of-band confirmations and DB-verified operation digests. RR-2 and RR-TXSIG-001 closed for money movement. Open before any real funding: TXSIG-DELIVERY-001 (sender), FUND-RECON-001, FUND-REV-001, FUND-REFUND-001, UI-FUND-001, plus SEC-RLS-001, SEC-DEP-001, OPS-READ-001/OPS-POOL-001 and the ADR-0025 production prerequisites. |
| **13-3E bank reconciliation and financial exceptions (ADR-0028)** | **IMPLEMENTED + VERIFIED (§4G); NOT deployed.** Evidence only — no ledger, funding or balance write; maker-checker with step-up bound to the evidence; the evidence producer cannot reconcile; per-currency summaries. Browser checks OBSERVED; axe and screen-reader testing NOT RUN. Open: RECON-LOCK-001, RECON-RATE-001, RECON-OWNER-001. |
| **13-3D balances, history and statements (ADR-0027)** | **IMPLEMENTED + VERIFIED (§4F); NOT deployed.** Ledger-derived reads only (no projection), governed `billing.balance.read`, tenant / platform scope enforced in the database, snapshot-consistent statements; exports deferred; in-browser UI checks NOT RUN. |
| **13-3C-V funding verification** | **VERIFIED (§4E); NOT deployed.** Requirements R1–R15 reconciled (12 VERIFIED, 3 PARTIAL: TXSIG-DELIVERY-001 production transport, verified payment receipt / FUND-RECON-001, RR-2-AUD-META). RR-2 and RR-TXSIG-001 verified for money movement through real services; not phishing-resistant signing. |
| **TB-RR-1 process isolation (ADR-0025)** | **SATISFIED for single-runtime-process compromise — IMPLEMENTED + VERIFIED + MERGED (§4C; PR #44, `main` `2c243b4`, PR and post-merge CI green); NOT deployed.** A general-API compromise no longer yields authn / finance credentials, MFA keys, TOTP ciphertext or financial execution without a real user's live TOTP. Not claimed against host administrators, two compromised identities or a trusted service inside its own authority (RR-2, RR-3, RR-TXSIG-001 open). |
| **13-3B financial permission governance (OSF-GOV-001)** | **IMPLEMENTED + VERIFIED + MERGED (§4B; PR #43, `main` `7962fcd`, PR and post-merge CI green); NOT deployed.** Governed assignments + maker-checker (ADR-0024) are the only path to a `billing.*` key. No real-user assignment; production posting catalogue empty. Commercial activation and Commercial Beta stay **NOT READY**: TB-RR-1 (since satisfied on branch, §4C), 13-3C, SEC-RLS-001, SEC-DEP-001, OPS-READ-001/OPS-POOL-001, UI-GOV-001 and the owner values in §5 remain open. |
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

## 4B. Phase 13-3B governance (ADR-0024; merged via PR #43 — gate evidence EXECUTED, §6)

**Scope.** Owner-authorized Phase 13-3B ("financial permission governance and maker-checker"), worktree
`D:\Claude Dev\portal.telvyn-13-3b`, branch `feat/phase-13-3b-financial-governance` from `main` `5f7f10e`.
Migrations `20261130210000_financial_permission_governance` and
`20261130210100_financial_permission_governance_acl` (additive ACL correction — ADR-0024 §Implementation
note); admin scripts `scripts/db/trust-roles-bootstrap.sql` (creates `telvyn_fin_gov`) and
`scripts/db/fin-gov-bootstrap.sql` (governance-key provisioning, not run for any real user). **Not merged,
not deployed.** Evidence labels as in the header; every cell that needs a test result reads
the evidence below (EXECUTED unless marked).

**Design (SOURCE-INSPECTED).** `FinancialPermissionPolicy` (owner-written, drift-pinned catalogue of the
10 governable keys) → `FinancialPermissionRequest` (maker-checker, PENDING → APPROVED / REJECTED /
CANCELLED / EXPIRED) → `FinancialPermissionAssignment` (ACTIVE → REVOKED, never restored) →
`FinancialPermissionEvent` (append-only, same-transaction, deferred FG090). The twelve `billing.fin_gov_*`
functions are owned by the NOLOGIN role `telvyn_fin_gov`; the six entry points are executable by
`telvyn_finance` only. All four evaluators of financial authority (SQL helper, provisioning BP002, API
`TenantGuard`, `TenancyService.authorityOf`) resolve `billing.*` keys exclusively from ACTIVE assignments
of a live, MFA-enabled member of an ACTIVE tenant.

**Requirements → evidence matrix.** Classification as in §2; **IP** = implemented, evidence pending.

| Req | Requirement (ADR-0024) | Class | Evidence |
|---|---|---|---|
| GOV-01 | `billing.*` authority only from ACTIVE assignments in all four evaluators; user ACTIVE + not deleted + MFA; membership and tenant ACTIVE (G1) | IP | Unit `authorization.test.ts` (`effectiveAuthority` / `membershipAuthority`): EXECUTED (verify-clean 2026-11-30; §6). Drift G-R5 (`FIN_GOV_DRIFT_OK`): EXECUTED (verify-clean 2026-11-30; §6). E2E (provisioning, lifecycle, reads through governed assignments): EXECUTED (verify-clean 2026-11-30; §6) |
| GOV-02 | A `billing.*` key on a role, wildcard, custom role, cross-tenant or soft-deleted role confers nothing (G1) | IP | Unit `authorization.test.ts`: EXECUTED (verify-clean 2026-11-30; §6). E2E negative (role-held key refused): EXECUTED (verify-clean 2026-11-30; §6) |
| GOV-03 | Policy catalogue: 10 keys, holders and grant path; governance keys OWNER_ONLY + PLATFORM (G2/G3) | IP | Drift G-R7 exact catalogue: EXECUTED (verify-clean 2026-11-30; §6). CHECK `FinancialPermissionPolicy_governance_owner_only` (SOURCE-INSPECTED) |
| GOV-04 | Delegation separate from financial authority; holding an operational key gives no power to grant it (G3) | IP | Service unit (`financial-permission-governance.service.test.ts`, PERMISSION_DENIED): EXECUTED (verify-clean 2026-11-30; §6). E2E FG002: EXECUTED (verify-clean 2026-11-30; §6) |
| GOV-05 | Governance keys only via `fin-gov-bootstrap.sql`; BOOTSTRAP limited to `billing.governance.*`; no runtime bootstrap function (G4) | IP | CHECK `FinancialPermissionAssignment_bootstrap_scope` + guard FG092 (SOURCE-INSPECTED). E2E (runtime BOOTSTRAP / GOVERNED insert refused): EXECUTED (verify-clean 2026-11-30; §6) |
| GOV-06 | State machine only; illegal transition FG093; binding immutable FG094; no delete / truncate FG091 (G5) | IP | E2E guard probes: EXECUTED (verify-clean 2026-11-30; §6). Drift G-R3 triggers / CHECKs / uniques: EXECUTED (verify-clean 2026-11-30; §6) |
| GOV-07 | Checker approves exactly what was reviewed (`expectedDetailsHash`; stale → FG016) (G5) | IP | Contract unit (`financial-permission-governance.contract.test.ts`): EXECUTED (verify-clean 2026-11-30; §6). E2E stale approval: EXECUTED (verify-clean 2026-11-30; §6) |
| GOV-08 | Requests expire after 24 h (CHECK ≤ 72 h); `fin_gov_expire_due` bounded + SKIP LOCKED; lazy expiry commits and returns 409 `request_expired` (G6) | IP | PARTIAL — EXECUTED: TTL exactly 24 h, sweep argument bounds (FG005), sweep leaves live requests PENDING, runtime cannot run the sweep (42501). SOURCE-INSPECTED + unit only: an actual EXPIRED transition and the lazy 409 `request_expired` (no honest way to age a request without clock control or test hooks) |
| GOV-09 | Each actor independently checked at action time: FG001 live MFA PLATFORM member, FG002 governance key, FG003 step-up for this purpose / user / tenant / session consumed in this transaction (G7) | IP | Drift G-R4 body checks: EXECUTED (verify-clean 2026-11-30; §6). E2E (reused, expired, other-purpose, other-session grant; non-PLATFORM; no MFA): EXECUTED (verify-clean 2026-11-30; §6) |
| GOV-10 | Separation of duties: no self-request; checker ≠ maker ≠ subject (FG020); reciprocity 90 days (FG021); maker re-validated (FG022); decided / concurrent approval (FG015); duplicate effective assignment (FG012) | IP | E2E incl. concurrent approval: EXECUTED (verify-clean 2026-11-30; §6). CHECK constraints + partial unique `FinancialPermissionAssignment_one_active` (SOURCE-INSPECTED) |
| GOV-11 | Idempotent create (replay 200, conflicting reuse FG006); one PENDING per subject + key (FG013) | IP | Service unit: EXECUTED (verify-clean 2026-11-30; §6). E2E replay / conflict: EXECUTED (verify-clean 2026-11-30; §6) |
| GOV-12 | Audit atomic with the change (deferred FG090); events append-only; no TOTP / credential / token in events; denied API attempts in `FinancialAuditEvent` (DENIED only) (G8) | IP | E2E (change without event refused at COMMIT; denial rows): EXECUTED (verify-clean 2026-11-30; §6). Writer unit (`financial-audit.writer.test.ts`): EXECUTED (verify-clean 2026-11-30; §6) |
| GOV-13 | Automatic, permanent revocation when membership / user leaves ACTIVE, is soft-deleted, or MFA is disabled; re-activation restores nothing | IP | E2E (suspend → REVOKED + SYSTEM event; re-activate → still no authority): EXECUTED (verify-clean 2026-11-30; §6) |
| GOV-14 | Emergency revocation by a single authorized actor (`billing.governance.revoke` + step-up) | IP | E2E revoke: EXECUTED (verify-clean 2026-11-30; §6) |
| GOV-15 | No real-user assignment in 13-3B; FIXTURE rows only on an E2E-marked database (FG095, drift G-R7) (G9) | IP | Drift G-R7 on `verify-clean` / CI: EXECUTED (verify-clean 2026-11-30; §6). Production: no assignment exists (nothing deployed) |
| GOV-16 | `telvyn_fin_gov` NOLOGIN, unelevated, no memberships, no CREATE; column-scoped identity reads only; no ledger / MFA / audit / role-table privilege; runtime identities cannot write governance tables (G10) | IP | Drift G-R1 / G-R2 / G-R6 (`FIN_GOV_DRIFT_OK`): EXECUTED (verify-clean 2026-11-30; §6). `PRIV_CHECK_GOVERNANCE_OK` (every `telvyn_app` governance write, definer call and `SET ROLE telvyn_fin_gov` → 42501): EXECUTED (verify-clean 2026-11-30; §6) |
| GOV-17 | Function ACLs: EXECUTE = owner (+ `telvyn_finance` for the 6 entry points); corrected additively by `20261130210100` with a fail-closed assertion; no applied migration edited | IP | Drift G-R4 / TB-R2 allow-list: EXECUTED (verify-clean 2026-11-30; §6). Migration checksums: EXECUTED (verify-clean 2026-11-30; §6) |
| GOV-18 | Contract-first API (8 operations under `/v1/platform/financial-permission-*`), RFC 7807 `code`, reads re-verified in a READ ONLY transaction and audited; projections never expose grant ids or idempotency keys | IP | OpenAPI diff (SOURCE-INSPECTED). Contract + service unit: EXECUTED (verify-clean 2026-11-30; §6). E2E HTTP: EXECUTED (verify-clean 2026-11-30; §6) |
| GOV-19 | Governance web UI | DA (deviation) | **UI-GOV-001** — deferred, API-first precedent S5–S8; deviation from the constitution's "API and UI screens" definition of done (§5) |
| GOV-20 | Full regression: migration replay, all drift blocks, privilege checks, API unit, full guarded E2E, web, typecheck / lint / build, CI | IP | §6 13-3B line: EXECUTED (verify-clean 2026-11-30; §6) |

**Residual risks (owner-visible, ADR-0024 Consequences).** RR-1 / TB-RR-1 *at 13-3B merge*: one API
process held all three credentials and the MFA key; process isolation was mandatory before commercial
activation and before any real assignment (G9). **Superseded 2026-12-01:** TB-RR-1 implemented and
verified on branch (ADR-0025, §4C). **RR-2 now includes governance**: a
compromised `telvyn_finance` holding a governor's live 300 s grant could act as that governor, but
completing an assignment needs two different governors' live grants for two purposes at once. RR-3, RR-4
(non-financial) and RR-5 (SEC-RLS-001) are unchanged. RLS is not claimed to fix any of them.

## 4C. TB-RR-1 process isolation (ADR-0025; merged via PR #44, `main` `2c243b4`; not deployed)

**Scope.** Owner-authorized TB-RR-1 ("authentication and financial process isolation"), worktree
`D:\Claude Dev\portal.telvyn-tb-rr-1`, branch `feat/tb-rr-1-process-isolation` from `main` `7962fcd`. The
general API (`telvyn_app`), the authentication service (`telvyn_authn`, `MFA_ENCRYPTION_KEY`, attestation
signing key) and the financial service (`telvyn_finance`, public keys only) are separate processes with
separately injected secrets (ADR-0025 I1–I13). No real-user financial permission, no commercial posting, no
deployment.

| ID | Control | Evidence |
|---|---|---|
| TB-1 | Each process refuses to boot with a missing secret, `<NAME>` + `<NAME>_FILE` together, another process's secret, or a non-runtime credential (`MIGRATOR_DATABASE_URL`, `E2E_FIXTURE_DATABASE_URL`); errors name the variable only | Config unit (EXECUTED); `process-isolation.e2e` boot-refusal cases against spawned processes (EXECUTED) |
| TB-2 | The general API holds no authn / finance DB credential, no TOTP key, no signing key for step-up evidence | Per-process schemas + foreign-secret lists (SOURCE-INSPECTED, unit EXECUTED); compose secret matrix rendered with `docker compose config` (EXECUTED) |
| TB-3 | The general API cannot read TOTP material (`User.mfaSecretEnc`, `mfaLastTotpStep`) — found during implementation: legacy ciphertext was decryptable with the API's `APP_ENCRYPTION_KEY` | Migrations `20261201090200` (no SELECT) + `20261201090300` (no UPDATE of any MFA column — closes the AZ010 equality oracle found by the independent review) with fail-closed assertions; drift `GENERAL_RUNTIME_TOTP_ISOLATION_DRIFT_OK`; privilege probes (`SELECT` column, `SELECT *`, `WHERE`, `RETURNING`, `UPDATE` of each MFA column) → 42501; `financial-trust-boundary.e2e` (EXECUTED) |
| TB-4 | Internal calls: Ed25519 caller assertion bound to issuer, audience, operation and body SHA-256; single-use jti; ≤ 30 s; 16 KiB cap; strict schemas; no header-supplied actor / tenant / MFA / permission trusted; no generic SQL / signing / execution endpoint | Caller-assertion unit (forged key, altered signature, payload swap, wrong issuer / audience / operation, one-byte body change, expiry / future, > 30 s, replayed jti, full replay cache → 503, oversize, unknown fields, non-EdDSA alg) (EXECUTED); `process-isolation.e2e` against spawned processes (missing assertion, foreign key, wrong audience or operation, replay, oversize 413) (EXECUTED) |
| TB-5 | Step-up evidence is operation-bound: authn signs `{sub, sid, tid, pur, od, gid, exp}`; finance recomputes the digest of the request it is about to execute and consumes the matching grant; recovery codes excluded | `StepUpGrant.operationDigest` (migration `20261201090000`, drift `PROCESS_ISOLATION_DRIFT_OK`); FIN-TRUST + lifecycle / provisioning / governance E2E with attestations (EXECUTED) |
| TB-6 | Finance cannot manufacture MFA evidence or grant itself authority | `telvyn_finance` has no grant-issue path and no attestation key; governance definers still need two distinct governors' consumed grants (`financial-permission-governance.e2e`, EXECUTED) |
| TB-7 | Failure behaviour fails closed and sanitized: timeout / transport / 502–504 → 503 + `Retry-After: 5`; upstream 500 → generic 500 (audit-atomicity contract); per-callee timeouts authn 5 s / finance 15 s (finance's lock-retry budget fits) | Internal-client unit; billing-account lifecycle busy case (503, 4 attempts) and audit-atomicity E2E (EXECUTED) |
| TB-8 | Approval-versus-revocation race of the governance ACTOR resolved by database coordination | Migration `20261201090100` (`fin_gov_actor_check`: user → membership → tenant advisory locks + `FOR SHARE` on the actor's assignment, VOLATILE); RACE-1..RACE-4 prove the wait with `pg_blocking_pids` naming the other backend, in both orders, for suspension and for revocation (EXECUTED) — not concluded from inspection or drift alone. Lock order (`20261201090300`): the actor's platform-tenant key first, so two governors approving each other cannot deadlock; RACE-5 shows the waiter holds no advisory lock (EXECUTED) |
| TB-9 | Retries never duplicate assignments or audit records | RETRY-1: idempotent create replays without a new request / event; a repeated approval gives FG015 with no extra assignment or event (EXECUTED); assignment uniqueness + append-only events (13-3B) |
| TB-10 | Audit-after-commit is explicit: financial / governance audit rows are written in the SAME transaction as the change (deferred FG090 / LG041 atomicity); only denied-attempt telemetry is best-effort after the fact and is labelled as such | ADR-0025 I13; audit-atomicity E2E (EXECUTED) |
| TB-11 | Runtime isolation: non-root, read-only root FS, `cap_drop: ALL`, no-new-privileges, no Docker socket, separate DB networks per service, authn and finance share no network, health checks, graceful shutdown | `docker-compose.isolation.yml` rendered (EXECUTED); image build + non-root / read-only probe — see §6 TB-RR-1 line |
| TB-12 | Rotation procedure, host-admin trust boundary, connection budget (OPS-POOL-001) | DEVOPS.md "Process isolation topology" (documented; production sizing deliberately not set) |
| TB-13 | Independent security review (two read-only reviewers: internal protocol; DB grants / config / containers) | Fixed: byte-exact operation digest (NFC normalization let one Unicode form's attestation match another), actor lock order, per-column `User` UPDATE, `TELVYN_ENV_FILE` re-check after load, root-owned image code. Refuted with evidence: "MFA re-binding keeps financial authority" (`fin_gov_user_revoke_trg` `MFA_DISABLED`, tested). Accepted and documented in ADR-0025 I11: transaction-binding (RR-TXSIG-001, incl. login-code redirection), relayed code → MFA disable (non-financial), per-process jti / limiter state, egress policy, governance reads by asserted actor |

**Residual risks (ADR-0025 I11 — single-component compromise only).** TB-RR-1 removes the *automatic*
exposure named in the authorization: a general-API compromise no longer yields authentication credentials,
MFA keys, financial credentials, TOTP ciphertext or unrestricted financial execution. It does **not** protect
against the host / orchestrator / secret-store administrator, against two compromised identities, or against
a compromised trusted service acting inside its own authority:
- **RR-2 (finance service)** — OPEN, reduced: can consume a real operator's live grant (300 s) for another
  operation of the same purpose and actor and choose audit rows; cannot mint grants or attestations.
- **RR-3 (authn service / credential)** — OPEN, reduced: the DB credential alone yields no attestation; the
  authn service itself defeats the MFA factor (it holds the TOTP key).
- **RR-4 (general runtime)** — OPEN, non-financial: sessions, non-financial impersonation, re-activation
  (restores no financial authority).
- **RR-5 (cross-tenant reads)** — OPEN: four `FinancialPermissionAssignment` columns readable across tenants
  without RLS (SEC-RLS-001).
- **RR-TXSIG-001 (new)** — a UI / API relaying a genuine TOTP can spend that user's ONE step-up on an
  operation of the attacker's choice within the user's authority (TOTP has no transaction signing).
- Per-process state: the TOTP failure limiter and the jti replay cache are per process; multi-replica
  deployment needs a shared store (production prerequisite).
- A compromised general API that captures one live TOTP or recovery code can have authn disable that
  user's MFA (the API owns the password check). This yields no financial authority — disabling MFA
  permanently revokes every assignment — but is a non-financial takeover (RR-4).
- Egress from `authn` / `finance` is not restricted in the local topology (production prerequisite).

**TB-RR-1 verdict: SATISFIED for single-runtime-process compromise (implemented, verified and merged — PR #44).** It no
longer blocks commercial activation on its own; RR-2, RR-TXSIG-001 must be re-assessed before any
money-moving operation is catalogued (13-3C), and the production prerequisites (compiled image, mTLS /
network policy, `pg_hba` per identity, KMS-held secrets, shared jti / limiter store, re-encryption of every
legacy TOTP secret, per-role `CONNECTION LIMIT`) remain before deployment.

## 4D. Phase 13-3C prepaid manual funding (ADR-0026; implemented, NOT deployed)

**Scope.** Owner-authorized Phase 13-3C (2026-12-01), worktree `D:\Claude Dev\portal.telvyn-13-3c`, branch
`feat/phase-13-3c-prepaid-funding` from `main` `8ec3621`. Migration `20261201120000_prepaid_manual_funding`
(36th). First catalogued money-moving operation `prepaid.funding.manual`: a manually verified bank transfer
credited to a PREPAID billing account, maker-checker for every amount, debit platform `cash_clearing:<CUR>` /
credit tenant `customer_funds`. No real-user permission is assigned by the migration, nothing is deployed, no
commercial activation.

| ID | Control | Evidence |
|---|---|---|
| PF-1 | Accounting treatment validated against LG004 (one tenant per ledger transaction; platform legs carry no tenant) | ADR-0026 F1/F2; E2E [1] (ledger legs `cash_clearing:USD` debit / `customer_funds` credit, one transaction) |
| PF-2 | Catalogue holds exactly `prepaid.funding.manual` (`DEDICATED`; `ledger_context_authorize` refuses it, LC008; unknown keys LC007) | Migration assertion block I; drift `PREPAID_FUNDING_DRIFT_OK`; `financial-trust-boundary.e2e` catalogue case |
| PF-3 | Maker-checker, no self-approval, maker still eligible at approval, cancel by maker only | Definers FN020 / FN021 / FN022; E2E [2], [14], [15], [16] |
| PF-4 | Idempotency and duplicate protection: per-maker idempotency key (FN010), one live request per `(currency, bankReference)` (FN011), ledger key `prepaid.funding:<requestId>` (posts at most once) | E2E [12], [13], [17] (two concurrent approvals → exactly one ledger transaction) |
| PF-5 | **RR-2 closed for money movement and authority changes:** the database recomputes the operation digest from the function's own arguments (funding definers; `_core` wrappers for provisioning, lifecycle and governance) | `billing.operation_digest` TS/SQL parity vectors (unit); E2E [9] (FN003); drift pins `_core` revocations and wrapper grants |
| PF-6 | **RR-TXSIG-001 closed for money movement:** request and approve need an out-of-band confirmation of the DB-rendered details (8-digit code, HMAC-only storage, 300 s, 5 attempts, supersede, 10 / 15 min), confirmed in the grant's transaction (SG005); email change revokes financial assignments (`EMAIL_CHANGED`) | Unit (`step-up-confirmation.test.ts`); E2E [3]–[8] incl. 42501 isolation probes for `telvyn_app` / `telvyn_finance` |
| PF-7 | FA006: ALLOWED `prepaid.funding.*` audit rows only from the definers; ledger tx id taken from the same-transaction posting result (closes X-R06 for this operation) | E2E [1], [18]; deferred FN090 / LG041 completeness |
| PF-8 | Account checks: PREPAID mode, matching currency, linked `customer_funds`, status ACTIVE / SUSPENDED | E2E [11] (FN005, FN006); FN007 by catalogue `allowedStatuses` |
| PF-9 | Refund, never forfeit (POL-REFUND-001 owner decision): a funded account cannot complete closure (BL008) | ADR-0026 F6; E2E [19] |
| PF-11 | Independent read-only security review: no critical / high; F1 (confirmation rendering gated on funder eligibility), F2 (atomic attempt reservation), F3 (code redacted from the outbox on delivery), F4 (separator-insensitive bank-reference uniqueness) fixed | Migration + service changes; E2E [7a], [7b], [13] (normalized FN011); replay from empty on `telvyn_trust_scratch_12` (36, 15/15 drift, privilege OK) |
| PF-10 | Error contract FN001–FN022 → HTTP, FN014 → 409 `operation_unavailable`, lock contention → 503 `busy`; every refusal DENIED-audited, no database text echoed | `prepaid-funding.contract.test.ts`, `prepaid-funding.service.test.ts` (unit) |

**Residual risks (owner-visible):**
- **TXSIG-DELIVERY-001** — no authentication-domain sender for `AuthnMessageOutbox` exists yet; until one is
  deployed, no confirmation can be read and funding is impossible (fail-closed). Production prerequisite.
- **RR-2-AUD** (Low) — the financial service can still write *additional* ALLOWED audit rows for the
  pre-existing provisioning / lifecycle operations (their completeness triggers guarantee each real change
  has its row). Close by moving those writes into their definers.
- Mailbox + relayed TOTP of one person defeats that person's confirmation; maker-checker requires two.
- Maker and checker are distinguished by **user id**: one person holding two governed user accounts could
  approve their own request (each assignment needed two governors). Owner-visible; identity proofing of
  platform operators is an operational control.
- Cross-approvals can deadlock; PostgreSQL aborts one (40P01 → 503 `busy`) — fail-safe.
- A compromised authentication service still defeats MFA (RR-3, unchanged).
- **FUND-RECON-001** (bank reconciliation of `cash_clearing`), **FUND-REV-001** (reversal of a posted
  funding), **FUND-REFUND-001** (refund at closure) — not built; a posted funding cannot be reversed yet.
- **UI-FUND-001** — API and contract only; funding screens deferred (same treatment as UI-GOV-001).
- **VC-REBUILD-001** — the local `verify-clean` database holds two rolled-back attempts of `20261201120000`
  (the precondition first assumed an empty catalogue; nothing was applied). Gate B correctly refuses it
  (`MIGRATION_INCOMPLETE`), so local E2E for this slice ran in CI's ephemeral lane only; an owner-approved
  rebuild of `verify-clean` from empty is required before it is used again.

**13-3C verdict: implemented; first money-moving operation available only behind governed authority,
two-person control, two TOTPs, two out-of-band confirmations and DB-verified digests. NOT deployed, NOT
commercially active** (TXSIG-DELIVERY-001, SEC-RLS-001, SEC-DEP-001, OPS-READ-001, OPS-POOL-001 and the
ADR-0025 production prerequisites remain).

## 4E. Phase 13-3C-V funding verification and completion (2026-12-02; ADR-0026 §13-3C-V; NOT deployed)

**Scope.** Owner authorization "Phase 13-3C-V" (2026-12-02, AUTO-001). Worktree `D:\Claude Dev\portal.telvyn-13-3c-v`,
branch `feat/phase-13-3c-v-funding-verification` from `main` `1e7f1f5` (36 migrations). One additive migration
`20261202120000_funding_delivery_lock_order_audit_binding` (37th). No real-user permission, no live payment, no
production email provider, nothing deployed.

**PR #46 CI evidence (13-3C, recorded here as authorized — no separate docs PR):** PR required job
142943462223 + advisory audit 142943462972; post-merge (`main` `1e7f1f5`) required job 142954306929 + audit
142954307610 — all green (EXECUTED; per-test CI counts not read).

### VC-REBUILD-001 (EXECUTED; CLOSED)

- **Target identity, verified before any destructive step:** container `telvyn-verify-clean-pg`
  (`postgres:18-alpine`, compose project `telvyn-verify-clean`, volume `telvyn_verify_clean_pgdata`),
  `127.0.0.1:5436`, database `telvyn_clean_verify`, marker `telvyn.e2e_instance = telvyn-verify-clean`, Redis
  `127.0.0.1:6383` marker `telvyn-verify-clean`; 0 other connections; runtime roles non-superuser; all 4,508
  users synthetic (`.test` domains); 38 `_prisma_migrations` rows = 36 applied + the 2 rolled-back attempts
  of `20261201120000`.
- **Diagnostic evidence kept** in `D:\Claude Dev\portal.telvyn-evidence\vc-rebuild-13-3c-v-20261202\`:
  `pg_dump -Fc` of the old database (3,387,998 bytes, SHA-256 `dcf1339b…fffe8e`), the failed and full
  migration rows, the preflight log.
- **Action:** only `telvyn_clean_verify` was dropped and recreated (no container, volume, network or other
  database touched; no prune). The first replay ran from a Windows checkout with CRLF migration files, so its
  recorded checksums did not equal the git blobs. It was rebuilt once more from the LF blobs. History was not
  edited and no checksum was set by hand.
- **Result:** 36/36 applied, 0 failed or rolled back, 36/36 checksums equal to `git cat-file` blobs; drift
  15/15 and privilege checks 4/4 OK; markers re-applied; Gate B accepts the database. Migration 37 was then
  applied additively (37 / 0 bad). After the security-review edits to the unmerged migration 37, the
  database was rebuilt once more from empty (same identity gate), so no edited checksum was ever kept: 37
  / 0 bad, drift 16/16, privilege OK.
- **Protected environments unchanged:** `fmc-dev` 5433/6380, `telvyn-ledger-dev` 5434/6381 and `local-verify`
  5435/6382 were not connected to. Nothing listens on 5432 / 6379.

### Requirements reconciliation (not inferred from CI)

| # | Requirement | Classification | Evidence |
|---|---|---|---|
| R1 | Transaction-intent authorization (each money action needs its own confirmed, operation-bound grant) | **VERIFIED** | V1; V3a; `prepaid-funding.e2e` [3]–[9] |
| R2 | RR-2 exact request binding (request, actor, session, tenant, account, amount, currency, reference, maker / checker action) | **VERIFIED** for money movement | DB digest (PF-5); V3a substitutions → FN003; V5c (valid grant, other arguments → FN004 / FN003; cross-request hash) |
| R3 | RR-TXSIG-001 out-of-band confirmation of DB-rendered details | **VERIFIED** for money movement (control); production transport owner-gated | V1 (message rendered by the DB, delivered only to the actor's verified address); V2a–h; V3b |
| R4 | Secure delivery (TXSIG-DELIVERY-001) | **PARTIAL** | Trusted-domain worker verified end to end with an in-memory transport (V1, V2a–h); production transport not connected (`AUTHN_MAIL_TRANSPORT` accepts only `disabled`) |
| R5 | Platform counterparty ownership, LG004 | **VERIFIED** | V1: debit `cash_clearing:USD` (tenant null) / credit tenant `customer_funds`; transaction owner = account tenant |
| R6 | Funding lifecycle and maker-checker | **VERIFIED** | V1; [2], [14]–[16]; V5c FN001 (customer-tenant actor); V4c |
| R7 | Verified external payment receipt | **PARTIAL** | Receipt evidence (bank reference, value date ≤ today) is required and operator-attested (V5c: FN004 / 400 when missing or malformed); no bank-side verification — FUND-RECON-001 |
| R8 | Duplicate receipt prevention | **VERIFIED** | FN011 with separator-insensitive references ([13]); per-maker idempotency FN010 ([12]) |
| R9 | Financial audit atomicity | **VERIFIED** | V1 (audit, authorization, posting, decision in one transaction); V5b (injected failure rolls back all) |
| R10 | X-R06 / M-R07 for `prepaid.funding.manual` | **VERIFIED** | V1 (`LedgerPostingAuthorization` + approve audit carry the same-transaction ledger id); V6b |
| R11 | RR-2-AUD (finance writing misleading ALLOWED audit) | **PARTIAL** | FA007 (V6a) closes orphan and duplicate ALLOWED provisioning / transition rows; residual RR-2-AUD-META |
| R12 | Idempotency and lost-response recovery | **VERIFIED** | V5a (no second confirmation or approval; committed result readable; one posting); [12], [17] |
| R13 | Concurrency (attempt limit, approvals, approval vs revocation, cross-approvals) | **VERIFIED** | V4a (7 concurrent guesses → attempts 5); [17]; V4c; V4b DL-1 4/4 rounds |
| R14 | Production activation restrictions | **VERIFIED** (source and migration) / activation **BLOCKED** by register gates | No real-user grant in migrations; transport `disabled` only; catalogue unchanged |
| R15 | Positive and negative posting evidence through real services and restricted roles | **VERIFIED** (EXECUTED locally on `verify-clean`; CI below) | V1–V6, `prepaid-funding.e2e` [1]–[19] |

### Positive posting evidence (V1, EXECUTED)

All ten steps go through the real in-process api → authn → finance services and the restricted roles. There are
no schema-owner shortcuts and the operators are synthetic.

1–3. The maker starts a `prepaid.funding.request` confirmation. The worker (`telvyn_authn`) delivers it to the
maker's verified address only. The message shows the account, `2,500.00 USD`, the bank reference and the value
date. After delivery the stored body reads `Confirmation code: [redacted]`.

4. The request is created (201).

5. The independent checker receives their own `APPROVE` confirmation for the immutable request id. It has a
different code and nothing reaches the maker. The approval returns 200.

6–9. One balanced ledger transaction is posted:
- debit `cash_clearing:USD` +2,500,000,000 micros (tenant null);
- credit `customer_funds:<acct>` −2,500,000,000 micros (account tenant);
- the legs sum to 0;
- the `customer_funds` balance moves 0 → −2,500,000,000 (a liability to the customer of 2,500.00 USD);
- the `cash_clearing:USD` balance moves +2,500,000,000;
- the transaction records `prepaid_funding_request` / `prepaid.funding.manual`, owner = the account's tenant;
- exactly one posting is made.

10. One `LedgerPostingAuthorization` row exists (the checker, the grant, 2 accounts). Two ALLOWED audit rows
exist (request by the maker, approve by the checker carrying the ledger id). The request is APPROVED. No code
appears in audit, security events or worker logs.

### Negative, concurrency and rollback results (EXECUTED; 19/19 in `prepaid-funding-verification.e2e`)

- **V2 delivery:**
  - V2a: an unverified address is refused before anything is queued.
  - V2b: a superseded code is never delivered and is redacted.
  - V2c: an email change stops delivery and revokes the assignment.
  - V2d: an outage keeps the message pending, retries with the same code and logs only the id.
  - V2e: a timeout leads to a retry and exactly one delivery.
  - V2f: two concurrent workers deliver each message exactly once (`SKIP LOCKED`).
  - V2g: a message near expiry is not sent late, and an expired one is redacted.
  - V2h: `telvyn_app` and `telvyn_finance` get 42501 on the outbox, and `telvyn_authn` cannot change an
    address or `emailVerifiedAt`.
- **V3 compromised general API:**
  - V3a: amount, account and reference substitutions are refused (FN003), and a used confirmation cannot be
    reused.
  - V3b: manufactured grants or confirmations are refused (42501 / SG005).
- **V4 concurrency:**
  - V4a: the attempt limit stays atomic under concurrency.
  - V4b: DL-1 reciprocal approvals.
  - V4c: approval racing revocation — no approval commits after the revocation.
- **V5 lost response, rollback and refusals:**
  - V5a: lost response after commit.
  - V5b: an injected failure after posting rolls back everything.
  - V5c: refusals for:
    - wrong currency (FN006);
    - zero, negative or oversized amounts, an empty or malformed bank reference, or a future value date
      (FN004 in the database even with a valid grant);
    - a missing bank reference at the API (400);
    - a customer-tenant actor (FN001);
    - another request's details hash (FN012, stale).
- **V6 audit and ownership:**
  - V6a: FA007 forgeries are refused.
  - V6b: the runtimes cannot post, decide or rewrite a request outside the definers. `telvyn_finance` may
    call `ledger_post` but is refused with LG0xx and no posting.

### Corrections made in this workstream

- **TXSIG-DELIVERY-001 (worker):** `AuthnMessageDeliveryService` runs in the authentication service as
  `telvyn_authn`. It sends one message per transaction with `FOR UPDATE SKIP LOCKED`, and only while all of
  these hold: the confirmation is usable for at least 15 s more; the recipient is the actor's current,
  verified, active address; the body still carries a code. It stamps `sentAt` after the transport accepts,
  which redacts the code. On a 10 s timeout it rejects before aborting, so a late acceptance is not treated
  as acceptance. The sweep redacts codes that can no longer be used. The outbox guard purges bodies older
  than 30 days (migration 37). Logs carry ids and counts only. Step-up confirmation now also requires a
  verified email (403 otherwise).
- **DL-1 (cross-approval deadlock, accepted residual in §4D):** `prepaid_funding_request_approve` takes the
  advisory locks of the checker and the requester in one order: tenants first, then users, sorted. It does
  this before `funding_actor_hold`, so two operators approving each other's **funding** requests serialize
  and cannot deadlock. The fix is INFERRED from the lock order; the pre-fix deadlock was not reproduced.
  V4b passes in 4 of 4 rounds. A governance approval racing a funding approval, or an email change racing
  an approval, can still deadlock (fail-safe 40P01 / 55P03 → 503): GOV-DL-001.
- **FA007 (RR-2-AUD):** a deferred constraint trigger, `financial_audit_change_bound`, runs at commit
  (SECURITY DEFINER, owner `telvyn_ledger_fn`). An ALLOWED `billing_account.provision` audit row needs a
  `BillingAccount` that the same actor provisioned in the same transaction, and only one such row is allowed
  per account, for the row's tenant. An ALLOWED `billing_account.transition` row needs the matching
  `BillingAccountTransition` (same account, tenant, key, actor and actor tenant, same transaction), one per
  key. Evidence:
  - V6a: forgeries without a change are refused;
  - `billing-account-provisioning.e2e`: inside a real provisioning, a duplicate row is
    refused (FA007), a misattributed-tenant row is refused by the composite account / tenant foreign key
    (23503; the FA007 tenant clause is defence in depth), and the single true row commits.
- **Independent security review of this workstream (read-only):** no critical / high. Fixed:
  - FA007 tenant binding;
  - the post-send eligibility re-check, logged by id;
  - the retention partial index;
  - stronger tests.
  Recorded residuals: EMAIL-VERIFY-001, GOV-DL-001, the operation allowlist (part of RR-2-AUD-META), and
  that V4b does not prove the pre-fix interleaving.

### Residuals (owner-visible)

- **TXSIG-DELIVERY-001 (PARTIAL):** connecting a production transport is an owner decision:
  - provider;
  - SPF / DKIM / DMARC;
  - the secret held only in the authn trust domain;
  - delivery monitoring.
  Until then funding stays impossible outside tests (fail-closed).
- **Phishing and relay:** the confirmation is out of band and shows the exact details, but it is **not
  phishing-resistant signing**. An attacker who controls a person's mailbox and relays their TOTP can
  complete that person's step, and a person can be socially engineered into reading a code back.
  Maker-checker still requires a second, independent person.
- **RR-2-AUD-META (Low):** `telvyn_finance` still composes the content (permission, grant id, before /
  after, IP, user agent) of the provisioning and lifecycle audit rows it writes, and can write ALLOWED rows
  under other operation names. FA007 binds the provisioning and transition rows to a real change, tenant
  and actor, but not their metadata.
- **EMAIL-VERIFY-001 (Low today):** the database does not clear `emailVerifiedAt` when `email` changes, and
  the general API can write both. For funding, the EMAIL_CHANGED revocation closes the gap. It must be fixed
  before any confirmation purpose that does not depend on a financial assignment.
- **Delivery race:** a supersede or email change that commits during a send (≤ 10 s) cannot be prevented
  without locking the user row. It is detected and logged by id, and the delivered code cannot authorize
  money (a superseded code is dead; an email change revokes the assignment).
- **One human, several accounts:** maker and checker are compared by user id (unchanged from §4D).
- **30-day purge:** SOURCE-INSPECTED and drift-pinned only, not E2E-tested (it would need rows older than
  30 days).
- **Production transport, FUND-RECON-001, FUND-REV-001, FUND-REFUND-001, UI-FUND-001, UI-GOV-001:** open
  (sequence in ROADMAP).

### Regression (EXECUTED on the final code unless stated)

- **Clean replay:**
  - `telvyn_trust_scratch_13`: first draft of migration 37;
  - `telvyn_trust_scratch_14`: final migration — 37 migrations + seed, drift 16/16, privilege 4/4 OK.
- **`verify-clean`:**
  - rebuilt again from empty with the final migration 37: 37 applied, 0 failed / rolled back, checksums
    37/37 equal to the on-disk LF content (36 equal to the git blobs);
  - drift 16/16 (`FUNDING_VERIFICATION_DRIFT_OK`) and privilege 4/4 OK, also re-run after the last E2E;
  - E2E markers re-applied and Gate B passes.
- **Full guarded E2E on `verify-clean`:**
  - final code, single uninterrupted run (run 3): **45 files (42 passed, 3 skipped), 591 tests (588 passed,
    3 skipped)**, 419 s. No lease loss, no "heartbeat stalled".
  - Skips (unchanged): `e2e-lease-drill`, `telecom-engine-live` and `telecom-engine-apply-live` (opt-in).
  - Key suites: `prepaid-funding-verification` 19/19, `prepaid-funding` 21/21, `billing-account-provisioning`
    34/34 (incl. FA007), `financial-trust-boundary` (FIN-TRUST) 28/28, `financial-permission-governance`
    45/45, `process-isolation` 11/11.
  - Earlier runs on this branch: run 1 (before the security-review fixes) and run 2 (before the FA007
    provisioning case existed) were each 45 files / 590 tests, 587 passed, 3 skipped.
  - Focused runs: the verification suite failed 2 of 19 on its first run (test-shape issues, fixed). The
    FA007 provisioning case failed once: a misattributed tenant raises 23503 (composite FK), not FA007.
    The expectation was corrected and the docs record the distinction.
  - Baseline on `main` `1e7f1f5` (before any change): 44 files (41 / 3 skipped), 571 tests (568 / 3 skipped).
- **API unit:** 66 files / 894 tests passed. This includes `authn-message-delivery` 6/6 and
  `service-config` 15/15.
- **Web:** 39 files / 257 tests passed.
- **Other checks:**
  - typecheck and lint clean for api and web;
  - `prisma validate` OK;
  - `pnpm -r build`: api and web production builds done;
  - gitleaks 8.30.1 (`--redact`) on the 23 changed / new files: no leaks.
- **CI for this branch:** see the PR (recorded on merge).

**13-3C-V verdict:** the funding operation, its trusted delivery path, RR-2 and RR-TXSIG-001 are VERIFIED for
money movement through real services and restricted roles; VC-REBUILD-001 is CLOSED; RR-2-AUD is narrowed by
FA007; TXSIG-DELIVERY-001 is PARTIAL (production transport owner-gated). **NOT deployed, NOT commercially
active; Commercial Beta NOT READY.**

## 4F. Phase 13-3D financial balances, history and statements (2026-12-02; ADR-0027; NOT deployed)

**Scope.** Owner authorization "Phase 13-3D" (2026-12-02, AUTO-001). Worktree `D:\Claude Dev\portal.telvyn-13-3d`,
branch `feat/phase-13-3d-financial-statements` from `main` `4eecc99` (37 migrations). Two additive migrations:
`20261203090000_financial_balances_statements` (38) and `20261203100000_financial_history_cursor_resolution` (39).
Read-only: no posting, reversal, refund, reservation, tariff or charging; no export; nothing deployed; no
real-user permission.

**PR #47 CI evidence (13-3C-V, recorded here as authorized — no separate docs PR):** PR required job
143024281130 + advisory audit 143024280587; post-merge (`main` `4eecc99`) required job 143031431211 + audit
143031430739 — all green (EXECUTED; per-test CI counts not read).

### Requirements reconciliation

| # | Requirement | Classification | Evidence |
|---|---|---|---|
| D-R1 | Reuse S8 read pattern; no duplicate balance engine, no projection, ledger authoritative | **VERIFIED** | Five definers through `financial_read_authorize` (DATABASE.md); no table / cache / view added (migration assertion, drift) |
| D-R2 | Balance semantics: raw, normal-side, funded, available, reserved, pending, exposure | **VERIFIED** | A1, A3; unsupported = `not_supported`, tenant pending = `not_available` (A3, S5, web tests) |
| D-R3 | Exact money: BigInt micros as strings, no float, no cross-currency aggregation, display truncation documented | **VERIFIED** | Contract unit tests (13); A2 (0.01 + 1,234.56 exact), A5 (currencies separate); ADR D3; web `≈` for inexact |
| D-R4 | Mandatory example USD 2,500.00 | **VERIFIED** | A1: real funding → `cash_clearing:USD` +2,500,000,000, `customer_funds` −2,500,000,000, funded `2500.00` |
| D-R5 | History with running balance, deterministic ties, keyset pagination 25 / 100 | **VERIFIED** | A4 (ties, ASC / DESC pages); scratch walk: 1,830 entries ASC = DESC mirrored, 0 mismatches, 101 / 101 running balances equal an independent recomputation |
| D-R6 | Statements: one snapshot, opening + debits − credits = closing, backdating documented, not "issued" | **VERIFIED** | A4, A6 (concurrent postings), API invariant check; ADR D8; UI disclaimer |
| D-R7 | Validation of filters, ranges, cursors | **VERIFIED** | S6; contract unit tests |
| D-R8 | Governed key, tenant / platform scope, MFA, revocation; no platform clearing for tenants; no reseller subtree; no unrestricted ledger SELECT | **VERIFIED** | S1–S5, S7; privilege check (forged actor RD001) |
| D-R9 | Audit of platform reads; finance-service independence; 503 on exhaustion | **VERIFIED** | S8, S9, S10 |
| D-R10 | Query plans measured; indexes only with evidence | **VERIFIED** | Below; no index added; one query fix (migration 39) from the evidence |
| D-R11 | Web screens: overview, history, detail, statement, platform; all states; no mock values; no mutation screens | **PARTIAL** | Component tests (EXECUTED); in-browser responsive / both-theme / axe checks NOT RUN (UX-006) |
| D-R12 | Exports, PDF, email, scheduled statements | **DEFERRED** (by scope) | ADR D11 |

### Query plans and timings (EXECUTED on disposable `telvyn_trust_scratch_15`)

- **Synthetic volume:** 203 PREPAID accounts with 72,001 balanced transactions and 144,002 legs. The three
  measured accounts have 1, 2,000 and 20,000 transactions; 200 noise accounts in other tenants have 250
  each. All of it was inserted with triggers off on the scratch DB only.
- **Measurement:** functions called as `telvyn_app` with real actor checks; PostgreSQL 18, local container;
  single runs. Cold = first call in a new session.
- **Plan shape:** `LedgerLeg_accountId_idx` bitmap scan for the account's legs, hash join to
  `LedgerTransaction`, hash aggregate per transaction, window sum. On the 20,000-transaction account the
  inner aggregate takes 84.6 ms (20,000 legs through the index; `LedgerTransaction` sequential scan of
  72,001 rows).

| Read | 1 txn | 2,000 txns | 20,000 txns |
|---|---|---|---|
| Tenant balance list (3 accounts, incl. the 20k one) | — | — | 36.5 ms cold, 24.0 ms warm |
| History, 31-day page of 26, newest first | 4.7 ms | 20.3 ms | 104.0 ms |
| History, 366-day page of 101, oldest first | — | — | 125.2 ms |
| History page with a cursor (first version, migration 38) | — | — | **835–1,057 ms** |
| History page with a cursor (migration 39) | — | — | 53–82 ms |
| Statement summary, 366 days | 3.6 ms | 10.7 ms | 52.0 ms |
| Full statement (summary + 5 line pages, one snapshot), migration 39 | — | — | ≈ 0.43 s warm, ≈ 0.63 s cold |

- **Platform reads:**
  - The platform balance list (26 of 203 accounts with pending funding) takes 851 ms cold (JIT plus
    planning), then 114–211 ms with JIT and 89–95 ms with JIT off. Its per-account lateral uses
    planner-average estimates (~709 legs) and hash-joins against a scan of `LedgerTransaction`.
  - Platform ledger balances (`cash_clearing:USD` with 72,001 legs plus all customer-funds legs) took
    104 ms with leg counts (migration 38). With transaction counts (migration 39) it takes 145–175 ms
    warm and 314 ms cold.
- **Decisions from the evidence:**
  - the cursor regression was fixed (migration 39);
  - no index was added: every read is within the 5 s statement timeout by more than 4 s at 20,000
    transactions per account;
  - the growth driver is the number of legs per account and, for platform reads, all customer-funds legs.
    Checkpointed balances (new ADR) are the planned answer before usage charging (Phase 14).
- **Evidence files:** `D:\Claude Dev\portal.telvyn-evidence\13-3d\`. This holds the scripts `d13_perf*.sql`
  and `d13_walk.sql` and the logs `13-3d-perf*.log`.

### Security review (independent, read-only)

- **Result:** no critical, high or medium findings; requirements 1–8 traced in code.
- **Fixed in this workstream:**
  - L2: platform `entryCount` counted legs (migration 39);
  - L3: an inexact display is now prefixed `≈`;
  - I1: ADR D8 wording (per-transaction nets);
  - I2: drift pin for the resolved cursor;
  - I4: neutral wording on platform statements.
- **Recorded:**
  - L1: refused PLATFORM reads are not in the operational audit log (same as S8);
  - L4: read cost grows with history (above);
  - I3: a future `to` gives a period-to-date view (ADR D8).
- **Additional residual:** these authenticated reads have no dedicated rate limit (bounded by the 5 s
  timeout and the pool).

### Regression (EXECUTED on the final code unless stated)

- **Clean replay:**
  - `telvyn_trust_scratch_15`: 38 migrations; then used for the synthetic volume above;
  - `telvyn_trust_scratch_16`: first version of migration 39;
  - `telvyn_trust_scratch_17`: final — 39 migrations + seed, drift 17/17 (`BALANCE_READ_DRIFT_OK`),
    privilege OK.
- **`verify-clean`:**
  - migrations 38 and 39 applied additively: 39 rows, 0 failed / rolled back;
  - checksums of 38 and 39 equal the LF files;
  - drift 17/17 and privilege OK, re-run after the last E2E.
- **Full guarded E2E on `verify-clean`:**
  - final code, run 2: **46 files (43 passed, 3 skipped), 609 tests (606 passed, 3 skipped)**, 462 s. No
    lease loss.
  - Skips (unchanged): `e2e-lease-drill`, `telecom-engine-live`, `telecom-engine-apply-live` (opt-in).
  - Key suites: `financial-balances` 18/18, `financial-trust-boundary` 28/28, `prepaid-funding-verification`
    19/19, `prepaid-funding` 21/21.
- **Earlier run 1** (before the allowlist update): 605 passed, **1 failed**, 3 skipped.
  - The failure was `financial-trust-boundary` "the SECURITY DEFINER functions each identity can execute
    are exactly the intended set". `telvyn_app` now executes the five new reads, so the pinned list was
    extended deliberately (ADR-0027 D5).
  - After that, the focused re-run passed 46/46 (2 files).
  - Baseline at 13-3C-V: 45 files / 591 tests.
- **API unit:** 67 files / 909 tests. **Web:** 41 files / 270 tests.
- **Other checks:**
  - typecheck and lint clean for api and web (API lint first flagged an unused E2E variable; it is now
    used as a positive control in S3);
  - `prisma validate` OK;
  - `pnpm -r build` done;
  - gitleaks 8.30.1 (`--redact`) on the changed / new files: no leaks.
- **CI for this branch:** see the PR (recorded on merge).

**13-3D verdict:** ledger-derived balances, transaction history and on-demand statements are IMPLEMENTED and
VERIFIED through real services and restricted roles. In-browser UI checks were NOT RUN. **NOT deployed, NOT
commercially active; Commercial Beta NOT READY.**

## 4G. Phase 13-3E bank reconciliation and financial exception management (2026-12-03; ADR-0028; NOT deployed)

**Scope.** Owner authorization "Phase 13-3E" (2026-12-03, AUTO-001). Worktree `D:\Claude Dev\portal.telvyn-13-3e`,
branch `feat/phase-13-3e-bank-reconciliation` from `main` `34660f1` (39 migrations). Eight additive migrations
(40–47, `20261204090000` … `20261204160000`). Evidence only: reconciliation never creates, reverses or changes a
ledger posting, a funding request or a balance. No reversal, refund, gateway, live bank feed, usage charging or
deployment; no real-user permission.

**PR #48 CI evidence (13-3D, recorded here as authorized — no separate docs PR):** PR required job 143616479517 +
advisory audit 143616479830; post-merge (`main` `34660f1`) required job 143628427361 + audit 143628426893 — all
green (EXECUTED; per-test CI counts not read).

### Requirements reconciliation

| # | Requirement | Classification | Evidence |
|---|---|---|---|
| E-R1 | No ledger / funding / balance effect | **VERIFIED** | Migration 40 assertions; drift `BANK_RECON_DRIFT_OK` (no write to ledger, funding, balance tables in any definer); A1 ledger snapshot identical before / after; browser run snapshot `21\|42\|922540870000` identical before / after |
| E-R2 | Receiving-account registry mapped to `cash_clearing:<cur>`, maker-checker, minimum bank identity | **VERIFIED** | B1, B2; fingerprint + last-4 hint only; browser: EUR account approved by a second person |
| E-R3 | Strict CSV import; file and row dedup; integer micros | **VERIFIED** | CSV unit tests (incl. invisible-character and inherited-name refusals); B5, B6, F2; G1 (2,000 rows, the maximum since migration 46) |
| E-R4 | Deterministic one-to-one matching, never automatic; only APPROVED, ledger-verified funding | **VERIFIED** | C1–C4, C6; R12 re-verification at proposal and confirmation |
| E-R5 | Maker-checker, governed keys, step-up bound to the evidence, no self-approval, stale refused | **VERIFIED** | B1, B3, B4, C5, C8, D1–D3; browser: maker and checker with real TOTP |
| E-R6 | Audit atomic with every change; refusals audited | **VERIFIED** | Deferred `RC090`; E1; H1 (a change without its audit cannot commit; injected rollback leaves nothing); browser: `match.propose` / `match.confirm` ALLOWED |
| E-R7 | Process isolation: `telvyn_app` reads only; writes via finance service | **VERIFIED** | E2; `PRIV_CHECK_BANK_RECON_OK`; `financial-trust-boundary` pinned definer sets |
| E-R8 | Per-currency summaries, never cross-currency; bank balance not equated with `cash_clearing` | **VERIFIED** | A1 summary assertions; R13; browser Overview (USD / EUR cards) |
| E-R9 | PLATFORM-only UI: Overview, Import, Matching, Exceptions, History | **VERIFIED** | Web tests (42 files / 284); browser checks below; customer tenant sees no Reconciliation nav |
| E-R10 | Browser verification incl. 13-3D Billing screens; desktop / mobile; light / dark; keyboard; a11y | **PARTIAL** | OBSERVED (below). axe NOT RUN; no screen-reader test performed |
| E-R11 | Mandatory example USD 2,500.00 with ledger-unchanged proof | **VERIFIED** | A1 (E2E, real TOTP) and the browser run |
| E-R12 | Negatives and concurrency | **VERIFIED** | B3–B6, C1–C8, F1–F3, H1 (missing audit, injected rollback, safe retry) |
| E-R13 | Performance within limits | **VERIFIED** | Timings below; read fixes (migrations 43, 45, 47) and write fixes (41, 46) came from the evidence |
| E-R14 | Existing gates preserved; DB safety | **VERIFIED** | Drift 18 / 18 and privilege OK on `verify-clean` and scratch 22; checksums 47 / 47; protected ports untouched |
| E-R15 | Docs | **VERIFIED** | ADR-0028 (+ addendum A1–A10), BILLING, DATABASE, SECURITY, API, RUNBOOK, DEVOPS, ROADMAP, UI_UX, PROJECT_STATE, CHANGELOG, this section |
| E-R16 | Reversals, refunds, gateways, live banks, usage charging, deployment | **DEFERRED** (by scope) | ADR-0028 Consequences; 13-3F plan |

### Performance (EXECUTED on `verify-clean`, PostgreSQL 18 local container)

| Measurement | Before fix | After fix |
|---|---|---|
| 5,000-row statement preview (first version, migration 40) | > finance call timeout (48.3 s for 5,000 `jsonb` appends) | migration 41: 6.5–20.8 s for preview **plus** import across E2E runs before migration 46; 2,000-row cap since: G1 preview + import 2.2–3.0 s (3.0 s in the final full run) |
| Transactions read with a state filter, 5,026 transactions | 7.3 s | migration 43: ~0.1 s |
| Summary read, 5,026 transactions | 2.9–4.9 s | migration 43: 0.19–0.43 s |
| Summary read, 15,072 transactions | 4.67 s (4.38 s JIT compilation; exceeded the 5 s read timeout under E2E load) | migration 45 (`jit = off`): 0.58 s |
| 5,000-row import under full-suite load | import transaction exceeded its 12 s budget (`P2028`, answered 500; rolled back, nothing stored) | migration 46: files capped at 2,000 rows; `P2028` / `P2024` answer 503 `busy` |
| Receiving account by id, 241 accounts | valid id answered 404 (looked up in the 200-row-bounded list) | migration 47: one-account reader |
| Other readers (accounts, imports, fundings, candidates, matches, exceptions, history) | — | 2–39 ms |

No index was added beyond those in migration 40.

### Browser verification (OBSERVED, 2026-12-03; built-in browser against the local dev stack on `verify-clean`)

- **Flow:** maker and checker signed in with password + real TOTP; the maker proposed the USD 2,500.00 match
  through the step-up dialog; the checker confirmed it; ledger snapshot identical before and after; audit
  `bank_recon.match.propose` / `bank_recon.match.confirm` ALLOWED. A wrong TOTP code shows "Step-up
  verification failed"; Escape closes the dialog. EUR account approval by a second person. History, Import and
  Exceptions tabs.
- **Modes:** dark and light; 1440, 390 and 375 px widths; keyboard arrow navigation between tabs.
- **13-3D Billing:** platform view, account activity, statement (dark), platform mobile (light); a CUSTOMER
  tenant member sees only its own account and no Reconciliation nav.
- **Fixed from the observation (addendum A5):** row-specific accessible names on per-row decision buttons; the
  tab strip no longer scrolls vertically; currency-card rows stack on narrow screens.
- **Not done:** axe NOT RUN; no screen-reader test was performed.
- **Out-of-scope findings (recorded, not changed):** AUTH-REFRESH-001 (a reload signs the user out: the web
  posts `/v1/auth/refresh` without a body and Express 5 leaves `req.body` undefined); SHELL-TENANT-001 (static
  "Telvyn Platform" label in the shell for every tenant).
- **Evidence:** `D:\Claude Dev\portal.telvyn-evidence\13-3e\screenshots\` (19 screenshots).

### Security review (independent, read-only subagent over the diff vs `34660f1`)

- **Result:** 0 critical, 0 high, 2 medium, 4 low, 2 informational.
- **Fixed in this workstream:**
  - M2 evidence-producer segregation of duties (migration 44; E2E C8);
  - L3 history `details` allow-list;
  - L4 (part) 23505 on the one-open-exception index → 503 `busy`;
  - L6 import connection wait 2 s (budget 14 s < 15 s finance call);
  - I7 CSV `Object.hasOwn` and invisible-character refusal.
- **Recorded for the owner (13-3F):** M1 + L4 (part) RECON-LOCK-001 (import holds the platform governance lock;
  unlocked existing rows); L5 RECON-RATE-001; I8 RECON-OWNER-001. Nothing is deployed.
- **Verified clean:** no ledger / funding / balance write path; authorization in TypeScript and the database;
  step-up binding, consumption and replay; strict input; no web XSS sink; one live match per side.

### Regression (EXECUTED on the final code unless stated)

- **Clean replay:** `telvyn_trust_scratch_20` (40–42 from empty; 43–45 dry-run, rolled back);
  `telvyn_trust_scratch_21` (45 migrations; 46–47 dry-run, rolled back); `telvyn_trust_scratch_22`: final — 47
  migrations + seed from empty, drift 18 / 18 (`BANK_RECON_DRIFT_OK`), privilege 5 / 5.
- **`verify-clean`:** rebuilt with owner approval at the start of the phase; migrations 40–47 applied additively
  (47 rows); checksums 47 / 47 equal the LF files; drift 18 / 18 and privilege OK, re-run after the last E2E.
- **Full guarded E2E on `verify-clean`:**
  - **final (migrations 40–47, all fixes): 47 files (44 passed, 3 skipped), 635 tests (632 passed, 3 skipped),
    429 s, exit 0**, nothing else running.
  - run 2: aborted by QA-LEASE-001 (heartbeat stalled) after 11 files, all passing; concurrent work of mine was
    running at the time; log kept. Rerun unchanged, guard not weakened.
  - run 3: 47 files (43 passed, 1 failed, 3 skipped), 634 tests (630 passed, 1 failed, 3 skipped), 574 s — G1
    5,000-row import exceeded its 12 s budget under load (500) → migration 46 and the `P2028` → 503 mapping.
  - run 1 (before the security-review fixes, migrations 40–43): **47 files (44 passed, 3 skipped), 633 tests
    (630 passed, 3 skipped)**, 819 s, exit 0.
  - focused runs: one failed 2 tests on summary-read timeouts (→ migration 45); one aborted by QA-LEASE-001 in
    `beforeAll` (rerun); one failed H1 (the fixture identity may not `SET ROLE telvyn_ledger_fn`; test corrected)
    and saw E3 time out once at 30 s with no database or application error (not reproduced in three later
    runs); one failed A1 (by-id account 404, → migration 47); final focused `bank-reconciliation` 26 / 26 +
    `financial-trust-boundary` 28 / 28.
  - Skips (unchanged): `e2e-lease-drill`, `telecom-engine-live`, `telecom-engine-apply-live` (opt-in).
- **API unit:** 69 files / 976 tests passed. **Web:** 42 files / 284 tests passed.
- **Other checks:** typecheck and lint clean for api and web; `prisma validate` OK; API and web production builds
  OK; gitleaks 8.30.1 (`--redact`) on the 64 changed / new files: no leaks. `prisma validate` run with an unreachable placeholder URL.
- **CI for this branch:** see the PR (recorded on merge).

**13-3E verdict:** bank reconciliation and financial exception management are IMPLEMENTED and VERIFIED through
real services and restricted roles, with no ledger effect. Browser checks OBSERVED; axe and screen-reader
testing NOT RUN. **NOT deployed, NOT commercially active; Commercial Beta NOT READY.**

## 4H. Phase 13-3E acceptance closure (2026-12-03; ADR-0028 A11; NOT deployed)

**Scope.** Owner "Phase 13-3E final execution authorization" (AUTO-001). Worktree `D:\Claude Dev\portal.telvyn-13-3e`,
branch `feat/phase-13-3e-acceptance-closure` from `main` `32094dd` (13-3E merged via PR #49). No migration (47
unchanged). Changes: E2E C9 plus three test-robustness fixes, one drift rule, responsive fixes in four web
components, docs. Phase 13-3F not started.

**PR #49 CI evidence (13-3E):** PR required job 144247144871 + advisory audit 144247145337, green. Post-merge
(`main` `32094dd`) attempt 1: required job 144254943312 **failed** — one test, `billing-account-lifecycle` S6-D1
(parallel provisioning) `ECONNRESET`; the test and the tree were identical to the PR-tested tree. Re-run
unchanged: required job 144264850914 + audit 144264854954, green (EXECUTED; CI-FLAKE recorded, not fixed).

### Closure matrix

| # | Gate | Result | Evidence |
|---|---|---|---|
| X1 | Full guarded E2E with nothing concurrent; counts, failures, retries, skips, lease diagnostics | **PASS** (second run) | Below |
| X2 | API / web typecheck, lint, tests, builds; `prisma validate`; drift; privilege; secret scan | **PASS** | Below |
| X3 | Migration checksums against committed files; history untouched | **PASS** | Below |
| X4 | Migration 44 SoD at the database boundary: direct restricted-role calls, concurrency, revoked authority | **PASS** | E2E C9 (EXECUTED) |
| X5 | Minimum operator staffing documented; policy unchanged | **DONE** | ADR-0028 A11; RUNBOOK; no rule relaxed |
| X6 | Migration 45: JIT off only on the intended readers; before / after plans | **PASS** | Below |
| X7 | Positive scenario: exact amount and currency, independent approval, atomic audit, no duplicate, ledger unchanged | **PASS** | E2E A1 (USD 2,500.00, two people, real TOTP); C4 / F1 one live match per side; B6 / F2 dedup; H1 audit atomic with the change |
| X8 | No reconciliation operation creates, reverses or changes a ledger posting | **PASS** | `BANK_RECON_DRIFT_OK` (no ledger / funding / balance write in any definer source); A1 ledger snapshot equal; `PRIV_CHECK_BANK_RECON_OK` |
| X9 | Browser: 13-3D Billing and 13-3E Reconciliation; desktop / mobile; light / dark; keyboard; a11y; tenant visibility; errors | **PARTIAL** | OBSERVED below; axe NOT RUN; no screen-reader test |
| X10 | Synthetic evidence is not live bank verification or commercial readiness | **STATED** | ADR-0028 A11; BILLING; SECURITY; RUNBOOK |
| X11 | Docs | **DONE** | ADR-0028 A11, this section, PROJECT_STATE, CHANGELOG, SECURITY, BILLING, DATABASE, API, RUNBOOK, DEVOPS, ROADMAP, UI_UX |

### Segregation of duties at the database boundary (E2E C9, EXECUTED)

- **Direct calls:** a user holding all four reconciliation keys who imported the statement calls
  `billing.bank_recon_match_propose` and `billing.bank_recon_match_decide` directly as `telvyn_finance` with a
  valid, bound step-up grant: both `RC020`; no match row is written; the eligible maker's proposal stays PROPOSED.
- **Revoked authority:** a checker's `billing.recon.approve` assignment is revoked; the direct decide is `RC002`
  and the API answers 403; an eligible checker then confirms.
- **Concurrency:** producer and eligible maker propose at the same time → producer 403 `separation_of_duties`,
  maker 201; producer and eligible checker decide at the same time → producer 403 or 409 (whichever check it
  reaches first), checker 200; exactly one live match; the producer has no ALLOWED `bank_recon.match.*` audit row.
- **Minimum staffing that follows** (ADR-0028 A11): four different people per reconciled funding (requester,
  approver, match proposer, match checker), the importer being one of the first two or a fifth person.

### Migration 45 JIT scope (EXECUTED)

- **Scope:** on `verify-clean`, exactly 10 functions carry `jit=off`, all ten `billing.bank_recon_*` readers (43
  `bank_recon_*` functions exist); the writers and every other function keep the default; the server-wide `jit`
  stays `on`. New drift rule: `jit=off` on any function outside the readers fails the drift check. Negative control
  on `telvyn_trust_scratch_22`: `ALTER FUNCTION billing.bank_recon_import(...) SET jit = off` inside a rolled-back
  transaction → `DRIFT: jit=off is set on a function outside the reconciliation readers`; after the rollback the
  count is 10 again.
- **Before / after plans** (`auto_explain` with ANALYZE and nested statements; the "before" state is the function
  with its `jit` setting removed inside a transaction that was rolled back; 48,402 bank transactions; same actor,
  same tenant, warm cache):

| State | Summary read | JIT section in the plan |
|---|---|---|
| Migration 45 (`jit = off`) | 188.6 ms (psql 189.3 ms) | none |
| Setting removed (rolled back) | 3,249.5 ms | 254 functions; generation 17.2 ms, inlining 237.6 ms, optimization 1,199.2 ms, emission 941.5 ms, **total 2,395.5 ms** |

  After the rollback the function's configuration is again `search_path=pg_catalog, pg_temp`, `jit=off`. Plans:
  `D:\Claude Dev\portal.telvyn-evidence\13-3e\13-3e-closure-jit-plans.txt` (script `13-3e-closure-jit-plans.sql`).

### Browser re-check (OBSERVED, 2026-12-03; screenshots 20–29)

- Login error is announced (`role="alert"`), fields labelled; MFA step; Reconciliation accessibility tree: skip
  link, landmarks, Primary and Breadcrumb navigation, tablist / tabs / tabpanel, status "Loading…", labelled
  controls; Preview disabled until a file is chosen; Billing table with caption and headers.
- Dark theme through the app's Theme menu (the browser colour-scheme emulation does not drive the app theme).
- Tenant visibility: a CUSTOMER tenant member opening `/reconciliation` directly sees "Access restricted"
  (29); earlier: no Reconciliation nav, own account only in Billing (19).
- Fixed: Import and open-exception forms and their selects overflowed at 375 px and 573 px (21–26); the
  account form and overview cards stack on narrow screens.
- Open: SHELL-MOBILE-OVERFLOW-001 (27; the shell is wider than a 375 px emulated viewport on Reconciliation
  and Billing; cause not isolated without page scripts; may be an emulation artefact); the account select lists
  up to 200 accounts with no search; AUTH-REFRESH-001 (a full navigation signs the user out) unchanged.
- axe NOT RUN (no tooling; page scripts not used); no screen-reader test.

### Test robustness fixes (no product change)

- A1 picks a value date at least 10 days away from any other unmatched USD 2,500.00 approved funding (earlier
  runs left such fundings on the shared database, making the candidate `AMBIGUOUS`).
- The TOTP step-up helper waits for the next 30 s step when fewer than 3 s remain (a code from the previous
  step was refused once across the boundary).
- C9 accepts 403 `separation_of_duties` or 409 for the losing concurrent call: `already_reconciled` on propose (migration 44 checks segregation after the one-live-match invariant) and `already_decided` on decide. The first full run failed on exactly this race (below).

### Regression (EXECUTED on the final code)

- **Full guarded E2E on `verify-clean`, nothing else running:**
  - **run 2 (final code): 47 files (44 passed, 3 skipped), 636 tests (633 passed, 3 skipped), 520 s, exit 0.**
    Exclusive run lease acquired, worker drain fence clear; no lease abort, no retry.
  - run 1: 47 files (43 passed, 1 failed, 3 skipped), 636 tests (632 passed, 1 failed, 3 skipped), 410 s — the
    new C9 expected 403 for the producer's concurrent proposal and got 409 `already_reconciled` (the eligible
    maker had committed first; migration 44 checks segregation after the one-live-match invariant). Producer
    refused either way; test assertion corrected (no product change). Log kept.
  - focused `bank-reconciliation` while developing C9: run 1 failed 2 (A1 `AMBIGUOUS` from leftover equal
    fundings; C9 decide race 409), run 2 aborted by QA-LEASE-001 (heartbeat stalled; rerun unchanged), run 3 failed
    A1 step-up across a TOTP step boundary, run 4 27 / 27.
  - Skips (unchanged, opt-in): `e2e-lease-drill`, `telecom-engine-live`, `telecom-engine-apply-live`.
- **`verify-clean` and `telvyn_trust_scratch_22`:** drift 21 / 21 `_OK` (incl. `BANK_RECON_DRIFT_OK` with the new
  rule) and privilege 5 / 5 `_OK` on both, after the final E2E.
- **Checksums:** 47 / 47 applied checksums equal both the working-tree files and the committed blobs; no
  migration content changed (working-tree differences are line endings only and are not committed).
- **API unit:** 69 files / 976 tests passed. **Web:** 42 files / 284 tests passed. Typecheck and lint clean for
  api and web; `prisma validate` OK (unreachable placeholder URL); API and web production builds OK.
- **Secret scan:** gitleaks 8.30.1 (`--redact`) over the 18 changed files: no leaks.
- **Security review of this diff:** test, drift-check, CSS-class and documentation changes only; no route, contract,
  authorization, migration or runtime privilege change; the drift rule only adds a refusal. No finding.

**13-3E closure verdict:** FUND-RECON-001 is **ACCEPTED for development scope**: evidence integrity, maker-checker
and evidence-producer segregation hold at the API and at the database boundary; no ledger effect; migrations 44
and 45 verified. Browser checks OBSERVED; axe and screen-reader testing NOT RUN. All evidence is synthetic.
**NOT deployed, NOT commercially active; Commercial Beta NOT READY.**


## 5. Security and production-activation register

| ID | Finding | Severity | Component | Phase | Acceptance criteria | Activation impact |
|---|---|---|---|---|---|---|
| FIN-TRUST-001 | Direct `ledger_post` by runtime role | Critical (activation) | DB ACL / ledger | 13-3A | §4 criteria | **REMEDIATED (13-3A, §4A)** for B2–B4; residual RR-1 |
| FIN-TRUST-002 | Step-up grant manufacture | High | `StepUpGrant` ACL | 13-3A | §4 criteria | **REMEDIATED (13-3A, §4A)**; residual RR-2/RR-3 |
| FIN-TRUST-003 | Runtime-writable authority tables | High | authz tables / DEFINER trust | 13-3A | §4 criteria | **REMEDIATED (13-3A, §4A)** fail-closed; residual RR-4; governance = 13-3B |
| TB-RR-1 | One API process holds all three credentials + the MFA key (ADR-0023 RR-1) | High (activation) | architecture | Before commercial activation | Separate auth / finance processes with separately held credentials. *13-3B:* design PROPOSED; ADR-0024 G9 mandatory. *2026-12-01:* ADR-0025 implemented — three processes, caller assertions, operation-bound attestation, TOTP read isolation (§4C) | **SATISFIED (§4C; merged PR #44, `main` `2c243b4`)** for single-process compromise; production prerequisites (mTLS, `pg_hba`, KMS, shared jti / limiter store, legacy TOTP re-encryption) before deployment |
| RR-2 | `telvyn_finance` can consume a genuine operator grant within its 300 s life and write audit rows of its choosing; **since 13-3B also governance actions** (completing an assignment needs two governors' live grants) | Medium | finance service | TB-RR-1 / 13-3C | *2026-12-01:* reduced by ADR-0025 — the grant must match the attested operation's purpose and actor, finance cannot mint grants or attestations; external append-only audit sink still open | **CLOSED for money movement and authority changes (13-3C, ADR-0026 F8, §4D PF-5)** — DB verifies the digest; residual RR-2-AUD (Low) |
| RR-3 | `telvyn_authn` can mint grants / change MFA state for any user (TOTP verified in the application) | Medium | authn service | TB-RR-1 | *2026-12-01:* the DB credential alone yields no attestation (signing key outside the DB); the authn SERVICE still holds the TOTP key — KMS / HSM-held key before production | **OPEN (reduced to the authn-service boundary)** |
| RR-4 | `telvyn_app` can impersonate users for non-financial purposes and re-activate suspended memberships / users (financial impact removed by ADR-0024 auto-revocation) | Medium | DB identity | Unscheduled | Non-financial session / credential writes moved out of the general runtime | **OPEN** (non-financial) |
| RR-TXSIG-001 | A UI / API relaying a genuine TOTP can spend that user's one step-up on an operation of the attacker's choice (TOTP carries no transaction binding) | Medium | step-up | Before money-moving operations | Transaction signing / out-of-band confirmation of the operation details, or owner risk acceptance | **CLOSED for money movement (13-3C, ADR-0026 F9, §4D PF-6)**; delivery transport TXSIG-DELIVERY-001 open (fail-closed) |
| PLATFORM-POST-001 | Platform-owned / actor-less postings cannot be authorized (authorization requires tenant, account, actor) | Info (fail-closed) | ledger | 13-3C | Approved counterparty treatment + catalogue row | **CLOSED (13-3C, ADR-0026 F1–F3)** — `cash_clearing` platform account, `DEDICATED` catalogue row |
| OSF-GOV-001 | No governed assignment/delegation of financial keys (provision, suspend, close, 3 read keys) | High (operational) | RBAC | 13-3B | Maker-checker, step-up, audited assignment; no self-assignment; holding ≠ delegating; a DEFINER path owned by a dedicated NOLOGIN role recognised by the TB-R3 guards | **REMEDIATED by 13-3B (ADR-0024)** — gate evidence EXECUTED (§4B/§6); PR #43 and post-merge CI green (§6); not deployed |
| UI-GOV-001 | No web UI for financial permission governance (API only) | Medium (constitution deviation) | web | Before commercial activation | Governance screens (request, review with details hash, decide, revoke, history) on the design system, accessible, E2E-tested | **OPEN** — deviation from the "API and UI screens" definition of done, recorded in ADR-0024 |
| X-R06 / M-R07 | Audit cannot verify a supplied `ledgerTransactionId` | Medium | audit writer | First 13-3 posting op | Ledger tx id taken from the same-tx posting result only, verified in DB | **CLOSED for `prepaid.funding.manual` (§4D PF-7)**; applies again to every future posting operation |
| SEC-RLS-001 | Production RLS (ADR-0005) | High | DB | Before production | Policies on tenant tables; tested | **Blocks production** |
| SEC-DEP-001 | 44 advisories (4 critical, 18 high) | High | dependencies | Before Commercial Beta | No exploitable critical/high in production deps | **Blocks Beta** |
| QA-LEASE-001 | E2E run lease lost mid-run (intermittent) | Low (reliability) | test harness | Ongoing | Root cause found; no false aborts in N runs. *2026-12-01:* one cause DEMONSTRATED and fixed (Prisma `max_idle_connection_lifetime` retired the pinned lease connection at ~300 s — a true loss); full runs 3 and 4 uninterrupted, runs 1–2 aborted fail-closed with "heartbeat stalled" (cause not demonstrated; stall diagnostics added). Lease protection unchanged | **OPEN (narrowed)** — None (CI evidence) |
| OPS-READ-001 | No per-caller rate limit on financial reads | Medium | API | Before activation | Per-actor limit, 429, tested | Blocks activation |
| OPS-POOL-001 | Connection-pool sizing unreviewed | Medium | infra | Before production | Sized pool + load test. *2026-12-01:* every pool bounded (api 10/5, authn 4/5, finance 6/5; 503 on exhaustion); budget formula in DEVOPS (29 ≤ 100 with defaults); no production sizing without measured workload; per-role `CONNECTION LIMIT` a prerequisite | **OPEN** — blocks production |
| OPS-READ-002 | Overload tested only locally (150+75 → 503, 0×500) | Low | API | Before production | Load test in staging | Production |
| LIFECYCLE-POLICY-001 | Transition-specific reason codes | Low | S6 contract | Before commercial lifecycle use | Owner-ratified edge mapping | Commercial lifecycle |
| CLOSE-OBL-001 | Closure obligations (reservations, open invoices) | Medium | S6 closure | 13-3 / 13-7 | Checked under lock | Closure of funded accounts |
| POL-REFUND-001 | Refund vs forfeit at closure | Owner decision | policy | 13-8 / Phase 15 | Owner decision recorded | **DECIDED (2026-12-01): refund, never forfeit** — enforced by BL008 until FUND-REFUND-001 exists |
| CI-NODE20 | Node 20 actions deprecation | Low | CI | Maintenance | Actions upgraded | None |
| ENV-CHK-001 | Historical local-verify S4 checksum differs (applied pre-fix) | Low (env-only) | local-verify DB | None (preserved) | Not used as evidence; CI replay authoritative | None |
| TXSIG-DELIVERY-001 | No authentication-domain sender for `AuthnMessageOutbox` (confirmation codes) | High (activation, fail-closed) | authn / ops | Before production funding | Sender in the authn trust domain; delivery tested; general `EmailOutbox` never used. *13-3C-V:* worker built and verified with an in-memory transport (§4E, ADR-0026 F13) | **PARTIAL** — production transport (provider, SPF/DKIM/DMARC, authn-held secret, monitoring) owner-gated; `AUTHN_MAIL_TRANSPORT=disabled` only, funding impossible outside tests |
| RR-2-AUD | Finance can add extra ALLOWED audit rows for provisioning / lifecycle | Low | finance service | Unscheduled | Those audit writes bound to their real change | **CLOSED for orphan / duplicate ALLOWED rows (13-3C-V, FA007, §4E V6a)**; residual RR-2-AUD-META |
| FUND-RECON-001 | No bank reconciliation of `cash_clearing` | Medium | billing ops | Before commercial funding | Reconciliation procedure / report | **OPEN** |
| FUND-REV-001 | No reversal of a posted funding | Medium | ledger | Before commercial funding | Catalogued reversing operation with maker-checker | **OPEN** |
| FUND-REFUND-001 | No refund operation at closure | Medium | ledger | Before closing a funded account | Catalogued refund operation with maker-checker | **OPEN** (BL008 blocks closure meanwhile) |
| UI-FUND-001 | No web UI for prepaid funding (API only) | Medium (constitution deviation) | web | Before commercial activation | Funding screens (request, confirmation, review with details hash, decide, history) | **OPEN** — recorded in ADR-0026 |
| VC-REBUILD-001 | Local `verify-clean` holds two rolled-back attempts of `20261201120000`; Gate B refuses it | Low (env-only) | local verify DB | Before next local E2E there | Owner-approved rebuild from empty | **CLOSED (13-3C-V, §4E)** — rebuilt from LF blobs; 36/36 checksums equal git; then 37 |
| RR-2-AUD-META | Finance composes the content (details, IP, user agent) of the provisioning / lifecycle audit rows it writes | Low | finance service | Unscheduled | Audit content derived inside the definers, or external append-only sink | **OPEN** |
| FUND-DL-001 | Cross-approval deadlock of funding approvals (accepted residual in §4D) | Low | funding definers | 13-3C-V | Deterministic lock order | **CLOSED (DL-1, ADR-0026 F14; §4E V4b; fix INFERRED, pre-fix deadlock not reproduced)** |
| FUND-ID-001 | One human holding two governed user accounts could be maker and checker | Low (operational) | identity | Before commercial funding | Operator identity proofing (operational control) | **OPEN** (owner-visible residual) |
| EMAIL-VERIFY-001 | `emailVerifiedAt` not cleared by the database on email change; general API writes both columns | Low (today) | DB identity | Before a non-financial confirmation purpose | Clear on change in the DB; verification written only by a definer | **OPEN** |
| GOV-DL-001 | Governance approval vs funding approval (or email change vs approval) can deadlock across two tenants | Low (fail-safe 40P01 / 55P03 → 503) | DB definers | Unscheduled | Same sorted pre-lock in `fin_gov_request_approve` | **OPEN** |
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

13-3B evidence (`verify-clean` + CI): migrations `20261130210000` + `20261130210100` applied after
`trust-roles-bootstrap.sql` creates `telvyn_fin_gov`. EXECUTED (verify-clean rebuilt from empty with owner approval, 2026-11-30): 31/31 migrations applied after `trust-roles-bootstrap.sql`, none failed or rolled back; checksums 31/31 byte-exact (no tracked migration modified); 11/11 drift blocks incl. `FIN_GOV_DRIFT_OK` (G-R1..G-R9); `PRIV_CHECK_OK` + `PRIV_CHECK_GOVERNANCE_OK`; API unit 56 files / 769 tests; full guarded E2E (run alone): 4 sequential guarded batches (each with its own run lease and Gate A/B, 31 migrations) covering all 42 files: 39 files passed / 3 skipped, 522 tests passed / 3 skipped — single-process full runs aborted fail-closed on run-lease loss (QA-LEASE-001: the pinned lease connection is transparently re-established after a local TCP reset; guard not weakened); governance suite 39/39 (incl. security-review cases SR-M1, SR-M3a, SR-M3b, SR-L1); web 39 files / 257 tests; typecheck, lint, `prisma validate`, production build green; gitleaks 0 findings (53 changed files). An earlier pre-hardening run (30 migrations) lost its run lease while build/unit ran concurrently and aborted fail-closed (QA-LEASE-001; lease not weakened). CI (PR run, post-merge run) — EXECUTED — PR #43 (commit `cd55f2a`): required job 142059516235 + advisory dependency audit 142059515588 green; merged to `main` as `7962fcd`; post-merge required job 142064473134 + audit 142064472345 green.

TB-RR-1 evidence (EXECUTED 2026-12-01, worktree `portal.telvyn-tb-rr-1`; local counts are not CI evidence):
migrations `20261201090000` / `090100` / `090200` / `090300`; clean replay from empty on new scratch databases
(`telvyn_trust_scratch_3` 33, `_4` 34, `_6` 35; `_5` = a failed first attempt of `090300` — malformed assertion
array, fixed before any other database applied it; never reused); verify-clean additively 31 → 35; checksums 35/35
byte-exact (four 13-3B files restored from a CRLF checkout to their LF bytes on disk, no content change); 14/14
drift blocks; `PRIV_CHECK_OK` + `PRIV_CHECK_GOVERNANCE_OK` + `PRIV_CHECK_PROCESS_ISOLATION_OK`; API unit 62 files /
831 tests; web 39 / 257; typecheck, lint, `prisma validate`, API and web production builds; generated contract in
sync; `docker compose config` of the isolation topology; image built — runs as `node` (uid 1000), code and
dependencies root-owned and unwritable, read-only root filesystem honoured, no Docker socket, authn boot refused
without its secrets (variable named, no value). Focused E2E after the review fixes: 5 files / 111 tests. Full
guarded E2E (each a single run with its own lease): run 1 and run 2 aborted fail-closed ("heartbeat stalled"; one
with a 30 s governance HTTP-surface timeout); run 3 uninterrupted 43 files (40 passed / 3 skipped), 548 tests (545
passed / 3 skipped); run 4 on the final code uninterrupted 43 files (40 passed / 3 skipped), 550 tests (547 passed
/ 3 skipped). Skips by design (live-engine and lease-drill suites). CI — EXECUTED — PR #44 (commit `e276eee`): required job 142650652779 + advisory dependency audit 142650653240 green (Gate A+B ran against 35 migrations; per-test CI counts not read); merged to `main` as `2c243b4`; post-merge required job 142678677918 + audit 142678677234 green.

## 7. Phase 13-3 plan (historical proposal; 13-3C delivered the first operation — see §4D and ADR-0026)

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
