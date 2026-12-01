# ADR-0026 — Prepaid manual funding: counterparty treatment, transaction-bound authorization (13-3C)

- Status: **Accepted** (2026-12-01). The owner authorized Phase 13-3C with an approved policy
  (below). Decisions F1–F12 were taken by engineering under that authorization; the owner
  may ratify or amend them. The accounting treatment was owner-proposed "subject to
  accounting and LG004 validation"; that validation is recorded in F2.
- Supersedes (in part): ADR-0022 S4 decision D2 ("no platform-owned account is created")
  for the one taxonomy `cash_clearing`; ADR-0023 TB-R11 ("no posting operation in any
  environment") for the one catalogued operation `prepaid.funding.manual`.
- Closes: PLATFORM-POST-001, X-R06 / M-R07 (for this operation), POL-REFUND-001 (owner
  decision recorded), RR-2 (see F8 for the exact boundary), RR-TXSIG-001 (F9).
- Related: ADR-0022, ADR-0023, ADR-0024, ADR-0025, `docs/FINANCIAL_FOUNDATION_ACCEPTANCE.md` §4D.

## Owner-approved policy (2026-12-01, verbatim intent)

- First operation `prepaid.funding.manual`: a manually verified bank transfer credited to a
  **PREPAID** billing account only.
- **Mandatory maker-checker for every amount** during Beta; independent, transaction-bound
  authorization; **no self-approval**.
- **No automatic forfeiture**; eligible remaining funds are refunded at closure.
- Proposed accounting: **debit platform `cash_clearing`, credit tenant `customer_funds`**,
  subject to accounting and LG004 validation.
- RR-2 and RR-TXSIG-001 resolved before the first posting operation is enabled.
- No commercial activation, no production deployment.

## Context

ADR-0023 left the catalogue empty and made platform-counterparty postings impossible
(PLATFORM-POST-001): a billing account has one linked ledger account, so no balanced
posting could be authorized. ADR-0025 I11 recorded two residuals that had to be
re-assessed before money could move:

- **RR-2** — a compromised financial service could consume a real operator's live grant
  for a *different* operation of the same purpose and actor (the application compared the
  digest, the database did not), and could write financial audit rows of its choosing.
- **RR-TXSIG-001** — a UI / API relaying a user's genuine TOTP could spend that user's one
  step-up on an operation of the attacker's choice: a TOTP code carries no transaction
  binding, and the user never sees what the code authorizes.

## Decision

### F1 — Platform counterparty account `cash_clearing`

One platform ledger account per currency, created by migration
`20261201120000_prepaid_manual_funding`: code `cash_clearing:<CURRENCY>`, `tenantId` NULL,
`billingAccountId` NULL, type **ASSET**, normal balance **DEBIT**. A CHECK reserves the
`cash_clearing:` prefix to exactly that shape, and a partial unique index allows one per
currency. It represents bank receipts credited to customers and awaiting reconciliation
against the bank statement. Reconciliation itself is a later operational slice
(FUND-RECON-001); this account is the clearing balance it will reconcile.

### F2 — Accounting treatment and LG004 validation

`prepaid.funding.manual` of `amountMinor` in currency `C` posts one ledger transaction
(sign convention debit positive, LF-01):

| Leg | Account | Owner | Amount (micros) |
|---|---|---|---|
| Debit | `cash_clearing:C` (ASSET / DEBIT) | platform (`tenantId` NULL) | `+amountMinor × 10^(6−e)` |
| Credit | `customer_funds:<accountNumber>` (LIABILITY / CREDIT) | the billing account's tenant | `−amountMinor × 10^(6−e)` |

`e` = the currency's minor-unit exponent (2, JPY 0). The asset (cash held in clearing)
and the liability (funds owed to the customer) both increase, and the transaction
balances. **LG004 validated**: `ledger_tx_validate` and `ledger_post` refuse only a leg
whose account has a non-NULL `tenantId` different from `ownerTenantId`. A platform
account (`tenantId` NULL) next to the one owner tenant's account passes. The positive E2E
posting test asserts LG004, LG002 and LG003 at COMMIT on real data. No platform
counterparty belongs to the PLATFORM *tenant*; that would cross tenants and LG004 would
refuse it.

### F3 — Catalogue row and permission

- `FinancialOperation` row `prepaid.funding.manual`: permission `billing.funding.manual`,
  actor scope `{PLATFORM}`, allowed statuses `{ACTIVE, SUSPENDED}` (BA-06: a suspended
  account may be funded to cure arrears; CLOSING / CLOSED never).
- A new column `authorizationPath` (`CONTEXT` | `DEDICATED`). The row is `DEDICATED`:
  only the funding approval function may authorize it, and `ledger_context_authorize`
  refuses it (`LC008`). The production catalogue holds exactly this row; the drift check
  pins every attribute.
- Permission `billing.funding.manual`: wildcard-excluded, MFA-only, PLATFORM tenants
  only, `GOVERNED` in `FinancialPermissionPolicy`. It is effective only through an ACTIVE
  governed assignment (ADR-0024 two-person grant), so no one holds it after the migration.
  One key covers maker, checker and funding reads; separation is enforced per request.

### F4 — Maker-checker workflow (every amount)

`PrepaidFundingRequest` (append-mostly; status `PENDING → APPROVED | REJECTED | CANCELLED
| EXPIRED`, terminal states immutable):

1. **Maker** (`prepaid.funding.request`): a platform operator who verified the bank
   transfer records the billing account, currency, `amountMinor`, bank reference and value
   date. The request is checked against a PREPAID billing account in an allowed status,
   with a linked `customer_funds` account in that currency. The bank reference is
   normalized to upper case. The value date may not be in the future or more than 90 days
   old. The request expires after 24 hours. A `detailsHash` (`v1:` + SHA-256 of the
   canonical details) is returned.
2. **Checker** (`prepaid.funding.approve`, with the `expectedDetailsHash` they reviewed):
   a *different* person (`FN020`), and the maker must still hold the key (`FN021`). The
   function locks the request and the billing account, re-checks status and mode, creates
   the posting authorization, posts through `ledger_post`, writes the ALLOWED financial
   audit event carrying the ledger transaction id **from the same-transaction result**
   (closes X-R06 for this operation) and marks the request APPROVED. All of this happens
   in one transaction.
3. **Reject** (another holder, reason code) and **cancel** (the maker only).

Duplicate protection: one PENDING or APPROVED request per `(currency, bankReference)`
(`FN011`), and an idempotency key per maker (identical replay, otherwise `FN010`). The
ledger idempotency key is `prepaid.funding:<requestId>`, so a request can post at most
once. Every request change requires a same-transaction audit event (deferred `FN090`).

**No self-approval and no thresholds:** every amount needs two distinct people, each with
their own TOTP and their own out-of-band confirmation (F9).

### F5 — Dedicated SECURITY DEFINER functions

`billing.prepaid_funding_request_create / _approve / _reject / _cancel`, owned by
`telvyn_ledger_fn` (the ledger owner, which alone may write posting authorizations).
`SECURITY DEFINER`, `search_path = pg_catalog, pg_temp`, `lock_timeout 2s`, no dynamic
SQL. EXECUTE is granted to `telvyn_finance` only. Each function re-derives:

- the actor (active, MFA, ACTIVE membership in the ACTIVE PLATFORM tenant), `FN001`;
- the ACTIVE `billing.funding.manual` assignment, `FN002`;
- the step-up grant (F8 / F9), `FN003`.

The digest the database computes is the authority; the financial service's own check is
redundant.

### F6 — Closure: refund, never forfeit (POL-REFUND-001 decided)

The owner decision: no automatic forfeiture, and eligible remaining funds are refunded at
closure. The existing BL008 invariant enforces the safe half today: `CLOSING → CLOSED` is
refused while any linked ledger account (including `customer_funds`) has a non-zero
balance. A funded account therefore cannot be closed until a refund operation exists. The
refund operation itself is a future catalogued operation (FUND-REFUND-001, own
maker-checker); it is not built here. No code path forfeits funds.

### F7 — Reads

`GET /v1/billing/funding-requests` and `GET /v1/billing/funding-requests/{id}` are served
by the financial service in a READ ONLY transaction. They re-check the caller's ACTIVE
`billing.funding.manual` assignment inside that transaction and are recorded in the
operational audit log. Projections never include step-up grant ids or idempotency keys.

### F8 — RR-2 resolution: the database verifies the operation digest

`billing.operation_digest(purpose, details jsonb)` reproduces the TypeScript canonical
digest (ADR-0025 I4) inside PostgreSQL:

- keys sorted in byte order (all keys are ASCII);
- strings escaped exactly as `JSON.stringify` escapes them (PostgreSQL `to_json(text)`
  uses the same escapes: `\" \\ \b \f \n \r \t`, other control characters as
  lower-case `\u00xx`, no escaping of `/` or of non-ASCII);
- booleans as is;
- numbers refused, so no float formatting question arises;
- SHA-256 over UTF-8.

A parity test hashes the same vectors (including NFC/NFD, control characters, emoji and
quotes) on both sides.

Every step-up-protected writer now refuses a grant whose stored `operationDigest` is not
the digest of **its own arguments**:

- funding: inside the four functions (F5);
- provisioning, lifecycle and the five governance actions: each original is renamed
  `billing.<name>_core` (body unchanged, EXECUTE revoked from `PUBLIC` and
  `telvyn_finance`) and a wrapper with the **original name and signature**, owned by the
  same NOLOGIN owner, takes its place. The wrapper first calls `_core` (so the existing
  refusal order and SQLSTATEs are unchanged: an ineligible actor still gets BP001 / BL001,
  not a digest error), then compares the grant's stored digest with the digest of its own
  arguments and raises the function's step-up SQLSTATE (BP003 / BL003 / FG003) on a
  mismatch. That exception aborts the statement, so every effect of `_core` (row, grant
  consumption, audit) rolls back. The services keep calling the same function names; the
  drift check pins the `_core` revocations and the wrapper grants.

Consequences:

- A compromised financial service can no longer use an operator's grant for anything but
  the exact request that operator authorized (same account, amount, reference, request,
  hash, reason, idempotency key). Re-targeting fails in the database.
- **Audit choice:** ALLOWED financial audit rows for `prepaid.funding.*` can be inserted
  **only** by the definer owner inside the operation (new guard `FA006`). The financial
  service cannot forge, suppress or alter the record of a funding decision. The deferred
  `FN090` / `LG041` triggers make the record mandatory.
- **Remaining boundary (owner-visible, not money-moving):**
  - The financial service can still write DENIED rows, which are best-effort refusal
    telemetry.
  - It can still write ALLOWED rows for the pre-existing provisioning and lifecycle
    operations. Their own deferred completeness triggers (BP / BL) guarantee that each
    real change has its row, but an *additional* forged row is possible. This is
    **RR-2-AUD**: Low, tracked, and to be closed by moving those audit writes into their
    definers.
  - Withholding service (not executing) is always possible for a compromised component.

### F9 — RR-TXSIG-001 resolution: out-of-band transaction confirmation

For the money-moving purposes `prepaid.funding.request` and `prepaid.funding.approve`, a
TOTP code alone is no longer sufficient.

1. `POST /v1/auth/step-up/confirmations {purpose, operation}`: the API forwards it; the
   **authentication service** validates the details and computes `od`. It renders the
   operation **from the database**: for a request, the billing account number, tenant
   name, amount, currency, bank reference and value date; for an approval, the stored
   request those same fields describe, checked against `expectedDetailsHash` and PENDING.
   It generates an 8-digit code (CSPRNG); the confirmation stores only
   `HMAC-SHA256(HKDF(MFA_ENCRYPTION_KEY, "telvyn/step-up-confirmation/v1"), id:code)`, and the
   queued message carries the code only until delivery (the outbox guard redacts it).
   Lifetime 300 s, at most 5 attempts. A new confirmation supersedes the user's open one
   for the purpose, and there are at most 10 per user per 15 minutes. The service queues
   the message (details + code) in `AuthnMessageOutbox`, addressed to the user's
   **email** of record. The response contains the confirmation id and expiry, **never the
   code**.
2. The user reads the details in that message and, only if they are what they intend,
   enters the TOTP **and** the confirmation code. The step-up request carries
   `confirmationId` and `confirmationCode`.
3. The authentication service verifies the code (constant time, attempt-counted, bound to
   user, session, tenant, purpose and `od`) and confirms it in the same transaction that
   inserts the grant with `confirmationId`.
4. Database enforcement (independent of the services):
   - a grant for a confirmation-required purpose cannot be inserted without a
     confirmation of the same user, session, tenant, purpose and digest confirmed in the
     same transaction (`SG005`);
   - a confirmation backs at most one grant (unique);
   - `confirmationId` is part of the immutable grant binding (SG001);
   - the funding functions refuse a grant without a confirmation (`FN003`).
5. Isolation:
   - `telvyn_app` and `telvyn_finance` hold **no** privilege on `StepUpConfirmation` or
     `AuthnMessageOutbox`, so the general API never sees the code.
   - **Changing a user's email revokes every financial assignment of that user**
     (`EMAIL_CHANGED`, same auto-revocation path as `MFA_DISABLED`). The general runtime
     can still update `User.email` (RR-4), but redirecting the confirmation channel
     destroys the authority instead of capturing it.

Result: a compromised UI or API that relays a user's TOTP can only obtain a grant for an
operation whose real details were delivered to the user through a channel it can neither
read nor redirect. Its options:

- substitute its own operation, in which case the message shows the substituted details;
- start two confirmations, in which case only the latest stays valid.

This is the PSD2-style "dynamic linking" property: the user is made aware of the amount
and payee, and the authentication code is specific to them.

**Boundary (owner-visible):**

- The user must read the message. A user who enters a code for an operation they did not
  intend authorizes it.
- Compromise of the user's mailbox together with a relayed TOTP defeats the property;
  maker-checker means two people's mailboxes and devices are needed to move money.
- A compromised authentication service still defeats MFA (RR-3, unchanged).
- **Delivery transport:** SMTP from `AuthnMessageOutbox` is deploy configuration in the
  authentication trust domain (the general API's `EmailOutbox` must not be used). Until a
  sender is deployed, no confirmation can be read and funding is impossible: fail-closed.
  This is **TXSIG-DELIVERY-001**, a production prerequisite.
- Login codes remain TOTP-only. Login-code redirection can no longer reach a funding
  step-up, because the confirmation code is also required.
- Reject, cancel, provisioning, lifecycle and governance purposes remain TOTP + digest
  (no money moves). Extending confirmation to governance is possible later without a
  schema change, since the purpose set lives in `billing.step_up_requires_confirmation`.

### F10 — Error contract

| SQLSTATE | Reason | HTTP |
|---|---|---|
| FN001 | ACTOR_INELIGIBLE | 403 |
| FN002 | PERMISSION_DENIED | 403 |
| FN003 | STEP_UP_REQUIRED | 403 |
| FN004 | INVALID_REQUEST | 422 |
| FN005 | ACCOUNT_NOT_FOUND | 404 |
| FN006 | ACCOUNT_NOT_FUNDABLE (not PREPAID / currency mismatch / no `customer_funds`) | 422 |
| FN007 | ACCOUNT_STATUS_NOT_ALLOWED | 409 |
| FN008 | NOT_FOUND (request) | 404 |
| FN009 | ALREADY_DECIDED | 409 |
| FN010 | IDEMPOTENCY_CONFLICT | 409 |
| FN011 | DUPLICATE_BANK_REFERENCE | 409 |
| FN012 | STALE_APPROVAL | 409 |
| FN013 | REQUEST_EXPIRED | 409 |
| FN014 | OPERATION_UNAVAILABLE (catalogue row absent, disabled or soft-deleted) | 409 |
| FN020 | SEPARATION_OF_DUTIES | 403 |
| FN021 | REQUESTER_INELIGIBLE | 409 |
| FN022 | NOT_REQUESTER | 403 |

The platform tenant is required (403 `PLATFORM_REQUIRED`). Lock contention (`55P03`,
`40001`, `40P01`) returns 503 `busy`. Every refusal is recorded as a DENIED financial
audit event in its own transaction, and no database text is echoed.

### F11 — Interfaces

- Public (contract-first, `packages/contracts/openapi/telvyn.v1.yaml`):
  - `POST /v1/auth/step-up/confirmations`;
  - `POST /v1/auth/step-up` gains optional `confirmationId` and `confirmationCode`;
  - `POST /v1/billing/funding-requests`;
  - `GET /v1/billing/funding-requests` and `GET /v1/billing/funding-requests/{id}`;
  - `POST /v1/billing/funding-requests/{id}/approve`, `/reject` and `/cancel`.
- Internal (ADR-0025 caller assertions, exact operation names, strict bodies):
  - `authn`: `step_up.confirm_begin`;
  - `finance`: `prepaid_funding.request`, `.approve`, `.reject`, `.cancel`, `.list` and
    `.get`.
  - No generic SQL, signing or execution endpoint.

### F12 — Rollback

All changes are additive:

- new tables, columns, functions, wrappers and one catalogue row;
- a `CHECK` replaced with a superset (`revocationKind`);
- `step_up_grant_guard` and `ledger_context_authorize` replaced with supersets.

Rollback is the previous release plus a forward migration that restores the previous
EXECUTE grants (originals instead of wrappers) and soft-deletes the catalogue row
(`deletedAt`; `LC007`). No ledger data is ever deleted. A posted funding is corrected
only by a future reversing operation (FUND-REV-001), never by deletion.

### Implementation notes (2026-12-02)

- `billing.funding_confirmation_view` also returns the tenant **name** for the
  confirmation message (`telvyn_ledger_fn` gains column-level `SELECT ("name")` on
  `Tenant` only).
- The migration's precondition refuses a database whose operation catalogue already
  holds a **non-fixture** row (`key NOT LIKE 'e2e\_fixture.%'`). Verification databases
  carry E2E fixture rows, so an "empty catalogue" assertion would refuse them; the
  production catalogue must hold exactly `prepaid.funding.manual` afterwards, which the
  migration asserts with the same filter.
- **Independent security review (read-only, 2026-12-02)** — no critical / high finding; fixed before
  merge:
  - F1: a confirmation could be started by any MFA user for a known account id, mailing them that
    account's tenant name and number. `funding_confirmation_view(actor_user, actor_tenant, account,
    request)` now returns nothing unless `billing.funding_actor_eligible` (owner `telvyn_fin_gov`,
    lock-free, same conditions as `funding_actor_hold`) holds.
  - F2: the 5-attempt limit could be raced. The authentication service now reserves the attempt
    atomically (`UPDATE … attempts + 1 … RETURNING codeMac`) before comparing; confirming requires a
    reserved attempt (SC002).
  - F3: the plaintext code stayed in `AuthnMessageOutbox.body` permanently. The outbox guard now
    replaces the code line on any update (the sender's delivery stamp, or a redaction-only update of an
    expired unsent message).
  - F4: duplicate bank references were matched exactly. The live-reference uniqueness and FN011 now
    compare the reference with `.` `/` `-` removed.
  - Accepted residuals: cross-approvals can deadlock (40P01 → 503 `busy`, fail-safe); maker and checker
    are distinguished by user id — one person with two governed user accounts could approve their own
    request (each assignment itself needed two governors); reject / cancel need TOTP only (policy).
- The web screens are not part of this slice: **UI-FUND-001** (same treatment as
  UI-GOV-001). The API and contract are complete.

### 13-3C-V verification and completion (2026-12-02)

Owner authorization "Phase 13-3C-V". Migration `20261202120000_funding_delivery_lock_order_audit_binding`
(additive). Evidence: `FINANCIAL_FOUNDATION_ACCEPTANCE.md` §4E. Nothing deployed.

- **F13 — confirmation delivery (TXSIG-DELIVERY-001).**
  - *Placement and identity.* `AuthnMessageDeliveryService` runs only in the authentication service, as
    `telvyn_authn`. The general API holds no privilege on `AuthnMessageOutbox`.
  - *When a message may be sent.* One message per transaction (`FOR UPDATE SKIP LOCKED`), and only while all
    of these hold:
    - the confirmation is unconfirmed, not superseded, and at least 15 s from expiry;
    - the recipient is still the actor's current, **verified**, active address;
    - the body still carries its code.
  - *Accept, then stamp.* `sentAt` is stamped only after the transport accepted the message. The outbox guard
    then redacts the code.
  - *Failure and timeout.* A failure or a timeout (10 s, rejected before the abort) rolls the transaction back.
    The message is retried with the **same** code. A crash between acceptance and commit can deliver the same
    message twice, but never a second valid code.
  - *Sweep.* The sweep redacts every code that can no longer be used. The guard replaces bodies older than
    30 days (`[purged: …]`).
  - *Verified email required.* Starting a confirmation requires `User.emailVerifiedAt` (otherwise
    `not_eligible` → 403). `telvyn_authn` gains a read-only column grant on it.
  - *Logs.* Logs carry ids and counts only.
  - *Configuration.* `AUTHN_MAIL_TRANSPORT` accepts only `disabled`, and the service warns at start that
    delivery is disabled. Connecting a real transport is a later, owner-approved change: provider,
    SPF / DKIM / DMARC, a secret held only in the authentication domain, delivery monitoring. E2E uses an
    in-memory transport.
- **F14 — deterministic lock order (DL-1).**
  - `prepaid_funding_request_approve` takes the transaction advisory locks of the checker's and the
    requester's tenant and user in one order: tenants, then users, ascending.
  - It takes them before `funding_actor_hold`, which then re-acquires its own locks (no-ops).
  - Two operators of different platform tenants approving each other's **funding** requests now
    serialize instead of deadlocking. This supersedes the "cross-approvals can deadlock" residual above
    for funding.
  - The order is not global. A governance approval (`fin_gov_request_approve` locks the subject's tenant
    last) running at the same time as a funding approval across the same two tenants can still deadlock,
    as can an email change racing an approval. PostgreSQL aborts one side (40P01 / 55P03 → 503 `busy`,
    retryable), so there is no integrity impact. Aligning the governance definer to the same sorted
    pre-lock is tracked as GOV-DL-001.
- **F15 — change-bound financial audit (RR-2-AUD, FA007).**
  - The deferred constraint trigger `financial_audit_change_bound` (SECURITY DEFINER, owner
    `telvyn_ledger_fn`, pinned `search_path`) checks every ALLOWED `billing_account.provision` audit row: the
    same actor must have provisioned that `BillingAccount` of the row's tenant in the same transaction, and
    there may be one such row per account.
  - It checks every ALLOWED `billing_account.transition` row: there must be a `BillingAccountTransition` with
    the same account, tenant, idempotency key, actor and actor tenant in the same transaction, and one such
    row per key.
  - The financial identity can no longer commit a misleading successful provisioning or lifecycle audit row
    without the real change.
  - *Residual RR-2-AUD-META:* the row's descriptive content (permission, grant id, before / after, IP,
    user agent) is still composed by the financial service, and ALLOWED rows with other operation strings
    are not bound to a change (an allowlist of the financial service's ALLOWED operations is the follow-up).
- **Independent security review of 13-3C-V (read-only, 2026-12-02):** no critical / high finding. Fixed:
  - FA007 now also binds the tenant (and, for transitions, the actor tenant);
  - the delivery worker re-checks eligibility after the transport accepts and logs a supersede or email
    change that raced the send (by id);
  - a partial index bounds the retention sweep;
  - tests strengthened: inside a real provisioning a duplicate row is refused (FA007) and a
    misattributed tenant by the composite foreign key (23503), plus a positive control; the unit overlap check now asserts a single sweep.
  Recorded residuals:
  - EMAIL-VERIFY-001: `emailVerifiedAt` is not cleared by the database when `email` changes, and the general
    API can write both columns. Today the EMAIL_CHANGED revocation keeps a redirected address from ever
    authorizing funding. Before any confirmation purpose that does not depend on a financial assignment:
    a database rule that clears the verification on change, and verification written only by a definer.
  - GOV-DL-001: see F14.
  - V4b shows the DL-1 path completes under reciprocal approvals, but it does not prove the pre-fix
    interleaving.
- **Phishing residual (unchanged, stated explicitly).** The confirmation is out-of-band transaction
  confirmation, **not** phishing-resistant signing. Mailbox compromise combined with a relayed TOTP defeats
  one person's step; maker-checker requires a second independent person.

## Consequences

- **Positive:**
  - the first money movement exists, behind governed authority, two-person control, two
    TOTPs, two out-of-band confirmations, DB-verified digests, one-tenant ledger
    invariants and mandatory atomic audit;
  - RR-2 is closed for money movement and authority changes;
  - RR-TXSIG-001 is closed for money movement.
- **Negative:**
  - funding is a two-message, two-person flow by design;
  - a funding cannot be completed in production until TXSIG-DELIVERY-001 (sender) exists;
  - governance actions are serialized (ADR-0025 I13).
- **Open / follow-ups:**
  - TXSIG-DELIVERY-001 production transport (the authn-domain worker exists since 13-3C-V, F13),
    FUND-RECON-001 (bank reconciliation of `cash_clearing`), FUND-REV-001 (reversal),
    FUND-REFUND-001 (refund at closure), RR-2-AUD-META (audit row content; orphan / duplicate ALLOWED rows
    closed by FA007, F15), UI-FUND-001 (funding screens);
  - all production prerequisites of ADR-0025;
  - SEC-RLS-001, SEC-DEP-001, OPS-READ-001, OPS-POOL-001.
