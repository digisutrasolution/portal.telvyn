import { Currency } from "@prisma/client";
import { z } from "zod";
import { StepUpAttestationSchema } from "./billing-account-provisioning.contract";
import { DETAILS_HASH_PATTERN, GOVERNANCE_REASON_CODE_PATTERN } from "./financial-permission-governance.contract";

/**
 * Prepaid manual funding contract (Phase 13-3C, ADR-0026). A platform operator
 * records a MANUALLY VERIFIED bank transfer for a tenant's PREPAID billing
 * account (maker); a DIFFERENT operator approves it (checker), which posts ONE
 * ledger transaction: debit platform `cash_clearing:<CUR>`, credit the tenant's
 * `customer_funds:<account>`. Pure values and schemas shared by the service, the
 * controllers, the financial-audit catalog and tests. The SECURITY DEFINER
 * functions billing.prepaid_funding_request_* (migration 20261201120000)
 * re-check every format, the actor, the step-up grant and its confirmation, the
 * operation digest and separation of duties.
 */

/** The single owner-approved financial operation (catalogue row, DEDICATED path). */
export const PREPAID_FUNDING_CATALOGUE_KEY = "prepaid.funding.manual";
/** The governed, wildcard-excluded permission (effective only via an ACTIVE assignment + MFA). */
export const PREPAID_FUNDING_PERMISSION = "billing.funding.manual";

// ---- operations = step-up purposes = financial-audit operation names ---------------
export const FUNDING_REQUEST_OPERATION = "prepaid.funding.request";
export const FUNDING_APPROVE_OPERATION = "prepaid.funding.approve";
export const FUNDING_REJECT_OPERATION = "prepaid.funding.reject";
export const FUNDING_CANCEL_OPERATION = "prepaid.funding.cancel";

export type FundingOperation =
  | typeof FUNDING_REQUEST_OPERATION
  | typeof FUNDING_APPROVE_OPERATION
  | typeof FUNDING_REJECT_OPERATION
  | typeof FUNDING_CANCEL_OPERATION;

/**
 * The PUBLIC step-up purposes that also need an out-of-band confirmation. Since Step 13
 * (migration 20261216000000) billing.step_up_requires_confirmation additionally lists the four
 * provisional reversal / refund purposes (CORRECTION_CONFIRMATION_PURPOSES in
 * funding-correction.contract.ts), which are deliberately NOT public purposes yet.
 */
export const CONFIRMATION_REQUIRED_PURPOSES: ReadonlySet<string> = new Set([FUNDING_REQUEST_OPERATION, FUNDING_APPROVE_OPERATION]);

// ---- formats (mirror the migration CHECKs) ----------------------------------------
/** Bank transfer reference: upper-cased, 4-35 of [A-Z0-9./-], starting alphanumeric. */
export const BANK_REFERENCE_PATTERN = /^[A-Z0-9][A-Z0-9./-]{3,34}$/;
/** Positive integer minor units as a canonical decimal string (no sign, no leading zero). */
export const AMOUNT_MINOR_PATTERN = /^[1-9][0-9]{0,17}$/;
export const FUNDING_IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{16,128}$/;
export const VALUE_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
/** The value date may be at most this many days before today (UTC); never in the future. */
export const VALUE_DATE_MAX_AGE_DAYS = 90;
/** A PENDING request expires after 24 h (database-stamped). */
export const FUNDING_REQUEST_TTL_HOURS = 24;

/** Minor-unit exponent per currency (mirrors billing.currency_minor_digits). */
export function currencyMinorDigits(currency: Currency): number {
  return currency === "JPY" ? 0 : 2;
}

/** Largest amount per request: 10^9 currency units (mirrors the CHECK / FN004). */
export function maxAmountMinor(currency: Currency): bigint {
  return 10n ** BigInt(9 + currencyMinorDigits(currency));
}

const Uuid = z.string().uuid();

export const BankReferenceSchema = z
  .string()
  .trim()
  .max(35)
  .transform((s) => s.toUpperCase())
  .pipe(z.string().regex(BANK_REFERENCE_PATTERN));

/** A calendar date YYYY-MM-DD that exists (the range is enforced by the database, FN004). */
export const ValueDateSchema = z
  .string()
  .regex(VALUE_DATE_PATTERN)
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }, "valueDate must be a real calendar date");

export const AmountMinorSchema = z.string().regex(AMOUNT_MINOR_PATTERN);

// ---- request bodies -----------------------------------------------------------------
export const CreateFundingRequestDto = z
  .object({
    billingAccountId: Uuid,
    currency: z.nativeEnum(Currency),
    /** Integer minor units as a decimal string (money is never a JSON number). */
    amountMinor: AmountMinorSchema,
    bankReference: BankReferenceSchema,
    valueDate: ValueDateSchema,
    idempotencyKey: z.string().regex(FUNDING_IDEMPOTENCY_KEY_PATTERN),
    /** A fresh single-use, out-of-band-confirmed step-up grant for purpose prepaid.funding.request. */
    stepUpGrantId: Uuid,
    stepUpAttestation: StepUpAttestationSchema,
  })
  .strict()
  .superRefine((v, ctx) => {
    // Refinements also run on a partially invalid object: only compare a well-formed amount.
    if (AMOUNT_MINOR_PATTERN.test(v.amountMinor) && v.currency in Currency && BigInt(v.amountMinor) > maxAmountMinor(v.currency)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["amountMinor"], message: "amountMinor exceeds the per-request maximum" });
    }
  });
export type CreateFundingRequestInput = z.infer<typeof CreateFundingRequestDto>;

export const ApproveFundingRequestDto = z
  .object({
    /** The detailsHash the checker reviewed; any other binding is refused as stale. */
    expectedDetailsHash: z.string().regex(DETAILS_HASH_PATTERN),
    stepUpGrantId: Uuid,
    stepUpAttestation: StepUpAttestationSchema,
  })
  .strict();
export type ApproveFundingRequestInput = z.infer<typeof ApproveFundingRequestDto>;

export const RejectFundingRequestDto = z
  .object({
    reasonCode: z.string().regex(GOVERNANCE_REASON_CODE_PATTERN),
    stepUpGrantId: Uuid,
    stepUpAttestation: StepUpAttestationSchema,
  })
  .strict();
export type RejectFundingRequestInput = z.infer<typeof RejectFundingRequestDto>;

export const CancelFundingRequestDto = z.object({ stepUpGrantId: Uuid, stepUpAttestation: StepUpAttestationSchema }).strict();
export type CancelFundingRequestInput = z.infer<typeof CancelFundingRequestDto>;

// ---- reads --------------------------------------------------------------------------
export const FUNDING_REQUEST_STATUSES = ["PENDING", "APPROVED", "REJECTED", "CANCELLED", "EXPIRED"] as const;
export type FundingRequestStatus = (typeof FUNDING_REQUEST_STATUSES)[number];

export const ListFundingRequestsQuery = z
  .object({
    status: z.enum(FUNDING_REQUEST_STATUSES).optional(),
    billingAccountId: Uuid.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: Uuid.optional(),
  })
  .strict();
export type ListFundingRequestsInput = z.infer<typeof ListFundingRequestsQuery>;

/** Read projection (fixed fields; never a step-up grant id or idempotency key). */
export interface FundingRequestView {
  id: string;
  status: FundingRequestStatus;
  tenantId: string;
  billingAccountId: string;
  currency: Currency;
  amountMinor: string;
  bankReference: string;
  valueDate: string;
  detailsHash: string;
  requesterUserId: string;
  expiresAt: string;
  decidedByUserId: string | null;
  decisionReasonCode: string | null;
  decidedAt: string | null;
  ledgerTransactionId: string | null;
  createdAt: string;
}

export interface FundingRequestCreated {
  id: string;
  status: FundingRequestStatus;
  detailsHash: string;
  expiresAt: string;
  replayed: boolean;
}

export interface FundingRequestDecision {
  id: string;
  status: FundingRequestStatus;
  decidedAt: string | null;
  /** Present on approval: the ONE ledger transaction the approval posted. */
  ledgerTransactionId?: string;
}

// ---- refusals (ADR-0026 F10) ----------------------------------------------------------
export const FUNDING_DENIED_REASON_CODES = [
  "PLATFORM_REQUIRED",
  "PERMISSION_DENIED",
  "STEP_UP_REQUIRED",
  "ACTOR_INELIGIBLE",
  "INVALID_REQUEST",
  "ACCOUNT_NOT_FOUND",
  "ACCOUNT_NOT_FUNDABLE",
  "ACCOUNT_STATUS_NOT_ALLOWED",
  "NOT_FOUND",
  "ALREADY_DECIDED",
  "IDEMPOTENCY_CONFLICT",
  "DUPLICATE_BANK_REFERENCE",
  "STALE_APPROVAL",
  "REQUEST_EXPIRED",
  "OPERATION_UNAVAILABLE",
  "SEPARATION_OF_DUTIES",
  "REQUESTER_INELIGIBLE",
  "NOT_REQUESTER",
] as const;
export type FundingDeniedReason = (typeof FUNDING_DENIED_REASON_CODES)[number];

export const FUNDING_REFUSAL_STATUS: Readonly<Record<FundingDeniedReason, 400 | 403 | 404 | 409 | 422>> = {
  PLATFORM_REQUIRED: 403,
  PERMISSION_DENIED: 403,
  STEP_UP_REQUIRED: 403,
  ACTOR_INELIGIBLE: 403,
  INVALID_REQUEST: 422,
  ACCOUNT_NOT_FOUND: 404,
  ACCOUNT_NOT_FUNDABLE: 422,
  ACCOUNT_STATUS_NOT_ALLOWED: 409,
  NOT_FOUND: 404,
  ALREADY_DECIDED: 409,
  IDEMPOTENCY_CONFLICT: 409,
  DUPLICATE_BANK_REFERENCE: 409,
  STALE_APPROVAL: 409,
  REQUEST_EXPIRED: 409,
  OPERATION_UNAVAILABLE: 409,
  SEPARATION_OF_DUTIES: 403,
  REQUESTER_INELIGIBLE: 409,
  NOT_REQUESTER: 403,
};

/** SQLSTATEs raised by billing.prepaid_funding_* (migration 20261201120000) → refusal reason. */
export const FUNDING_SQLSTATE_REFUSAL: Readonly<Record<string, FundingDeniedReason>> = {
  FN001: "ACTOR_INELIGIBLE",
  FN002: "PERMISSION_DENIED",
  FN003: "STEP_UP_REQUIRED",
  FN004: "INVALID_REQUEST",
  FN005: "ACCOUNT_NOT_FOUND",
  FN006: "ACCOUNT_NOT_FUNDABLE",
  FN007: "ACCOUNT_STATUS_NOT_ALLOWED",
  FN008: "NOT_FOUND",
  FN009: "ALREADY_DECIDED",
  FN010: "IDEMPOTENCY_CONFLICT",
  FN011: "DUPLICATE_BANK_REFERENCE",
  FN012: "STALE_APPROVAL",
  FN013: "REQUEST_EXPIRED",
  FN014: "OPERATION_UNAVAILABLE",
  FN020: "SEPARATION_OF_DUTIES",
  FN021: "REQUESTER_INELIGIBLE",
  FN022: "NOT_REQUESTER",
};

export function fundingErrorCode(reason: FundingDeniedReason): string {
  return reason.toLowerCase();
}

/** Interactive-transaction bounds for a funding action (ms). The definers set lock_timeout 2s. */
export const FUNDING_TX_TIMEOUT_MS = 10_000;
export const FUNDING_TX_MAX_WAIT_MS = 5_000;
export const FUNDING_READ_STATEMENT_TIMEOUT_MS = 5_000;

// ---- financial audit metadata (DENIED only; ALLOWED events are written by the definers) ----
export const FundingDeniedDetailsSchema = z
  .object({
    requestId: Uuid.optional(),
    billingAccountId: Uuid.optional(),
    currency: z.nativeEnum(Currency).optional(),
    actorVerified: z.literal(false).optional(),
  })
  .strict();
export type FundingDeniedDetails = z.infer<typeof FundingDeniedDetailsSchema>;

/** No ALLOWED reason code is approved for the TypeScript writer: FA006 reserves them to the definers. */
export const FUNDING_ALLOWED_REASON_CODES: readonly string[] = [];

// ---- out-of-band confirmation (ADR-0026 F9) -----------------------------------------
export const CONFIRMATION_TTL_SECONDS = 300;
export const CONFIRMATION_MAX_ATTEMPTS = 5;
export const CONFIRMATION_CODE_PATTERN = /^\d{8}$/;
/** At most this many confirmations per user in the rolling window. */
export const CONFIRMATION_RATE_LIMIT = 10;
export const CONFIRMATION_RATE_WINDOW_SECONDS = 15 * 60;

export const BeginConfirmationDto = z
  .object({
    purpose: z.enum([FUNDING_REQUEST_OPERATION, FUNDING_APPROVE_OPERATION]),
    /** The immutable details of the protected request (same as the step-up `operation`). */
    operation: z.record(z.unknown()),
  })
  .strict();
export type BeginConfirmationInput = z.infer<typeof BeginConfirmationDto>;

export interface ConfirmationStarted {
  confirmationId: string;
  expiresAt: string;
  /** Where the code was sent, masked (never the code). */
  channel: "EMAIL";
  destinationHint: string;
}
