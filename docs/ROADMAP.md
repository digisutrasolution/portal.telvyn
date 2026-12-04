# ROADMAP.md — Telvyn PROMAX Master Build Program

> Owner-defined 20-phase sequence (locked 2026-08-26). Read with
> PROJECT_STATE.md (status taxonomy + blockers) and ADR/. Every phase ships
> under the constitution's definition of done: production-ready, tested,
> secure, documented, both API and UI where implied. Docs + CHANGELOG update
> with each phase.

## Cross-cutting rules

- **Security is not a phase** — the SECURITY.md 30-area baseline applies to
  every phase; the toll-fraud spec (SEC-002) must ship **with the first
  call-affecting feature (Phase 12 at the latest)**, not with Phase 16.
- **Docs-as-you-build**: DATABASE/API/TELECOM/BILLING/etc. sections move from
  PLANNED→EXISTING as each phase lands; audits re-run at phase boundaries.
- A phase may start before its predecessor is 100% polished, but a phase's
  **gate decisions must be resolved before its build starts**.

## The 20 phases

| # | Phase | Scope (deliverables) | Gate decisions required first | Status |
|---|---|---|---|---|
| 1 | **Application Shell** | Repo scaffold (git + monorepo), stack foundation, CI (lint/typecheck/test/dep-audit/secret-scan), docker dev data plane, `.env.example`, base API + web apps, health endpoints, portal shell (rail/header/⌘K frame) on the design system | ADR-0002 ✔ frontend; ADR-0003 ✔ backend | **Frontend shell SHIPPED** (2b18890); **API scaffold + health SHIPPED** w/ Phase 2 |
| 2 | **Authentication** | argon2id, JWT access + rotating refresh w/ reuse detection, server-side sessions, TOTP MFA + step-up, login/MFA screens, session management UI | — (design locked) | **API IMPLEMENTED 2026-08-27** (e2e pending data-plane run); login/MFA UI screens pending |
| 3 | **Tenant system** | Tenancy model implementation, tenant/customer entities, data-layer isolation (app-scope or RLS) + cross-tenant leak test suite | ✔ ADR-0004 | **IMPLEMENTED 2026-08-27** (e2e pending data-plane run) |
| 4 | **RBAC** | Permission catalogue (seeded), roles, per-route guards (deny-by-default), route↔permission coverage tests, role assignment | ✔ system roles seeded | **IMPLEMENTED 2026-08-27** (custom roles + groups + wildcard grants) |
| 5 | **Design system** | v0.1 spec + reference sheet DONE; this phase = owner approval, then component library implementation (tables, forms, drawers, status, palette) in the chosen stack | ~~Owner approval~~ ✔ 2026-08-26; ADR-0002 | **v0.1 APPROVED** — component library implementation awaits ADR-0002 |
| 6 | **Admin system** | User management, role admin, tenant/customer admin, settings; maker-checker config; impersonation only via dedicated ADR | ADR if impersonation wanted (SEC-007) | Not started |
| 7 | **Audit logging** | Append-only audit table (same-transaction writes), audit trail viewer UI, retention policy | — (design locked) | Not started |
| 8 | **Telecom foundation** | DID lifecycle state-machine engine, carrier-adapter abstraction (one interface), provisioning queue + workers, local↔carrier reconciliation framework | Queue tech (inside ADR-0002) | Not started |
| 9 | **DID** | Inventory (search/filter/order/assign/release), lifecycle UI (table + drawer per design system), idempotent order flow | **Carrier/DID-supply selection** (TELECOM.md UNKNOWN #1) | Not started |
| 10 | **Carriers** | Carrier management module, vaulted credentials (references only), per-carrier adapter implementations, carrier health signals | Carrier contracts; secret store (SEC-006) | Not started |
| 11 | **SIP** | SIP trunk/delivery configuration (if delivery model includes SIP): trunk entities, IP ACLs, credential handling. **Public-IP constraint applies — never behind CDN** | **Delivery-model decision** (TELECOM.md UNKNOWN #2) | Not started |
| 12 | **Routing** | Per-DID routing config (versioned/audited — "what routed at time T"), routing UI, **toll-fraud rails ship here**: spend/velocity/geo limits, balance gates, kill-switch (SEC-002 spec) | Toll-fraud spec written & approved | Not started |
| 13 | **Billing** | Double-entry ledger spine + idempotency guard, wallet OR invoicing per ADR, NRC/MRC charge cycles, reconciliation job + drift alert, ledger drill-down UI | ✔ ADR-0022 (DB-003) | **Phase 13 IN PROGRESS.** **13-1 ledger foundation CLOSED AND ACCEPTED (merged, not deployed)** — spine + idempotency guard (13-1B+C, PR #21) and exact money + secure internal posting integration (13-1D+E, PR #22, incl. CI-002 fix) **merged to `main`** (`68d4da2`); 13-1F doc closure merged (PR #23, final baseline `d24a142`); NOT deployed; **13-2A design gate COMPLETE — architecture OWNER-APPROVED 2026-11-26 (ADR-0022 Amendment 5)**; **13-2B implementation NOT STARTED — separate owner authorization required** (see below); **13-2 through 13-9 not implemented** (wallet/charge-cycles/reconciliation/UI not started) |
| 14 | **CDR** | Ingest workers (dedupe by carrier record id), monthly-partitioned storage + automated partition management, CDR viewer + filters + export | CDR source + volume (DB-005) | Not started |
| 15 | **Payments** | Payment rails per ADR (manual/crypto/PSP), signed webhooks + replay dedupe, top-up/settlement flows, compliance posture documented | **Rails ADR (SEC-005)**; AML/KYC ownership | Not started |
| 16 | **NOC** | The operational cockpit: work queues (stuck orders/ports, failed provisioning), system health tiles, **Fraud Center** (limit trips, lock-down), alert → runbook wiring, notification center | Phases 8–14 emitting signals | Not started |
| 17 | **AI** | AI-assisted operations (scope to be defined with owner: e.g. operator copilot, anomaly explanation, support assistant). Claude API; feature toggles; no autonomous money/provisioning actions without step-up confirm | **Owner scope definition** | Not started |
| 18 | **CRM** | Customer relationship layer (scope to be defined: accounts, contacts, support notes/tickets, lead intake) integrated with tenant/billing data | **Owner scope definition** | Not started |
| 19 | **Reporting** | Usage/spend reports, statements, trend analytics (dataviz-consistent), scheduled exports (CSV), per-customer and platform views | Billing + CDR live (13, 14) | Not started |
| 20 | **DevOps/maintenance** | Completes what Phases 1+ started: production deploy pipeline + rollback, monitoring/alerting stack, backup automation + restore drills, DR sign-off, full runbook population, maintenance mode | **Hosting decision**; DR targets sign-off (DB-006) | Not started |

## Phase 13-2A — design-only gate (within Phase 13-2)

**Phase 13-2A: BillingAccount, financial authorization and chart-of-accounts
architecture design.** Status: **COMPLETE — architecture OWNER-APPROVED
2026-11-26**, recorded in **ADR-0022 Amendment 5** (§"Phase 13-2A architecture
decisions"). Design only: no schema, migration, code, privilege, or endpoint
change was made. **Phase 13-2B (implementation) is IN PROGRESS** — see the
slice register below; each slice requires its own explicit owner authorization. Bound by ADR-0022 (the five owner
decisions, D1–D4, R1–R6 and the Amendment 3 safeguards are not reopened). Phase 13
slice numbering (13-1…13-9) is the billing roadmap, not the historical Phase
12A…12R telecom tracking.

Decisions (summary — the authoritative text is ADR-0022 Amendment 5):

| ID | Design topic | Owner decision (2026-11-26) | Lands |
|---|---|---|---|
| BA-01 | BillingAccount ownership | Non-null, immutable tenant owner; platform access via explicit audited path | 13-2 |
| BA-02 | Customer/account relationships | Many per tenant; unique number; per-tenant label; one default per (tenant, currency) | 13-2 |
| BA-03 | Account provisioning | Platform-only + explicit permission + step-up; atomic, idempotent, same-tx audit; no zero-amount ledger tx | 13-2 |
| BA-04 | Currency boundaries | Immutable currency, enforced on linked ledger accounts | 13-2 |
| BA-05 | Billing mode | Shared table, immutable mode, successor account on change | 13-2 |
| BA-06 | Account lifecycle | ACTIVE / SUSPENDED / CLOSING / CLOSED; start ACTIVE; CLOSING→ACTIVE allowed; CLOSED terminal | 13-2 |
| BA-07 | Account-level locking | Ordered `FOR UPDATE` before ledger idempotency; bounded outer retry | 13-2 |
| BA-08 | Financial RBAC | Wildcard-excluded high-risk permissions; maker-checker; retire `wallet.credit`; MFA required; no auto-grants | 13-2 |
| BA-09 | Authorized ledger-context minting | Private `FinancialAuthorizationService` + architecture test + lint | Before 13-3 |
| BA-10 | Chart of accounts (**OB-1 resolved**) | `LedgerAccount.billingAccountId` + `billing.ledger_account_open` | Foundation 13-2 · prepaid before 13-3 · postpaid before 13-4 |
| BA-11 | Posting-matrix boundaries | Framework only; entries approved per slice | Before 13-3 / 13-4 |
| BA-12 | Financial read visibility | SECURITY DEFINER read functions; masked projections | Metadata 13-2 · balances before 13-3 |
| BA-13 | Platform vs tenant boundaries | Tenant-scoped; column-level UPDATE, no DELETE; RLS still deferred | 13-2 |
| BA-14 | Financial audit requirements | Dedicated append-only table, same transaction, fail closed | 13-2 |
| BA-15 | Financial step-up authentication | Server-side single-use grant + TOTP replay guard | 13-2 |

**Resolved boundary decisions:**

- **OB-1 — Chart-of-accounts timing — RESOLVED (Amendment 5).** 13-2A: COA
  architecture; 13-2: COA foundation (no platform accounts, no postings); before
  13-3: prepaid platform accounts + prepaid posting matrix; before 13-4: postpaid
  receivable accounts + postpaid posting matrix.
- **OB-2 — Financial-authorization timing — RESOLVED (Amendment 5).**
  Dependency-based gates supersede "before 13-9": each financial control (RBAC,
  audit, step-up, read visibility, minting, locking) must exist before the
  **first** implementation that depends on it. Consequence: **13-2 includes
  financial RBAC, same-transaction financial audit and step-up MFA.**

**Owner values still open** (not decided by 13-2A): account-number format; usage
→ account selection (13-5); lock/transaction timeouts and retry count; step-up
TTLs and freshness; dual-control thresholds; refund vs forfeit of prepaid funds at
closure; export rules; tenant-owned receivable interpretation; reseller
sub-customer billing (tenant-hierarchy ADR); tenant self-service provisioning
(separate architecture approval). Separate follow-up: convert the fraud plane's
money-as-`number` (`completeCall`) to BigInt before any billing↔fraud integration.

Out of 13-2A (later billing slices / phases, per ADR-0022): wallet projections
(13-3), CreditProfile and credit limits/approval (13-4), reservation TTL defaults
and exposure limits (13-5), late-CDR settlement and reconciliation (13-6), billing
cycles, terms, tax, invoice numbering, overdue and suspension (13-7), payment
posting (13-8), refunds/chargebacks (partly Phase 15), rating and rounding (Phase 14).

## Phase 13-2B — implementation slices (within Phase 13-2)

**Slice register OWNER-APPROVED 2026-11-26** (IDs fixed; order is the owner-approved execution
order, not the ID order). Each slice still needs its **own explicit owner authorization**; approval
of the register authorizes none of them. S9 is reduced to 13-2 closure verification because its ADR
work merged with 13-2A (PR #26).

**Execution order:** S3 → S1 → S2 → S4 → S5 → S6 → S8 → S7 → S9.

| Slice | Scope | Depends on | Status |
|---|---|---|---|
| S3 | BillingAccount **inert DB foundation**: table + enums, immutable identity, DB lifecycle floor, label/default/lineage uniqueness, tenant-type guard, **no runtime privileges** | — | **MERGED** (PR #27, `6fea9fa`; post-merge CI #58 green); NOT deployed |
| S1 | Financial authorization foundations: wildcard exclusion, MFA-for-finance, StepUpGrant, TOTP replay guard, retire `wallet.credit` | — | **MERGED** (PR #28, `032ee95`; post-merge CI green); NOT deployed |
| S2 | Financial audit writer (dedicated append-only table, same transaction, fail closed) | — | **MERGED** (PR #31, `fd0c3d1`; post-merge CI #66 green); **inert** (empty operation catalog); NOT deployed |
| S4 | Chart-of-accounts foundation: `LedgerAccount.billingAccountId` + `billing.ledger_account_open` | S3 | **IMPLEMENTED + VERIFIED** (disposable `local-verify` env + CI); released through the S4 PR; **inert** (no runtime EXECUTE); NOT deployed |
| S5 | Atomic idempotent platform provisioning (via SECURITY DEFINER `billing.billing_account_provision`; the proposed direct BillingAccount grant was rejected) | S1, S2, S3, S4; account-number format + step-up TTLs (O1–O7) | Implemented + verified (S5 PR); not deployed |
| S6 | Ordered account locking + full lifecycle transition matrix (via SECURITY DEFINER `billing.billing_account_transition`; the column-level runtime UPDATE grant was superseded by ADR-0022 Amendment 6) | S5; lock timeout/retry values (S6-D1..D4) | Merged (PR #35, `cd06bb3`); not deployed |
| S8 | Restricted metadata reads (SECURITY DEFINER read functions, masked projections; ADR-0022 Amendment 7) | S5 | Implemented + verified (`verify-clean` + CI); released through the S8 PR; balances / statements / exports deferred; NOT deployed |
| S7 | Private ledger-context minting boundary (`FinancialAuthorizationService`; ADR-0022 Amendment 8) | S1, S6 | Implemented + verified (`verify-clean` + CI); inert — production operation catalog empty, no posting caller; NOT deployed |
| S9 | 13-2 closure verification (`FINANCIAL_FOUNDATION_ACCEPTANCE.md`; ADR-0022 Amendment 9) | all | Done — foundation ACCEPTED WITH CONDITIONS; commercial activation NOT READY (FIN-TRUST-001/002/003, governance, RLS, SEC-DEP-001); NOT deployed |

**Phase 13-3 slices (re-sequenced by the owner's 13-3A authorization, 2026-11-30):**

| Slice | Scope | Status |
|---|---|---|
| 13-3A | Financial trust-boundary remediation (ADR-0023): three runtime identities, owner-only protected authority, catalogue-keyed single-use posting authorization, mandatory posting audit | Implemented + verified; **merged** (PR #42, `main` `5f7f10e`); FIN-TRUST-001/002/003 remediated for credential compromise; residual TB-RR-1 (process isolation) needs an owner decision; NOT deployed |
| 13-3B | Maker-checker governance for financial-key assignment (OSF-GOV-001) — the first runtime assignment path, recognised by the 13-3A guards | **Implemented + verified** `feat/phase-13-3b-financial-governance` (ADR-0024, owner-authorized 2026-11-30); gate evidence EXECUTED; NOT deployed; no real-user assignment; governance UI deferred (UI-GOV-001) |
| TB-RR-1 | Process isolation of authentication trust and financial execution (authn-svc / finance-svc, isolated TOTP key, operation-bound step-up attestations) | **Implemented + verified (ADR-0025, 2026-12-01)**, not deployed. Production prerequisites remain: transport mTLS / pg_hba, KMS for the TOTP key, compiled image, per-role connection limits, cross-replica jti cache. RR-TXSIG-001 (transaction signing) open |
| 13-3C | Counterparty treatment + first catalogued operation (`prepaid.funding.manual`), mandatory positive end-to-end posting test | **Merged** (PR #46, `main` `1e7f1f5`; PR CI 142943462223, post-merge CI 142954306929) (ADR-0026, owner-authorized 2026-12-01); RR-2 + RR-TXSIG-001 closed for money movement; NOT deployed; funding screens deferred (UI-FUND-001) |
| 13-3C-V | Funding verification and completion: verify-clean rebuild (VC-REBUILD-001), authentication-domain delivery worker (TXSIG-DELIVERY-001), DL-1 lock order, FA007 change-bound audit (RR-2-AUD), requirements reconciliation, positive + negative posting evidence | **Implemented + verified** `feat/phase-13-3c-v-funding-verification` (owner-authorized 2026-12-02; acceptance §4E); NOT deployed; production transport owner-gated |
| 13-3C-V | (merged) | **Merged** (PR #47, `main` `4eecc99`; PR CI 143024281130, post-merge CI 143031431211) |
| 13-3D | Financial balances, transaction history and on-demand statements (ADR-0027): ledger-derived reads (no projection), governed `billing.balance.read`, web Billing screens | **Implemented + verified** `feat/phase-13-3d-financial-statements` (owner-authorized 2026-12-02; acceptance §4F); NOT deployed; exports deferred |
| 13-3D | (merged) | **Merged** (PR #48, `main` `34660f1`; PR CI 143616479517, post-merge CI 143628427361) |
| 13-3E | Bank reconciliation and financial exception management (ADR-0028, FUND-RECON-001): receiving-account registry, strict CSV statement import, deterministic candidates, one-to-one maker-checker matching, exceptions, per-currency summary, PLATFORM web screens; never touches the ledger | **Merged** (PR #49, `main` `32094dd`; acceptance §4G; closure §4H: database-boundary SoD, JIT scope, staffing minimum, browser re-check); NOT deployed; evidence so far synthetic — production needs real bank evidence |
| 13-3F.. | Reversal (FUND-REV-001), refund (FUND-REFUND-001), closure obligations | Not started |

**13-3B decisions (ADR-0024 G1–G10, Accepted 2026-11-30; taken by engineering under the owner's 13-3B
authorization, owner may ratify or amend):** G1 `billing.*` authority only from ACTIVE
`FinancialPermissionAssignment`s; G2 drift-pinned policy catalogue; G3 delegation keys
`billing.governance.*` separate and OWNER_ONLY; G4 owner bootstrap script only, no runtime bootstrap; G5
maker-checker state machine with details-hash review; G6 24 h request expiry (72 h cap), no assignment
expiry yet; G7 independent actor checks with purpose-, session- and transaction-bound step-up, separation
of duties and 90-day reciprocity; G8 atomic append-only governance audit; G9 no real-user assignment in
13-3B, TB-RR-1 before any; G10 NOLOGIN owner `telvyn_fin_gov`. Owner values still open: dual-control
thresholds, re-certification period, governance-event retention, who holds `billing.governance.revoke` in
production, whether governance keys ever become maker-checker grantable.

**S3 database decisions (OWNER-APPROVED 2026-11-26):** S3-D1 label required, non-blank, unique per
tenant on `lower(btrim(label))` among non-CLOSED accounts (max length → S5); S3-D2 successor lineage
by composite FK `(successorOfId, tenantId)` → `(id, tenantId)` RESTRICT, at most one successor, no
self-reference, insert-only and immutable (mode change not DB-enforced); S3-D3 the database enforces
only "insert must be ACTIVE" and "CLOSED is terminal" (full matrix → S6); S3-D4 `statusChangedAt` only
(actor/reason → S2 audit); E — `telvyn_app` holds **no** BillingAccount privilege in S3 (DELETE is
never granted).

**S1 decisions (OWNER-APPROVED 2026-11-26):** G1 financial step-up grant lifetime **300 s** — one value
for freshness and lifetime; no separate challenge object (the TOTP code is verified at issuance, ±1 step);
grants are single-use and purpose-bound. G2 S1 ships a migration (`StepUpGrant`, `User.mfaLastTotpStep`,
`wallet.credit` retirement) and `telvyn_app` gets SELECT + INSERT + UPDATE(`consumedAt`) on `StepUpGrant`
only — never DELETE. G3 S1 adds the `wildcardExcluded` catalog flag and enforcement but names **no**
financial permission key (the first is named in S5). G4 in S1, conferring any wildcard-excluded
permission through a custom role or role assignment **fails closed**; the governed path (step-up, no
self-assignment, same-transaction audit) opens in S2/S5.

**S2 decisions (OWNER-APPROVED 2026-11-27):** F1 the `operation` column is CHECK-formatted and the code
catalog is **empty in S2** (first operation named in S5; the writer refuses anything outside it). F2 one
table with `decision` ALLOWED/DENIED; S2 writes ALLOWED only, in the caller's transaction; the
denied-attempt writer (own transaction) is **S5**. F3 human actors only — `actorUserId` + `actorTenantId`
NOT NULL, FK RESTRICT; no actor type or system actor until service identities exist. F4 `tenantId` NOT
NULL (owner of the affected object); `billingAccountId` nullable with composite FK `(billingAccountId,
tenantId)` → `BillingAccount(id, tenantId)`; actor tenant must equal owner tenant unless PLATFORM. F5
`before`/`after`/`details` plain jsonb objects ≤ 4096 bytes and ≤ 50 keys (writer + DB CHECK), recursive
sensitive-key denylist rejects the whole event, `reasonCode` `^[A-Z][A-Z0-9_]{2,63}$`, no free text. F6
runtime SELECT + INSERT only; trigger refuses UPDATE/DELETE/TRUNCATE; FKs RESTRICT; no
`updatedAt`/`deletedAt`; IP/user agent as in `AuditLog` (retention policy open). F7 `idempotencyKey`
reference only (never unique); `ledgerTransactionId` / `stepUpGrantId` FK RESTRICT; `correlationId`
≤ 128; replay suppression of audit events is the S5 caller's job.

**S4 decisions (OWNER-APPROVED 2026-11-28):** D1 exactly one taxonomy, `customer_funds` — LIABILITY,
normal balance CREDIT, PREPAID BillingAccounts only, code `customer_funds:<accountNumber>`; it represents
customer funds held by the platform; the ledger sign convention is unchanged (debit positive, credit
negative) and is not the customer-facing wallet balance; postpaid receivables are not implemented, and this
is **not** the complete commercial chart of accounts (platform cash, clearing, revenue, settlement and other
accounts are designed and accepted before their postings). D2 no new platform-owned accounts; existing
accounts stay unlinked and compatible. D3 opening requires an existing PREPAID, ACTIVE BillingAccount of the
matching tenant and currency, validated under a row lock; no new lifecycle transition. D4 database-level
uniqueness (one account per BillingAccount and taxonomy), stable sanitized duplicate error, no zero-value
posting; provisioning idempotency stays S5. D5 `billing.ledger_account_open` SECURITY DEFINER, fixed
`search_path`, schema-qualified, no dynamic SQL, PUBLIC revoked, **no runtime EXECUTE in S4**,
column-scoped function-owner privileges. D6 additive constraints for linkage, same tenant, same currency,
immutable link, approved taxonomy/code/type/normal balance, uniqueness and RESTRICT; the cross-table code
rule is a trigger, not a CHECK.

**S6 decisions (OWNER-APPROVED 2026-11-28, ADR-0022 Amendment 6):** D1 `lock_timeout` 2 s, transaction
10 s, up to 3 jittered retries on 40001/40P01/55P03, then fail closed (503). D2 transitions only through
the SECURITY DEFINER `billing.billing_account_transition`; the runtime holds no BillingAccount privilege
(supersedes the BA-13 column-UPDATE clause). D3 platform only; wildcard-excluded, MFA-only
`billing.account.suspend` / `billing.account.close`; fresh step-up and reason code on every transition; no
auto-grant, no runtime assignment path. D4 ACTIVE↔SUSPENDED, ACTIVE/SUSPENDED→CLOSING, CLOSING→ACTIVE,
CLOSING→CLOSED; CLOSED terminal. Closure needs a zero ledger balance; refund/forfeit stays 13-8 / Phase 15.

### Remaining funding scope — implementation sequence (prepared in 13-3C-V; 13-3D delivered balances / statements separately; 13-3E delivered item 4)

Each step needs its own owner authorization. None assigns a real-user financial permission, takes a live
payment, deploys, or activates anything commercially.

| # | Item | Scope | Depends on | Why this position |
|---|---|---|---|---|
| 1 | TXSIG-DELIVERY-001 (production transport) | Owner-chosen provider behind `AuthnMailTransport`; SPF / DKIM / DMARC; secret only in the authn domain; egress limit; delivery alerting | Owner decision (provider) | Without it no funding can be confirmed outside tests |
| 2 | UI-FUND-001 | Funding screens on the design system: request, confirmation entry, review with details hash, approve / reject / cancel, history; accessible; E2E | 1 (to be usable), existing API | Constitution definition of done (API + UI) |
| 3 | UI-GOV-001 | Governance screens (request, review, decide, revoke, history) | existing API | Same deviation as 2; funders are assigned through governance |
| 4 | FUND-RECON-001 — **implemented in 13-3E (development scope; ADR-0028)** | Bank reconciliation of `cash_clearing:<CUR>`: statement import or manual match, unmatched / ageing report, maker-checker exceptions | 13-3C ledger | Turns operator-attested receipts into verified receipts (R7) |
| 5 | FUND-REV-001 | Catalogued reversing operation for a posted funding (maker-checker, out-of-band confirmation, reversal legs, linked to the original) | 4 (reason evidence) | A wrong posting can only be corrected by a reversal |
| 6 | FUND-REFUND-001 | Refund at closure (POL-REFUND-001: refund, never forfeit); lifts BL008 for refunded accounts | 5, payment-rail decision | Needed before any funded account can close |

Cross-cutting before any commercial funding: SEC-RLS-001, SEC-DEP-001, OPS-READ-001, OPS-POOL-001, the
ADR-0025 production prerequisites, EMAIL-VERIFY-001 (before any non-financial confirmation purpose) and
GOV-DL-001 / RR-2-AUD-META (hardening).

## Dependency spine (critical path)

```
ADR-0002 (stack) ──► 1 Shell ──► 2 Auth ──► 3 Tenants ──► 4 RBAC ──► 6/7 Admin+Audit
Tenancy ADR ────────┘                                     │
Design approval ──► 5 Components ─────────────────────────┤
Carrier selection ──► 8 Telecom foundation ──► 9 DID ──► 10 Carriers ──► 12 Routing*
Delivery-model ADR ──► 11 SIP ────────────────────────────┘            (*toll-fraud rails)
Billing ADR ──► 13 Billing ──► 15 Payments ──► 19 Reporting
CDR source ──► 14 CDR ─────────┘
8–14 signals ──► 16 NOC        17 AI / 18 CRM (scope-gated, parallel-capable)
Hosting ──► 20 DevOps (elements land continuously from Phase 1)
```

## Decisions needed, mapped to the phases they unblock

| Decision | Unblocks | Ref |
|---|---|---|
| Stack (ADR-0002) | 1, 5, 8 | PROJECT_STATE UNKNOWN 1 |
| Tenancy model + isolation mechanism | 3 (and schema design generally) | DB-002 / SEC-001 |
| Roles & personas | 4, 6 | UNKNOWN 3 |
| ~~Design system v0.1 approval~~ ✔ approved 2026-08-26 | 5 | UX-002 |
| DID supply / carrier(s) | 9, 10 | TELECOM UNKNOWN 1 |
| Delivery model (SIP trunk / PSTN / registration) | 11, 12 | TELECOM UNKNOWN 2 |
| Billing model + payment rails | 13, 15 | DB-003 / SEC-005 |
| CDR source + expected volume | 14 | DB-005 |
| Launch market(s) | compliance across 9–15 | TELECOM UNKNOWN 3 |
| Hosting | 1 (CI), 20 | UNKNOWN 7 |
| AI scope · CRM scope | 17 · 18 | new — owner input |
