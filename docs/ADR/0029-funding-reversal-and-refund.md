# ADR-0029 — Funding reversal and customer refund accounting (FUND-REV-001, FUND-REFUND-001)

- **Status:** **Proposed** (2026-12-07). Engineering design only. **Nothing in this ADR is implemented,
  and no reversal or refund posting may be built until the owner accepts it** (Phase 13-3F launch
  rule). Every "V" item below is an engineering proposal. Owner decisions **D1, D2, D4, D5 and D7
  were decided on 2026-12-14**. On **2026-12-19** the owner gave policy answers for **D3, D6 (Form 2,
  closure only for initial Commercial Beta), D8, D9, D10 and D12**; several sub-questions remain OPEN
  (§"Owner decisions recorded"). D11 (accountant sign-off) is **not obtained** and remains the gate for
  acceptance. The ADR stays **Proposed**.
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
- Still open as of 2026-12-14: D3, D6, D8, D9, D10, D12, and **D11** (external accounting sign-off — the
  gate for moving this ADR to Accepted). The reversal slice (FUND-REV-001) also needs D3, D9 and D12; the
  refund slice (FUND-REFUND-001) also needs D6, D8 and D12. The 2026-12-19 answers below close part of
  D3, D6, D8, D9, D10 and D12; the remaining sub-questions are listed as OPEN there.

### Recorded 2026-12-19 (Step 13): D3, D6, D8, D9, D10, D12

Source: the owner's instruction of 2026-12-19, transcribed in
`portal.telvyn-launch\checkpoints\STEP13-OWNER-DECISIONS-2026-12-19.md` (section PR #67), answering the
questions of `STEP13-CONSOLIDATED-OWNER-APPROVAL.md` §A and of §"Owner policy directions — Step 13
amendment (Proposed)" below. D1, D2, D4, D5 and D7 above are unchanged and are not re-decided here.

- **Scope.** These answers fix **policy direction** only. They are not accountant sign-off (D11), they
  accept no ADR, and they authorize **no** implementation, migration or posting. Each slice still needs
  its own owner authorization; every posting slice is still blocked on D11 and on this ADR being Accepted.
- **Method.** Each owner sentence is mapped to the Q-numbered sub-questions below. Only what the owner
  said is recorded. A sub-question the owner's words do not answer is marked **OPEN**; nothing is
  inferred.
- **Owner statement (applies to all of D6):** "The Beta restriction must not override customer refund
  rights or regulatory obligations."

#### D3 — Reversal time window and triggers

Owner: "no fixed time limit. Eligible states are ACTIVE, SUSPENDED and CLOSING; CLOSED is excluded.
Bank-recall evidence is required for BANK_RECALL. Every reversal requires the appropriate structured
evidence. Preserve original-funding eligibility, sufficient funds, maker-checker, immutable history and
applicable legal requirements."

| Q | Recorded answer | Status |
|---|---|---|
| Q3.1 window form | "no fixed time limit" = the decision-text alternative "Any time" (bounded only by account status). | Recorded |
| Q3.2 N and clock start | Not applicable: no window. | Not applicable |
| Q3.3 account statuses | ACTIVE, SUSPENDED and CLOSING; CLOSED excluded (consistent with ADR-0022 S7-R2). | Recorded |
| Q3.4 triggers and evidence | Triggers: the three reversal codes accepted under D12. Bank-recall evidence is required for `BANK_RECALL`; every reversal requires "the appropriate structured evidence" (per-code mapping: see Q12.2). | Recorded; per-code mapping OPEN (Q12.2) |
| Q3.5 out-of-window errors | Not answered. With no window the question is moot as to time, but errors that cannot be reversed for other reasons (funds already spent, D2=(a); account CLOSED) still have no correction path. | **OPEN** (also accountant question A7) |

Additional constraints the owner restated: original-funding eligibility (N3), sufficient funds (= D2=(a)),
maker-checker (D7), immutable history (ADR-0022 R1/R2), applicable legal requirements (not specified in
the repository). Material difference 4 of the Step 13 D3 section (window vs D9) no longer arises, because
no window applies.

#### D6 — Refund triggers: Form 2

Owner: "**Form 2, closure-only refunds during initial Commercial Beta**, using the exact Form 2 wording
from the package. Preserve the verified payout destination, sufficient eligible funds,
outstanding-obligation checks, independent authorization, pending refund liability, verified outgoing
payment evidence and final settlement controls. Missing Q6 answers are not to be inferred; identify any
unresolved questions. The Beta restriction must not override customer refund rights or regulatory
obligations."

Form 2 wording (package `STEP13-CONSOLIDATED-OWNER-APPROVAL.md` §A.2), as adopted:

> **Form 2: closure only for Beta** (the controller's conservative choice). This needs no limits, keeps
> ADR-0026 F6 unchanged, and drops `CUSTOMER_REQUEST` from D12. The proposed policy becomes the post-Beta
> target.

"The proposed policy" is the 2026-12-16 text quoted in the package §A.2 ("Refund eligible unused prepaid
funds following an authorized customer request or approved account closure, …"). It is a **post-Beta
target only**, not an accepted policy; adopting it later needs the Form 1 answers (Q6.2–Q6.6 including
Q6.5 limits). The end of "initial Commercial Beta" is not defined in the repository.

| Q | Recorded answer | Status |
|---|---|---|
| Q6.1 closure and/or on-demand | **Closure only** during initial Commercial Beta. ADR-0026 F6 unchanged. | Recorded |
| Q6.2 `CLOSED` needs settled payout or approved refund | Not answered. The owner requires "pending refund liability, verified outgoing payment evidence and final settlement controls" to be preserved. Those are the D4=(a) two-step controls (`refund_payable`, DEBIT-row settlement); they do not state whether `CLOSING → CLOSED` waits for settlement or only for approval. | **OPEN** |
| Q6.3 "eligible unused prepaid funds" | Not answered. "sufficient eligible funds" is required but "eligible" is not defined. | **OPEN** |
| Q6.4 originator | Not answered. "independent authorization" restates maker-checker (D7); who originates the request is not stated. | **OPEN** |
| Q6.5 limits | Not applicable: no on-demand refunds in Beta ("This needs no limits"). | Not applicable |
| Q6.6 refuse `CLOSING → ACTIVE` while a refund is unsettled | Not answered. | **OPEN** |

Further items from the owner's D6 words that need a definition:

- **"outstanding-obligation checks"** — a new concept. No tenant receivable exists and D2=(a) puts recovery
  outside the prepaid ledger. What counts as an outstanding obligation is **OPEN**.
- **"verified payout destination"** — already decided by D5=(c).
- **Customer refund rights and regulatory obligations.** The owner states that the Beta restriction does
  not override them. No market or jurisdiction is specified in the repository, and Form 2 provides no
  non-closure refund path or reason code. How a refund that is legally required while an account is not
  closing would be handled is **OPEN** (it would need a new owner decision; see also accountant question
  A10).

#### D8 — Fees and charges

Owner: "no platform refund fee during Beta; full eligible refund payment; no unauthorized deduction of
bank charges. Platform bank-charge accounting stays subject to accountant approval."

| Q | Recorded answer | Status |
|---|---|---|
| Q8.1 no platform refund fee in Beta; re-decide before Beta ends? | No platform refund fee during Beta: recorded. Whether a new decision is required before Beta ends: not answered. | First part recorded; second part **OPEN** |
| Q8.2 interim rule: full payment, no netting | "full eligible refund payment; no unauthorized deduction of bank charges". No deduction is authorized by any policy, so the refund is paid in full. The owner's word is "unauthorized"; any future authorized deduction would need its own decision. | Recorded (owner's words) |
| Q8.3 platform's own bank charges in this ledger | "subject to accountant approval" — deferred to accountant question A8 / D11. | **OPEN** (accountant) |

#### D9 — Reconciled fundings

Owner: "reopen the original reconciliation match before reversal; preserve the original reconciliation
evidence; record append-only correction linkage; never delete or overwrite historical evidence. Reopening
must not bypass financial authorization or enable duplicate reversals."

| Q | Recorded answer | Status |
|---|---|---|
| Q9.1 reopen first? | Yes: "Reverse only after the CONFIRMED match is reopened" (through the ADR-0028 R7 reopen maker-checker). Automatic supersession is not chosen. | Recorded |
| Q9.2 append-only link, never an update | The link is append-only, and historical evidence is never deleted or overwritten: recorded. Which domain owns the link record (reconciliation, as proposed in ADR-0028 E7, or another) is not stated. | Append-only recorded; owning domain **OPEN** |
| Q9.3 R7 resolution code for the reversed funding's CREDIT row | Not answered. | **OPEN** |

The owner's constraints "must not bypass financial authorization" and "must not enable duplicate
reversals" are recorded; they are consistent with the R7 reopen maker-checker and the D1 unique reversal
link (ADR-0028 N2).

#### D10 — Customer communication

Owner: "accept the proposed lifecycle stages and dedicated statement categories. The proposed recipient is
a verified, authorized customer billing contact; confirm the exact mapping against the actual tenant and
billing-account model. Where delivery is unavailable, record undelivered status accurately. Operations may
continue only where permitted by the accepted policy and applicable requirements."

| Q | Recorded answer | Status |
|---|---|---|
| Q10.1 material stages | The candidate stages are accepted: reversal posted; refund approved; refund settled; refund failed, returned or cancelled. | Recorded |
| Q10.2 own statement categories | Dedicated categories, linked to the original, are accepted. This needs an **additive amendment of ADR-0027 D6** (today `FUNDING` / `OTHER` only); the category names are not decided and the amendment is not written here. | Recorded as direction; ADR-0027 amendment **required** |
| Q10.3 recipient | Direction: "a verified, authorized customer billing contact". **Mapping checked against `apps/api/prisma/schema.prisma` on `main` `789c4a0`:** `Tenant` and `BillingAccount` have no contact field, and no billing-contact designation exists anywhere in the schema. Only `User.email` / `User.emailVerifiedAt` and `Membership` (user ↔ tenant, with roles) exist. "Verified" can map to `emailVerifiedAt`; "authorized billing contact" has **no** data concept. | Direction recorded; **gap**: a new data concept (designation, its governance and audit) is required and is **OPEN** |
| Q10.4 proceed without a transport? | Owner's words: "Where delivery is unavailable, record undelivered status accurately. Operations may continue only where permitted by the accepted policy and applicable requirements." Recording undelivered status accurately is recorded (a notification stays PENDING and is never set to SENT without transport acceptance). Which accepted policy or requirement permits go-live without a transport is not identified. | First sentence recorded; go-live condition **OPEN** |

#### D12 — Reason-code catalogue

Owner: "accept the three proposed reversal codes and CLOSURE_REFUND. Structured evidence references are
required, and only bounded optional notes are permitted. No additional codes."

| Q | Recorded answer | Status |
|---|---|---|
| Q12.1 closed set | Reversal: `POSTED_IN_ERROR`, `BANK_RECALL`, `DUPLICATE_RECEIPT`. Refund: `CLOSURE_REFUND`. No additional codes. `CUSTOMER_REQUEST` is **excluded** (D6 Form 2 and "No additional codes"). | Recorded |
| Q12.2 mandatory structured evidence reference | Yes, required for every code. For `BANK_RECALL` the owner requires bank-recall evidence (D3), which is the bank DEBIT row of the candidate mapping. The per-code mapping for `POSTED_IN_ERROR`, `DUPLICATE_RECEIPT` and `CLOSURE_REFUND` was not stated and is not inferred. | Mandatory recorded; mapping for three codes **OPEN** |
| Q12.3 bounded free-text note | Yes: bounded and optional only; it never replaces the code or the evidence. | Recorded |

#### Consequences of the 2026-12-19 answers (no new decisions)

- **Slices.** FUND-REV-001 (reversal) still needs Q3.5, Q9.2 (owning domain), Q9.3, Q12.2 (mapping) and
  D11. FUND-REFUND-001 (refund) still needs Q6.2, Q6.3, Q6.4, Q6.6, the outstanding-obligation definition,
  Q8.3 (accountant), the billing-contact concept (Q10.3) or a Q10.4 go-live rule, the ADR-0027 D6
  amendment, and D11.
- **ADR-0026 F6** (closure only) is unchanged and consistent with Form 2.
- **ADR-0027 D6** (Accepted) is **not** edited here. Q10.2 requires a separate additive amendment.
- **ADR-0028 E4** was accepted by the owner on 2026-12-19 (recorded in ADR-0028 §"Amendment — refund,
  reversal and settlement evidence"). E1–E3 and E5–E8 remain Proposed.
- **D11** remains **not obtained**. The accountant review package lists these policies for review
  (`docs/finance/ACCOUNTANT-REVIEW-PACKAGE.md` §12A); its sign-off block is blank.

## Owner policy directions — Step 13 amendment (Proposed)

**Status: PROPOSED TEXT FOR OWNER DECISION (2026-12-15, Step 13).** This section records the owner's
*proposed* policy directions for D3, D6, D8, D9, D10 and D12. It maps each direction to the decision text
above. **None of these decisions is accepted by this section.** Each becomes a decision only when the owner
answers its acceptance questions and that answer is recorded in §"Owner decisions recorded".
The owner's answers of 2026-12-19 are recorded there (§"Recorded 2026-12-19 (Step 13)"); this section is
kept unchanged as the question text they answer.

- **D11 (external accounting sign-off) stays OPEN and mandatory.** The review material is
  `docs/finance/ACCOUNTANT-REVIEW-PACKAGE.md`, and its sign-off block is blank. This ADR stays **Proposed**.
- **Nothing is authorized.** This section authorizes no implementation, migration or posting.
- **Option identifiers.** In the decision table, only D1, D2, D4 and D5 have lettered options. D9 names two
  alternatives in prose, without letters. D3, D6, D8, D10 and D12 enumerate no options. This section
  therefore **quotes** the decision text instead of citing option letters. Question labels such as Q3.1
  number the questions only; they are not option identifiers.
- **Supporting material.** Prerequisites that need no accounting policy are listed in ADR-0028 §"Amendment —
  refund, reversal and settlement evidence (Proposed)".

### D9 — Reconciled fundings

- **Direction.**
  - Preserve the original reconciliation evidence.
  - Compensating transactions link to the original funding.
  - Never delete, overwrite or silently invalidate historical reconciliation.
- **Decision text.** "Reverse only after the CONFIRMED match is reopened (recommended), or allow reversal with
  automatic match supersession". V7 adds that a `REFERRED_FOR_CORRECTION` exception "is resolved by linking it
  to the reversal or refund case".
- **Already consistent with the direction:**
  - ADR-0028 R4: imports and bank transactions are immutable.
  - ADR-0028 R7: a reopened match keeps its confirmation fields, and reopening never deletes.
  - ADR-0028 R1: reconciliation never posts.
  - D1: the 1:1 link `LedgerTransaction.reversalOfId`.
- **Material differences:**
  1. The direction states a principle. It does not choose between the two alternatives.
  2. Under "silently invalidate", an *automatic* supersession done as a side effect of the reversal does not
     qualify. To qualify, it would have to be an explicit, audited, append-only reconciliation record.
  3. That record could not be written by the reversal definer: `telvyn_ledger_fn` holds no privilege on the
     reconciliation tables, and FA006 reserves `bank_recon.*` audit rows to `telvyn_recon_fn` (ADR-0028
     A12).
  4. No column or table links a reconciliation exception or match to a correction case. Such a link is new
     (ADR-0028 amendment).
- **Acceptance questions:**
  - **Q9.1.** Is D9 decided as "Reverse only after the CONFIRMED match is reopened"? If the owner instead
    wants "automatic match supersession", the owner must also accept that the supersession is a separate
    append-only, audited record written by the reconciliation owner, not by the ledger owner.
  - **Q9.2.** Is the link from the original reconciliation evidence to the correcting reversal or refund
    an append-only record in the reconciliation domain, never an update of an existing row?
  - **Q9.3.** After a reversal, the bank CREDIT row of the reversed funding must remain explained. Is that
    done through the existing exception resolution (the code set in ADR-0028 R7), or does it need a new
    resolution code? This needs new ADR-0028 text either way.

### D12 — Reason-code catalogue

- **Direction.** Structured reason codes, with supporting evidence required.
- **Decision text.** "The closed set of reversal and refund reason codes, such as `POSTED_IN_ERROR`,
  `BANK_RECALL`, `DUPLICATE_RECEIPT`, `CLOSURE_REFUND`, `CUSTOMER_REQUEST`".
- **Material differences:**
  1. The closed set matches the decision text, but its **membership is not decided**: the five codes are
     examples ("such as").
  2. "Supporting evidence" is **new ADR text**. D12 does not mention evidence, and D3 mentions it only for
     bank recall.
  3. The repository has structured records that can serve as evidence references:
     - `PrepaidFundingRequest.id`
     - `LedgerTransaction.id`
     - `BankTransaction.id`
     - `ReconciliationException.id`
  4. There is no document or file store for financial evidence. Uploaded documents would be a new capability
     and are not assumed.
- **Acceptance questions:**
  - **Q12.1.** Which codes are in the closed set? The candidate set is not accepted:
    - reversal: `POSTED_IN_ERROR`, `BANK_RECALL`, `DUPLICATE_RECEIPT`;
    - refund: `CLOSURE_REFUND`, plus `CUSTOMER_REQUEST` only if D6 allows refunds by request.
  - **Q12.2.** Is "supporting evidence" a **mandatory structured reference** to an existing record for each
    code? A candidate mapping, not accepted:
    - `BANK_RECALL` → a bank DEBIT row;
    - `DUPLICATE_RECEIPT` → the surviving funding;
    - `POSTED_IN_ERROR` → a reconciliation exception resolved `REFERRED_FOR_CORRECTION`, or an unmatched
      funding;
    - `CLOSURE_REFUND` → the billing account's CLOSING transition.
  - **Q12.3.** May a bounded free-text note accompany the code? It would never replace the code or the
    evidence. Like every code, it would confer no authority (ADR-0022 S6) and would be bound into the F8
    digest.

### D3 — Reversal time window and triggers

- **Direction.** Controlled reversals for verified funding errors.
- **Decision text.** "Any time, or only before reconciliation confirms the receipt / within N days; whether a
  bank recall (statement evidence) is mandatory".
- **Material differences:**
  1. No window is chosen. This section **does not propose a number of days**.
  2. "Verified" has no definition except through the D12 evidence (Q12.2).
  3. **Out-of-window gap.** D2=(a) refuses reversals of spent funds, and no adjustment operation exists. An
     error found outside the window therefore has **no correction path**. ADR-0026 F12 says a posted funding
     is corrected "only by a future reversing operation".
  4. **Conflict with D9.** A window that closes when reconciliation confirms the receipt would block exactly
     the reconciled fundings that the D9 reopen-first alternative is designed to correct.
  5. Bank-recall evidence is a bank DEBIT row. ADR-0028 R5 excludes DEBIT rows from matching, so citing one
     needs the DEBIT-row reference in the ADR-0028 amendment.
- **Open acceptance questions:**
  - **Q3.1.** Which window form applies: "Any time" (bounded only by account status), "only before
    reconciliation confirms the receipt", or "within N days"?
  - **Q3.2.** If the answer is "within N days": what is N (an owner value), and when does the clock start
    (the funding's `effectiveAt`, its approval time, or the bank value date)?
  - **Q3.3.** In which billing-account statuses is a reversal permitted (ACTIVE, SUSPENDED, CLOSING)? CLOSED
    is never permitted (ADR-0022 S7-R2).
  - **Q3.4.** Which triggers (D12 codes) count as a "verified funding error"? Is bank-recall statement
    evidence mandatory for `BANK_RECALL` only, or for every code?
  - **Q3.5.** How is an error found outside the window treated? Today it stays `REFERRED_FOR_CORRECTION`.
    This needs ADR text, and it is also accountant question A7 under D11.

### D6 — Refund triggers

- **Direction.** Refund eligible unused prepaid funds after an authorized request or an approved account
  closure.
- **Decision text.** "Closure only (current policy) vs on-demand partial refunds while active; whether
  `CLOSED` requires settled payout or approved refund".
- **Material differences:**
  1. The direction selects **both** alternatives of the first question, so its wording changes from "vs" to
     "and". This is also a change of ADR-0026 F6, which today provides refunds at closure only.
  2. The second question, the condition for `CLOSED`, is **not answered**.
  3. "Eligible unused prepaid funds" is not defined. Today "unused" can only mean the funded balance:
     available-to-spend is `not_supported` (ADR-0027 D2).
  4. "Authorized request" does not say who originates it. V1 implies platform operators only.
  5. BL008 does not see a platform `refund_payable` balance. Under D4=(a), the closure guard therefore needs a
     new condition.
  6. The refund operation must be allowed in `CLOSING`. Funding is allowed only in ACTIVE and SUSPENDED.
- **Acceptance questions:**
  - **Q6.1.** Is the first question decided as "closure and on-demand partial refunds while active" (by
    authorized request)?
  - **Q6.2.** Does `CLOSED` require the **settled payout** or only the **approved refund**? CLOSED is
    terminal and allows no postings, so a payout that fails after `CLOSED` would have nowhere to post.
  - **Q6.3.** What counts as "eligible unused prepaid funds"? For example: are funds from fundings that are
    not yet CONFIRMED-reconciled excluded? Are funds under an open reversal case or reconciliation exception
    excluded?
  - **Q6.4.** Who may originate a refund request: platform operators only (V1), an operator recording a
    customer's request, or tenant self-service? Tenant self-service would need new ADR text.
  - **Q6.5.** Do on-demand refunds have a minimum, maximum or frequency limit? Each is an owner value. None
    is proposed here.
  - **Q6.6.** Is `CLOSING → ACTIVE` refused while a refund is approved but not yet settled?

### D8 — Fees and charges

- **Direction.** No platform refund fee during Beta. Any third-party charges need an explicit policy.
- **Decision text.** "Whether bank or processing fees are deducted from refunds, and how they are posted
  (needs a fee revenue account; not in the current chart)".
- **Material differences:**
  1. For the platform fee, the direction matches the decision text: nothing is deducted, so no fee revenue
     account is needed.
  2. Third-party charges stay **undecided**.
  3. D4=(a) settles only against one DEBIT row of the **exact amount**. A bank charge netted from the
     transfer would therefore block settlement.
  4. The end of "Beta" is not defined in the repository.
- **Acceptance questions:**
  - **Q8.1.** Is the decision "no platform refund fee during Beta" accepted? Does it require a new decision
    before Beta ends?
  - **Q8.2.** Until a third-party charge policy exists, is the interim rule accepted: the refund is paid in
    full, and a third-party charge is never netted from the transfer?
  - **Q8.3.** Are the platform's own bank charges recorded in this ledger at all? That needs a new expense
    account and D11 review.

### D10 — Customer communication

- **Direction.**
  - Notify customers at the material stages of a refund or reversal.
  - Never record a notification as delivered when no transport is available.
- **Decision text.** "Statement presentation of reversals and refunds (ADR-0027 statements), notifications".
- **Material differences:**
  1. The direction covers notifications only. Statement presentation is **unanswered**: today ADR-0027 D6
     shows every operation other than `prepaid.funding.manual` as `OTHER`.
  2. The material stages are not listed.
  3. **Delivery evidence.**
     - The general `EmailOutbox` has the statuses PENDING, SENT and FAILED.
     - The repository has no delivery worker for it: the schema notes that SMTP and worker wiring are deploy
       configuration.
     - A notification is therefore queued as PENDING in the posting transaction and stays PENDING until a
       transport accepts it. It is never set to SENT without that acceptance, and it never blocks a posting.
     - `AuthnMessageOutbox` is the authentication domain (ADR-0026 F9) and is not used for this.
  4. Content shows only the last-4 destination hint (V5).
- **Acceptance questions:**
  - **Q10.1.** Which stages are material? The candidate list is not accepted: reversal posted; refund
    approved; refund settled; refund failed, returned or cancelled.
  - **Q10.2.** Do reversals and refunds get their own statement categories, linked to the original (an
    additive ADR-0027 D6 amendment), or do they stay `OTHER`?
  - **Q10.3.** Who receives the notifications? No billing-contact designation for this purpose was found in
    the repository.
  - **Q10.4.** May a reversal or refund proceed while no transport is configured? The notification would
    stay PENDING and be shown as undelivered. Or must the go-live of these operations wait for a transport?

### D11 — External accounting sign-off (unchanged)

- **Not obtained.** No evidence of an accountant review exists.
- The review package is `docs/finance/ACCOUNTANT-REVIEW-PACKAGE.md`: chart of accounts, posting matrix,
  balanced synthetic journals, exceptional cases, accountant questions A1–A11, and a blank sign-off block.
- **This ADR must not be marked Accepted, and no reversal, refund or settlement posting may be built, until
  D11 is recorded.**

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
