# ADR-0029 — Funding reversal and customer refund accounting (FUND-REV-001, FUND-REFUND-001)

- **Status:** **Proposed** (2026-12-07). Engineering design only. **Nothing in this ADR is implemented,
  and no reversal or refund posting may be built until the owner accepts it** (Phase 13-3F launch
  rule). Every "V" item below is an engineering proposal. Owner decisions **D1, D2, D4, D5 and D7
  were decided on 2026-12-14** (§"Owner decisions recorded"); the other decisions stay open, and D11
  (accountant sign-off) remains the gate for acceptance. The ADR stays **Proposed**.
- **Date:** 2026-12-07
- **Deciders:** owner (pending); proposed by WS-A (13-3F financial hardening)
- **Related:**
  - ADR-0022: ledger R1–R6, BA-06 refund vs forfeit, BA-08 maker-checker, BA-11 posting matrix.
  - ADR-0023: runtime identities, trust writer guards.
  - ADR-0024: governed financial permissions.
  - ADR-0025: process isolation, step-up attestations.
  - ADR-0026: prepaid manual funding, `cash_clearing`, F6 refund-never-forfeit, F8 digest binding,
    F9 transaction confirmation, F12 "corrected only by a future reversing operation".
  - ADR-0028: R1, under which reconciliation never moves money; `REFERRED_FOR_CORRECTION`.
  - `docs/BILLING.md`, `docs/FINANCIAL_FOUNDATION_ACCEPTANCE.md`.

## Context

The only money-moving operation is `prepaid.funding.manual` (ADR-0026). It posts debit
`cash_clearing:<C>` (platform ASSET) and credit `customer_funds:<account>` (tenant LIABILITY), after
maker-checker approval with transaction-bound step-up. The ledger is append-only: a posted
transaction is never updated or deleted, and corrections are new compensating transactions
(ADR-0022 R1/R2).

Two gaps follow from owner decisions already taken:

- **FUND-REV-001 — reversal.** A funding posted in error must be correctable. Examples: the wrong
  account or amount, or a receipt the bank recalls. ADR-0026 F12 says this happens "only by a
  future reversing operation, never by deletion". Reconciliation (ADR-0028) can find such
  errors, but it only marks them `REFERRED_FOR_CORRECTION`. It cannot fix them.
- **FUND-REFUND-001 — refund.** Owner policy (ADR-0026 F6, POL-REFUND-001): no automatic
  forfeiture; eligible remaining funds are refunded at closure. Today BL008 refuses
  `CLOSING → CLOSED` while `customer_funds` is non-zero. So a funded account cannot be closed
  until a refund operation exists.

Both operations move customer money. They have the full risk profile of funding, and refunds
add **payout fraud**: money leaving the platform to an external destination.

## Proposed design

### V1 — Two separate catalogued operations

| Operation (FinancialOperation key) | Permission (wildcard-excluded, explicit assignment, MFA) | Purpose |
|---|---|---|
| `prepaid.funding.reverse` | `billing.funding.reverse` | Undo one specific posted `prepaid.funding.manual` transaction that should not have been posted |
| `prepaid.refund.manual` | `billing.refund.manual` | Pay a customer's available prepaid funds back to the customer by bank transfer |

- They are not interchangeable:
  - A reversal says "this receipt never belonged to this customer".
  - A refund says "we owe this customer money and are paying it out".
- Separate operations keep audit, permissions, SoD and reconciliation semantics unambiguous.
- Each operation follows the 13-3C pattern:
  - its own request table;
  - its own maker → checker workflow;
  - its own SECURITY DEFINER functions owned by `telvyn_ledger_fn`;
  - digest-bound step-up (ADR-0026 F8);
  - out-of-band transaction confirmation (F9);
  - mandatory audit (FA006 family: ALLOWED rows only from the definers; FA008 unchanged);
  - idempotency keys;
  - drift and privilege pins.

### V2 — Reversal accounting

A reversal posts the exact mirror of the original transaction:

| Leg | Account | Amount (micros) |
|---|---|---|
| Debit | `customer_funds:<account>` (LIABILITY) | `+A` |
| Credit | `cash_clearing:<C>` (ASSET) | `−A` |

Rules:
- `A` equals the original funding amount: a full reversal only, unless decision D1 allows partial.
- The new transaction references the original (`reversesTransactionId`).
- A unique index allows at most one reversal per original transaction.
- The original stays unchanged.
- The prepaid debit happens under the billing-account lock, after the available-balance check
  (ADR-0022 owner decision 4). Where the funds are already spent, decision D2 decides what happens.
- The original funding request moves to a terminal `REVERSED` status (proposed).
- The reconciliation evidence (ADR-0028) of the original is linked, not altered.

### V3 — Refund accounting (two-step, proposed)

Approval and payout are separate events, because payout completion is an external bank fact.

**1. Refund approved.** Debit `customer_funds:<account>` `+A`; credit a new platform account
`refund_payable:<C>` (LIABILITY, `tenantId` NULL, one per currency) `−A`.
- The customer's balance falls immediately, so the money cannot be spent twice.
- The platform's obligation to pay is visible.

**2. Payout settled.** Debit `refund_payable:<C>` `+A`; credit `cash_clearing:<C>` `−A`. This is
posted only when a bank statement DEBIT row is matched to the refund through governed,
maker-checker reconciliation. Reconciliation already imports DEBIT rows.
- Until then the refund is "approved, unpaid".

Alternative (simpler, see D4): one step, debit `customer_funds` / credit `cash_clearing` at
approval. In that model the ledger cannot tell "approved" from "paid", and a failed payout needs a
reversal of the refund.

### V4 — Authorization and segregation of duties

- Maker-checker for every amount, with no self-approval. Both steps use transaction-bound step-up,
  where the digest covers the account, amount, currency, original transaction (reversal) or payout
  destination (refund), and reason.
- Proposed SoD:
  - the checker of a reversal may not be the maker or checker of the funding being reversed;
  - the checker of a refund may not have changed that customer's payout destination;
  - see D7.
- The actor hold uses the 13-3B/13-3C governance locks. Revocation serializes with in-flight
  decisions, as for funding.

### V5 — Refund destination (payout fraud control)

A refund is paid only to a **verified destination**. Proposed default: one of the bank accounts the
customer's own approved fundings came from, as evidenced by matched reconciliation
(`BankTransaction` fingerprints).
- Any other destination needs a separate, governed, step-up-protected destination approval with
  a cooling-off period. See D5.
- Free-text payout details are never accepted at approval time.
- Destination data is stored only as fingerprint plus last-four hint, the same as receiving
  accounts.

### V6 — Closure integration

The refund-at-closure flow:
1. `ACTIVE → CLOSING`.
2. Refund the full available balance (V3 step 1).
3. Payout settles (V3 step 2).
4. `CLOSING → CLOSED`.

BL008 is unchanged: `customer_funds` must be zero. No path forfeits funds. Whether `CLOSED` waits
for settlement or only for approval is decision D6.

### V7 — Reconciliation interplay

- A reversal of a funding with a CONFIRMED reconciliation match first requires that match to be
  reopened through the existing ADR-0028 reopen maker-checker. Alternatively the reversal records
  the match as superseded; see D9.
- A `REFERRED_FOR_CORRECTION` exception is resolved by linking it to the reversal or refund case
  that corrected it.
- Reconciliation itself still never posts (ADR-0028 R1 unchanged). The V3 settlement posting is a
  ledger operation triggered by a governed decision, not by the reconciliation definers.

### V8 — Rollback and limits

- Every change is additive: new catalogue rows, request tables, definers and one platform account
  type.
- Rollback is a forward migration that soft-deletes the catalogue rows (`deletedAt`). Posted
  transactions are never deleted.
- Amount bounds, currency rules and BIGINT/NUMERIC handling follow ADR-0022 R5.
- Same-currency only: no FX.

## Owner decisions required (accounting policy)

These are **owner decisions**. None may be assumed by the implementation.

| # | Decision | Options / engineering note |
|---|---|---|
| D1 | Reversal scope | (a) full reversal of one funding only (recommended); (b) partial reversals up to the original amount |
| D2 | Reversal when the funds are already spent (available balance < amount) | (a) refuse and route to collections / receivable handling outside the prepaid ledger (recommended for Beta); (b) allow a negative prepaid balance; (c) reverse only the available part |
| D3 | Reversal time window and triggers | Any time, or only before reconciliation confirms the receipt / within N days; whether a bank recall (statement evidence) is mandatory |
| D4 | Refund accounting model | (a) two-step `refund_payable` + settlement (V3, recommended); (b) one-step direct credit of `cash_clearing` |
| D5 | Refund destination policy | (a) only to an evidenced originating bank account (recommended); (b) verified alternative destination with approval and cooling-off; KYC / identity requirements per market |
| D6 | Refund triggers | Closure only (current policy) vs on-demand partial refunds while active; whether `CLOSED` requires settled payout or approved refund |
| D7 | Segregation of duties | Distinct permissions for reversal and refund; may a funding's approver approve its reversal? Dual-control monetary thresholds (amount above which a second checker is required) |
| D8 | Fees and charges | Whether bank or processing fees are deducted from refunds, and how they are posted (needs a fee revenue account; not in the current chart) |
| D9 | Reconciled fundings | Reverse only after the CONFIRMED match is reopened (recommended), or allow reversal with automatic match supersession |
| D10 | Customer communication | Statement presentation of reversals and refunds (ADR-0027 statements), notifications |
| D11 | External accounting sign-off | Review of V2 and V3 by the owner's accountant; record-retention period for correction evidence; jurisdiction-specific requirements |
| D12 | Reason-code catalogue | The closed set of reversal and refund reason codes, such as `POSTED_IN_ERROR`, `BANK_RECALL`, `DUPLICATE_RECEIPT`, `CLOSURE_REFUND`, `CUSTOMER_REQUEST` |

## Owner decisions recorded

Decided by the owner on 2026-12-14, on the basis of
`portal.telvyn-launch\checkpoints\ADR-0029-OWNER-APPROVAL-PACKAGE-2026-12-14.md` (Step 12). These
decisions fix accounting policy only. They authorize **no** implementation: each slice below still
needs its own owner authorization, and no reversal or refund posting exists.

| # | Decision | Owner choice | What it means |
|---|---|---|---|
| D5 | Refund destination policy | **(c)** — option (a) by default, option (b) only as a separately governed exception | A refund is paid to the evidenced originating bank account of the customer's own approved fundings. A different destination is allowed only through a separate, governed, step-up destination approval with a cooling-off period (V5). |
| D2 | Reversal when the funds are already spent | **(a)** — refuse | A funding reversal larger than the available prepaid balance is refused; recovery is handled outside the prepaid ledger (collections / receivables). No negative prepaid balance and no partial reversal of only the available part. Applies to Beta; to be re-evaluated once tenant receivables exist. |
| D1 | Reversal scope | **(a)** — full reversal of one funding only | One reversal per original funding, linked 1:1, for its full amount; no partial reversals. A funding entered with the wrong amount is corrected by "reverse and re-fund": a full reversal, then a new, correct funding through the existing maker-checker, reconciled on its own. |
| D7 | Segregation of duties | **The V1/V4 rules plus (s1)–(s3)** | Distinct, wildcard-excluded, explicitly assigned, MFA-protected permissions for reversal (`billing.funding.reverse`) and refund (`billing.refund.manual`). Maker-checker for **every** amount, no self-approval, no lower threshold. Both operations use digest-bound step-up (F8) and out-of-band confirmation (F9). A funding's requester and approver may **not** approve its reversal. A refund checker may not have changed that customer's payout destination. (s1) the importer of the bank DEBIT statement may not propose or decide the settlement; (s2) the refund approver may not be the settlement checker; (s3) the destination-approval maker or checker may not be the refund maker or checker. Governance locks serialize revocation with in-flight decisions. Any additional-approver threshold value is not set (ADR-0022 BA-15). |
| D4 | Refund accounting model | **(a)** — two-step `refund_payable` + settlement | Approval posts Dr `customer_funds` / Cr `refund_payable:<CUR>` (the pending refund obligation). Settlement posts Dr `refund_payable:<CUR>` / Cr `cash_clearing` only after the outgoing payment is evidenced, through a governed maker-checker **settlement decision** that cites one imported bank DEBIT row (same currency, exact amount) and is posted by a `telvyn_ledger_fn` definer — never by a reconciliation definer (ADR-0028 R1). |

Consequences and dependencies of these choices (no new decisions):

- **D5 needs data that does not exist yet.** `BankTransaction` records only the platform's own
  receiving account, not the payer's account, so the default path (a) has nothing to verify against.
  Until an ADR-0028 amendment adds counterparty-account capture (fingerprint plus last-4 hint only),
  every refund would have to use the exception path (b). That amendment is a precondition of the
  refund slice and needs its own authorization.
- **D4 differs from the V3 wording.** V3 says settlement follows a reconciliation "match", but
  ADR-0028 R5 excludes DEBIT rows from matching and R1 forbids reconciliation from posting. The
  owner-approved settlement is the ledger-owned settlement decision described above; V3 is to be
  restated accordingly in the ADR-0029 amendment. A DEBIT-row reference type in reconciliation is part
  of the same ADR-0028 amendment.
- **D4 needs a new platform account.** `refund_payable:<CUR>` is not in the chart of accounts yet
  (reserved-prefix CHECK, per-currency unique index, drift pin and BA-11 posting-matrix entries to be
  added by the refund foundation slice).
- **D2** keeps ADR-0022 owner decision 4 literally intact (no negative available balance) and needs no
  new account.
- **D1** needs a unique index on the reversal link so one funding can be reversed only once. The
  schema column is `LedgerTransaction.reversalOfId` (V2 calls it `reversesTransactionId`; the
  amendment aligns the name).
- **D7** adds no journal; it fixes who may cause each posting. The (s1)–(s3) rules and the settlement
  decision need the new permissions and the FA006 allow-list extension for `telvyn_ledger_fn`.
- Still open: D3, D6, D8, D9, D10, D12, and **D11** (external accounting sign-off — the gate for moving
  this ADR to Accepted). The reversal slice (FUND-REV-001) also needs D3, D9 and D12; the refund slice
  (FUND-REFUND-001) also needs D6, D8 and D12.

## Consequences

- **If accepted:**
  - the accounting treatment and posting-matrix entries (ADR-0022 BA-11) for both operations are
    fixed;
  - implementation can start as its own slices: reversal first, then refund, each with request
    workflow, definers, API, UI, E2E, drift and privilege checks;
  - closure of funded accounts becomes possible without forfeiture.
- **Until accepted:**
  - a funding posted in error stays on the ledger, flagged by reconciliation as
    `REFERRED_FOR_CORRECTION`;
  - funded accounts cannot be closed (BL008);
  - no code path moves money out of `customer_funds`.
- **Risks introduced by the design:**
  - refunds are a payout-fraud surface (mitigated by V4 and V5);
  - two-step refunds add a settlement backlog that operations must monitor;
  - reversal of spent funds needs a receivables answer (D2) before it can be complete.
