import { Injectable, NotFoundException } from "@nestjs/common";
import type { Currency, Prisma } from "@prisma/client";
import { FinancialReadService, type ReadCaller } from "./financial-read.service";
import { pageOf, type Page } from "./financial-read.contract";
import { microsFromDb, moneyAmount, type MoneyAmount } from "./financial-balance.contract";
import {
  RECON_CANDIDATE_LIMIT,
  type CandidateClass,
  type ListBankTransactionsInput,
  type ListExceptionsInput,
  type ListImportsInput,
  type ListMatchesInput,
  type ListReconFundingsInput,
  type ReconHistoryInput,
  type SearchReceivingAccountsInput,
} from "./bank-reconciliation.contract";

/**
 * Bank reconciliation reads (Phase 13-3E, ADR-0028 R9 / R13). General API process,
 * telvyn_app: every read calls a SECURITY DEFINER read function
 * (billing.bank_recon_*_read) inside a READ ONLY transaction with a 5 s statement
 * timeout. The function re-verifies the actor — active MFA member of the PLATFORM
 * tenant holding the governed `billing.recon.read` key — and returns fixed fields:
 * account hints only (never an identifier or fingerprint), no step-up grant ids; history
 * details pass an allow-list (HISTORY_DETAIL_KEYS).
 * Every read is recorded in the operational audit log. Unknown ids are 404.
 *
 * Amounts are exact integer micros (strings) with a display string; sums are per
 * currency only (never aggregated across currencies). Bank-reported statement balances
 * are labelled as such and are never compared with `cash_clearing` (R13).
 */

const iso = (d: Date) => new Date(d).toISOString();
const isoOrNull = (d: Date | null) => (d ? iso(d) : null);

/** Audit-detail keys the history read may return (R11). Everything else the definers record
 *  (the account fingerprint, step-up grant ids, operation digests, raw identifiers) stays in
 *  the audit store and is never served; only scalar values pass. */
const HISTORY_DETAIL_KEYS: ReadonlySet<string> = new Set([
  "entityId", "toStatus", "matchId", "exceptionId", "importId", "bankTransactionId", "fundingRequestId",
  "fundingTenantId", "receivingAccountId", "currency", "amountMicros", "direction", "candidateClass", "detailsHash",
  "proposedByUserId", "kind", "resolutionCode", "conflictWith", "decision", "reasonCode", "accountHint",
  "valueDateWindowDays", "rowCount", "newCount", "duplicateCount", "debitCount", "conflictCount", "coverageFrom",
  "coverageTo", "preview", "rowNumber", "actorVerified",
]);

function historyDetails(details: Prisma.JsonValue): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  if (details === null || typeof details !== "object" || Array.isArray(details)) return out;
  for (const [k, v] of Object.entries(details)) {
    if (HISTORY_DETAIL_KEYS.has(k) && v !== undefined && (v === null || typeof v !== "object")) out[k] = v;
  }
  return out;
}
const dateOrNull = (d: Date | null) => (d ? iso(d).slice(0, 10) : null);
const num = (v: bigint | number | null) => (v === null ? 0 : Number(v));
const money = (v: bigint | string, currency: Currency): MoneyAmount => moneyAmount(microsFromDb(v.toString()), currency);
const moneyOrNull = (v: bigint | string | null, currency: Currency): MoneyAmount | null => (v === null ? null : money(v, currency));

// ---- views (fixed field lists) -----------------------------------------------------------
export interface ReceivingAccountView {
  id: string;
  status: string;
  currency: Currency;
  label: string;
  /** Last four characters of the identifier; the identifier itself is never stored. */
  accountHint: string;
  ledgerAccountId: string;
  ledgerAccountCode: string;
  valueDateWindowDays: number;
  detailsHash: string;
  proposedByUserId: string;
  decidedByUserId: string | null;
  decisionReasonCode: string | null;
  decidedAt: string | null;
  createdAt: string;
  importCount: number;
  coverageFrom: string | null;
  coverageTo: string | null;
  latestImportAt: string | null;
  /** As declared by the bank on the latest statement that carried one — never compared with the ledger. */
  latestBankReportedClosingBalance: MoneyAmount | null;
}
/** Compact receiving-account row for selectors (13-3F search): no aggregates, no identifier. */
export interface ReceivingAccountSearchItem {
  id: string;
  status: string;
  currency: Currency;
  label: string;
  /** Last four characters of the identifier; the identifier itself is never stored. */
  accountHint: string;
  ledgerAccountCode: string;
  valueDateWindowDays: number;
  createdAt: string;
}
export interface StatementImportView {
  id: string;
  receivingAccountId: string;
  accountHint: string;
  currency: Currency;
  fileName: string;
  contentSha256: string;
  rowCount: number;
  newCount: number;
  duplicateCount: number;
  conflictCount: number;
  debitCount: number;
  coverageFrom: string | null;
  coverageTo: string | null;
  bankReportedOpeningBalance: MoneyAmount | null;
  bankReportedClosingBalance: MoneyAmount | null;
  importedByUserId: string;
  createdAt: string;
}
export interface BankTransactionView {
  id: string;
  importId: string;
  receivingAccountId: string;
  accountHint: string;
  currency: Currency;
  rowNumber: number;
  direction: "CREDIT" | "DEBIT";
  amount: MoneyAmount;
  bankTransactionRef: string | null;
  bankReference: string;
  bankReferenceNormalized: string;
  bookingDate: string;
  valueDate: string;
  description: string | null;
  identityKey: string;
  state: string;
  liveMatchId: string | null;
  liveMatchStatus: string | null;
  unresolvedExceptionCount: number;
  createdAt: string;
}
export interface ReconFundingView {
  id: string;
  tenantId: string;
  billingAccountId: string;
  accountNumber: string;
  currency: Currency;
  amount: MoneyAmount;
  bankReference: string;
  valueDate: string;
  decidedAt: string | null;
  ledgerTransactionId: string | null;
  postingVerified: boolean;
  reconciliationState: string;
  liveMatchId: string | null;
  liveMatchStatus: string | null;
  unresolvedExceptionCount: number;
}
export interface MatchCandidateView {
  fundingRequestId: string;
  tenantId: string;
  billingAccountId: string;
  currency: Currency;
  amount: MoneyAmount;
  bankReference: string;
  valueDate: string;
  valueDateDifferenceDays: number;
  ledgerTransactionId: string | null;
  postingVerified: boolean;
  candidateClass: CandidateClass;
  matchable: boolean;
  requiresReview: boolean;
}
export interface MatchView {
  id: string;
  status: string;
  bankTransactionId: string;
  fundingRequestId: string;
  ledgerTransactionId: string;
  tenantId: string;
  receivingAccountId: string;
  accountHint: string;
  currency: Currency;
  amount: MoneyAmount;
  candidateClass: CandidateClass;
  requiresReview: boolean;
  detailsHash: string;
  bankReference: string;
  fundingBankReference: string;
  bankValueDate: string;
  fundingValueDate: string;
  proposedByUserId: string;
  proposeReasonCode: string;
  createdAt: string;
  decidedByUserId: string | null;
  decisionReasonCode: string | null;
  decidedAt: string | null;
  reopenProposedByUserId: string | null;
  reopenReasonCode: string | null;
  reopenProposedAt: string | null;
  reopenDecidedByUserId: string | null;
  reopenDecisionReasonCode: string | null;
  reopenDecidedAt: string | null;
  reopenDetailsHash: string | null;
}
export interface ReconExceptionView {
  id: string;
  kind: string;
  status: string;
  currency: Currency;
  bankTransactionId: string | null;
  receivingAccountId: string | null;
  accountHint: string | null;
  bankAmount: MoneyAmount | null;
  bankDirection: string | null;
  bankReference: string | null;
  bankValueDate: string | null;
  fundingRequestId: string | null;
  fundingAmount: MoneyAmount | null;
  fundingBankReference: string | null;
  fundingValueDate: string | null;
  openReasonCode: string;
  openedByUserId: string;
  createdAt: string;
  ageDays: number;
  resolutionCode: string | null;
  detailsHash: string | null;
  resolutionProposedByUserId: string | null;
  resolutionProposedAt: string | null;
  resolvedByUserId: string | null;
  resolvedAt: string | null;
}
export interface ReconCountAmount {
  count: number;
  amount: MoneyAmount;
}
export interface ReconCurrencySummaryView {
  currency: Currency;
  receivingAccountCount: number;
  importedReceipts: ReconCountAmount;
  reconciledReceipts: ReconCountAmount;
  matchProposedReceipts: ReconCountAmount;
  explainedReceipts: ReconCountAmount;
  referredReceipts: ReconCountAmount;
  exceptionReceipts: ReconCountAmount;
  unmatchedReceipts: ReconCountAmount & { aged0To7Days: number; aged8To30Days: number; agedOver30Days: number; oldestDays: number | null };
  excludedDebits: ReconCountAmount;
  postedFunding: ReconCountAmount;
  reconciledFunding: ReconCountAmount;
  unreconciledFunding: ReconCountAmount & { oldestDays: number | null };
  unresolvedExceptions: { count: number; oldestDays: number | null };
  /** The ledger balance of cash_clearing:<cur> (debit-normal). Not expected to equal any bank balance. */
  cashClearingLedgerBalance: MoneyAmount;
  coverageFrom: string | null;
  coverageTo: string | null;
}
export interface ReconSummaryView {
  asOf: string;
  currencies: ReconCurrencySummaryView[];
}
export interface ReconHistoryEventView {
  id: string;
  operation: string;
  decision: string;
  actorUserId: string;
  permission: string | null;
  reasonCode: string;
  before: unknown;
  after: unknown;
  details: unknown;
  ledgerTransactionId: string | null;
  correlationId: string | null;
  createdAt: string;
}

// ---- rows ------------------------------------------------------------------------------
type AccountRow = {
  id: string; status: string; currency: Currency; label: string; account_hint: string; ledger_account_id: string;
  ledger_account_code: string; value_date_window_days: number; details_hash: string; proposed_by_user_id: string;
  decided_by_user_id: string | null; decision_reason_code: string | null; decided_at: Date | null; created_at: Date;
  import_count: bigint; coverage_from: Date | null; coverage_to: Date | null; latest_import_at: Date | null;
  latest_bank_closing_micros: bigint | null;
};
type AccountSearchRow = {
  id: string; status: string; currency: Currency; label: string; account_hint: string; ledger_account_code: string;
  value_date_window_days: number; created_at: Date;
};
type ImportRow = {
  id: string; receiving_account_id: string; account_hint: string; currency: Currency; file_name: string; content_sha256: string;
  row_count: number; new_count: number; duplicate_count: number; conflict_count: number; debit_count: number;
  coverage_from: Date | null; coverage_to: Date | null; bank_opening_balance_micros: bigint | null;
  bank_closing_balance_micros: bigint | null; imported_by_user_id: string; created_at: Date;
};
type TxnRow = {
  id: string; import_id: string; receiving_account_id: string; account_hint: string; currency: Currency; row_number: number;
  direction: "CREDIT" | "DEBIT"; amount_micros: bigint; bank_transaction_ref: string | null; bank_reference: string;
  bank_reference_normalized: string; booking_date: Date; value_date: Date; description: string | null; identity_key: string;
  state: string; live_match_id: string | null; live_match_status: string | null; unresolved_exception_count: bigint; created_at: Date;
};
type FundingRow = {
  id: string; tenant_id: string; billing_account_id: string; account_number: string; currency: Currency; amount_minor: bigint;
  amount_micros: bigint; bank_reference: string; value_date: Date; decided_at: Date | null; ledger_transaction_id: string | null;
  posting_verified: boolean; reconciliation_state: string; live_match_id: string | null; live_match_status: string | null;
  unresolved_exception_count: bigint;
};
type CandidateRow = {
  funding_request_id: string; tenant_id: string; billing_account_id: string; currency: Currency; amount_micros: bigint;
  bank_reference: string; value_date: Date; value_date_difference_days: number; ledger_transaction_id: string | null;
  posting_verified: boolean; candidate_class: CandidateClass; matchable: boolean; requires_review: boolean;
};
type MatchRow = {
  id: string; status: string; bank_transaction_id: string; funding_request_id: string; ledger_transaction_id: string;
  tenant_id: string; receiving_account_id: string; account_hint: string; currency: Currency; amount_micros: bigint;
  candidate_class: CandidateClass; requires_review: boolean; details_hash: string; bank_reference: string;
  funding_bank_reference: string; bank_value_date: Date; funding_value_date: Date; proposed_by_user_id: string;
  propose_reason_code: string; created_at: Date; decided_by_user_id: string | null; decision_reason_code: string | null;
  decided_at: Date | null; reopen_proposed_by_user_id: string | null; reopen_reason_code: string | null;
  reopen_proposed_at: Date | null; reopen_decided_by_user_id: string | null; reopen_decision_reason_code: string | null;
  reopen_decided_at: Date | null; reopen_details_hash: string | null;
};
type ExceptionRow = {
  id: string; kind: string; status: string; currency: Currency; bank_transaction_id: string | null;
  receiving_account_id: string | null; account_hint: string | null; bank_amount_micros: bigint | null; bank_direction: string | null;
  bank_reference: string | null; bank_value_date: Date | null; funding_request_id: string | null; funding_amount_micros: bigint | null;
  funding_bank_reference: string | null; funding_value_date: Date | null; open_reason_code: string; opened_by_user_id: string;
  created_at: Date; age_days: number; resolution_code: string | null; details_hash: string | null;
  resolution_proposed_by_user_id: string | null; resolution_proposed_at: Date | null; resolved_by_user_id: string | null;
  resolved_at: Date | null;
};
/** Summary sums are numeric in the database: read as text so no precision is lost. */
const SUMMARY_SQL = `
  SELECT s.currency, s.receiving_account_count,
         s.imported_credit_count, s.imported_credit_micros::text AS imported_credit_micros,
         s.reconciled_count, s.reconciled_micros::text AS reconciled_micros,
         s.match_proposed_count, s.match_proposed_micros::text AS match_proposed_micros,
         s.explained_count, s.explained_micros::text AS explained_micros,
         s.referred_count, s.referred_micros::text AS referred_micros,
         s.exception_receipt_count, s.exception_receipt_micros::text AS exception_receipt_micros,
         s.unmatched_receipt_count, s.unmatched_receipt_micros::text AS unmatched_receipt_micros,
         s.unmatched_receipt_aged_0_7, s.unmatched_receipt_aged_8_30, s.unmatched_receipt_aged_over_30,
         s.oldest_unmatched_receipt_days,
         s.excluded_debit_count, s.excluded_debit_micros::text AS excluded_debit_micros,
         s.posted_funding_count, s.posted_funding_micros::text AS posted_funding_micros,
         s.reconciled_funding_count, s.reconciled_funding_micros::text AS reconciled_funding_micros,
         s.unreconciled_funding_count, s.unreconciled_funding_micros::text AS unreconciled_funding_micros,
         s.oldest_unreconciled_funding_days,
         s.unresolved_exception_count, s.oldest_unresolved_exception_days,
         s.cash_clearing_balance_micros::text AS cash_clearing_balance_micros,
         s.coverage_from, s.coverage_to
    FROM billing.bank_recon_summary_read($1::uuid, $2::uuid) s
   ORDER BY s.currency`;
type SummaryRow = Record<string, string | bigint | number | Date | null> & { currency: Currency };

// ---- mappers ---------------------------------------------------------------------------
const accountView = (r: AccountRow): ReceivingAccountView => ({
  id: r.id,
  status: r.status,
  currency: r.currency,
  label: r.label,
  accountHint: r.account_hint,
  ledgerAccountId: r.ledger_account_id,
  ledgerAccountCode: r.ledger_account_code,
  valueDateWindowDays: r.value_date_window_days,
  detailsHash: r.details_hash,
  proposedByUserId: r.proposed_by_user_id,
  decidedByUserId: r.decided_by_user_id,
  decisionReasonCode: r.decision_reason_code,
  decidedAt: isoOrNull(r.decided_at),
  createdAt: iso(r.created_at),
  importCount: num(r.import_count),
  coverageFrom: dateOrNull(r.coverage_from),
  coverageTo: dateOrNull(r.coverage_to),
  latestImportAt: isoOrNull(r.latest_import_at),
  latestBankReportedClosingBalance: moneyOrNull(r.latest_bank_closing_micros, r.currency),
});
const accountSearchView = (r: AccountSearchRow): ReceivingAccountSearchItem => ({
  id: r.id,
  status: r.status,
  currency: r.currency,
  label: r.label,
  accountHint: r.account_hint,
  ledgerAccountCode: r.ledger_account_code,
  valueDateWindowDays: r.value_date_window_days,
  createdAt: iso(r.created_at),
});
const importView = (r: ImportRow): StatementImportView => ({
  id: r.id,
  receivingAccountId: r.receiving_account_id,
  accountHint: r.account_hint,
  currency: r.currency,
  fileName: r.file_name,
  contentSha256: r.content_sha256,
  rowCount: r.row_count,
  newCount: r.new_count,
  duplicateCount: r.duplicate_count,
  conflictCount: r.conflict_count,
  debitCount: r.debit_count,
  coverageFrom: dateOrNull(r.coverage_from),
  coverageTo: dateOrNull(r.coverage_to),
  bankReportedOpeningBalance: moneyOrNull(r.bank_opening_balance_micros, r.currency),
  bankReportedClosingBalance: moneyOrNull(r.bank_closing_balance_micros, r.currency),
  importedByUserId: r.imported_by_user_id,
  createdAt: iso(r.created_at),
});
const txnView = (r: TxnRow): BankTransactionView => ({
  id: r.id,
  importId: r.import_id,
  receivingAccountId: r.receiving_account_id,
  accountHint: r.account_hint,
  currency: r.currency,
  rowNumber: r.row_number,
  direction: r.direction,
  amount: money(r.amount_micros, r.currency),
  bankTransactionRef: r.bank_transaction_ref,
  bankReference: r.bank_reference,
  bankReferenceNormalized: r.bank_reference_normalized,
  bookingDate: iso(r.booking_date).slice(0, 10),
  valueDate: iso(r.value_date).slice(0, 10),
  description: r.description,
  identityKey: r.identity_key,
  state: r.state,
  liveMatchId: r.live_match_id,
  liveMatchStatus: r.live_match_status,
  unresolvedExceptionCount: num(r.unresolved_exception_count),
  createdAt: iso(r.created_at),
});
const fundingView = (r: FundingRow): ReconFundingView => ({
  id: r.id,
  tenantId: r.tenant_id,
  billingAccountId: r.billing_account_id,
  accountNumber: r.account_number,
  currency: r.currency,
  amount: money(r.amount_micros, r.currency),
  bankReference: r.bank_reference,
  valueDate: iso(r.value_date).slice(0, 10),
  decidedAt: isoOrNull(r.decided_at),
  ledgerTransactionId: r.ledger_transaction_id,
  postingVerified: r.posting_verified,
  reconciliationState: r.reconciliation_state,
  liveMatchId: r.live_match_id,
  liveMatchStatus: r.live_match_status,
  unresolvedExceptionCount: num(r.unresolved_exception_count),
});
const candidateView = (r: CandidateRow): MatchCandidateView => ({
  fundingRequestId: r.funding_request_id,
  tenantId: r.tenant_id,
  billingAccountId: r.billing_account_id,
  currency: r.currency,
  amount: money(r.amount_micros, r.currency),
  bankReference: r.bank_reference,
  valueDate: iso(r.value_date).slice(0, 10),
  valueDateDifferenceDays: r.value_date_difference_days,
  ledgerTransactionId: r.ledger_transaction_id,
  postingVerified: r.posting_verified,
  candidateClass: r.candidate_class,
  matchable: r.matchable,
  requiresReview: r.requires_review,
});
const matchView = (r: MatchRow): MatchView => ({
  id: r.id,
  status: r.status,
  bankTransactionId: r.bank_transaction_id,
  fundingRequestId: r.funding_request_id,
  ledgerTransactionId: r.ledger_transaction_id,
  tenantId: r.tenant_id,
  receivingAccountId: r.receiving_account_id,
  accountHint: r.account_hint,
  currency: r.currency,
  amount: money(r.amount_micros, r.currency),
  candidateClass: r.candidate_class,
  requiresReview: r.requires_review,
  detailsHash: r.details_hash,
  bankReference: r.bank_reference,
  fundingBankReference: r.funding_bank_reference,
  bankValueDate: iso(r.bank_value_date).slice(0, 10),
  fundingValueDate: iso(r.funding_value_date).slice(0, 10),
  proposedByUserId: r.proposed_by_user_id,
  proposeReasonCode: r.propose_reason_code,
  createdAt: iso(r.created_at),
  decidedByUserId: r.decided_by_user_id,
  decisionReasonCode: r.decision_reason_code,
  decidedAt: isoOrNull(r.decided_at),
  reopenProposedByUserId: r.reopen_proposed_by_user_id,
  reopenReasonCode: r.reopen_reason_code,
  reopenProposedAt: isoOrNull(r.reopen_proposed_at),
  reopenDecidedByUserId: r.reopen_decided_by_user_id,
  reopenDecisionReasonCode: r.reopen_decision_reason_code,
  reopenDecidedAt: isoOrNull(r.reopen_decided_at),
  reopenDetailsHash: r.reopen_details_hash,
});
const exceptionView = (r: ExceptionRow): ReconExceptionView => ({
  id: r.id,
  kind: r.kind,
  status: r.status,
  currency: r.currency,
  bankTransactionId: r.bank_transaction_id,
  receivingAccountId: r.receiving_account_id,
  accountHint: r.account_hint,
  bankAmount: moneyOrNull(r.bank_amount_micros, r.currency),
  bankDirection: r.bank_direction,
  bankReference: r.bank_reference,
  bankValueDate: dateOrNull(r.bank_value_date),
  fundingRequestId: r.funding_request_id,
  fundingAmount: moneyOrNull(r.funding_amount_micros, r.currency),
  fundingBankReference: r.funding_bank_reference,
  fundingValueDate: dateOrNull(r.funding_value_date),
  openReasonCode: r.open_reason_code,
  openedByUserId: r.opened_by_user_id,
  createdAt: iso(r.created_at),
  ageDays: r.age_days,
  resolutionCode: r.resolution_code,
  detailsHash: r.details_hash,
  resolutionProposedByUserId: r.resolution_proposed_by_user_id,
  resolutionProposedAt: isoOrNull(r.resolution_proposed_at),
  resolvedByUserId: r.resolved_by_user_id,
  resolvedAt: isoOrNull(r.resolved_at),
});
function summaryView(r: SummaryRow): ReconCurrencySummaryView {
  const c = r.currency;
  const ca = (count: string, micros: string): ReconCountAmount => ({ count: num(r[count] as bigint), amount: money(r[micros] as string, c) });
  const days = (k: string) => (r[k] === null ? null : Number(r[k]));
  return {
    currency: c,
    receivingAccountCount: num(r.receiving_account_count as bigint),
    importedReceipts: ca("imported_credit_count", "imported_credit_micros"),
    reconciledReceipts: ca("reconciled_count", "reconciled_micros"),
    matchProposedReceipts: ca("match_proposed_count", "match_proposed_micros"),
    explainedReceipts: ca("explained_count", "explained_micros"),
    referredReceipts: ca("referred_count", "referred_micros"),
    exceptionReceipts: ca("exception_receipt_count", "exception_receipt_micros"),
    unmatchedReceipts: {
      ...ca("unmatched_receipt_count", "unmatched_receipt_micros"),
      aged0To7Days: num(r.unmatched_receipt_aged_0_7 as bigint),
      aged8To30Days: num(r.unmatched_receipt_aged_8_30 as bigint),
      agedOver30Days: num(r.unmatched_receipt_aged_over_30 as bigint),
      oldestDays: days("oldest_unmatched_receipt_days"),
    },
    excludedDebits: ca("excluded_debit_count", "excluded_debit_micros"),
    postedFunding: ca("posted_funding_count", "posted_funding_micros"),
    reconciledFunding: ca("reconciled_funding_count", "reconciled_funding_micros"),
    unreconciledFunding: { ...ca("unreconciled_funding_count", "unreconciled_funding_micros"), oldestDays: days("oldest_unreconciled_funding_days") },
    unresolvedExceptions: { count: num(r.unresolved_exception_count as bigint), oldestDays: days("oldest_unresolved_exception_days") },
    cashClearingLedgerBalance: money(r.cash_clearing_balance_micros as string, c),
    coverageFrom: dateOrNull(r.coverage_from as Date | null),
    coverageTo: dateOrNull(r.coverage_to as Date | null),
  };
}

@Injectable()
export class BankReconciliationReadService {
  constructor(private readonly reads: FinancialReadService) {}

  async summary(caller: ReadCaller): Promise<ReconSummaryView> {
    const { ctx } = caller;
    const { rows, asOf } = await this.reads.read(
      async (tx) => ({
        rows: await tx.$queryRawUnsafe<SummaryRow[]>(SUMMARY_SQL, ctx.userId, ctx.tenantId),
        asOf: (await tx.$queryRaw<{ t: Date }[]>`SELECT transaction_timestamp() AS t`)[0].t,
      }),
      { snapshot: true },
    );
    await this.audit(caller, "bank_recon.summary_read", undefined, { currencies: rows.length });
    return { asOf: iso(asOf), currencies: rows.map(summaryView) };
  }

  async accounts(caller: ReadCaller): Promise<{ items: ReceivingAccountView[] }> {
    const { ctx } = caller;
    const rows = await this.reads.read((tx) =>
      tx.$queryRaw<AccountRow[]>`SELECT * FROM billing.bank_recon_accounts_read(${ctx.userId}::uuid, ${ctx.tenantId}::uuid)`,
    );
    await this.audit(caller, "bank_recon.accounts_read", undefined, { returned: rows.length });
    return { items: rows.map(accountView) };
  }

  /** Keyset search over every receiving account (billing.bank_recon_accounts_search, 13-3F):
   *  newest first, `nextCursor` = last id; the query text is never logged (only its length). */
  async searchAccounts(caller: ReadCaller, q: SearchReceivingAccountsInput): Promise<Page<ReceivingAccountSearchItem>> {
    const { ctx } = caller;
    const rows = await this.reads.read((tx) =>
      tx.$queryRaw<AccountSearchRow[]>`
        SELECT * FROM billing.bank_recon_accounts_search(${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${q.q ?? null}::text,
          ${q.currency ?? null}::"Currency", ${q.status ?? null}::text, ${q.cursor ?? null}::uuid, ${q.limit + 1}::int)`,
    );
    const page = pageOf(rows.map(accountSearchView), q.limit);
    await this.audit(caller, "bank_recon.accounts_search", undefined, {
      returned: page.items.length,
      queryLength: q.q?.length ?? 0,
      currency: q.currency ?? null,
      status: q.status ?? null,
    });
    return page;
  }

  /** One account by id (billing.bank_recon_account_read, migration 47); the list is bounded at 200. */
  async account(caller: ReadCaller, id: string): Promise<ReceivingAccountView> {
    const { ctx } = caller;
    const rows = await this.reads.read((tx) =>
      tx.$queryRaw<AccountRow[]>`SELECT * FROM billing.bank_recon_account_read(${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${id}::uuid)`,
    );
    await this.audit(caller, "bank_recon.accounts_read", id, { returned: rows.length });
    const a = rows[0];
    if (!a) throw new NotFoundException("Receiving account not found");
    return accountView(a);
  }

  async imports(caller: ReadCaller, q: ListImportsInput, importId: string | null = null): Promise<Page<StatementImportView>> {
    const { ctx } = caller;
    const rows = await this.reads.read((tx) =>
      tx.$queryRaw<ImportRow[]>`
        SELECT * FROM billing.bank_recon_imports_read(${ctx.userId}::uuid, ${ctx.tenantId}::uuid,
          ${q.receivingAccountId ?? null}::uuid, ${importId}::uuid, ${q.cursor ?? null}::uuid, ${q.limit + 1}::int)`,
    );
    const page = pageOf(rows.map(importView), q.limit);
    await this.audit(caller, "bank_recon.imports_read", importId ?? undefined, { returned: page.items.length });
    return page;
  }

  async importById(caller: ReadCaller, id: string): Promise<StatementImportView> {
    return one((await this.imports(caller, { limit: 1 }, id)).items, "Statement import not found");
  }

  async transactions(caller: ReadCaller, q: ListBankTransactionsInput, bankTransactionId: string | null = null): Promise<Page<BankTransactionView>> {
    const { ctx } = caller;
    const rows = await this.reads.read((tx) =>
      tx.$queryRaw<TxnRow[]>`
        SELECT * FROM billing.bank_recon_transactions_read(${ctx.userId}::uuid, ${ctx.tenantId}::uuid,
          ${q.receivingAccountId ?? null}::uuid, ${q.currency ?? null}::"Currency", ${q.importId ?? null}::uuid,
          ${q.state ?? null}, ${bankTransactionId}::uuid, ${q.cursor ?? null}::uuid, ${q.limit + 1}::int)`,
    );
    const page = pageOf(rows.map(txnView), q.limit);
    await this.audit(caller, "bank_recon.transactions_read", bankTransactionId ?? undefined, {
      state: q.state ?? null,
      currency: q.currency ?? null,
      returned: page.items.length,
    });
    return page;
  }

  async transactionById(caller: ReadCaller, id: string): Promise<BankTransactionView> {
    return one((await this.transactions(caller, { limit: 1 }, id)).items, "Bank transaction not found");
  }

  async candidates(caller: ReadCaller, bankTransactionId: string): Promise<{ items: MatchCandidateView[] }> {
    const { ctx } = caller;
    const rows = await this.reads.read((tx) =>
      tx.$queryRaw<CandidateRow[]>`
        SELECT * FROM billing.bank_recon_candidates_read(${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${bankTransactionId}::uuid)`,
    );
    await this.audit(caller, "bank_recon.candidates_read", bankTransactionId, { returned: rows.length });
    return { items: rows.slice(0, RECON_CANDIDATE_LIMIT).map(candidateView) };
  }

  async fundings(caller: ReadCaller, q: ListReconFundingsInput, fundingId: string | null = null): Promise<Page<ReconFundingView>> {
    const { ctx } = caller;
    const rows = await this.reads.read((tx) =>
      tx.$queryRaw<FundingRow[]>`
        SELECT * FROM billing.bank_recon_fundings_read(${ctx.userId}::uuid, ${ctx.tenantId}::uuid,
          ${q.currency ?? null}::"Currency", ${q.state ?? null}, ${fundingId}::uuid, ${q.cursor ?? null}::uuid, ${q.limit + 1}::int)`,
    );
    const page = pageOf(rows.map(fundingView), q.limit);
    await this.audit(caller, "bank_recon.fundings_read", fundingId ?? undefined, { state: q.state ?? null, returned: page.items.length });
    return page;
  }

  async matches(caller: ReadCaller, q: ListMatchesInput, matchId: string | null = null): Promise<Page<MatchView>> {
    const { ctx } = caller;
    const rows = await this.reads.read((tx) =>
      tx.$queryRaw<MatchRow[]>`
        SELECT * FROM billing.bank_recon_matches_read(${ctx.userId}::uuid, ${ctx.tenantId}::uuid,
          ${q.status ?? null}, ${matchId}::uuid, ${q.cursor ?? null}::uuid, ${q.limit + 1}::int)`,
    );
    const page = pageOf(rows.map(matchView), q.limit);
    await this.audit(caller, "bank_recon.matches_read", matchId ?? undefined, { status: q.status ?? null, returned: page.items.length });
    return page;
  }

  async matchById(caller: ReadCaller, id: string): Promise<MatchView> {
    return one((await this.matches(caller, { limit: 1 }, id)).items, "Match not found");
  }

  async exceptions(caller: ReadCaller, q: ListExceptionsInput, exceptionId: string | null = null): Promise<Page<ReconExceptionView>> {
    const { ctx } = caller;
    const rows = await this.reads.read((tx) =>
      tx.$queryRaw<ExceptionRow[]>`
        SELECT * FROM billing.bank_recon_exceptions_read(${ctx.userId}::uuid, ${ctx.tenantId}::uuid,
          ${q.status ?? null}, ${q.kind ?? null}, ${exceptionId}::uuid, ${q.cursor ?? null}::uuid, ${q.limit + 1}::int)`,
    );
    const page = pageOf(rows.map(exceptionView), q.limit);
    await this.audit(caller, "bank_recon.exceptions_read", exceptionId ?? undefined, {
      status: q.status ?? null,
      kind: q.kind ?? null,
      returned: page.items.length,
    });
    return page;
  }

  async exceptionById(caller: ReadCaller, id: string): Promise<ReconExceptionView> {
    return one((await this.exceptions(caller, { limit: 1 }, id)).items, "Exception not found");
  }

  async history(caller: ReadCaller, q: ReconHistoryInput): Promise<Page<ReconHistoryEventView>> {
    const { ctx } = caller;
    const rows = await this.reads.read((tx) =>
      tx.$queryRaw<
        {
          id: string; operation: string; decision: string; actor_user_id: string; permission: string | null; reason_code: string;
          before: Prisma.JsonValue; after: Prisma.JsonValue; details: Prisma.JsonValue; ledger_transaction_id: string | null;
          correlation_id: string | null; created_at: Date;
        }[]
      >`
        SELECT id, operation, decision::text AS decision, actor_user_id, permission, reason_code, before, after, details,
               ledger_transaction_id, correlation_id, created_at
          FROM billing.bank_recon_history_read(${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${q.entityId}::uuid,
               ${q.cursor ?? null}::uuid, ${q.limit + 1}::int)`,
    );
    const page = pageOf(
      rows.map((r) => ({
        id: r.id,
        operation: r.operation,
        decision: r.decision,
        actorUserId: r.actor_user_id,
        permission: r.permission,
        reasonCode: r.reason_code,
        before: r.before,
        after: r.after,
        details: historyDetails(r.details),
        ledgerTransactionId: r.ledger_transaction_id,
        correlationId: r.correlation_id,
        createdAt: iso(r.created_at),
      })),
      q.limit,
    );
    await this.audit(caller, "bank_recon.history_read", q.entityId, { returned: page.items.length });
    return page;
  }

  private audit(caller: ReadCaller, action: string, resourceId: string | undefined, metadata: Record<string, unknown>) {
    return this.reads.auditPlatformRead(caller, "PLATFORM", action, resourceId, metadata, "bank_reconciliation");
  }
}

function one<T>(items: T[], message: string): T {
  const x = items[0];
  if (!x) throw new NotFoundException(message);
  return x;
}
