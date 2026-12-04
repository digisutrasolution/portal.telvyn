import { Currency } from "@prisma/client";
import { z } from "zod";
import { StepUpAttestationSchema } from "./billing-account-provisioning.contract";
import { DETAILS_HASH_PATTERN, GOVERNANCE_REASON_CODE_PATTERN } from "./financial-permission-governance.contract";

/**
 * Bank reconciliation and financial exception management (Phase 13-3E, ADR-0028).
 *
 * Reconciliation compares IMPORTED bank-statement evidence with COMMITTED prepaid
 * funding. It never creates, reverses or modifies a ledger posting or a balance (R1).
 * Pure values and schemas shared by the financial service, the general API, the
 * financial-audit catalog, the step-up digest registry and tests. The SECURITY
 * DEFINER functions billing.bank_recon_* (migration 20261204090000) re-check every
 * format, the actor, the governed key, the step-up grant and its digest, separation of
 * duties, the ledger posting of the funding and every matching invariant.
 */

// ---- governed permissions (R8): PLATFORM-only, wildcard-excluded, MFA-only ---------
export const RECON_READ_PERMISSION = "billing.recon.read";
export const RECON_IMPORT_PERMISSION = "billing.recon.import";
export const RECON_PROPOSE_PERMISSION = "billing.recon.propose";
export const RECON_APPROVE_PERMISSION = "billing.recon.approve";
export const RECON_PERMISSIONS = [RECON_READ_PERMISSION, RECON_IMPORT_PERMISSION, RECON_PROPOSE_PERMISSION, RECON_APPROVE_PERMISSION] as const;

// ---- operations = step-up purposes = DENIED financial-audit operation names (R10/R11) ---
export const RECON_ACCOUNT_PROPOSE_OPERATION = "bank_recon.account.propose";
export const RECON_ACCOUNT_DECIDE_OPERATION = "bank_recon.account.decide";
export const RECON_MATCH_PROPOSE_OPERATION = "bank_recon.match.propose";
export const RECON_MATCH_DECIDE_OPERATION = "bank_recon.match.decide";
export const RECON_REOPEN_PROPOSE_OPERATION = "bank_recon.reopen.propose";
export const RECON_REOPEN_DECIDE_OPERATION = "bank_recon.reopen.decide";
export const RECON_EXCEPTION_PROPOSE_OPERATION = "bank_recon.exception.propose";
export const RECON_EXCEPTION_DECIDE_OPERATION = "bank_recon.exception.decide";
/** No step-up (R10): evidence recording, audited, governed key only. */
export const RECON_IMPORT_OPERATION = "bank_recon.import";
export const RECON_EXCEPTION_OPEN_OPERATION = "bank_recon.exception.open";

export const RECON_STEP_UP_OPERATIONS = [
  RECON_ACCOUNT_PROPOSE_OPERATION,
  RECON_ACCOUNT_DECIDE_OPERATION,
  RECON_MATCH_PROPOSE_OPERATION,
  RECON_MATCH_DECIDE_OPERATION,
  RECON_REOPEN_PROPOSE_OPERATION,
  RECON_REOPEN_DECIDE_OPERATION,
  RECON_EXCEPTION_PROPOSE_OPERATION,
  RECON_EXCEPTION_DECIDE_OPERATION,
] as const;
export type ReconStepUpOperation = (typeof RECON_STEP_UP_OPERATIONS)[number];
export const RECON_OPERATIONS = [...RECON_STEP_UP_OPERATIONS, RECON_IMPORT_OPERATION, RECON_EXCEPTION_OPEN_OPERATION] as const;
export type ReconOperation = (typeof RECON_OPERATIONS)[number];

/** The governed key each operation requires of the ACTOR (the database re-checks it). */
export const RECON_OPERATION_PERMISSION: Readonly<Record<ReconOperation, string>> = {
  [RECON_ACCOUNT_PROPOSE_OPERATION]: RECON_PROPOSE_PERMISSION,
  [RECON_ACCOUNT_DECIDE_OPERATION]: RECON_APPROVE_PERMISSION,
  [RECON_MATCH_PROPOSE_OPERATION]: RECON_PROPOSE_PERMISSION,
  [RECON_MATCH_DECIDE_OPERATION]: RECON_APPROVE_PERMISSION,
  [RECON_REOPEN_PROPOSE_OPERATION]: RECON_PROPOSE_PERMISSION,
  [RECON_REOPEN_DECIDE_OPERATION]: RECON_APPROVE_PERMISSION,
  [RECON_EXCEPTION_PROPOSE_OPERATION]: RECON_PROPOSE_PERMISSION,
  [RECON_EXCEPTION_DECIDE_OPERATION]: RECON_APPROVE_PERMISSION,
  [RECON_IMPORT_OPERATION]: RECON_IMPORT_PERMISSION,
  [RECON_EXCEPTION_OPEN_OPERATION]: RECON_PROPOSE_PERMISSION,
};

// ---- formats (mirror the migration CHECKs and definer validation) -------------------
/** Normalized account identifier: upper-case letters and digits only, 8-34 (IBAN length). */
export const ACCOUNT_IDENTIFIER_PATTERN = /^[A-Z0-9]{8,34}$/;
export const BANK_TRANSACTION_ID_PATTERN = /^[A-Za-z0-9._:/-]{1,64}$/;
export const STATEMENT_FILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$/;
export const VALUE_DATE_WINDOW_MAX_DAYS = 10;
/** Formula-injection / control-character refusal for operator text (R3, bank_recon_safe_text). */
export const FORMULA_PREFIX = /^[=+\-@\t\r]/;
/** C0/C1 controls, line/paragraph separators, and invisible formatting characters (zero-width,
 *  bidirectional embeddings/overrides/isolates, word joiners, BOM) that could make a reference
 *  display to a reviewer differently from what it is. */
// eslint-disable-next-line no-control-regex
export const CONTROL_CHARACTERS = new RegExp("[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]");

/** Mirrors billing.bank_recon_normalize: upper case, keep [A-Z0-9] only. */
export function normalizeReconText(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** Printable, bounded, formula-safe, already trimmed (mirrors billing.bank_recon_safe_text). */
export function isSafeReconText(value: string, max: number): boolean {
  return value.length >= 1 && value.length <= max && !CONTROL_CHARACTERS.test(value) && !/^[=+@-]/.test(value) && value === value.trim();
}

/** Account identifier as entered (spaces / hyphens allowed) → the normalized form the database fingerprints. */
export const AccountIdentifierSchema = z
  .string()
  .max(64)
  .transform((s) => s.replace(/[\s-]/g, "").toUpperCase())
  .pipe(z.string().regex(ACCOUNT_IDENTIFIER_PATTERN));

export const ReconLabelSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((s) => isSafeReconText(s, 64), "label must be printable and must not start with = + - @");

const Uuid = z.string().uuid();
const LowerUuid = z
  .string()
  .uuid()
  .transform((v) => v.toLowerCase());
const ReasonCode = z.string().regex(GOVERNANCE_REASON_CODE_PATTERN);
const DetailsHash = z.string().regex(DETAILS_HASH_PATTERN);
const StepUp = { stepUpGrantId: Uuid, stepUpAttestation: StepUpAttestationSchema };

// ---- enums ------------------------------------------------------------------------
export const RECEIVING_ACCOUNT_STATUSES = ["PENDING", "ACTIVE", "REJECTED"] as const;
export const MATCH_STATUSES = ["PROPOSED", "CONFIRMED", "REJECTED", "REOPEN_PROPOSED", "REOPENED"] as const;
export type MatchStatus = (typeof MATCH_STATUSES)[number];
export const EXCEPTION_STATUSES = ["OPEN", "RESOLUTION_PROPOSED", "RESOLVED"] as const;
export const EXCEPTION_STATUS_FILTERS = [...EXCEPTION_STATUSES, "UNRESOLVED"] as const;
export const EXCEPTION_KINDS = [
  "AMOUNT_MISMATCH",
  "CURRENCY_MISMATCH",
  "AMBIGUOUS_REFERENCE",
  "DATE_DISCREPANCY",
  "DUPLICATE_EVIDENCE",
  "IDENTITY_CONFLICT",
  "UNMATCHED_RECEIPT",
  "UNMATCHED_FUNDING",
  "OTHER",
] as const;
export type ExceptionKind = (typeof EXCEPTION_KINDS)[number];
export const RESOLUTION_CODES = [
  "NOT_CUSTOMER_FUNDING",
  "DUPLICATE_EVIDENCE_CONFIRMED",
  "BANK_ERROR_CONFIRMED",
  "REFERRED_FOR_CORRECTION",
  "NO_ACTION_REQUIRED",
] as const;
export const CANDIDATE_CLASSES = [
  "EXACT",
  "REFERENCE_VARIANT",
  "AMBIGUOUS",
  "AMOUNT_MISMATCH",
  "CURRENCY_MISMATCH",
  "DATE_DISCREPANCY",
  "AMOUNT_DATE_ONLY",
] as const;
export type CandidateClass = (typeof CANDIDATE_CLASSES)[number];
export const MATCH_PROPOSE_REASONS = ["EXACT_MATCH", "REFERENCE_VERIFIED"] as const;
export const BANK_TRANSACTION_STATES = [
  "UNMATCHED",
  "MATCH_PROPOSED",
  "RECONCILED",
  "EXPLAINED",
  "REFERRED",
  "EXCEPTION",
  "EXCLUDED_DEBIT",
] as const;
export const FUNDING_RECON_STATES = ["UNRECONCILED", "MATCH_PROPOSED", "RECONCILED"] as const;

// ---- request bodies (writes) -----------------------------------------------------------
export const ProposeReceivingAccountDto = z
  .object({
    currency: z.nativeEnum(Currency),
    label: ReconLabelSchema,
    /** Used only to derive the fingerprint and the last-4 hint; never stored or returned. */
    accountIdentifier: AccountIdentifierSchema,
    valueDateWindowDays: z.number().int().min(0).max(VALUE_DATE_WINDOW_MAX_DAYS),
    ...StepUp,
  })
  .strict();
export type ProposeReceivingAccountInput = z.infer<typeof ProposeReceivingAccountDto>;

export const DecideReceivingAccountDto = z
  .object({ decision: z.enum(["APPROVE", "REJECT"]), reasonCode: ReasonCode, expectedDetailsHash: DetailsHash, ...StepUp })
  .strict();
export type DecideReceivingAccountInput = z.infer<typeof DecideReceivingAccountDto>;

/** Bank-declared statement balance: an optional signed decimal in major units (stored, never compared — R13). */
export const BankDeclaredBalanceSchema = z.string().regex(/^-?(0|[1-9][0-9]{0,9})(\.[0-9]{1,6})?$/);

/** 1 MiB of file bytes → its base64 length. */
export const STATEMENT_MAX_BYTES = 1024 * 1024;
export const STATEMENT_MAX_BASE64_LENGTH = Math.ceil(STATEMENT_MAX_BYTES / 3) * 4;
export const STATEMENT_MAX_ROWS = 2000;

export const ImportStatementDto = z
  .object({
    receivingAccountId: Uuid,
    fileName: z.string().regex(STATEMENT_FILE_NAME_PATTERN),
    /** The exact file bytes, base64 (standard alphabet). The SHA-256 is computed by the server. */
    contentBase64: z.string().min(4).max(STATEMENT_MAX_BASE64_LENGTH).regex(/^[A-Za-z0-9+/]+={0,2}$/),
    bankOpeningBalance: BankDeclaredBalanceSchema.optional(),
    bankClosingBalance: BankDeclaredBalanceSchema.optional(),
  })
  .strict();
export type ImportStatementInput = z.infer<typeof ImportStatementDto>;

export const ProposeMatchDto = z
  .object({ bankTransactionId: Uuid, fundingRequestId: Uuid, reasonCode: z.enum(MATCH_PROPOSE_REASONS), ...StepUp })
  .strict();
export type ProposeMatchInput = z.infer<typeof ProposeMatchDto>;

export const DecideMatchDto = z
  .object({ decision: z.enum(["CONFIRM", "REJECT"]), reasonCode: ReasonCode, expectedDetailsHash: DetailsHash, ...StepUp })
  .strict();
export type DecideMatchInput = z.infer<typeof DecideMatchDto>;

export const ProposeReopenDto = z.object({ reasonCode: ReasonCode, ...StepUp }).strict();
export type ProposeReopenInput = z.infer<typeof ProposeReopenDto>;

export const DecideReopenDto = z
  .object({ decision: z.enum(["APPROVE", "REJECT"]), reasonCode: ReasonCode, expectedDetailsHash: DetailsHash, ...StepUp })
  .strict();
export type DecideReopenInput = z.infer<typeof DecideReopenDto>;

export const OpenExceptionDto = z
  .object({
    kind: z.enum(EXCEPTION_KINDS),
    bankTransactionId: Uuid.optional(),
    fundingRequestId: Uuid.optional(),
    reasonCode: ReasonCode,
  })
  .strict()
  .refine((v) => v.bankTransactionId !== undefined || v.fundingRequestId !== undefined, "a bank transaction or a funding request is required");
export type OpenExceptionInput = z.infer<typeof OpenExceptionDto>;

export const ProposeResolutionDto = z.object({ resolutionCode: z.enum(RESOLUTION_CODES), ...StepUp }).strict();
export type ProposeResolutionInput = z.infer<typeof ProposeResolutionDto>;

export const DecideResolutionDto = z
  .object({ decision: z.enum(["APPROVE", "REJECT"]), reasonCode: ReasonCode, expectedDetailsHash: DetailsHash, ...StepUp })
  .strict();
export type DecideResolutionInput = z.infer<typeof DecideResolutionDto>;

// ---- step-up operation details (registered in common/operation-digest.ts) ---------------
// Strings only: the database digest (billing.operation_digest) hashes the same text form.
export const RECON_OPERATION_DETAILS_SCHEMAS = {
  [RECON_ACCOUNT_PROPOSE_OPERATION]: z
    .object({
      currency: z.nativeEnum(Currency),
      label: ReconLabelSchema,
      accountIdentifier: AccountIdentifierSchema,
      valueDateWindowDays: z.string().regex(/^(?:[0-9]|10)$/),
    })
    .strict(),
  [RECON_ACCOUNT_DECIDE_OPERATION]: z
    .object({ receivingAccountId: LowerUuid, decision: z.enum(["APPROVE", "REJECT"]), reasonCode: ReasonCode, expectedDetailsHash: DetailsHash })
    .strict(),
  [RECON_MATCH_PROPOSE_OPERATION]: z
    .object({ bankTransactionId: LowerUuid, fundingRequestId: LowerUuid, reasonCode: z.enum(MATCH_PROPOSE_REASONS) })
    .strict(),
  [RECON_MATCH_DECIDE_OPERATION]: z
    .object({ matchId: LowerUuid, decision: z.enum(["CONFIRM", "REJECT"]), reasonCode: ReasonCode, expectedDetailsHash: DetailsHash })
    .strict(),
  [RECON_REOPEN_PROPOSE_OPERATION]: z.object({ matchId: LowerUuid, reasonCode: ReasonCode }).strict(),
  [RECON_REOPEN_DECIDE_OPERATION]: z
    .object({ matchId: LowerUuid, decision: z.enum(["APPROVE", "REJECT"]), reasonCode: ReasonCode, expectedDetailsHash: DetailsHash })
    .strict(),
  [RECON_EXCEPTION_PROPOSE_OPERATION]: z.object({ exceptionId: LowerUuid, resolutionCode: z.enum(RESOLUTION_CODES) }).strict(),
  [RECON_EXCEPTION_DECIDE_OPERATION]: z
    .object({ exceptionId: LowerUuid, decision: z.enum(["APPROVE", "REJECT"]), reasonCode: ReasonCode, expectedDetailsHash: DetailsHash })
    .strict(),
} as const;

// ---- reads (query strings) ----------------------------------------------------------
const Limit = z.coerce.number().int().min(1).max(100).default(25);

/** Receiving-account search (13-3F): plain case-insensitive substring of the label or the
 *  four-character hint; 1..64 characters, no control characters, no leading formula
 *  character, no surrounding spaces (the definer re-checks with bank_recon_safe_text). */
const AccountSearchText = z
  .string()
  .min(1)
  .max(64)
  .refine((s) => s === s.trim() && !/[ --]/.test(s) && !/^[=+@-]/.test(s), {
    message: "q must be 1-64 printable characters without surrounding spaces or a leading = + - @",
  });
export const SearchReceivingAccountsQuery = z
  .object({
    q: AccountSearchText.optional(),
    currency: z.nativeEnum(Currency).optional(),
    status: z.enum(RECEIVING_ACCOUNT_STATUSES).optional(),
    cursor: Uuid.optional(),
    limit: Limit,
  })
  .strict();
export type SearchReceivingAccountsInput = z.infer<typeof SearchReceivingAccountsQuery>;

export const ListImportsQuery = z.object({ receivingAccountId: Uuid.optional(), cursor: Uuid.optional(), limit: Limit }).strict();
export type ListImportsInput = z.infer<typeof ListImportsQuery>;

export const ListBankTransactionsQuery = z
  .object({
    receivingAccountId: Uuid.optional(),
    currency: z.nativeEnum(Currency).optional(),
    importId: Uuid.optional(),
    state: z.enum(BANK_TRANSACTION_STATES).optional(),
    cursor: Uuid.optional(),
    limit: Limit,
  })
  .strict();
export type ListBankTransactionsInput = z.infer<typeof ListBankTransactionsQuery>;

export const ListReconFundingsQuery = z
  .object({ currency: z.nativeEnum(Currency).optional(), state: z.enum(FUNDING_RECON_STATES).optional(), cursor: Uuid.optional(), limit: Limit })
  .strict();
export type ListReconFundingsInput = z.infer<typeof ListReconFundingsQuery>;

export const ListMatchesQuery = z.object({ status: z.enum(MATCH_STATUSES).optional(), cursor: Uuid.optional(), limit: Limit }).strict();
export type ListMatchesInput = z.infer<typeof ListMatchesQuery>;

export const ListExceptionsQuery = z
  .object({ status: z.enum(EXCEPTION_STATUS_FILTERS).optional(), kind: z.enum(EXCEPTION_KINDS).optional(), cursor: Uuid.optional(), limit: Limit })
  .strict();
export type ListExceptionsInput = z.infer<typeof ListExceptionsQuery>;

export const ReconHistoryQuery = z.object({ entityId: Uuid, cursor: Uuid.optional(), limit: Limit }).strict();
export type ReconHistoryInput = z.infer<typeof ReconHistoryQuery>;

// ---- results of writes -------------------------------------------------------------------
export interface ReceivingAccountProposed {
  id: string;
  status: string;
  detailsHash: string;
  accountHint: string;
}
export interface ReconDecision {
  id: string;
  status: string;
  decidedAt: string | null;
}
export interface StatementImportResult {
  /** null for a preview (nothing was stored). */
  importId: string | null;
  preview: boolean;
  contentSha256: string;
  rowCount: number;
  newCount: number;
  duplicateCount: number;
  conflictCount: number;
  debitCount: number;
  exceptionCount: number;
  coverageFrom: string | null;
  coverageTo: string | null;
}
export interface MatchProposed {
  id: string;
  status: string;
  candidateClass: CandidateClass;
  requiresReview: boolean;
  detailsHash: string;
}
export interface MatchDecision extends ReconDecision {
  /** The funding's EXISTING ledger transaction (verified, never created). */
  ledgerTransactionId: string | null;
}
export interface ReopenProposed {
  id: string;
  status: string;
  detailsHash: string;
}
export interface ExceptionOpened {
  id: string;
  status: string;
}
export interface ResolutionProposed {
  id: string;
  status: string;
  detailsHash: string;
}

// ---- refusals (R14) ---------------------------------------------------------------------
export const RECON_DENIED_REASON_CODES = [
  "PLATFORM_REQUIRED",
  "PERMISSION_DENIED",
  "STEP_UP_REQUIRED",
  "ACTOR_INELIGIBLE",
  "INVALID_REQUEST",
  "ACCOUNT_NOT_AVAILABLE",
  "NOT_FOUND",
  "ALREADY_DECIDED",
  "STALE_APPROVAL",
  "SEPARATION_OF_DUTIES",
  "PROPOSER_INELIGIBLE",
  "INVALID_FILE",
  "FILE_ALREADY_IMPORTED",
  "FILE_ACCOUNT_MISMATCH",
  "LEDGER_VERIFICATION_FAILED",
  "FUNDING_NOT_RECONCILABLE",
  "BANK_TRANSACTION_NOT_RECONCILABLE",
  "MATCH_INVARIANT_FAILED",
  "REFERENCE_REVIEW_REQUIRED",
  "ALREADY_RECONCILED",
  "EXCEPTION_ALREADY_OPEN",
  "ACCOUNT_ALREADY_REGISTERED",
] as const;
export type ReconDeniedReason = (typeof RECON_DENIED_REASON_CODES)[number];

export const RECON_REFUSAL_STATUS: Readonly<Record<ReconDeniedReason, 403 | 404 | 409 | 422>> = {
  PLATFORM_REQUIRED: 403,
  PERMISSION_DENIED: 403,
  STEP_UP_REQUIRED: 403,
  ACTOR_INELIGIBLE: 403,
  INVALID_REQUEST: 422,
  ACCOUNT_NOT_AVAILABLE: 409,
  NOT_FOUND: 404,
  ALREADY_DECIDED: 409,
  STALE_APPROVAL: 409,
  SEPARATION_OF_DUTIES: 403,
  PROPOSER_INELIGIBLE: 409,
  INVALID_FILE: 422,
  FILE_ALREADY_IMPORTED: 409,
  FILE_ACCOUNT_MISMATCH: 422,
  LEDGER_VERIFICATION_FAILED: 409,
  FUNDING_NOT_RECONCILABLE: 409,
  BANK_TRANSACTION_NOT_RECONCILABLE: 409,
  MATCH_INVARIANT_FAILED: 409,
  REFERENCE_REVIEW_REQUIRED: 409,
  ALREADY_RECONCILED: 409,
  EXCEPTION_ALREADY_OPEN: 409,
  ACCOUNT_ALREADY_REGISTERED: 409,
};

/** SQLSTATEs raised by billing.bank_recon_* (migration 20261204090000) → refusal reason. */
export const RECON_SQLSTATE_REFUSAL: Readonly<Record<string, ReconDeniedReason>> = {
  RC001: "ACTOR_INELIGIBLE",
  RC002: "PERMISSION_DENIED",
  RC003: "STEP_UP_REQUIRED",
  RC004: "INVALID_REQUEST",
  RC005: "ACCOUNT_NOT_AVAILABLE",
  RC008: "NOT_FOUND",
  RC009: "ALREADY_DECIDED",
  RC012: "STALE_APPROVAL",
  RC020: "SEPARATION_OF_DUTIES",
  RC021: "PROPOSER_INELIGIBLE",
  RC030: "INVALID_FILE",
  RC031: "FILE_ALREADY_IMPORTED",
  RC032: "FILE_ACCOUNT_MISMATCH",
  RC040: "LEDGER_VERIFICATION_FAILED",
  RC041: "FUNDING_NOT_RECONCILABLE",
  RC042: "BANK_TRANSACTION_NOT_RECONCILABLE",
  RC043: "MATCH_INVARIANT_FAILED",
  RC044: "REFERENCE_REVIEW_REQUIRED",
  RC045: "ALREADY_RECONCILED",
  RC046: "EXCEPTION_ALREADY_OPEN",
  RC047: "ACCOUNT_ALREADY_REGISTERED",
};

export function reconErrorCode(reason: ReconDeniedReason): string {
  return reason.toLowerCase();
}

/** Interactive-transaction bounds (ms). The definers set lock_timeout 2 s. The import's whole
 *  budget (connection wait + transaction, 14 s) stays under the general API's 15 s
 *  finance-call timeout, so the API does not give up on an import that still commits; a
 *  retry after any failure is refused as FILE_ALREADY_IMPORTED either way. */
export const RECON_TX_TIMEOUT_MS = 10_000;
export const RECON_TX_MAX_WAIT_MS = 5_000;
export const RECON_IMPORT_TX_TIMEOUT_MS = 12_000;
export const RECON_IMPORT_MAX_WAIT_MS = 2_000;
/** Candidate list bound (R15). */
export const RECON_CANDIDATE_LIMIT = 20;

// ---- financial audit metadata (DENIED only; ALLOWED events are written by the definers) ----
export const ReconDeniedDetailsSchema = z
  .object({
    receivingAccountId: Uuid.optional(),
    bankTransactionId: Uuid.optional(),
    fundingRequestId: Uuid.optional(),
    matchId: Uuid.optional(),
    exceptionId: Uuid.optional(),
    currency: z.nativeEnum(Currency).optional(),
    preview: z.literal(true).optional(),
    rowNumber: z.number().int().min(0).max(STATEMENT_MAX_ROWS + 1).optional(),
    actorVerified: z.literal(false).optional(),
  })
  .strict();
export type ReconDeniedDetails = z.infer<typeof ReconDeniedDetailsSchema>;

/** No ALLOWED reason code is approved for the TypeScript writer: FA006 reserves them to the definers. */
export const RECON_ALLOWED_REASON_CODES: readonly string[] = [];
