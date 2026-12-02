# ADR-0027 — Financial balances, transaction history and on-demand statements (13-3D)

- Status: **Accepted** (2026-12-02). The owner authorized Phase 13-3D ("financial balances,
  statements and transaction history"). Engineering took decisions D1–D13 under that
  authorization; the owner may ratify or amend them.
- Implements: ADR-0022 BA-12 "balance / statement functions" (deferred by S8).
- Related: ADR-0022 (ledger, BA-01 / BA-12), ADR-0023 (runtime identities), ADR-0024
  (governed financial permissions), ADR-0025 (process isolation), ADR-0026 (prepaid funding,
  `cash_clearing` / `customer_funds`), `docs/FINANCIAL_FOUNDATION_ACCEPTANCE.md` §4F.

## Context

The ledger is the only financial source of truth: immutable `LedgerTransaction` /
`LedgerLeg` rows, balanced per transaction, signed integer micros. The debit side is positive.
13-3C introduced the first posting: `prepaid.funding.manual` debits the platform asset
`cash_clearing:<CUR>` and credits the tenant liability `customer_funds:<account number>`.

S8 (ADR-0022 Amendment 7) exposed billing-account **metadata** through SECURITY DEFINER read
functions and deliberately no balances. Its key `billing.account.read` is described as
"(no balances)". Customers and platform operators now need:
- balances;
- the transaction history behind them;
- period statements;
- a platform view of the clearing accounts and of total customer funds per currency.

## Decisions

### D1 — The ledger stays the only source of truth; no projection

- Every balance is `SUM(LedgerLeg.amountMicros)` over the committed legs of one ledger account,
  computed on read inside the database.
- There is no wallet table, cached balance, materialized view or balance checkpoint.
- Funding request status never contributes to a balance. PENDING, REJECTED, CANCELLED and
  EXPIRED requests have no ledger legs. An APPROVED request contributes only through the ledger
  transaction it posted.
- *Why:* volumes today are tiny: one manual posting per bank transfer. A projection would need
  its own consistency model, reconciliation and failure handling with no measured need. The cost
  is O(legs of the account) per read. It is measured in §4F and is the trigger for revisiting
  (see Consequences).

### D2 — Balance semantics (what is and is not exposed)

| Value | Exposed as | Definition |
|---|---|---|
| Raw signed ledger balance | `rawBalanceMicros` | Σ legs, debit positive, exactly as stored |
| Normal-balance interpretation | `normalBalance`, `normalBalanceMicros` | `raw` for DEBIT-normal accounts, `−raw` for CREDIT-normal accounts; positive = the account's natural side |
| Customer-facing funded balance | `fundedBalance` | For `customer_funds` (LIABILITY, CREDIT-normal): `−raw`. Funds the platform holds for the customer |
| Available-to-spend | `availableToSpend: { state: "not_supported" }` | Needs usage reservations and charging (13-5 / Phase 14). Never shown as equal to the funded balance |
| Reserved funds | `reserved: { state: "not_supported" }` | No reservation capability exists |
| Outstanding exposure | `outstandingExposure: { state: "not_supported" }` | No usage, rating or credit exists |
| Pending funding | `pendingFunding` | PLATFORM scope only: count and amount of PENDING, unexpired funding requests, labelled **not included in any balance**. TENANT scope: `{ state: "not_available" }` |

- The ledger signs are never changed. Interpretation happens in the read projection (database
  and API), and both raw and interpreted values are returned.
- *Example:* a USD 2,500.00 funding leaves `cash_clearing:USD` at raw +2,500,000,000 (asset,
  DEBIT-normal, normal balance +2,500,000,000) and `customer_funds` at raw −2,500,000,000
  (liability, CREDIT-normal, funded balance +2,500,000,000 = "2,500.00 USD").

### D3 — Money precision

- **In the database:** micros are `bigint` per leg. Sums are `numeric`, never `double`, and are
  returned as text.
- **In the API:** values are parsed with BigInt and serialized as decimal strings of micros
  (`…Micros`) plus a display string.
- **Display:** the display string uses the currency's minor digits (JPY 0, others 2). It is
  **truncated toward zero, never rounded**, and flagged with `exact: false` when micros are lost.
  Display formatting never feeds back into arithmetic.
- **Currencies:** never aggregated across currencies; never converted.

### D4 — A new governed read key `billing.balance.read`

- Balances, history, statements and platform ledger balances need the new key
  `billing.balance.read`:
  - governed (ADR-0024) and wildcard-excluded;
  - MFA-only and assigned to no system role;
  - allowed tenant types: PLATFORM, RESELLER, CUSTOMER.
- `billing.account.read` keeps its "no balances" meaning. Existing holders do not silently gain
  balance visibility.
- The legacy `wallet.read` ("View balances") is **not** used. It is wildcard-reachable and
  role-granted, so it is unsuitable for financial data. The web Billing route now gates on
  `billing.balance.read`.
- **PLATFORM scope:**
  - requires an actor acting under the PLATFORM tenant (same rule as S8);
  - reads are recorded in the operational audit log;
  - platform ledger accounts (`cash_clearing:*`) and cross-currency-separated customer-fund
    totals are PLATFORM-only.
- **TENANT scope:** the actor's own tenant only. No reseller subtree visibility (no approved
  policy).

### D5 — Read functions

All five functions are SECURITY DEFINER and owned by `telvyn_ledger_fn`. They use a hardened
`search_path`, take no dynamic SQL and have PUBLIC revoked. EXECUTE goes to `telvyn_app` only.
Authorization reuses `billing.financial_read_authorize`, so every call re-verifies in the
database:
- an active, MFA-enabled user;
- an active membership in an active tenant;
- an ACTIVE governed assignment of the key.

| Function | Purpose |
|---|---|
| `billing.billing_account_balances_read` | Accounts with raw balance, entry count, last effective time; pending funding on PLATFORM scope. Keyset on account id, limit 1..101 |
| `billing.billing_account_ledger_entries_read` | One account's entries in a period, with running balance. Keyset on (effectiveAt, transaction id), ASC or DESC |
| `billing.billing_account_statement_read` | Opening, debit total, credit total, closing and count for a period |
| `billing.billing_account_ledger_entry_read` | One entry. PLATFORM scope adds the counter legs |
| `billing.platform_ledger_balances_read` | PLATFORM only: platform ledger accounts with raw balance, plus per-currency totals of `customer_funds` |

Unknown and out-of-scope ids look identical: an empty result, or a `found = false` sentinel row
where "empty" must differ from "not found".

### D6 — Transaction categories and the fields exposed

- **Categories:**
  - `FUNDING` = operation `prepaid.funding.manual`;
  - `OTHER` = any other operation (none exist yet).
  Categories are derived in the database from the operation key. No new column.
- **Entry fields:**
  - transaction id, category, operation, effective time, recorded time (`createdAt`), currency;
  - the account's signed leg amount and its side (DEBIT / CREDIT);
  - the funded-balance effect (`−raw` for `customer_funds`);
  - running balance (raw and funded);
  - the bank reference of the funding request.
- **PLATFORM scope only:** the funding request id and the counter legs. Never actor ids,
  idempotency keys, grant ids, fingerprints or correlation ids.

### D7 — Ordering, pagination and bounds

- **Order:** `(effectiveAt, transactionId)`. The UUIDv7 transaction id breaks ties
  deterministically, including for identical timestamps.
- **Pagination:** keyset on that pair. The cursor is the last returned transaction id (a UUID,
  validated at the boundary). The database resolves its `effectiveAt` within the same account;
  a cursor from another account yields an empty page. It carries no authority: the scope is
  re-applied on every page. Balance lists page by billing-account id DESC.
- **Page size:** default 25, maximum 100 (S8 convention).
- **Period:** `from` and `to` are required **UTC calendar dates** (`YYYY-MM-DD`). The period is
  `[from 00:00:00Z, to + 1 day 00:00:00Z)`. The maximum is 366 days, and a future `from` is
  refused.

### D8 — Statement consistency model

- A statement is an **on-demand view**, not an issued accounting document. It is never stored,
  numbered or delivered, and the UI says so.
- Summary and lines are read in **one READ ONLY, REPEATABLE READ transaction**, so they come from
  one snapshot:
  - `opening` = Σ legs with `effectiveAt < period start`;
  - `closing` = Σ legs with `effectiveAt < period end`;
  - `debits`, `credits` = the sums of the period's positive and negative **per-transaction nets** on
    the account (the same nets the history lines show), so the lines always add up to
    `debits − credits`. Today every transaction has exactly one leg on a `customer_funds` account,
    so nets and legs coincide.
- **Invariant:** `opening + debits − credits = closing` in raw micros. The API asserts it and
  returns 500 if it ever fails. The funded view negates every term.
- **Lines:** at most 500 lines, read in pages of 100 inside the same snapshot. Beyond that
  `linesTruncated = true`; the summary still covers the whole period and the history view is the
  paginated way to read every entry. When not truncated, the API also asserts that the line
  count equals the entry count, that the lines sum to `debits − credits`, and that the last
  running balance equals `closing`.
- The statement reports `generatedAt` (snapshot time), the period and the timezone (`UTC`).
  A `to` date after today is accepted: the statement is then a period-to-date view as of
  `generatedAt`, and later postings will still change it.
- **Backdating:** a posting recorded later with an `effectiveAt` inside an already viewed period
  changes that period when it is regenerated. Each line shows its recorded time, so a reader can
  see it was recorded after the period. Immutable issued statements (numbering, retention,
  delivery) are out of scope and need an owner decision.

### D9 — Consistency across reads

- Every read transaction is READ ONLY with a 5 s statement timeout, as in S8.
- Pool exhaustion and timeouts map to 503 `busy` / `Retry-After` (S8 error mapping).
- Reads do not call the financial service. A finance-service outage does not affect them, and
  reads never take ledger locks.

### D10 — Indexes

- No new index. History and balances use `LedgerLeg(accountId)` plus the `LedgerTransaction`
  primary key.
- The history cursor is resolved once per call (migration `20261203100000`, after §4F measured
  0.84–1.06 s per cursor page on 20,000 transactions with the first version; 53–82 ms after).
- §4F records the plans and timings for 1, 2,000 and 20,000 legs on one account.
- A covering index or balance checkpoints are added when measured latency needs them (expected
  once usage charging posts per call, Phase 14).

### D11 — Exports deferred

- No download, CSV, PDF, email or scheduled statement. The export rules in ADR-0022 BA-12 are
  still open.
- The UI offers no export control.

### D12 — Web screens

- **Billing page** (gated on `billing.balance.read`):
  - account balances overview;
  - per-account transaction history with period and category filters, keyset "Load more" and
    an entry detail dialog;
  - statement view;
  - platform view (PLATFORM tenant only): clearing accounts and currency-separated
    customer-fund totals.
- Unsupported capabilities are shown as **Not available yet**, never as zero.
- Every screen has loading, empty, error, forbidden and service-unavailable states. Screens are
  read-only: no funding or governance actions.

### D13 — Rollback

- The migrations are additive (`20261203090000`: functions, grants, one policy row;
  `20261203100000`: two function bodies replaced in place). The previous release ignores
  them.
- A forward migration can revoke EXECUTE and drop the functions. Nothing stores derived data.

## Consequences

- **Positive:**
  - the first customer-visible balances and statements;
  - exact, sign-preserving, single source of truth;
  - snapshot-consistent statements;
  - the same authority model as every other financial read.
- **Negative:**
  - every balance read is O(legs of the account);
  - statements are not immutable documents;
  - tenants cannot see pending funding;
  - no exports;
  - only successful PLATFORM reads are written to the operational audit log; a refused read
    returns the generic 403 / 503 and is not recorded there (13-3D security review L1; same as
    S8);
  - each history page and statement re-aggregates the account's history up to the period end,
    and the platform totals scan every `customer_funds` leg (§4F).
- **Revisit when:** usage charging (Phase 14) makes per-account leg counts grow by orders of
  magnitude. Then introduce checkpointed balances with a reconciliation job (a new ADR).
