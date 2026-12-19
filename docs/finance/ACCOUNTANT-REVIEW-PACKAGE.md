# Accountant Review Package — prepaid funding, reversal, refund and settlement

- **Status: PROPOSED — FOR EXTERNAL ACCOUNTANT REVIEW (ADR-0029 D11).** This is not accepted accounting
  treatment.
  - ADR-0029 is **Proposed**. D11 (external accounting sign-off) is **open and mandatory**. The sign-off
    block in §14 is blank on purpose.
  - Only **one** money-moving operation exists in the repository: `prepaid.funding.manual` (ADR-0026). The
    reversal, refund and settlement entries below are **design proposals**. No code, migration or posting for
    them exists. Their implementation needs ADR-0029 acceptance and separate owner authorization.
  - ADR-0022 BA-11 applies: example postings are "illustrative, not accepted accounting treatment" until each
    posting-matrix entry is approved.
- **Prepared:** 2026-12-15 (Step 13, docs only) from `main` `81a0ec6` (54 migrations). **Updated
  2026-12-19** with the owner policy answers for D3, D6, D8, D9, D10, D12 and ADR-0028 E4 (§12A), from `main`
  `789c4a0` (54 migrations). These are owner policy directions, **not** accountant acceptance. Where an
  earlier section still says "open" or "direction, Proposed" for one of these items, §12A gives the current
  state.
- **Sources:**
  - ADR-0022 (ledger rules R1–R6, BA-06, BA-10, BA-11, owner decision 4), ADR-0026 (prepaid manual funding
    F1–F12), ADR-0027 (balances and statements), ADR-0028 (bank reconciliation) and ADR-0029 (reversal and
    refund, including the owner decisions recorded on 2026-12-14 and the Step 13 policy directions, all
    Proposed).
  - `apps/api/prisma/schema.prisma` and the migrations named below.
- **Evidence labels:**
  - **EXISTS** = present in the schema and migrations on `main` (source-inspected).
  - **PROPOSED** = design text in ADR-0029, not implemented.
  - **UNDECIDED** = no owner decision exists. No value is invented here.

## 1. Conventions

- **Storage unit.** The ledger stores **signed integer micros** (`LedgerLeg.amountMicros`, `BIGINT`): debit
  positive, credit negative. The legs of every transaction sum to zero (Σ = 0, deferred check LG002). Each
  transaction has exactly one currency (ADR-0022 R5, owner decision 2). EXISTS.
- **API unit.** The API carries **integer minor units** (`amountMinor`), with
  `micros = amountMinor × 10^(6 − e)`. The exponent `e` is 2 for every supported currency except JPY, where it
  is 0 (`billing.currency_minor_digits`). There is no float, no rounding and no tolerance. EXISTS.
- **Currencies.** The `Currency` enum is USD, EUR, GBP, INR, AUD, CAD, JPY. Amounts are never aggregated
  across currencies and never converted: there is **no FX** (ADR-0022, ADR-0029 V8). EXISTS.
- **Account balances in reads** (ADR-0027 D2):
  - the raw balance is Σ legs;
  - a CREDIT-normal account is presented as `−raw`;
  - the customer "funded balance" is `−raw(customer_funds)`.
- **Immutability.** A posted transaction is never updated or deleted. Corrections are new compensating
  transactions linked through `LedgerTransaction.reversalOfId` (ADR-0022 R1/R2). EXISTS (column only; see §5).
- **Examples.** All examples use **synthetic** amounts and synthetic billing-account numbers that follow the
  real format (`BA-NNNN-XXXXXXXXXXXX`). The amounts are not tariffs, limits, thresholds or fees.

## 2. Chart of accounts

### 2.1 Accounts that exist

| Code | Type / normal balance | Owner | Created by | Constraint |
|---|---|---|---|---|
| `customer_funds:<accountNumber>` | LIABILITY / CREDIT | the tenant; linked to exactly one PREPAID `BillingAccount` | `billing.ledger_account_open` at provisioning (migrations `20261128090000_chart_of_accounts_foundation`, `20261128150000_billing_account_provisioning`) | `LedgerAccount_billing_link_taxonomy_chk`, `LedgerAccount_customer_funds_reserved_chk`; one per billing account and taxonomy |
| `cash_clearing:<CUR>` | ASSET / DEBIT | platform (`tenantId` NULL, no billing account) | migration `20261201120000_prepaid_manual_funding`: one row per `Currency` value (7 rows) | `LedgerAccount_cash_clearing_reserved_chk`; unique index `LedgerAccount_cash_clearing_currency_key` |

- **`cash_clearing`** means "bank receipts credited to customers and awaiting reconciliation" (ADR-0026 F1).
  There is **no separate bank (cash-at-bank) asset account**: `cash_clearing` is the only cash-side account in
  the ledger. Accountant question A1 (§13).
- **Account types.** `LedgerAccountType` already allows ASSET, LIABILITY, REVENUE, EXPENSE and EQUITY. Only
  the two account families above exist.
- **Immutable attributes.** Code, type, normal balance, currency and ownership are immutable. An account is
  retired, never deleted.

### 2.2 Proposed account

| Code | Type / normal balance | Owner | Status |
|---|---|---|---|
| `refund_payable:<CUR>` | LIABILITY / CREDIT | platform (`tenantId` NULL), one per currency | **PROPOSED.** Chosen by owner decision D4=(a). **Not in the schema.** It would need a reserved-prefix CHECK, a per-currency unique index, a drift pin and BA-11 entries. |

### 2.3 Accounts that do not exist and are not proposed

These accounts would be needed only if a future decision requires them. None is proposed by this package:

- fee revenue (D8: owner policy 2026-12-19, no platform refund fee during Beta);
- bank-charges expense (D8: refunds are paid in full with no unauthorized deduction of bank charges; the
  platform's own bank-charge accounting is subject to accountant approval, question A8);
- loss / write-off expense (for example a misdirected payout: UNDECIDED);
- tenant receivable (D2=(a) keeps recovery outside the prepaid ledger for Beta; ADR-0022 BA-10 receivables
  are planned before 13-4);
- usage revenue (charging is 13-5 / Phase 14).

## 3. Posting matrix

| # | Operation key | Status | Debit | Credit | When it posts | Linked to | Ledger idempotency key |
|---|---|---|---|---|---|---|---|
| P1 | `prepaid.funding.manual` | **EXISTS** (ADR-0026) | `cash_clearing:<CUR>` | `customer_funds:<acct>` | A checker approves a maker's funding request (maker-checker, step-up, out-of-band confirmation) | `PrepaidFundingRequest` | `prepaid.funding:<requestId>` (EXISTS) |
| P2 | `prepaid.funding.reverse` | **PROPOSED** (V2; D1=(a) and D2=(a) decided; D3, D9, D12 open) | `customer_funds:<acct>` | `cash_clearing:<CUR>` | A checker approves a reversal request for one funding, under the billing-account lock, after the funded-balance check | `reversalOfId` = the P1 transaction, at most one per original | PROPOSED, not fixed |
| P3 | `prepaid.refund.manual`: approval | **PROPOSED** (V3 step 1; D4=(a) decided; D6, D8, D12 open) | `customer_funds:<acct>` | `refund_payable:<CUR>` (PROPOSED account) | A checker approves a refund request, under the billing-account lock, with amount ≤ funded balance | the refund request | PROPOSED, not fixed |
| P4 | refund settlement | **PROPOSED** (D4=(a) wording) | `refund_payable:<CUR>` | `cash_clearing:<CUR>` | A governed maker-checker settlement decision that cites one imported bank DEBIT row (same currency, exact amount). Posted by a `telvyn_ledger_fn` definer, never by a reconciliation definer (ADR-0028 R1) | the refund request and the cited `BankTransaction` | PROPOSED, not fixed |
| P5 | cancel an approved, unsettled refund (failed or returned payout) | **NOT IN ADR-0029.** Candidate only (§12) | `refund_payable:<CUR>` | `customer_funds:<acct>` | UNDECIDED | `reversalOfId` = the P3 transaction (candidate) | UNDECIDED |

Every entry has exactly two legs, one currency, and one tenant owner at most. The platform legs carry no
tenant (LG004).

## 4. Funding entry (EXISTS)

**X1: funding FR-1, USD 100.00 (10000 minor), billing account `BA-9999-SYNTHETACCT2`**

| Leg | Account | Debit (minor) | Credit (minor) | Ledger leg (micros) |
|---|---|---:|---:|---:|
| 1 | `cash_clearing:USD` | 10000 | | +100,000,000 |
| 2 | `customer_funds:BA-9999-SYNTHETACCT2` | | 10000 | −100,000,000 |
| | **Total** | **10000** | **10000** | **Σ = 0** |

**X1-JPY: funding of JPY 1500 (exponent 0), billing account `BA-9999-SYNTHETACCT3`**

| Leg | Account | Debit (minor) | Credit (minor) | Ledger leg (micros) |
|---|---|---:|---:|---:|
| 1 | `cash_clearing:JPY` | 1500 | | +1,500,000,000 |
| 2 | `customer_funds:BA-9999-SYNTHETACCT3` | | 1500 | −1,500,000,000 |
| | **Total** | **1500** | **1500** | **Σ = 0** |

## 5. Full reversal entries (PROPOSED)

- **Scope (D1=(a), decided).** One reversal per original funding, for its full amount, linked 1:1 through
  `LedgerTransaction.reversalOfId`.
- **Uniqueness.** The column EXISTS, but **no unique index exists yet**, and `billing.ledger_post` stores the
  link without validating it. Both are listed as prerequisites in ADR-0028 (amendment, Proposed).
- **Wrong amount.** A funding with the wrong amount is corrected by "reverse and re-fund": a full reversal,
  then a new, correct funding.
- **Spent funds (D2=(a), decided).** A reversal larger than the funded balance is **refused**. No entry
  posts, and recovery happens outside the prepaid ledger.

**X3: full reversal of funding FR-2 (USD 250.00), `reversalOfId` = the FR-2 transaction**

| Leg | Account | Debit (minor) | Credit (minor) | Ledger leg (micros) |
|---|---|---:|---:|---:|
| 1 | `customer_funds:BA-9999-SYNTHETACCT2` | 25000 | | +250,000,000 |
| 2 | `cash_clearing:USD` | | 25000 | −250,000,000 |
| | **Total** | **25000** | **25000** | **Σ = 0** |

**W1–W3: reverse and re-fund.** FR-1 was entered as 10000, but the bank received 1000.

| Step | Leg | Account | Debit (minor) | Credit (minor) | Micros |
|---|---|---|---:|---:|---:|
| W1 (FR-1 as posted) | 1 | `cash_clearing:USD` | 10000 | | +100,000,000 |
| | 2 | `customer_funds:BA-9999-SYNTHETACCT2` | | 10000 | −100,000,000 |
| W2 (full reversal of W1) | 1 | `customer_funds:BA-9999-SYNTHETACCT2` | 10000 | | +100,000,000 |
| | 2 | `cash_clearing:USD` | | 10000 | −100,000,000 |
| W3 (new funding FR-4) | 1 | `cash_clearing:USD` | 1000 | | +10,000,000 |
| | 2 | `customer_funds:BA-9999-SYNTHETACCT2` | | 1000 | −10,000,000 |

- Each step balances (Σ = 0).
- After W3, `cash_clearing:USD` is raw +10,000,000 and the funded balance is 1000 minor, which equals the bank
  receipt.
- FR-4 is reconciled against the bank receipt on its own.

## 6. Pending refund liability (PROPOSED; account `refund_payable:<CUR>` is PROPOSED)

D4=(a), decided. At approval, the customer's balance moves to a platform obligation. The same money then
cannot be spent or refunded twice.

**X4: closure refund approved for the remaining USD 100.00**

| Leg | Account | Debit (minor) | Credit (minor) | Ledger leg (micros) |
|---|---|---:|---:|---:|
| 1 | `customer_funds:BA-9999-SYNTHETACCT2` | 10000 | | +100,000,000 |
| 2 | `refund_payable:USD` (PROPOSED) | | 10000 | −100,000,000 |
| | **Total** | **10000** | **10000** | **Σ = 0** |

The balance of `refund_payable:<CUR>` is the platform's total of approved, unpaid refunds in that currency.
Its ageing is an operational control metric. The ageing limit and the treatment of unclaimed refunds are
UNDECIDED (§12).

## 7. Outgoing refund settlement (PROPOSED)

- **Evidence.** Settlement posts only after the outgoing bank payment is evidenced by one imported bank DEBIT
  row, through a maker-checker settlement decision. The row must have the same currency and the **exact
  amount**.
- **Segregation of duties (D7).**
  - (s1): the importer of the DEBIT statement may neither propose nor decide the settlement.
  - (s2): the refund approver may not be the settlement checker.

**X5: settlement of X4**

| Leg | Account | Debit (minor) | Credit (minor) | Ledger leg (micros) |
|---|---|---:|---:|---:|
| 1 | `refund_payable:USD` (PROPOSED) | 10000 | | +100,000,000 |
| 2 | `cash_clearing:USD` | | 10000 | −100,000,000 |
| | **Total** | **10000** | **10000** | **Σ = 0** |

**Who executes the bank transfer, and from which bank account, is not specified in the repository.** The
platform stores destination data only as a fingerprint plus a last-4 hint (ADR-0029 V5). It therefore cannot
initiate a transfer itself.

## 8. Reconciliation treatment

- **Reconciliation never posts** (ADR-0028 R1). It compares imported bank statement rows with posted fundings
  and records governed decisions. Nothing moves money. EXISTS.
- **Bank CREDIT rows** are matched one-to-one with approved fundings: exact amount, same currency, inside the
  value-date window, maker-checker. EXISTS.
- **Bank DEBIT rows** are stored as evidence and excluded from matching (R5). EXISTS. Under D4=(a) a DEBIT
  row becomes **settlement evidence**: it is cited by a ledger-owned settlement decision, not matched by
  reconciliation. PROPOSED (ADR-0028 amendment).
- **Reversal of a reconciled funding.**
  - The original evidence is preserved, and the compensating transaction links to the original funding. This
    is the D9 owner policy (2026-12-19).
  - Owner policy 2026-12-19 (D9, Q9.1): the original CONFIRMED match is reopened (ADR-0028 R7 reopen
    maker-checker) **before** the reversal. Which R7 resolution code explains the reversed funding's CREDIT row
    (Q9.3) is still open.
- **Bank balance and `cash_clearing`.** A bank-reported balance is **not** required to equal `cash_clearing`,
  because the bank account may carry unrelated movements (R13). Whether the accountant wants a periodic
  bank-to-ledger reconciliation statement beyond R13 is question A2.

## 9. Account-closure treatment

The closure flow is ADR-0029 V6, PROPOSED:

1. `ACTIVE → CLOSING`.
2. Refund approval for the full funded balance (P3).
3. Settlement (P4).
4. `CLOSING → CLOSED`.

- **BL008** (EXISTS, migration `20261128180000_billing_account_lifecycle`) refuses `CLOSING → CLOSED` while any
  ledger account linked to the billing account has a non-zero balance. There is no forfeiture path. EXISTS.
- **Refund trigger (owner policy 2026-12-19, D6 Form 2):** refunds are made at closure only during initial
  Commercial Beta. ADR-0026 F6 is unchanged.
- **BL008 does not see a platform `refund_payable` balance.** Whether `CLOSED` waits for the **settled payout**
  or only for the **approved refund** is still open (D6 Q6.2). CLOSED is terminal and allows no postings (ADR-0022 BA-06).
  A refund that fails after closure would therefore have nowhere to post.
- **Synthetic end state.** After X1, X2 (a second funding, FR-2, of 25000), X3, X4 and X5, every balance is
  zero (§11). Only then can BL008 pass.

## 10. Fees and currency treatment

| Topic | State |
|---|---|
| Platform refund fee | **Owner policy (2026-12-19, D8): none during Beta.** No fee revenue account is needed. The end of "Beta" is not defined in the repository, and whether a new decision is required before Beta ends is open. |
| Third-party (bank) charges | **Owner policy (2026-12-19, D8):** "full eligible refund payment; no unauthorized deduction of bank charges". No deduction is authorized, so the refund is paid in full and exact-amount settlement (P4) applies. |
| Platform's own bank charges in this ledger | **UNDECIDED.** The owner made this subject to accountant approval (question A8). It would need a new expense account (§2.3). |
| Tax on any fee | **UNDECIDED.** Tax handling is an open owner item (`docs/BILLING.md` UNKNOWN 5). |
| Currency of a refund | The billing account's currency. Same-currency only, with no FX (ADR-0029 V8). |
| Multi-currency or settlement-currency policy | **UNDECIDED** (`docs/BILLING.md` UNKNOWN 4). |
| Rounding | None. Amounts are integers with exact equality. A read shows micros that cannot be displayed in the minor unit as `exact: false` (ADR-0027 D3). |

## 11. Balanced synthetic sequence with trial balance

Billing account `BA-9999-SYNTHETACCT2` (PREPAID, USD). All amounts are micros. The three account columns
show the raw balance after each step. Σ is the trial-balance total.

| Step | Entry | `cash_clearing:USD` | `customer_funds:BA-9999-SYNTHETACCT2` | `refund_payable:USD` (PROPOSED) | Σ |
|---|---|---:|---:|---:|---:|
| X1 | Funding FR-1, 10000 minor (P1) | +100,000,000 | −100,000,000 | 0 | 0 |
| X2 | Funding FR-2, 25000 minor (P1) | +350,000,000 | −350,000,000 | 0 | 0 |
| X3 | Full reversal of FR-2 (P2), reason: duplicate receipt (illustrative) | +100,000,000 | −100,000,000 | 0 | 0 |
| X4 | Closure refund approved, 10000 minor (P3) | +100,000,000 | 0 | −100,000,000 | 0 |
| X5 | Settlement against one DEBIT row of 10000 minor (P4) | 0 | 0 | 0 | 0 |

- **Each entry balances on its own** (Σ legs = 0). This was verified arithmetically for X1–X5, X1-JPY, W1–W3,
  D1–D2 and F1–F3 when the package was prepared.
- **After X4** the funded balance is 0, so the account may move toward closure. The obligation is visible on
  `refund_payable:USD`.
- **After X5** every account is at zero, so BL008 can pass.

## 12. Exceptional and failed transactions

| Case | Treatment | Status |
|---|---|---|
| **Reversal of spent funds.** D1: funding 10000. D2: an on-demand refund of 6000 is approved (Dr `customer_funds` +60,000,000 / Cr `refund_payable:USD` −60,000,000). *Illustrative only: under D6 Form 2 (2026-12-19) on-demand refunds are not permitted during Beta; the same shortfall would arise from any other reduction of the funded balance.* The funded balance is now 4000. A reversal of the 10000 funding is then requested. | Refused, with no entry (D2=(a)). `cash_clearing` keeps the receipt, and reconciliation shows it as referred. Recovery happens outside the prepaid ledger. | D2 decided; the recovery method is UNDECIDED |
| Duplicate request or retry | The idempotency key returns the original result or 409; at most one ledger transaction per key. A second reversal of the same original is refused by the proposed unique index. | Index PROPOSED |
| Concurrent reversal and refund on one account | Both take the billing-account lock (BA-07) and re-check the funded balance under it, so they serialize. | PROPOSED, following the funding pattern |
| Posting failure (leg imbalance, wrong owner, or wrong currency) | The whole transaction rolls back: LG002 Σ = 0, LG003, LG004 and the composite currency FK. Nothing is partly posted. | EXISTS |
| **Payout failed or returned before settlement** | Candidate P5. F1: funding 10000. F2: refund approved (X4 shape). F3: Dr `refund_payable:USD` +100,000,000 / Cr `customer_funds` −100,000,000, linked to F2 by `reversalOfId`. The funded balance is restored to 10000, and a new refund can follow. **This entry is not in ADR-0029.** | UNDECIDED (question A4) |
| Payout returned **after** settlement (a bank CREDIT for the returned amount) | No defined treatment. The returned CREDIT would appear in reconciliation as an unmatched receipt. | UNDECIDED (question A4) |
| Payout to a wrong or fraudulent destination | The customer is still owed the money. Restoring the claim would need a loss account, which does not exist. | UNDECIDED (question A5) |
| Bank recall of a funding | Reversal P2 with reason `BANK_RECALL` (code accepted 2026-12-19, D12). Bank-recall evidence is required (D3); it is a DEBIT row, cited through the proposed DEBIT-row reference. | D3/D12 policy recorded; DEBIT-row reference PROPOSED |
| DEBIT amount differs from the refund (netted bank charge) | The settlement is refused, because the amount must match exactly. The refund stays approved and unpaid. D8 (2026-12-19) requires full payment with no unauthorized deduction, so the payout must be corrected; the treatment of the netted charge is question A8. | D8 policy recorded; A8 open |
| Unclaimed or undeliverable refund | `refund_payable` ages. The ageing limit and any legal treatment of unclaimed funds are not specified. | UNDECIDED (question A6) |
| Reversal of a reversal, or reversal of a refund other than P5 | Proposed: forbidden. Corrected with a new operation instead. | PROPOSED, not decided |
| Error that cannot be reversed (D3 has no time window since 2026-12-19, but funds may be spent (D2=(a)) or the account CLOSED) | No correction path exists yet. The item stays `REFERRED_FOR_CORRECTION`. | Q3.5 open (question A7) |

## 12A. Owner policies recorded 2026-12-19 — for accountant review

The owner answered D3, D6, D8, D9, D10, D12 and ADR-0028 E4 on 2026-12-19 (ADR-0029 §"Recorded 2026-12-19
(Step 13)"; ADR-0028 E4). They are **owner policy directions**. They are **not** accountant acceptance, they
do not make ADR-0029 Accepted, and engineering approval does not substitute for D11. The accountant is asked
to review them together with §2–§12 and to record any objection in §14.

| Item | Owner policy (2026-12-19) | Still open |
|---|---|---|
| D3 reversal window and triggers | No fixed time limit. Eligible billing-account statuses: ACTIVE, SUSPENDED, CLOSING; CLOSED excluded. Bank-recall evidence required for `BANK_RECALL`; every reversal requires appropriate structured evidence. Original-funding eligibility, sufficient funds (D2=(a)), maker-checker, immutable history and applicable legal requirements preserved. | Q3.5 unreversible errors (A7) |
| D6 refund triggers | **Form 2: closure-only refunds during initial Commercial Beta.** Package wording: "closure only for Beta … needs no limits, keeps ADR-0026 F6 unchanged, and drops `CUSTOMER_REQUEST` from D12. The proposed policy becomes the post-Beta target." Controls preserved: verified payout destination, sufficient eligible funds, outstanding-obligation checks, independent authorization, pending refund liability (`refund_payable`), verified outgoing payment evidence, final settlement controls. The Beta restriction does not override customer refund rights or regulatory obligations. | Q6.2 (`CLOSED` after settlement or after approval), Q6.3 (eligible funds), Q6.4 (originator), Q6.6 (`CLOSING → ACTIVE` with unsettled refund); definition of "outstanding obligations"; handling of a legally required non-closure refund (A10) |
| D8 fees and charges | No platform refund fee during Beta; full eligible refund payment; no unauthorized deduction of bank charges. | Platform bank-charge accounting (A8); re-decision before Beta ends |
| D9 reconciled fundings | Reopen the original reconciliation match before reversal; preserve the original reconciliation evidence; append-only correction linkage; never delete or overwrite historical evidence; reopening must not bypass financial authorization or enable duplicate reversals. | Q9.2 owning domain of the link; Q9.3 R7 resolution code |
| D10 customer communication | Stages: reversal posted; refund approved; refund settled; refund failed, returned or cancelled. Dedicated statement categories (needs an ADR-0027 D6 amendment). Recipient direction: a verified, authorized customer billing contact. Undelivered status is recorded accurately. | Billing-contact concept (none exists in the schema); go-live without a transport |
| D12 reason codes | Closed set: `POSTED_IN_ERROR`, `BANK_RECALL`, `DUPLICATE_RECEIPT` (reversal); `CLOSURE_REFUND` (refund). No additional codes; `CUSTOMER_REQUEST` excluded. Structured evidence references required; only bounded optional notes. | Evidence mapping for `POSTED_IN_ERROR`, `DUPLICATE_RECEIPT`, `CLOSURE_REFUND` |
| ADR-0028 E4 | Accepted: the restricted internal finance read function only (one recon-owned reader, EXECUTE for `telvyn_ledger_fn`); no unrestricted bank-row access, no extra table privileges, no unrelated financial permissions. | Implementation slice (N10) not authorized |
| D11 accountant sign-off | **Pending.** Not obtained. | §14 |

## 13. Questions for the accountant

1. **A1.** Is it acceptable that `cash_clearing:<CUR>` is both the funding counterparty and the settlement
   credit, with no separate cash-at-bank account?
2. **A2.** Is the ADR-0028 R13 summary sufficient as the bank-to-ledger reconciliation record, or is a periodic
   reconciliation statement required?
3. **A3.** Are P2 (full mirror reversal) and the reverse-and-re-fund method acceptable corrections? How should
   an unrecoverable spent-funds reversal (D2=(a)) appear in the financial statements?
4. **A4.** What is the treatment of a failed payout before settlement (candidate P5) and of a payout returned
   after settlement?
5. **A5.** What is the treatment of a misdirected payout? Does it need a loss / write-off account?
6. **A6.** What is the ageing limit for `refund_payable`, and how are unclaimed refunds treated, including any
   jurisdiction rules?
7. **A7.** How are funding errors found outside the D3 eligibility window treated?
8. **A8.** How are third-party bank charges treated (D8), and do they need an expense account?
9. **A9.** What is the retention period for correction and settlement evidence (D11)?
10. **A10.** Which jurisdiction-specific requirements apply (D11)? The market is not specified in the
    repository.
11. **A11.** Is `refund_payable:<CUR>` correctly classified as LIABILITY / CREDIT? Its type is immutable once
    created.

## 14. Sign-off (left blank — D11 is NOT obtained)

| Field | Entry |
|---|---|
| Reviewer name | |
| Firm / qualification | |
| Jurisdiction(s) reviewed | |
| Sections reviewed (§2–§12) | |
| Owner policies of 2026-12-19 reviewed (§12A), objections | |
| Entries accepted (P1–P5) | |
| Entries rejected or amended, with reasons | |
| Answers to A1–A11 | |
| Record-retention period confirmed | |
| Date | |
| Signature | |

Until this block is completed by the owner's accountant and the owner records the result in ADR-0029, D11
stays **open**, ADR-0029 stays **Proposed**, and no reversal, refund or settlement posting may be built.
