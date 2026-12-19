# BILLING.md — Telvyn DID Portal PROMAX

> Status taxonomy: see PROJECT_STATE.md.

## Current state — EXISTING

**No COMMERCIAL billing exists** — no usable BillingAccount (the S3 table and the S4 chart-of-accounts link are inert), Wallet, CreditProfile,
UsageReservation, invoicing, payments, pricing, or customer-facing billing
action. Those are later, owner-gated slices.

**The billing model is HYBRID** prepaid wallet + postpaid credit — **ADR-0022**
(Accepted, resolves DB-003); technical design in `LEDGER_FOUNDATION.md`.

**Phase 13-1 progress:**
- **13-1B+C — MERGED (`main`, PR #21).** The database ledger foundation: the four
  append-only, double-entry tables (`LedgerAccount`/`LedgerTransaction`/`LedgerLeg`/
  `IdempotencyKey`), deferred balancing/immutability triggers, the restricted
  `billing.ledger_post` SECURITY DEFINER function, and the least-privilege role
  model. Verified; NOT deployed to production.
- **13-1D — MERGED (`main`, PR #22).** The
  application integration: the exact **money utility** (`src/billing/money.ts` —
  BigInt micros, strict decimal parsing/serialization, no floats), the typed
  posting contract + **canonical SHA-256 idempotency fingerprint**, the unforgeable
  **TrustedLedgerContext** authorization boundary, and the internal
  **`LedgerPostingService`** that establishes trusted context (transaction-local
  `app.*` GUCs) and invokes `ledger_post`. INTERNAL only — no public endpoint, no
  commercial action, inert until an authorized operation calls it. **Trust limit:**
  the GUCs are caller-settable by the runtime role; this protects the trusted app
  path, it is not RLS (ADR-0005 deferred).
- **13-1E — MERGED (`main`, PR #22).** Trusted-context provenance
  hardened (module-private WeakSet + frozen fields; forgery rejected), deterministic concurrency +
  connection-isolation coverage, uncertain-commit recovery, fresh drift + privilege verification.
  Residual: commercial authorization (which operations/owners may post) is deferred RBAC; the service
  stays inert.
- **CI-002 — MERGED (`main`, PR #22, `0b0d33e`).** Test-only fix: the F04 concurrency test now builds its
  single-connection DB URL with the WHATWG `URL` API (exactly one `connection_limit=1`, query-free or not;
  fail-closed), with six colocated portability tests. No ledger/schema/privilege/CI change.
- **Phase 13-1 was technically accepted** — merged to `main` (`68d4da2`); post-merge CI `45684728547` green
  (**API 619 passed / 2 skipped**, web 257, build 19/19).
- **13-1F — MERGED (`main`, PR #23, merge `d24a142`).** **Phase 13-1 is CLOSED AND ACCEPTED**; final
  accepted baseline `d24a142`. NOT deployed to production.
- **13-2A — COMPLETE (2026-11-26, design only).** The commercial billing architecture (BA-01..BA-15,
  OB-1, OB-2) is **OWNER-APPROVED** and recorded in **ADR-0022 Amendment 5**: tenant-owned
  BillingAccount with immutable currency/mode, platform-only step-up provisioning, ACTIVE/SUSPENDED/
  CLOSING/CLOSED lifecycle, D3 account lock, wildcard-excluded financial RBAC with maker-checker,
  private ledger-context minting, chart of accounts via `LedgerAccount.billingAccountId`, restricted
  read functions, append-only same-transaction financial audit, and step-up MFA. No code or schema.
- **13-2** (BillingAccount + per-account lock anchor + chart-of-accounts foundation, now also financial
  RBAC, financial audit and step-up per the OB-2 gates) — **13-2B implementation IN PROGRESS**; slice
  register S1–S9 and order S3 → S1 → S2 → S4 → S5 → S6 → S8 → S7 → S9 OWNER-APPROVED (`ROADMAP.md`),
  each slice separately authorized.
- **13-2B S3 — MERGED (`main`, PR #27, merge `6fea9fa`); NOT deployed.** Inert `BillingAccount`
  database foundation (migration `20261126120000_billing_account_foundation`, `DATABASE.md`): tenant-owned
  (CUSTOMER/RESELLER only), immutable currency/mode/number/lineage, DB floor of the lifecycle (start
  ACTIVE, CLOSED terminal), one default per (tenant, currency), per-tenant open-label uniqueness,
  same-tenant successor lineage. **The runtime role has no access to it**; no endpoint, service, rows,
  ledger link or money movement. Provisioning, locking, reads and the ledger link are S5/S6/S8/S4.
- **13-2B S1 — MERGED (`main`, PR #28, merge `032ee95`); NOT deployed.** Financial authorization
  foundation (BA-08/BA-15; owner decisions G1–G4): `wildcardExcluded` permission flag (never covered by
  `*`/`x.*`, effective only with MFA, assignment fails closed in S1 — no key flagged yet), `wallet.credit`
  retired, TOTP replay guard, and the inert server-side `StepUpGrant` (300 s, single-use, bound to
  user/session/tenant/purpose). No endpoint, no financial permission granted to any role, no money
  movement. Maker-checker (13-3/13-4), the financial audit write (S2) and minting (S7) are not in S1.
- **13-2B S2 — MERGED (`main`, PR #31, merge `fd0c3d1`); inert foundation, NOT active commercial billing; NOT deployed.** Financial audit foundation
  (BA-14; owner decisions F1–F7): dedicated append-only `FinancialAuditEvent` table and the internal
  `FinancialAuditWriter`, which writes only through the caller's transaction so audit and change commit
  or roll back together (fail closed). Inert: the operation catalog is empty until S5. An audit row is
  attribution evidence — never a ledger entry and never commercial authorization. Denied-attempt
  recording, idempotent-replay audit suppression and audit reads are S5/S8 work.
- **13-2B S4 — IMPLEMENTED + VERIFIED (disposable `local-verify` env + CI); inert foundation, NOT active
  commercial billing; NOT deployed.** Chart-of-accounts foundation (BA-10; owner decisions D1–D6):
  `LedgerAccount.billingAccountId` and the restricted `billing.ledger_account_open`. Exactly **one** taxonomy,
  `customer_funds` (LIABILITY, normal balance CREDIT), for PREPAID BillingAccounts only — customer funds held
  by the platform. Ledger signs are unchanged (debit positive, credit negative): a funded `customer_funds`
  account carries a **negative** ledger balance, and the customer-facing available balance (13-3) is a
  separate, derived figure, never this sign read raw. Opening posts nothing. Not the complete commercial chart
  of accounts: postpaid receivables (before 13-4) and platform cash/clearing/revenue/settlement accounts
  (before 13-3/13-4 postings) are still to be designed and accepted. The runtime cannot open accounts until S5.
- **13-2B S5 — MERGED (`main`, PR #34, merge `e6e06ef`); NOT deployed.** Platform provisioning of
  zero-balance PREPAID accounts (see `API.md`, `DATABASE.md`).
- **13-2B S6 — MERGED (`main`, PR #35, merge `cd06bb3`); NOT deployed.** Lifecycle
  transitions under the ordered account lock (ADR-0022 Amendment 6, S6-D1..D4): ACTIVE↔SUSPENDED
  (`billing.account.suspend`), ACTIVE/SUSPENDED→CLOSING, CLOSING→ACTIVE, CLOSING→CLOSED
  (`billing.account.close`); CLOSED terminal. Each transition needs the platform tenant, the edge's
  wildcard-excluded MFA-only permission, a fresh step-up grant and a reason code; it writes an append-only
  history row and an ALLOWED financial audit event in one transaction. **Closure requires every linked
  ledger account to net to zero** — S6 closes zero-balance accounts only; refund vs forfeit of remaining
  prepaid funds is open (13-8 / Phase 15), and reservation/invoice checks join when those tables exist.
  **Zero-balance closure is NOT commercial account-closure readiness.** Before commercial closure is activated, checks for active reservations, open invoices, unsettled usage and every other financial obligation remain mandatory (BA-06), as does the refund-vs-forfeit decision (13-8 / Phase 15).
  Lock values: `lock_timeout` 2 s, transaction 10 s, up to 3 jittered retries (at most 4 attempts), then 503.

**No money has moved and no balance exists** — a balanced ledger post never
implies sufficient funds; that is 13-3+.

### S2 review registers — two-way reconciliation (2026-11-28)

Two registers reviewed the S2 release independently: the **implementation register** (M-R01..M-R10, from the
S2 implementation/release reports) and the newer **owner review register** (X-R01..X-R10). Neither is
overwritten; every item of each maps below. Nothing here closes an outstanding financial security decision.

| Owner item | Implementation item(s) | Status | Gate |
|---|---|---|---|
| X-R01 FA004 tenant attribution | M-R03 (FA004/FA005 stricter than the F-text) | RESOLVED — ratified by the owner (O2, 2026-11-28); platform→customer attribution preserved | before S5 |
| X-R02 FA005 semantics | M-R03, M-R04 (owner checked, not expiry/consumption) | RESOLVED in S5 — the grant is consumed in the provisioning transaction; the DB function requires `consumedAt = transaction_timestamp()` (BP003) | S5 |
| X-R03 runtime SELECT before S8 | M-R08 (no audit read API) | **RESOLVED** — runtime SELECT revoked in S5 (O7, INSERT only); S8 adds the only read path, the platform-only SECURITY DEFINER `billing.financial_audit_read` (`billing.audit.read`, masked projection, audited). RLS stays a production prerequisite | S8 (RLS: ADR-0005) |
| X-R04 sensitive values / denylist bypass | M-R09 (key names only, not values) | RESOLVED in S5 — strict typed per-operation schemas (O6); every value is server-derived | S5 |
| X-R05 transaction-client provenance | — (new) | RESOLVED in S5 — `runInTrackedTransaction` (in-process WeakSet provenance) + a database probe proving an open transaction block (`assertLiveTransaction`) | S5 |
| X-R06 linked ledger transaction ownership | M-R07 | OPEN — S7 bound contexts restrict a posting to the authorized account's ledger accounts, but the audit writer still cannot verify a supplied `ledgerTransactionId` (Amendment 8 S7-R9) | first posting caller (13-3) |
| X-R07 fresh migration replay | M-R10 | **CLOSED** — CI replays every migration into an empty database (S2: 20; S4: 21) | — |
| X-R08 actual skipped-test reasons | — (reported "not confirmed" in S2) | **CLOSED** (SOURCE-INSPECTED 2026-11-28): `e2e-lease-drill` runs only with `TELVYN_E2E_LEASE_DRILL=loss\|setup-fail` on `local-verify`; `telecom-engine-live` and `telecom-engine-apply-live` run only with `ENGINE_LIVE_MTLS_DIR` (live Kamailio + mTLS). 3 files / 3 tests skipped by design | — |
| X-R09 recovery-code policy | (S1 carried gate) | RESOLVED — ratified by the owner (O1, 2026-11-28): recovery codes never serve as financial step-up; account recovery unchanged | before S5 |
| X-R10 role escalation | (S1 carried gate) | RESOLVED by P1 (2026-11-28) — `setMemberRoles` locked, authority re-derived, no delegation beyond held permissions, protected/last owner, self-change refused (`docs/SECURITY.md`) | before S5 |
| — | M-R01 `idempotencyKey` format/length | RESOLVED in S5 (O5: 16–128 of `[A-Za-z0-9-_.:]`, DB CHECK) | S5 |
| — | M-R02 IP / user-agent retention | OPEN — owner decision | owner |
| — | M-R05 denied-attempt writer | RESOLVED in S5 (`FinancialAuditDenialRecorder`, own transaction) | S5 |
| — | M-R06 replay audit suppression | RESOLVED in S5 (a replay writes no second ALLOWED event) | S5 |

## Platform BillingAccount provisioning — IMPLEMENTED (Phase 13-2B S5, 2026-11-28; NOT deployed)

Owner decisions O1–O7 (2026-11-28). The first governed financial operation. It opens accounts only — **no
money moves, no opening balance is posted, no wallet, invoice, payment or UI exists**, and commercial billing
is not activated.

- **Who:** an actor in an ACTIVE PLATFORM tenant, with MFA enabled, holding the explicitly assigned
  `billing.account.provision` (O4). The key is wildcard-excluded (never via `*`, `billing.*`, member
  management or tenant ownership; no auto-grant; ineffective without MFA). **S5 has no runtime assignment
  path** (G4 keeps custom roles and `setMemberRoles` fail-closed); choosing the governed assignment
  mechanism and its delegation authority is an **open owner decision before activation**. Dual control is
  not required (O4).
- **Step-up (O1):** `POST /v1/auth/step-up` issues a 300 s grant from a fresh TOTP code (replay guarded;
  recovery codes never accepted), bound to user, session, tenant and purpose `billing_account.provision`.
  It is consumed once, inside the provisioning transaction; any later failure rolls the consumption back.
- **What:** `POST /v1/platform/billing-accounts` creates, in ONE transaction: a PREPAID ACTIVE
  `BillingAccount` for an ACTIVE CUSTOMER/RESELLER tenant; its `customer_funds` ledger account (S4
  function); and the ALLOWED financial audit event (typed `after` image, `details.fingerprintVersion`).
- **Account number (O3):** `BA-YYYY-XXXXXXXXXXXX` — UTC year of creation + 12 characters drawn with
  `crypto.randomInt` from `23456789ABCDEFGHJKMNPQRSTVWXYZ`; server-generated, globally unique (DB unique
  index), immutable (BA001), no check digit, no sequence, no PII; collisions retried up to 3 times with a new
  suffix (BP007), then 500 `ACCOUNT_NUMBER_EXHAUSTED`. The format CHECK is `NOT VALID`, so rows created
  before S5 keep their numbers.
- **Idempotency (O5):** `Idempotency-Key` header is mandatory (16–128 of `[A-Za-z0-9-_.:]`); scope =
  operation + actor + target tenant; keys never expire. Fingerprint `v1:` + SHA-256 of a fixed-order canonical
  array (operation, actor user, actor tenant, target tenant, currency, PREPAID, label, isDefault — not the
  grant id). Same key + same fingerprint + a **fresh** valid grant → 200 replay of the original (no new
  account, ledger account or ALLOWED audit event). Same key + different request or actor → 409. A replay
  always re-runs current authorization and never reuses a consumed grant.
- **Refusals (O2/F2):** every refusal of an authenticated member is recorded as a DENIED event in its own
  transaction, attributed to the actor's tenant, with typed details (`targetTenantId`, `currency`) and one
  of the approved reason codes. Malformed bodies are refused by validation (400) before the service and are
  not financial audit events.
- **Audit content (O6):** no IP address or user agent in the financial audit (DB CHECK for new rows);
  request telemetry goes to `AuditLog` (`billing_account.provisioned` / `_replayed`) and `SecurityEvent`
  (`step_up.issued` / `step_up.failed`). The proposed 90-day telemetry retention is **not** implemented — no
  destructive retention job exists.
- **Deferred:** lifecycle transitions + locking (S6), reads (S8), wallet/reservations (S7), any money
  movement (13-3+), UI.

## Restricted financial metadata reads — IMPLEMENTED (Phase 13-2B S8, 2026-11-30; NOT deployed)

ADR-0022 BA-01 / BA-12, Amendment 7 (S8-R1..R8). **Metadata only — no balances, statements, exports,
wallets, payments or UI.**

| Read | Tenant path (own tenant) | Platform path (PLATFORM member) | Key |
|---|---|---|---|
| Billing accounts (list / one) + ledger-account identities | `GET /v1/billing-accounts`, `/{id}` | `GET /v1/platform/billing-accounts`, `/{id}` | `billing.account.read` |
| Lifecycle history | `GET /v1/billing-accounts/{id}/transitions` (no actor ids) | `GET /v1/platform/billing-accounts/{id}/transitions` (with actors) | `billing.lifecycle.read` |
| Financial audit trail | — (none) | `GET /v1/platform/financial-audit-events` | `billing.audit.read` |

- **Visibility:** a CUSTOMER or RESELLER member sees its own tenant's accounts only; a reseller never sees
  another tenant (no reseller→customer hierarchy exists; sub-customer visibility stays open, BA-12). Foreign
  and unknown ids are the same 404. Cross-tenant reads need the PLATFORM tenant + the key and are audited.
- **Keys:** wildcard-excluded and MFA-only; assigned to no system role (owner, admin, operator and auditor
  are all refused); no runtime assignment path — governed assignment is an activation prerequisite.
- **Balance semantics:** not exposed. Accounting vs available balance, sign convention and exact
  micro-unit serialization are defined with the balance / statement functions before 13-3; S8 returns only
  `normalBalance` (DEBIT / CREDIT) as a ledger-account attribute.
- **LIFECYCLE-POLICY-001 (PROPOSED commercial activation gate, owner 2026-11-30):** the eight approved
  reason codes are accepted on any allowed edge; whether codes must be transition-specific (a per-edge
  mapping) is to be decided before commercial lifecycle activation. Codes confer no authority either way.

## Trusted ledger-context minting — IMPLEMENTED, INERT (Phase 13-2B S7, 2026-11-30; NOT deployed)

ADR-0022 BA-09, Amendment 8 (S7-R1..R9). The authorization boundary future ledger postings must pass. It
moves no money: the production operation catalog is empty (no BA-11 posting-matrix entry is approved), nothing
calls the service, and no endpoint exists.

- **Who mints:** only `FinancialAuthorizationService.mintLedgerContext` (architecture test + ESLint rule).
- **What it checks**, inside the caller's transaction: a catalogued operation; server-derived scope; the
  operation's explicit, wildcard-excluded permission with MFA; a fresh step-up grant (purpose = operation)
  consumed in the same transaction; then `billing.ledger_context_authorize` re-verifies all of it in the
  database, locks the account (BA-07) and checks scope, lifecycle (never CLOSED) and the linked ledger accounts.
- **What it returns:** a single-use context bound to that transaction, the BillingAccount, its currency and
  its ledger accounts. The posting adapter refuses any other transaction, currency or ledger account.
- **Audit:** `ledger_context.mint` ALLOWED in the same transaction (rolls back with it); DENIED in its own.
- **Not here:** posting-matrix entries, posting permissions, platform counterparty accounts, wallet funding,
  refunds, payments, credit or charging (13-3 onward, each separately authorized).

## Financial foundation closure — S9 (2026-11-30)

Phase 13-2 (financial foundation) is **closed: ACCEPTED WITH CONDITIONS** (`FINANCIAL_FOUNDATION_ACCEPTANCE.md`).
It is inert by design: no posting-matrix entry, no posting caller, no money movement. **Commercial activation is
NOT READY**; the first 13-3 posting operation needs, in order: FIN-TRUST remediation, governed financial-key
assignment with maker-checker, the owner-approved prepaid matrix entry and platform accounts, a balance read
function, and a positive end-to-end posting test. Proposed first operation: `prepaid.funding.manual`
(maker-checker; accounting treatment pending owner approval).

## Financial trust boundary — Phase 13-3A (2026-11-30, ADR-0023; NOT deployed)

FIN-TRUST-001/002/003 are remediated for credential compromise (`FINANCIAL_FOUNDATION_ACCEPTANCE.md` §4A).
For billing this means: every posting needs a catalogued operation (`FinancialOperation`, **empty**), a
same-transaction single-use posting authorization minted by `FinancialAuthorizationService` through the
operation-keyed `ledger_context_authorize`, and an ALLOWED audit event in the same transaction (LG041).
Financial services run on the `telvyn_finance` client; MFA and step-up issuance on `telvyn_authn`.
**Still inert:** no catalogue row, no posting caller, no money movement. Because a billing account has one
linked ledger account and the authorization requires a tenant, account and actor, no balanced posting — and
no platform-owned posting — can be authorized until 13-3C approves a counterparty treatment. Next: 13-3B
maker-checker governance (not started, owner-gated).

## Financial permission governance — Phase 13-3B (2026-11-30, ADR-0024; implemented + verified, NOT deployed)

For billing this means: a financial permission (`billing.account.provision` / `.suspend` / `.close`,
`billing.audit.read`, `billing.account.read`, `billing.lifecycle.read`) is effective only through an
ACTIVE `FinancialPermissionAssignment` approved by maker-checker — two different platform governors, each
with their own governance key and a fresh step-up — and is revoked immediately by the revoke endpoint or
automatically when the holder's membership / user leaves ACTIVE or disables MFA. Role grants of `billing.*`
keys confer nothing. Governance keys (`billing.governance.*`) are owner-provisioned only
(`scripts/db/fin-gov-bootstrap.sql`). OSF-GOV-001 is remediated by this slice **with gate evidence**
(`FINANCIAL_FOUNDATION_ACCEPTANCE.md` §4B).
**Still inert:** no financial permission is assigned to a real user, the production posting catalogue is
empty, no money moves. This is permission-assignment maker-checker only; maker-checker for money-moving
operations and the dual-control thresholds remain open owner values (BA-08 / BA-11, 13-3C). TB-RR-1 process
isolation is implemented (ADR-0025, 2026-12-01; not deployed): every financial write now executes in the
separate financial service and needs an authn-signed step-up attestation bound to the exact request; the
public step-up body carries `operation` and the seven financial write bodies carry `stepUpAttestation`.
Commercial Beta is NOT READY. 13-3C delivered the first catalogued operation — see
"Prepaid manual funding" below.

## Prepaid manual funding — Phase 13-3C (2026-12-02, ADR-0026; implemented, NOT deployed)

The first catalogued money-moving operation, `prepaid.funding.manual`: a platform operator records a
**manually verified bank transfer** for a **PREPAID** billing account (status ACTIVE or SUSPENDED), and a
**different** holder approves it. Approval posts exactly one balanced ledger transaction:

| Leg | Account | Owner | Direction |
|---|---|---|---|
| 1 | `cash_clearing:<CUR>` (ASSET, one per currency, created by the migration) | platform (no tenant) | debit |
| 2 | the billing account's `customer_funds` (LIABILITY) | tenant | credit |

- Money is an integer minor-unit string at the API (`amountMinor`), at most 10^9 currency units per request;
  the ledger stores micros. LG004 holds: one tenant per transaction, platform legs carry no tenant (F2).
- **Maker-checker for every amount** (owner policy): no threshold, no self-approval (FN020), the maker must
  still hold `billing.funding.manual` when the checker approves (FN021), only the maker may cancel (FN022).
  Requests expire after 24 h. Duplicate protection: one live request per `(currency, bankReference)` and an
  idempotency key per maker; the ledger key `prepaid.funding:<requestId>` posts at most once.
- **Authorization** for request and approve: `billing.funding.manual` through an ACTIVE governed assignment
  (13-3B), TOTP step-up **plus** an out-of-band confirmation of the database-rendered details (ADR-0026 F9),
  and a database-verified operation digest (F8). Reject / cancel: TOTP step-up bound to the digest.
- **Closure: refund, never forfeit** (owner decision, POL-REFUND-001 closed). BL008 already refuses
  `CLOSING → CLOSED` while `customer_funds` is non-zero; the refund operation itself is FUND-REFUND-001.
- **Not built:** bank reconciliation of `cash_clearing` (FUND-RECON-001), reversal of a posted funding
  (FUND-REV-001), refund (FUND-REFUND-001), funding screens (UI-FUND-001). No confirmation can be delivered
  until an authentication-domain sender exists (TXSIG-DELIVERY-001), so funding is impossible in any deployed
  environment until then (fail-closed).
- Nothing is deployed and no real user holds `billing.funding.manual`. Commercial Beta is NOT READY.

### 13-3C-V verification (2026-12-02; not deployed)

- **Positive posting, EXECUTED end to end through the real services:** a 2,500.00 USD funding posts debit
  `cash_clearing:USD` +2,500,000,000 micros and credit `customer_funds:<account>` −2,500,000,000 micros in
  one transaction. The customer-funds balance becomes −2,500,000,000 micros: a credit balance, the platform's
  liability to the customer. Exactly one posting per request.
- **Approvals:** reciprocal approvals by operators of two platform tenants serialize (DL-1). Lost responses
  are recoverable by reading the request (`GET …/{id}` shows APPROVED with the ledger transaction id).
- **Receipt evidence** (bank reference, value date ≤ today) is operator-attested only. Bank-side
  verification and reconciliation are FUND-RECON-001.
- **Next (owner-gated), in order:**
  1. production confirmation transport;
  2. UI-FUND-001;
  3. FUND-RECON-001;
  4. FUND-REV-001;
  5. FUND-REFUND-001.
  See ROADMAP.

## Balances, transaction history and statements — Phase 13-3D (2026-12-02, ADR-0027; implemented, NOT deployed)

Read-only. Nothing in 13-3D posts, reverses, refunds, reserves, rates or charges.

- **Source of truth:** the ledger only. A balance is `Σ LedgerLeg.amountMicros` of the account's
  `customer_funds:<account number>` ledger account, computed on read in the database. There is no wallet
  table, cached balance or projection. Funding requests never contribute to a balance: only the ledger
  transaction an APPROVED request posted does.
- **What a balance response contains** (per billing account, one currency, never aggregated across
  currencies):

  | Field | Meaning |
  |---|---|
  | `rawBalanceMicros` | Signed ledger sum, debit positive, exactly as stored |
  | `normalBalance` / `normalBalanceMicros` | `CREDIT` for `customer_funds`; normal-side value = `−raw` |
  | `fundedBalance` | Funds the platform holds for the customer = `−raw` (`{micros, display, exact}`) |
  | `availableToSpend`, `reserved`, `outstandingExposure` | `{state: "not_supported", reason}` — never zero, never equal to the funded balance |
  | `pendingFunding` | PLATFORM scope: count and amount of PENDING, unexpired funding requests, `includedInBalance: false`. TENANT scope: `{state: "not_available"}` |
  | `balance` for a POSTPAID account (no `customer_funds`) | `{state: "not_supported"}` |

- **Worked example (EXECUTED, E2E A1):** a USD 2,500.00 funding gives `cash_clearing:USD` raw
  +2,500,000,000 micros (asset, DEBIT-normal) and `customer_funds` raw −2,500,000,000 micros (liability,
  CREDIT-normal) → funded balance `2500.00`, displayed `2,500.00 USD`.
- **Precision:** stored and computed values are integer micros (`bigint` legs, `numeric` sums, text on the
  wire, BigInt in the API). The display string uses the currency's minor digits (JPY 0, others 2) and is
  **truncated toward zero, never rounded**; `exact: false` flags dropped sub-minor micros. Display strings
  are never used in arithmetic.
- **History:** one entry per transaction (the net of its legs on the account), category `FUNDING`
  (`prepaid.funding.manual`) or `OTHER`, signed amount, side, funded effect, running balance over the
  account's whole history, recorded time and bank reference. Order `(effectiveAt, transaction id)`,
  default newest first; keyset pages of 25 (max 100). Period = UTC dates `[from, to]`, at most 366 days,
  `from` not in the future.
- **Statement:** an **on-demand view, not an issued document** (never stored, numbered or sent). Opening,
  debits, credits, closing and lines come from one REPEATABLE READ snapshot; `opening + debits − credits =
  closing` is asserted (500 on failure). Backdated postings change a regenerated period; the recorded time
  on each line shows it. At most 500 lines (`linesTruncated`).
- **Platform view:** platform ledger accounts (`cash_clearing:*`) with raw balances, and per-currency
  totals of all `customer_funds` accounts. PLATFORM tenant only.
- **Authority:** governed key `billing.balance.read` (ADR-0024 assignment, MFA, wildcard-excluded, no
  system role). `billing.account.read` keeps its "no balances" meaning; `wallet.read` is not used.
- **Not in scope (deferred):** exports (CSV / PDF / email / scheduled), immutable issued statements,
  available-to-spend, reservations, exposure, reseller subtree visibility.

## Bank reconciliation and financial exceptions — Phase 13-3E (2026-12-03, ADR-0028; implemented, NOT deployed)

Reconciliation checks each operator-attested funding against the bank's own record. It **never creates,
reverses or changes a ledger posting, a funding request or a balance** (R1): a confirmed match records
evidence only.

- **Two independent sources:** imported bank-statement transactions, and the committed ledger postings of
  APPROVED `prepaid.funding.manual` requests. Request status alone is never trusted: at proposal and at
  confirmation the database re-verifies the funding's two ledger legs (+micros on `cash_clearing:<CUR>`,
  −micros on the customer's `customer_funds`) against the bank amount (R12, `RC040`).
- **Receiving accounts:** a registry of the platform's bank accounts, each mapped to its currency's
  `cash_clearing` ledger account. Registration is maker-checker (PENDING → ACTIVE / REJECTED). The full
  account identifier is used only for a fingerprint and a last-4 hint; it is never stored or returned.
- **Statement import:** strict CSV template (ADR-0028 R3), ≤ 1 MiB, ≤ 2,000 rows, one account and one
  currency per file. Preview first (rolled back, stores nothing), then import. Duplicates: the same file
  is refused (`RC031`); a repeated row is counted as a duplicate; the same bank id with different
  content becomes an `IDENTITY_CONFLICT` exception. Debits are imported as `EXCLUDED_DEBIT` and never
  matched. Bank-declared opening / closing balances are stored as reported and **never compared with
  `cash_clearing`** (the bank account may carry unrelated movements).
- **Money:** integer micros throughout; amounts are checked against the currency's minor digits.
- **Candidates (deterministic, never decisions):** for a bank credit, APPROVED funding in the same
  currency is classed `EXACT`, `REFERENCE_VARIANT`, `AMBIGUOUS` or `AMOUNT_DATE_ONLY` (proposable), or
  `AMOUNT_MISMATCH`, `CURRENCY_MISMATCH`, `DATE_DISCREPANCY` (not proposable: raise an exception).
  `AMBIGUOUS` means another APPROVED, unmatched funding has the same amount within the account's
  value-date window.
- **Matching:** one bank credit ↔ one funding, never automatic. A maker proposes (`EXACT_MATCH` or
  `REFERENCE_VERIFIED`); a different checker confirms or rejects. A confirmed match can be reopened only
  by maker-checker. States: bank `UNMATCHED → MATCH_PROPOSED → RECONCILED` (or `EXPLAINED`, `REFERRED`,
  `EXCEPTION`, `EXCLUDED_DEBIT`); funding `UNRECONCILED → MATCH_PROPOSED → RECONCILED`.
- **Exceptions:** `AMOUNT_MISMATCH`, `CURRENCY_MISMATCH`, `AMBIGUOUS_REFERENCE`, `DATE_DISCREPANCY`,
  `DUPLICATE_EVIDENCE`, `IDENTITY_CONFLICT`, `UNMATCHED_RECEIPT`, `UNMATCHED_FUNDING`, `OTHER`. Opened
  without step-up; resolved by maker-checker with `NOT_CUSTOMER_FUNDING`, `DUPLICATE_EVIDENCE_CONFIRMED`,
  `BANK_ERROR_CONFIRMED` (the receipt becomes `EXPLAINED`), `REFERRED_FOR_CORRECTION` (`REFERRED`) or
  `NO_ACTION_REQUIRED`. A correction of the funding itself (reversal, refund) is out of scope
  (FUND-REV-001, FUND-REFUND-001).
- **Summary:** per currency, never added across currencies: imported, reconciled, proposed, unmatched
  (with ageing), explained / referred, excluded debits, posted / reconciled / unreconciled funding,
  unresolved exceptions, the `cash_clearing` ledger balance and statement coverage.
- **Worked example (EXECUTED, E2E A1):** a real USD 2,500.00 maker-checker funding; an independently
  imported USD 2,500.00 bank receipt; an `EXACT` candidate; proposal and confirmation by two people with
  real TOTP step-up; the match records the funding's ledger transaction id. `LedgerTransaction` /
  `LedgerLeg` counts and the `cash_clearing` / customer sums are identical before and after.
- **Authority:** governed PLATFORM-only keys `billing.recon.read`, `billing.recon.import`,
  `billing.recon.propose`, `billing.recon.approve` (ADR-0024; wildcard-excluded, MFA). A proposer can
  never decide their own proposal, even with both keys. The statement importer and the funding requester /
  approver can neither propose nor confirm that match, also when calling the database directly (E2E C8, C9).
  Minimum staffing: four different people per reconciled funding (ADR-0028 A11; RUNBOOK).
- **Evidence status:** every statement imported so far is a synthetic test CSV. That proves the matching
  mechanism, not that money reached a bank: it is not live bank verification and not commercial readiness.
- **Not in scope:** reversals, refunds, payment gateways, live bank feeds, many-to-one matching,
  receiving-account retirement, usage charging.

## Funding reversal and refund — PROPOSED (ADR-0029; nothing implemented)

- **Decided policy.** The owner decided D1, D2, D4, D5 and D7 on 2026-12-14. These choices fix accounting
  policy only and authorize no implementation.
- **Step 13 directions.** The acceptance questions for D3, D6, D8, D9, D10 and D12 are in ADR-0029
  §"Owner policy directions — Step 13 amendment (Proposed)". The owner answered them on **2026-12-19**
  (ADR-0029 §"Recorded 2026-12-19 (Step 13)"), including **D6 Form 2: refunds at closure only during initial
  Commercial Beta** and the closed reason-code set `POSTED_IN_ERROR`, `BANK_RECALL`, `DUPLICATE_RECEIPT`,
  `CLOSURE_REFUND`. Several sub-questions remain OPEN and are listed there. These are policy directions only;
  ADR-0029 stays **Proposed** and nothing is authorized for implementation.
- **Accountant review (D11).** The review material is `docs/finance/ACCOUNTANT-REVIEW-PACKAGE.md`:
  - the real chart of accounts: `customer_funds:<accountNumber>`, `cash_clearing:<CUR>`, and the PROPOSED
    `refund_payable:<CUR>`;
  - a posting matrix;
  - balanced synthetic journals;
  - exceptional cases;
  - a blank sign-off block.
  D11 is **not obtained**, and ADR-0029 stays **Proposed**.
- **Reconciliation evidence.** The evidence that reconciliation must provide is ADR-0028 §"Amendment —
  refund, reversal and settlement evidence (Proposed)". That section covers payer account evidence, DEBIT
  rows as settlement evidence, the ledger/reconciliation boundary and duplicate-payout prevention. It also
  lists the non-posting prerequisites, each marked implementable now or blocked.
- **Until ADR-0029 is accepted:**
  - no code path moves money out of `customer_funds`;
  - BL008 keeps funded accounts from closing.

## Principles — PLANNED (locked by constitution)

- Integer-minor-unit, currency-tagged money — no floats anywhere
- Append-only double-entry ledger; balances DERIVED and reconciled, never
  mutated ad hoc
- Global idempotency guard on every money post
- Every balance movement references its source (order, MRC, CDR, adjustment)

## Components — PROPOSED (shape, once model is decided)

- Chart of accounts: customer liability / revenue / COGS / promo / suspense — architecture
  decided (ADR-0022 Amendment 5, BA-10); per-operation accounting treatment still open
- Charge engine: DID NRC + MRC cycles; usage rating if per-minute billing is in scope
- Statement/invoice generation
- Low-balance & suspension automation with grace policies

## UNKNOWN (owner decisions)

1. ~~Prepaid wallet vs postpaid invoicing (or both, per customer class)~~ —
   **RESOLVED: HYBRID (both), mode per BillingAccount (ADR-0022).**
2. Payment rails: cards/PSP (PCI scope), crypto (AML/KYC), manual bank, UPI
3. Pricing catalogue: DID NRC/MRC, per-minute, SMS, porting fees
4. Settlement currency & multi-currency policy
5. Tax handling per market
