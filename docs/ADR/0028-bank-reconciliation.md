# ADR-0028 — Bank reconciliation and financial exception management (13-3E, FUND-RECON-001)

- Status: **Accepted** (2026-12-03). The owner authorized Phase 13-3E ("bank reconciliation and
  financial exception management"). Engineering took decisions R1–R16 under that authorization; the
  owner may ratify or amend them.
- Resolves for development: FUND-RECON-001 (ADR-0026 F1, R7 of acceptance §4E). Production
  readiness additionally needs real approved bank evidence and operational acceptance.
- Related: ADR-0022 (ledger), ADR-0023 (runtime identities), ADR-0024 (governed permissions),
  ADR-0025 (process isolation, step-up attestations), ADR-0026 (prepaid funding, `cash_clearing`),
  ADR-0027 (balances and statements), `docs/FINANCIAL_FOUNDATION_ACCEPTANCE.md` §4G.

## Context

`prepaid.funding.manual` posts debit `cash_clearing:<CUR>` / credit `customer_funds:<account>` on an
operator's attestation that a bank transfer arrived (bank reference, value date). Nothing yet checks
that attestation against the bank's own record. `cash_clearing` is defined (ADR-0026 F1) as "bank
receipts credited to customers and awaiting reconciliation".

Reconciliation compares two **independent** sources:
- the bank's statement (imported evidence);
- the committed ledger postings of approved fundings.

It explains every difference through governed decisions. It never moves money.

## Decisions

### R1 — Reconciliation never touches the ledger

- No reconciliation function inserts or updates `LedgerTransaction`, `LedgerLeg`,
  `LedgerPostingAuthorization`, `PrepaidFundingRequest` or any balance.
- `FinancialOperation` is unchanged (still exactly `prepaid.funding.manual`).
- A discrepancy that needs money to move is resolved as `REFERRED_FOR_CORRECTION`: the item stays
  unreconciled and becomes input to a future controlled correction case (FUND-REV-001 /
  FUND-REFUND-001).
- The drift check and E2E pin that the ledger is unchanged by every reconciliation action.

### R2 — Receiving-account registry (minimum bank identity)

`BankReceivingAccount` stores only what reconciliation needs:

| Field | Purpose |
|---|---|
| `currency` | One currency per account; no cross-currency mapping |
| `ledgerAccountId` | Must be `cash_clearing:<currency>` (checked in the database) |
| `label` | Operator label (≤ 64 characters) |
| `accountHint` | Last 4 characters of the account identifier, for display only |
| `accountFingerprint` | `v1:` + SHA-256 of the normalized identifier (upper case, `[A-Z0-9]` only); unique |
| `valueDateWindowDays` | Matching window, 0–10 days |

- **The full account identifier is never stored.** Statement rows identify their receiving account by
  the same identifier; the import checks that its fingerprint equals the selected account's.
- Multiple receiving accounts per currency are allowed; all map to that currency's `cash_clearing`.
- **Registration is maker-checker** (R10): PENDING → ACTIVE | REJECTED. **The mapping is immutable**
  (currency, ledger account, fingerprint, window cannot change; guard trigger). A different mapping is
  a new governed registration. Retirement is deferred (no use yet).
- No live bank connection, no credentials.

### R3 — Statement import (CSV foundation)

- **Template** (header row required, exact names, this order):
  `bank_transaction_id,receiving_account,bank_reference,booking_date,value_date,currency,direction,amount,description`.
  - `bank_transaction_id`: optional, `[A-Za-z0-9._:/-]{1,64}`.
  - `receiving_account`: the account identifier (normalized and fingerprinted).
  - `bank_reference`: 1–140 printable characters (original kept).
  - Dates: `YYYY-MM-DD`, real calendar dates, not in the future, ≥ 2000-01-01.
  - `currency`: a supported currency code equal to the account's currency.
  - `direction`: `CREDIT` (money in) or `DEBIT` (money out).
  - `amount`: positive decimal, at most the currency's minor digits (`2500.00`; JPY `1500`), no
    signs, exponents, thousand separators or spaces; ≤ 10^9 major units.
  - `description`: optional, ≤ 140 printable characters.
- **Limits:** 1 MiB, UTF-8 (BOM tolerated, NUL and other control characters refused), ≤ 2,000 data
  rows (5,000 until migration 46, addendum A9), ≤ 9 columns per row, RFC 4180 quoting only (no multi-line fields).
- **Formula injection:** a cell beginning with `=`, `+`, `-`, `@`, tab or carriage return is
  refused (not rewritten), except a `DEBIT`/`CREDIT` amount is never signed anyway. Stored text is
  never re-exported in this phase.
- **Not supported:** spreadsheets, macros, PDF, bank credentials, multiple receiving accounts or
  currencies in one file.
- **Preview then confirm:** the import runs in a transaction that is rolled back for a preview, so
  the preview counts (new, duplicate, conflicts) are exactly what the confirmed import will do.
- **Bank-declared statement balances** (opening / closing) are optional import fields, stored as
  bank-reported values and **never compared with `cash_clearing`** (R13).

### R4 — Import identity and evidence integrity

- **Import:** stable id (UUIDv7), receiving account, actor, `createdAt`, original file name
  (sanitized, ≤ 128), content SHA-256 of the exact bytes, row counts, coverage period (min / max
  booking date).
- **File-level deduplication:** one import per `(receivingAccount, contentSha256)`; a repeated file is
  refused (`RC031`) and changes nothing.
- **Transaction-level deduplication:** each row gets an identity key within its receiving account:
  - with a bank transaction id: `bank:<id>`;
  - without: `row:<rowDigest>#<n>`, where `rowDigest` is the SHA-256 of the canonical row (all fields
    except the description) and `n` is the occurrence of that digest within the file.
  - An identity already present with the same `rowDigest` is a duplicate (overlapping statements):
    skipped and counted.
  - An identity already present with a **different** `rowDigest` (same bank id, different content)
    is **not merged**: the row is stored as separate evidence (`bank:<id>#conflict:<digest>`) and an
    `IDENTITY_CONFLICT` exception opens on both rows.
  - A row without a bank id with `n > 1` is stored and opens a `DUPLICATE_EVIDENCE` exception.
- Bank references are **not** assumed unique.
- Imports and bank transactions are **immutable** (guard: no update, no delete). Corrections are new
  evidence plus governed exception resolutions; nothing is overwritten.

### R5 — Money and signs

- Bank amounts are stored as **positive integer micros** plus `direction`. The bank-signed amount is
  `+micros` for CREDIT and `−micros` for DEBIT. It is independent of ledger signs.
- **Correspondence:** a bank CREDIT into a receiving account corresponds to a **debit (+)** of
  `cash_clearing:<cur>` in the ledger (asset increases). Funding micros = `amountMinor × 10^(6−e)`.
- No floats, no rounding, no conversion, **no tolerance**: amounts must be equal exactly.
- DEBIT rows are kept as evidence and excluded from matching (other bank movements).

### R6 — Matching rules (deterministic; candidates are not decisions)

For a bank CREDIT `B` on account `A`, a funding `F` is a **candidate** when it is APPROVED with a
ledger transaction and shares B's normalized reference, or has B's exact amount within A's
value-date window. Normalization (both sides): upper case, keep `[A-Z0-9]` only. Each candidate is
classified:

| Class | Condition |
|---|---|
| `EXACT` | same currency, exact amount, value dates within the window, normalized references equal, original references equal ignoring case, and no other open candidate on either side |
| `REFERENCE_VARIANT` | as EXACT, but the original references differ (normalization collision risk) |
| `AMBIGUOUS` | more than one open funding or bank credit shares the reference or the amount-and-window |
| `AMOUNT_MISMATCH` | reference equal, amount differs |
| `CURRENCY_MISMATCH` | reference equal, currency differs |
| `DATE_DISCREPANCY` | reference and amount equal, value dates outside the window |
| `AMOUNT_DATE_ONLY` | amount and window equal, references differ |

- **No automatic match or confirmation exists.** A match is proposed by a person and confirmed by
  another (R10).
- **Hard invariants of every proposal and confirmation** (checked in the database, again at
  confirmation): B is a CREDIT on an ACTIVE account; same currency; exact amount; value dates within
  the window; F is APPROVED and its ledger transaction verifies (R12); neither side is in a live match.
- `REFERENCE_VARIANT`, `AMBIGUOUS` and `AMOUNT_DATE_ONLY` may be proposed only with reason code
  `REFERENCE_VERIFIED`; the match records `requiresReview = true`. Mismatch classes cannot be matched;
  they become exceptions.
- PENDING, REJECTED, CANCELLED and EXPIRED requests are never candidates.
- One-to-one only. Split, combined and partial payments are exceptions (`OTHER` with reason codes).

### R7 — Lifecycle

- **Match:** `PROPOSED → CONFIRMED | REJECTED`; `CONFIRMED → REOPEN_PROPOSED → REOPENED |
  CONFIRMED` (reopen rejected). Terminal: REJECTED, REOPENED. A reopened match keeps its confirmation
  fields; reopening never deletes.
- **Live match:** PROPOSED, CONFIRMED or REOPEN_PROPOSED. Partial unique indexes allow one live match
  per bank transaction and one per funding request, so a receipt cannot be consumed twice and a
  funding cannot be reconciled twice, also under concurrency.
- **Exception:** `OPEN → RESOLUTION_PROPOSED → RESOLVED | OPEN` (resolution rejected). One unresolved
  exception per (kind, bank transaction) and per (kind, funding request).
- **Exception kinds:** `AMOUNT_MISMATCH`, `CURRENCY_MISMATCH`, `AMBIGUOUS_REFERENCE`,
  `DATE_DISCREPANCY`, `DUPLICATE_EVIDENCE`, `IDENTITY_CONFLICT`, `UNMATCHED_RECEIPT`,
  `UNMATCHED_FUNDING`, `OTHER`.
- **Resolution codes:** `NOT_CUSTOMER_FUNDING`, `DUPLICATE_EVIDENCE_CONFIRMED`,
  `BANK_ERROR_CONFIRMED`, `REFERRED_FOR_CORRECTION`, `NO_ACTION_REQUIRED`.
  - A bank transaction with a RESOLVED exception coded `NOT_CUSTOMER_FUNDING`,
    `DUPLICATE_EVIDENCE_CONFIRMED` or `BANK_ERROR_CONFIRMED` is **explained** and leaves the unmatched
    list. `REFERRED_FOR_CORRECTION` keeps it unreconciled (counted as referred).
- **Transitions are guarded by triggers** (allowed edges only, immutable bindings) and executed only
  by definers. Locks: advisory locks on the involved bank transaction and funding request in sorted
  order, then `FOR UPDATE` on the rows.

### R8 — Governed permissions (ADR-0024)

| Key | Grants |
|---|---|
| `billing.recon.read` | All reconciliation reads |
| `billing.recon.import` | Statement preview and import |
| `billing.recon.propose` | Maker: account registration, match proposal, reopen proposal, exception open and resolution proposal |
| `billing.recon.approve` | Checker: every decision on those proposals |

All four are GOVERNED, PLATFORM-only, wildcard-excluded, MFA-only and assigned to no system role.
Proposing and approving are separate keys; a person may hold both but **never decides their own
proposal** (`RC020`), and the proposer must still hold `billing.recon.propose` at decision time
(`RC021`). No real-user assignment is made.

### R9 — Visibility

Reconciliation is PLATFORM-only: routes under `/v1/platform/bank-reconciliation`, `PlatformGuard`,
the database re-checks the actor's PLATFORM tenant and key. Tenants see nothing (no route, no nav
entry). Responses carry account hints, never identifiers; funding rows carry account number and tenant
id only.

### R10 — Maker-checker and transaction authorization

- Every protected decision uses an ADR-0025 step-up grant bound by the database to the operation
  digest of its exact details (ADR-0026 F8), with TOTP. Purposes:
  `bank_recon.account.propose`, `bank_recon.account.decide`, `bank_recon.match.propose`,
  `bank_recon.match.decide`, `bank_recon.reopen.propose`, `bank_recon.reopen.decide`,
  `bank_recon.exception.propose`, `bank_recon.exception.decide`.
- No out-of-band confirmation code: no money moves (ADR-0026 F9 keeps those for money movement).
- Every decision carries the `expectedDetailsHash` the checker reviewed (`v1:` + SHA-256 of the
  canonical binding: ids, account, currency, amount, references, dates, action); a changed binding is
  stale (`RC012`).
- Imports and exception opening need the governed key and are audited; they need no step-up (they
  record evidence and do not decide anything).
- **Evidence producers cannot reconcile their own evidence** (addendum A6, migration 44): the user who
  imported the bank transaction's statement, and the user who requested or approved the funding
  request, may neither propose nor confirm a match between them (`RC020`). Rejection stays open to any
  eligible checker (it can only keep money unreconciled).

### R11 — Audit

- Every reconciliation change writes an ALLOWED `FinancialAuditEvent` **inside its definer** with
  operation `bank_recon.<action>`: actor, receiving account, import, bank transaction, funding and
  ledger transaction ids, decision, reason code, previous and resulting state. `tenantId` is the
  actor's PLATFORM tenant; the funding's tenant goes into `details`.
- `FA006` is extended: ALLOWED `bank_recon.*` rows are written only by the definer owner, and the
  definer owner writes only `prepaid.funding.*` and `bank_recon.*` rows. The financial service writes
  DENIED rows only for this domain. **No new successful-audit fabrication path** (RR-2-AUD-META is not
  widened).
- Deferred `RC090` triggers: an import, account, match or exception change cannot commit without its
  same-transaction ALLOWED audit row.
- No confirmation codes, credentials, full account identifiers or descriptions in audit metadata.
- The history read returns only an allow-listed set of scalar `details` keys (addendum A8); the
  account fingerprint, step-up grant ids and digests the definers record stay in the audit store.

### R12 — Ledger verification

At proposal and confirmation the database verifies the funding's ledger transaction:
- operation `prepaid.funding.manual`, currency = funding currency, owner = funding tenant;
- exactly two legs: `+micros` on `cash_clearing:<cur>` (= the receiving account's ledger account) and
  `−micros` on the funding billing account's `customer_funds` account;
- micros = the bank amount.
A failure refuses the operation (`RC040`). Request status alone is never trusted.

### R13 — Summaries

Per currency (never aggregated across currencies), PLATFORM only: imported receipts (count, sum),
confirmed receipts, unmatched receipts, explained receipts, referred receipts, unmatched posted
funding, open exceptions, oldest unresolved age (days), excluded debits, `cash_clearing` ledger
balance, reconciled and unreconciled clearing activity, coverage per receiving account, and the latest
**bank-reported** statement balances labelled as such. A bank balance is **not** required to equal
`cash_clearing` (the bank account may carry unrelated movements).

### R14 — Errors

`RC001` actor ineligible (403), `RC002` permission (403), `RC003` step-up (403), `RC004` invalid
(422), `RC005` account not found or not ACTIVE (404 / 409), `RC008` not found (404), `RC009` already
decided (409), `RC012` stale (409), `RC020` separation of duties — self-decision, or an evidence producer
reconciling (403), `RC021` proposer ineligible (409),
`RC030` invalid file (422), `RC031` file already imported (409), `RC032` account mismatch in file (422),
`RC040` ledger verification failed (409), `RC041` funding not reconcilable (409), `RC042` bank
transaction not reconcilable (409), `RC043` match invariant failed (amount / currency / date) (409),
`RC044` reference review required (409), `RC045` already reconciled (409), `RC046` an unresolved
exception of that kind already exists for the item (409), `RC047` bank account already registered
(409), `RC090` audit missing,
`RC091`–`RC093` guards. Lock contention, and a concurrent writer winning the same unique key (23505), → 503 `busy` (the retry
gets the definitive refusal). Refusals are recorded as DENIED audit rows.

### R15 — Limits and performance

Page size 25 (max 100); keyset pagination; candidate lists ≤ 20; preview/import ≤ 2,000 rows in one
transaction (addendum A9). Timeouts as implemented: import / preview transaction 12 s with a 2 s connection wait
(total 14 s, under the API → finance call's 15 s `FINANCE_CALL_TIMEOUT_MS`), other reconciliation
write transactions 10 s with a 5 s connection wait; definers `lock_timeout` 2 s; reads 5 s statement
timeout, readers `jit = off` (addendum A7).
Body limits: the public statement route family `/v1/platform/bank-reconciliation/imports` accepts a
1,536 KiB JSON body (a 1 MiB file as base64 plus fields); every other route keeps the default; on the
internal API → finance link only the import / preview operations accept up to 2 MiB (all others keep
16 KiB). Readers compute bank-transaction state set-based (addendum A4). Indexes only where §4G
measurements justify them. No background job.

### R16 — Rollback

Additive migration: new tables, functions, policy rows; `financial_audit_funding_guard` replaced with
a superset. Rollback = previous release + a forward migration revoking EXECUTE. Imported evidence is
never deleted.

## Implementation addendum (2026-12-03, same phase)

Defects found by the 13-3E E2E, browser and performance checks and fixed before release. Each fix is
an additive migration or code change; migration 40 stays as applied.

- **A1 — Set-based import (migration 41, `20261204100000_bank_recon_import_set_based`).** The first
  `bank_recon_import` grew a `jsonb` value inside a loop, which is quadratic: a 5,000-row preview
  exceeded the finance call timeout (measured 48.3 s for 5,000 appends versus 30 ms with arrays). Pass
  2 is now one set-based CTE and pass 3 one `INSERT … SELECT FROM unnest(…)`. Results and refusals
  are unchanged. Measured 5,000-row preview + import: 6.5–14.2 s across runs on the local verify
  database (budget: the 25 s E2E bound inside the 12 s + 12 s transactions).
- **A2 — History read columns (migration 42, `20261204110000_bank_recon_history_read_columns`).**
  `bank_recon_history_read` selected `FinancialAuditEvent."stepUpGrantId"`, a column its owner may
  not read (column-level grant), so every history read failed with 42501. The function is re-created
  without it; the API never returned that column.
- **A3 — Route-scoped JSON parser (`apps/api/src/main.ts`).** The larger statement body limit (R15) is
  a route-scoped `express.json` middleware. Nest skips registering its global JSON parser if a layer
  named `jsonParser` already exists, which silently left every other route without a parsed body. The
  middleware is wrapped in a function named `statementUploadBody`; `express` became a direct
  dependency of `@telvyn/api` (the version already installed transitively, no new package).
- **A4 — Set-based reader state (migration 43, `20261204120000_bank_recon_reader_state_inline`; its
  header cites "R16 / performance" — read it as R15).** The transactions and summary readers called
  `bank_recon_bank_state(id)` per row; that function carries `SET search_path` and is never inlined.
  Measured on 5,026 transactions: transactions read with a state filter 7.3 s → ~0.1 s, summary 2.9–4.9 s
  → 0.19–0.43 s. The rule is inlined with the same predicates in the same order. The migration proves
  equality with the canonical function for every existing row. The drift check pins the canonical
  function's source, so any change to the rule forces both inlined copies to change with it.
- **A5 — UI.** Row-specific accessible names for per-row decision buttons; the tab strip no longer
  scrolls vertically; currency-card rows stack on narrow screens.
- **A6 — Evidence-producer segregation of duties (migration 44,
  `20261204130000_bank_recon_match_segregation`).** Found by the independent 13-3E security review
  (medium): maker-checker only required proposer ≠ decider, so a user who approved a funding that never
  arrived could import a matching statement row and propose the match, leaving an honest checker an
  EXACT candidate. New internal helper `billing.bank_recon_match_sod` (no runtime EXECUTE) refuses the
  statement importer and the funding requester / approver at proposal and at confirmation (`RC020`).
  `bank_recon_match_propose` / `bank_recon_match_decide` are re-created with that one call; drift
  check pins it. E2E C8.
- **A7 — Readers without JIT (migration 45, `20261204140000_bank_recon_readers_jit_off`).** Found by
  the 13-3E regression: with ~15,000 bank transactions the summary read exceeded the 5 s read timeout.
  `EXPLAIN (ANALYZE)` showed 4.67 s total, 4.38 s of it JIT compilation (the planner's cost estimate
  crosses the JIT thresholds while the work is ~0.3 s). All nine reconciliation readers (and since migration 47 the tenth) carry
  `SET jit = off`; summary on 15,072 transactions: 4.67 s → 0.58 s. Drift check pins the setting.
- **A8 — Security-review hardening (code).** History `details` allow-list (low); 23505 → 503 `busy`
  (low); import connection wait 2 s so the budget fits the finance call (low); CSV currency check uses
  `Object.hasOwn` (inherited names such as `toString` are refused as invalid file); bidirectional,
  zero-width, word-joiner and BOM characters inside fields are refused like control characters (info).
- **A9 — Statement row limit 2,000 (migration 46, `20261204150000_bank_recon_statement_row_limit`).**
  Found by the 13-3E full regression: under full-suite load a 5,000-row preview plus import took ~21 s
  and the import transaction exceeded its 12 s budget (Prisma `P2028`; rolled back, nothing stored). The
  budget cannot grow (connection wait + transaction must stay under the 15 s finance call). The bound is
  now 1–2,000 rows in the definer, the CSV parser and the contract; larger statements are imported as
  several files (row identity deduplicates overlaps). It also shortens the RECON-LOCK-001 hold. A
  transaction-budget overrun (`P2028`) or a pool wait (`P2024`) now answers 503 `busy`, not 500.
- **A10 — By-id receiving-account read (migration 47, `20261204160000_bank_recon_account_read`).**
  Found by the 13-3E regression: `GET /receiving-accounts/{id}` searched the 200-row-bounded list, so
  with 241 accounts on `verify-clean` a valid id answered 404. New reader
  `billing.bank_recon_account_read(actor, tenant, account)`: same columns, authorization and aggregates
  for exactly one account, `jit = off`, EXECUTE `telvyn_app` only. Ten readers in total; drift and the
  trust-boundary pinned set include it.
- **A11 — Acceptance closure (2026-12-03, branch `feat/phase-13-3e-acceptance-closure`; no migration).**
  - **Segregation of duties at the database boundary (E2E C9).** A user holding all four keys who
    imported the statement calls `billing.bank_recon_match_propose` / `bank_recon_match_decide` directly
    as `telvyn_finance` (bypassing the API): both are refused `RC020`. A checker whose `billing.recon.approve`
    assignment was revoked is refused `RC002` directly and 403 through the API. When the producer and an
    eligible maker propose concurrently, only the maker succeeds; when the producer and an eligible checker
    decide concurrently, only the checker succeeds; exactly one live match results and the producer has no
    ALLOWED match audit row.
  - **JIT scope pinned.** The drift check now fails if `jit=off` is set on any function other than the ten
    reconciliation readers (negative control: setting it on `bank_recon_import` inside a rolled-back
    transaction raised `DRIFT: jit=off is set on a function outside the reconciliation readers`).
    The server-wide `jit` setting is unchanged (`on`).
  - **Minimum staffing implied by R10 and migration 44 (the policy is not weakened).** Per reconciled
    funding, four different people: funding requester, funding approver, match proposer, match checker.
    The proposer and checker may be neither the statement importer nor the funding requester / approver, so
    the importer is at least the requester or the approver (four people) or a fifth person. Receiving-account
    registration, reopening and exception resolution each need a proposer and a different decider. Holding
    several keys never permits deciding one's own proposal or one's own evidence.
  - **Synthetic evidence only.** Every statement imported so far is a test CSV written by the test suite or
    the browser harness. It proves the mechanism, not that any money arrived at any bank. It is not live bank
    verification and not commercial readiness.
  - **UI (A5 continued).** Import and exception forms and selects no longer overflow at 375 px; the account
    form stacks to one column on narrow screens.
- **A12 — Phase 13-3F hardening (2026-12-07, WS-A, branch `feat/ws-a-13-3f-financial-hardening`; not
  deployed).** Status of the items deferred below:
  - **RECON-OWNER-001 — DONE.** Migration `20261210000000_recon_owner_role` adds the dedicated owner
    `telvyn_recon_fn`. It is NOLOGIN, NOINHERIT, unelevated and a member of nothing; it is bootstrapped by
    `scripts/db/trust-roles-bootstrap.sql` and is in the migration window from pre/post.sql.
    - The 21 reconciliation definers were dropped and re-created byte-for-byte as `telvyn_recon_fn`. The
      md5 of every source is asserted, and EXECUTE grants, `lock_timeout` and `jit=off` are unchanged.
    - `telvyn_recon_fn` holds INSERT/SELECT/UPDATE only on the five reconciliation tables, and
      INSERT+SELECT on `FinancialAuditEvent`. It has no write on the ledger, funding, balances or identity,
      so R1 now holds by privilege as well as by the drift check.
    - `telvyn_ledger_fn` lost every privilege on the reconciliation tables and the
      `bank_recon_actor_hold` EXECUTE.
    - FA006 is split per owner: `prepaid.funding.*` only from `telvyn_ledger_fn`, `bank_recon.*` only
      from `telvyn_recon_fn`, and neither owner may write the other's family.
    - Tests: E2E `recon-owner` (O1–O6); drift `RECON_OWNER_DRIFT_OK`; privilege: `SET ROLE
      telvyn_recon_fn` is denied.
  - **Receiving-account search (for the WS-D selector).** Migration `20261210000100_bank_recon_account_search`
    adds the reader `billing.bank_recon_accounts_search(actor, tenant, query, currency, status, cursor,
    limit)` and the route `GET /v1/platform/bank-reconciliation/receiving-accounts/search`
    (`searchBankReceivingAccounts`).
    - Access: owner `telvyn_recon_fn`, EXECUTE for `telvyn_app` only. Authorization is
      `financial_read_authorize` (`billing.recon.read`, PLATFORM).
    - The query is 1–64 characters, without control characters or a leading formula character. It
      matches as a plain substring (`strpos`) of the label or the four-character hint, so `%` and `_` are
      literal.
    - Filters are currency and status. Paging is keyset on the id, newest first, limit 1–100 (+1).
    - The audit row `bank_recon.accounts_search` records counts and filters, never the query text.
    - Tests: E2E B7.
  - **RECON-LOCK-001 part 1 — DONE (the low item).** Migration `20261210000400_bank_recon_import_item_locks`
    makes `bank_recon_import` take the `bank:<id>` item lock of every stored bank transaction it opens
    an `IDENTITY_CONFLICT` exception on. Every other writer of those rows already takes that lock.
    - Item keys are sorted, and `account:` sorts before `bank:`, so the lock order stays tenant → user →
      items.
    - The import is now correct on its own, without relying on the platform governance lock.
    - Tests: E2E F4, EXECUTED on ws-a 2026-12-07 through heavy-job: passed (focused run of 14 files,
      258/259; the one failure was the trust-boundary definer pin, fixed in `dcb3be1`). It asserts that while another transaction holds
      `bank:<id>`, the conflicting import waits, fails closed with 503 `busy` after its 2 s
      `lock_timeout` and stores nothing, and that after release it imports and opens both exceptions.
  - **RECON-LOCK-001 part 2 — OWNER DECISION (not implemented).** Every actor hold takes the platform
    tenant / user / membership governance advisory locks in **exclusive** mode:
    - `bank_recon_actor_hold`, `funding_actor_hold` and `fin_gov_actor_check` (13-3B/13-3C);
    - so one import (bounded by migration 46 to 2,000 rows and by its 12 s transaction) blocks every
      other platform finance action for its duration.
    - The revocation triggers also take these keys exclusively; that is what the actor locks must
      serialize with.

    Options:

    | Option | Change | Effect |
    |---|---|---|
    | (a) **Recommended** | Actor holds take the tenant / user / membership keys in **shared** mode (`pg_advisory_xact_lock_shared`). Revocations and `fin_gov_request_approve_core` keep exclusive mode. | Actors stop blocking one another. A revocation still waits for in-flight decisions and blocks new ones. Per-object serialization stays with the item / request / account locks. |
    | (b) | Option (a) for `bank_recon_actor_hold` and `bank_recon_lock` only. | Reconciliation actions stop blocking one another, but an import still blocks funding and governance actions. |
    | (c) | Two-phase import: stage rows without the lock, then a short locked commit. | Needs new staging state and its cleanup. |
    | (d) | Accept as is. | The 2,000-row cap bounds the hold. |

    Option (a) changes the 13-3B/13-3C governance lock protocol, so it needs owner approval. It also
    needs a dedicated concurrency review: no actor-vs-actor check may rely on the tenant lock's
    exclusivity. The import's hold duration at 2,000 rows was not re-measured in 13-3F.
- **Deferred, tracked (owner decision; nothing deployed):**
  - **RECON-LOCK-001 (medium, availability).** An import / preview holds the platform tenant's
    governance advisory lock (`telvyn.fin_gov.tenant:<platform>`, taken by `bank_recon_actor_hold` as
    in 13-3C F3) for the whole transaction (a 5,000-row preview plus import measured 6.5–20.8 s together
    across E2E runs before migration 46 cut files to 2,000 rows; each transaction is bounded by its 12 s timeout), so other platform finance actions wait up to their
    2 s `lock_timeout` and return 503 `busy`; previews need no step-up. Also: the import opens
    conflict exceptions on existing bank transactions without locking them (low; a concurrent
    confirmation can land beside a new open exception, which stays visible and resolvable). Fix
    requires changing the governance lock protocol (hold only the per-account lock across the bulk
    insert, or stage outside the lock) — an architecture decision for the owner, planned for 13-3F.
  - **RECON-RATE-001 (low).** No per-user rate limit on the 1.5 MiB statement routes; any
    authenticated user's request is parsed before the platform check (refusals are audited).
  - **RECON-OWNER-001 (info, defence in depth).** The reconciliation definers share the owner
    `telvyn_ledger_fn`, which holds ledger / funding write privileges; "no ledger writes" (R1) is
    enforced by the drift check over their source, not by privileges. A dedicated owner role is
    proposed for 13-3F.

## Amendment — refund, reversal and settlement evidence (Proposed, Step 13, 2026-12-15)

**Status: PROPOSED. This amendment is not accepted as a whole and not implemented. E4 alone was accepted by
the owner on 2026-12-19 (see E4).** It states what reconciliation must
provide for ADR-0029, which is itself Proposed:

- owner decisions D1, D2, D4, D5 and D7, recorded 2026-12-14;
- the Step 13 policy directions, which are Proposed.

Each item needs owner acceptance of this text and its own slice authorization. R1 to R16 above are
**unchanged**, except where an item says otherwise. D11 (accountant sign-off) remains open.

### E1 — Verified originating bank account evidence (D5 default path)

- **Gap.** `BankTransaction` records only the platform's own receiving account, never the payer's. D5's
  default path ("the evidenced originating bank account") therefore has nothing to verify against.
- **Proposed change.**
  - Add an optional counterparty account cell to the statement template, as a new template version. The cell
    is normalized like R2 and stored only as:
    - a `v1:` SHA-256 fingerprint;
    - a last-4 hint.
  - The full identifier is never stored, logged or audited.
  - Existing rows stay NULL.
- **"Verified" means** all of the following:
  - a bank CREDIT row whose counterparty fingerprint is present;
  - the row is in a **CONFIRMED** (not REOPENED) match with an APPROVED funding of the **same billing
    account**;
  - that funding has not been reversed.
- **Design point.** Adding the counterparty field to `rowDigest` would change duplicate detection when old
  statements are re-imported. A versioned digest, or excluding the field from the identity key, is an
  engineering design point for the implementing slice. It is not decided here.

### E2 — Historical funding with missing payer evidence

- **No back-filling.** Rows imported before E1 have no payer evidence. They are **never back-filled by
  UPDATE** (R4).
- **Refund path.** A refund of funds from such fundings uses the D5 exception path, decided by the owner: a
  separately governed destination approval with a cooling-off period.
- **Proposed.** Supplementary payer evidence may be added later only as **new append-only evidence** that
  links to the original `BankTransaction`. It never modifies the original row.
- **Open.** Whether supplementary evidence is wanted at all is an owner question.

### E3 — Outgoing bank payment evidence

- **Matching is unchanged.** DEBIT rows stay excluded from matching (R5 unchanged).
- **New reference type.** A D4 settlement decision may **cite** exactly one DEBIT row with:
  - the same currency as the refund;
  - the exact amount;
  - a receiving account mapped to that currency's `cash_clearing`.
- **Available DEBIT rows.** A reconciliation-owned reader exposes a DEBIT row as available only when both
  hold:
  - no live settlement cites it;
  - it has no unresolved exception.
- **Bank recall.** The same reference type serves `BANK_RECALL` evidence for a funding reversal (ADR-0029
  D3/D12; owner answered 2026-12-19: bank-recall evidence is required for `BANK_RECALL`).

### E4 — Authorized access to refund-settlement evidence

- **Need.** The settlement definer is owned by `telvyn_ledger_fn`. It must read one cited `BankTransaction`,
  and (s1) needs the statement importer's identity.
- **Proposed path.** A recon-owned (`telvyn_recon_fn`) SECURITY DEFINER reader returns only the binding
  fields of one row:
  - id, receiving account, currency, direction, amount, value date, bank reference;
  - counterparty fingerprint;
  - importer id.
- **Grants.** EXECUTE goes to `telvyn_ledger_fn` only. There are **no table privileges** and no write path.
- **Boundary change.** This changes the pinned A12 rule "`telvyn_ledger_fn` holds nothing on the
  reconciliation tables" into "holds EXECUTE on exactly this reader". The drift pin `RECON_OWNER_DRIFT_OK`
  changes with it. **The owner must accept this change explicitly.**
- **Owner acceptance (2026-12-19): E4 ACCEPTED.** Source: `portal.telvyn-launch\checkpoints\STEP13-OWNER-DECISIONS-2026-12-19.md`.
  The owner accepted "the restricted internal finance read function: exactly that function, no unrestricted
  bank-row access, no extra table privileges, no unrelated financial permissions." Consequences:
  - the A12 boundary change and the `RECON_OWNER_DRIFT_OK` pin change are accepted **as worded above and no
    wider**;
  - A12 and the drift pin are changed only by the implementing slice (N10), which still needs its own
    authorization; the A12 text in the implementation addendum above stays as the current state until then;
  - this acceptance covers E4 only. E1–E3 and E5–E8 remain **Proposed**, and so does this amendment as a
    whole. The ADR's overall status (Accepted, 2026-12-03) is unchanged.
- **Human read access.** People keep reading through `billing.recon.read` (R8, R9), plus the settlement
  permission defined in ADR-0029, for settlement screens.

### E5 — Separation of reconciliation from ledger settlement

- **R1 stays absolute.** No reconciliation definer posts, and `telvyn_recon_fn` keeps no ledger privilege.
- **Settlement** is a ledger operation: a `telvyn_ledger_fn` definer on a governed maker-checker decision.
- **Reconciliation's role** is to record evidence and links only.
- **The FA006 per-owner split stays.** The refund audit family is added to the ledger owner (ADR-0029), and
  `bank_recon.*` stays with the reconciliation owner.

### E6 — Duplicate outgoing payment prevention

Proposed constraints, enforced in the database and not only in the application:

- one settlement per refund;
- one refund settlement per DEBIT row (partial unique indexes on the settlement table);
- at most one live (approved, unsettled) refund per billing account;
- idempotency keys on every request and posting (ADR-0022 D4).

Operational rules:

- A payout is executed only for an approved, unsettled refund.
- A refund whose payout outcome is unknown is never paid again until that outcome is evidenced.
- The treatment of a failed or returned payout is an ADR-0029 / D11 question (accountant question A4).
- **Who executes the bank transfer, and from which account, is not specified in the repository.**

### E7 — Evidence immutability

- **R4 extends to every new column and record:**
  - counterparty evidence;
  - DEBIT-row citations;
  - links from exceptions or matches to correction cases;
  - supersession records, if D9 chooses supersession.
- These records are insert-only, enforced by a guard trigger and covered by the drift check.
- A correction is a new record, never an update or delete. Reopening keeps the confirmation fields (R7).

### E8 — Restricted financial data access

- Reconciliation stays PLATFORM-only (R9).
- API reads expose the counterparty **hint** only. The fingerprint stays in the database and the audit store,
  as for account fingerprints (A8).
- The full account identifier is never stored. Its handling at payout time is outside the platform and not
  specified in the repository.
- Tenants see refunds and reversals only through their own statements and notifications (ADR-0029 D10;
  stages and dedicated categories accepted 2026-12-19, recipient concept open), with the last-4 hint.

### Non-posting prerequisites

These items post nothing. Each is marked either **implementable now**, meaning no open accounting policy is
assumed (slice authorization is still required), or **blocked**, with the decision it waits for. Every
posting slice (FUND-REV-001, FUND-REFUND-001) is blocked on D11 and on ADR-0029 Accepted.

| # | Prerequisite | Status |
|---|---|---|
| N1 | **Refund payable account** `refund_payable:<CUR>` (PROPOSED; not in the schema): LIABILITY / CREDIT, platform-owned, one per currency; reserved-prefix CHECK, unique index and drift pin; zero legs | **Implementable now** (inert; D4 decided). Type and normal balance are immutable once created, so a later D11 reclassification would mean retiring the account and creating a new code. Its BA-11 entry and any posting are **blocked on D11**. |
| N2 | **Unique original-funding reversal linkage**: unique partial index on `LedgerTransaction.reversalOfId` (none exists today) | **Implementable now** (D1 decided; constraint only). Validation inside the reversal definer is part of the posting slice. |
| N3 | **Eligible-funding validation**, structural part: original is `prepaid.funding.manual`; same owner and currency; mirrored legs; not itself a reversal; not already reversed | **Implementable now** as an inert helper with no caller. |
| N3b | **Eligible-funding validation**, policy part: window, account statuses, reconciled-funding precondition, evidence per code, refund eligibility | **Blocked on D3, D9 and D12** (reversal) and **D6** (refund). |
| N4 | **Exact permission definitions** for `billing.funding.reverse` and `billing.refund.manual` (named in ADR-0029): GOVERNED, PLATFORM, MFA, wildcard-excluded, no system role, no real-user assignment | **Implementable now** as inert policy rows, with no catalogue operation row. |
| N4b | Keys ADR-0029 does not name, **PROPOSED NAMES ONLY**: `billing.refund.settle` (settlement maker / checker) and `billing.refund.destination` (D5 exception destination approval). Reads of reversal and refund requests proposed under the operation's own key, as funding does (ADR-0026 F7) | **Blocked on owner approval of the names** (an extension of D7). Not blocked on D3–D12. |
| N5 | **Maker-checker / SoD helpers**: reversal (the funding requester or approver is excluded); refund (the destination changer is excluded); (s1)–(s3); FA006 extension for the refund audit family | **Implementable now** (D7 decided; inert until called). (s1) needs E4. |
| N6 | **Transaction-bound MFA**: new step-up purposes registered as needing F9 confirmation; canonical digest bindings | Registering the purposes and the digest of account, amount, currency, original or destination: **implementable now**. The final digest field set (reason code and evidence references) is **blocked on D12**. Any deployed use is blocked on TXSIG-DELIVERY-001. |
| N7 | **Pending refund obligation protection**: the closure guard must see approved, unsettled refunds; refund amount ≤ funded balance under the account lock | **Blocked on D6** (Q6.2, the CLOSED condition). The lock and amount rule ship with the posting slice. |
| N8 | **Account-closure restrictions**: BL extension; `CLOSING → ACTIVE` with a pending refund; refund catalogue statuses including CLOSING | **Blocked on D6** (Q6.1, Q6.2, Q6.6). |
| N9 | E1 counterparty evidence capture | **Implementable now** (evidence only; D5 decided), after owner acceptance of E1. |
| N10 | E3/E4 DEBIT-row reader and cross-owner read path | **Implementable now** after the owner accepts the E4 boundary change. |
| N11 | Append-only link from exceptions or matches to correction cases (E7) | **Blocked on D9** (Q9.1, Q9.2). |

**Status update after the owner answers of 2026-12-19** (ADR-0029 §"Recorded 2026-12-19 (Step 13)"). The
table above keeps the 2026-12-15 text; these notes change no row's authorization:

- **N10:** the E4 boundary change is accepted, so N10 is implementable once its slice is authorized.
- **N3b:** D3 (Q3.1, Q3.3, Q3.4), Q9.1 and Q12.1 are answered. Still blocked on Q12.2 (evidence mapping for
  three codes), Q3.5 and, for refunds, Q6.3 and the outstanding-obligation definition.
- **N6:** Q12.1 and Q12.3 are answered (closed code set; bounded optional note). The final digest field set
  still waits for the Q12.2 evidence mapping.
- **N7:** still blocked on Q6.2.
- **N8:** Q6.1 is answered (closure only for Beta). Still blocked on Q6.2 and Q6.6.
- **N11:** Q9.1 and the append-only part of Q9.2 are answered. The owning domain of the link (Q9.2) and the
  R7 resolution code (Q9.3) are still open.

## Consequences

- **Positive:** independent evidence for every posted funding; governed, audited, immutable
  decisions; no ledger risk.
- **Negative:** manual CSV only; one-to-one matching; no retirement of receiving accounts; a person
  holding both maker and checker keys still needs a second person per decision; each reconciled funding
  needs at least four different people (A11).
- **Production:** needs real approved bank statement evidence, an operational acceptance, and the
  open gates (TXSIG-DELIVERY-001, SEC-RLS-001, SEC-DEP-001, OPS-*).
