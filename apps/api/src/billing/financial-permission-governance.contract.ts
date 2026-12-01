import { z } from "zod";
import { StepUpAttestationSchema } from "./billing-account-provisioning.contract";

/**
 * Financial permission governance contract (Phase 13-3B, ADR-0024): the
 * maker-checker workflow that is the ONLY runtime path to an effective
 * `billing.*` permission. Pure values and schemas shared by the service, the
 * controllers, the financial-audit catalog and tests. The SECURITY DEFINER
 * functions billing.fin_gov_* (migration 20261130210000) re-check every format,
 * the actor, the step-up grant and separation of duties.
 */

// ---- permissions (all wildcard-excluded; effective only via an ACTIVE assignment + MFA) ----
export const GOVERNANCE_REQUEST_PERMISSION = "billing.governance.request";
export const GOVERNANCE_APPROVE_PERMISSION = "billing.governance.approve";
export const GOVERNANCE_REVOKE_PERMISSION = "billing.governance.revoke";
export const GOVERNANCE_READ_PERMISSION = "billing.governance.read";

// ---- operations = step-up purposes = financial-audit operation names ---------------
export const FIN_PERM_REQUEST_OPERATION = "financial_permission.request";
export const FIN_PERM_APPROVE_OPERATION = "financial_permission.approve";
export const FIN_PERM_REJECT_OPERATION = "financial_permission.reject";
export const FIN_PERM_CANCEL_OPERATION = "financial_permission.cancel";
export const FIN_PERM_REVOKE_OPERATION = "financial_permission.revoke";

export type GovernanceOperation =
  | typeof FIN_PERM_REQUEST_OPERATION
  | typeof FIN_PERM_APPROVE_OPERATION
  | typeof FIN_PERM_REJECT_OPERATION
  | typeof FIN_PERM_CANCEL_OPERATION
  | typeof FIN_PERM_REVOKE_OPERATION;

/** The governance key each operation requires (mirrors billing.fin_gov_actor_check callers). */
export const GOVERNANCE_OPERATION_PERMISSION: Readonly<Record<GovernanceOperation, string>> = {
  [FIN_PERM_REQUEST_OPERATION]: GOVERNANCE_REQUEST_PERMISSION,
  [FIN_PERM_APPROVE_OPERATION]: GOVERNANCE_APPROVE_PERMISSION,
  [FIN_PERM_REJECT_OPERATION]: GOVERNANCE_APPROVE_PERMISSION,
  [FIN_PERM_CANCEL_OPERATION]: GOVERNANCE_REQUEST_PERMISSION,
  [FIN_PERM_REVOKE_OPERATION]: GOVERNANCE_REVOKE_PERMISSION,
};

// ---- formats (mirror the migration CHECKs) ----------------------------------------
export const GOVERNED_PERMISSION_KEY_PATTERN = /^billing\.[a-z_]+(\.[a-z_]+)+$/;
export const GOVERNANCE_REASON_CODE_PATTERN = /^[A-Z][A-Z0-9_]{2,63}$/;
export const GOVERNANCE_IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{16,128}$/;
export const DETAILS_HASH_PATTERN = /^v1:[0-9a-f]{64}$/;
export const JUSTIFICATION_MIN = 10;
export const JUSTIFICATION_MAX = 1000;

/** Statement timeout applied inside every governance read transaction (ms). */
export const GOVERNANCE_READ_STATEMENT_TIMEOUT_MS = 5_000;
/** Interactive-transaction bounds for a governance action (ms). Row locks are FOR UPDATE on one request / assignment. */
export const GOVERNANCE_TX_TIMEOUT_MS = 10_000;
export const GOVERNANCE_TX_MAX_WAIT_MS = 5_000;
/** SQLSTATEs / Prisma codes meaning "contention, retry later" (503, not a refusal). */
export const GOVERNANCE_TRANSIENT_SQLSTATES: ReadonlySet<string> = new Set(["40001", "40P01", "55P03"]);

const Uuid = z.string().uuid();
const StepUpGrantId = Uuid;
const PermissionKey = z.string().max(128).regex(GOVERNED_PERMISSION_KEY_PATTERN);
const ReasonCode = z.string().regex(GOVERNANCE_REASON_CODE_PATTERN);

/** Free-text justification: trimmed, 10–1000 characters, no control characters. */
export const JustificationSchema = z
  .string()
  .trim()
  .min(JUSTIFICATION_MIN)
  .max(JUSTIFICATION_MAX)
  // eslint-disable-next-line no-control-regex
  .refine((s) => !/[\u0000-\u001f\u007f-\u009f]/.test(s), "justification must not contain control characters");

// ---- request bodies -----------------------------------------------------------------
export const CreateFinancialPermissionRequestDto = z
  .object({
    subjectMembershipId: Uuid,
    permissionKey: PermissionKey,
    reasonCode: ReasonCode,
    justification: JustificationSchema,
    idempotencyKey: z.string().regex(GOVERNANCE_IDEMPOTENCY_KEY_PATTERN),
    /** A fresh single-use step-up grant for purpose financial_permission.request. */
    stepUpGrantId: StepUpGrantId,
    /** The authn step-up attestation returned with that grant (ADR-0025 I4). */
    stepUpAttestation: StepUpAttestationSchema,
  })
  .strict();
export type CreateFinancialPermissionRequestInput = z.infer<typeof CreateFinancialPermissionRequestDto>;

export const ApproveFinancialPermissionRequestDto = z
  .object({
    /** The detailsHash the checker reviewed; any other binding is refused as stale. */
    expectedDetailsHash: z.string().regex(DETAILS_HASH_PATTERN),
    /** A fresh single-use step-up grant for purpose financial_permission.approve. */
    stepUpGrantId: StepUpGrantId,
    /** The authn step-up attestation returned with that grant (ADR-0025 I4). */
    stepUpAttestation: StepUpAttestationSchema,
  })
  .strict();
export type ApproveFinancialPermissionRequestInput = z.infer<typeof ApproveFinancialPermissionRequestDto>;

export const RejectFinancialPermissionRequestDto = z
  .object({
    reasonCode: ReasonCode,
    /** A fresh single-use step-up grant for purpose financial_permission.reject. */
    stepUpGrantId: StepUpGrantId,
    /** The authn step-up attestation returned with that grant (ADR-0025 I4). */
    stepUpAttestation: StepUpAttestationSchema,
  })
  .strict();
export type RejectFinancialPermissionRequestInput = z.infer<typeof RejectFinancialPermissionRequestDto>;

export const CancelFinancialPermissionRequestDto = z
  .object({
    /** A fresh single-use step-up grant for purpose financial_permission.cancel. */
    stepUpGrantId: StepUpGrantId,
    /** The authn step-up attestation returned with that grant (ADR-0025 I4). */
    stepUpAttestation: StepUpAttestationSchema,
  })
  .strict();
export type CancelFinancialPermissionRequestInput = z.infer<typeof CancelFinancialPermissionRequestDto>;

export const RevokeFinancialPermissionAssignmentDto = z
  .object({
    reasonCode: ReasonCode,
    /** A fresh single-use step-up grant for purpose financial_permission.revoke. */
    stepUpGrantId: StepUpGrantId,
    /** The authn step-up attestation returned with that grant (ADR-0025 I4). */
    stepUpAttestation: StepUpAttestationSchema,
  })
  .strict();
export type RevokeFinancialPermissionAssignmentInput = z.infer<typeof RevokeFinancialPermissionAssignmentDto>;

// ---- list queries (keyset on UUIDv7 ids, newest first; limit 1..100, default 25) -----
export const REQUEST_STATUSES = ["PENDING", "APPROVED", "REJECTED", "CANCELLED", "EXPIRED"] as const;
export type FinancialPermissionRequestStatus = (typeof REQUEST_STATUSES)[number];
export const ASSIGNMENT_STATUSES = ["ACTIVE", "REVOKED"] as const;
export type FinancialPermissionAssignmentStatus = (typeof ASSIGNMENT_STATUSES)[number];

const Limit = z.coerce.number().int().min(1).max(100).default(25);
const Cursor = Uuid.optional();

export const ListFinancialPermissionRequestsQuery = z
  .object({ status: z.enum(REQUEST_STATUSES).optional(), limit: Limit, cursor: Cursor })
  .strict();
export type ListFinancialPermissionRequestsInput = z.infer<typeof ListFinancialPermissionRequestsQuery>;

export const ListFinancialPermissionAssignmentsQuery = z
  .object({
    status: z.enum(ASSIGNMENT_STATUSES).optional(),
    userId: Uuid.optional(),
    permissionKey: PermissionKey.optional(),
    limit: Limit,
    cursor: Cursor,
  })
  .strict();
export type ListFinancialPermissionAssignmentsInput = z.infer<typeof ListFinancialPermissionAssignmentsQuery>;

// ---- response projections (fixed field lists; never a step-up grant id or idempotency key) ----
export interface FinancialPermissionRequestCreated {
  id: string;
  status: FinancialPermissionRequestStatus;
  detailsHash: string;
  expiresAt: string;
  /** true when this request replayed an earlier identical request (same idempotencyKey). */
  replayed: boolean;
}

export interface FinancialPermissionRequestDecision {
  id: string;
  status: FinancialPermissionRequestStatus;
  /** Present on approval: the ACTIVE assignment the approval created. */
  assignmentId?: string;
}

export interface FinancialPermissionAssignmentRevoked {
  id: string;
  status: "REVOKED";
}

export interface FinancialPermissionRequestView {
  id: string;
  status: FinancialPermissionRequestStatus;
  permissionKey: string;
  reasonCode: string;
  justification: string;
  detailsHash: string;
  requesterUserId: string;
  requesterTenantId: string;
  requesterMembershipId: string;
  subjectMembershipId: string;
  subjectUserId: string;
  subjectTenantId: string;
  expiresAt: string;
  decidedByUserId: string | null;
  decisionReasonCode: string | null;
  decidedAt: string | null;
  assignmentId: string | null;
  createdAt: string;
}

export interface FinancialPermissionAssignmentView {
  id: string;
  membershipId: string;
  userId: string;
  tenantId: string;
  permissionKey: string;
  kind: string;
  status: FinancialPermissionAssignmentStatus;
  requestId: string | null;
  grantedAt: string;
  revokedAt: string | null;
  revokedByUserId: string | null;
  revocationKind: string | null;
  revocationReasonCode: string | null;
}

// ---- refusals: financial-audit DENIED reason codes + HTTP mapping -------------------
export const GOVERNANCE_DENIED_REASON_CODES = [
  "PLATFORM_REQUIRED",
  "PERMISSION_DENIED",
  "STEP_UP_REQUIRED",
  "ACTOR_INELIGIBLE",
  "INVALID_REQUEST",
  "IDEMPOTENCY_CONFLICT",
  "PERMISSION_NOT_GRANTABLE",
  "SUBJECT_INELIGIBLE",
  "ALREADY_ASSIGNED",
  "REQUEST_CONFLICT",
  "NOT_FOUND",
  "ALREADY_DECIDED",
  "STALE_APPROVAL",
  "SEPARATION_OF_DUTIES",
  "RECIPROCAL_GRANT",
  "REQUESTER_INELIGIBLE",
  "NOT_REQUESTER",
  "REQUEST_EXPIRED",
] as const;
export type GovernanceDeniedReason = (typeof GOVERNANCE_DENIED_REASON_CODES)[number];

/**
 * HTTP status per refusal. The problem body carries a stable lower-case `code`
 * (the reason code lower-cased, e.g. `request_expired`, `step_up_required`).
 */
export const GOVERNANCE_REFUSAL_STATUS: Readonly<Record<GovernanceDeniedReason, 400 | 403 | 404 | 409 | 422>> = {
  PLATFORM_REQUIRED: 403,
  PERMISSION_DENIED: 403,
  STEP_UP_REQUIRED: 403,
  ACTOR_INELIGIBLE: 403,
  INVALID_REQUEST: 400,
  IDEMPOTENCY_CONFLICT: 409,
  PERMISSION_NOT_GRANTABLE: 422,
  SUBJECT_INELIGIBLE: 422,
  ALREADY_ASSIGNED: 409,
  REQUEST_CONFLICT: 409,
  NOT_FOUND: 404,
  ALREADY_DECIDED: 409,
  STALE_APPROVAL: 409,
  SEPARATION_OF_DUTIES: 403,
  RECIPROCAL_GRANT: 403,
  REQUESTER_INELIGIBLE: 409,
  NOT_REQUESTER: 403,
  REQUEST_EXPIRED: 409,
};

/** SQLSTATEs raised by billing.fin_gov_* (migration 20261130210000) → refusal reason. */
export const GOVERNANCE_SQLSTATE_REFUSAL: Readonly<Record<string, GovernanceDeniedReason>> = {
  FG001: "ACTOR_INELIGIBLE",
  FG002: "PERMISSION_DENIED",
  FG003: "STEP_UP_REQUIRED",
  FG005: "INVALID_REQUEST",
  FG006: "IDEMPOTENCY_CONFLICT",
  FG010: "PERMISSION_NOT_GRANTABLE",
  FG011: "SUBJECT_INELIGIBLE",
  FG012: "ALREADY_ASSIGNED",
  FG013: "REQUEST_CONFLICT",
  FG014: "NOT_FOUND",
  FG015: "ALREADY_DECIDED",
  FG016: "STALE_APPROVAL",
  FG020: "SEPARATION_OF_DUTIES",
  FG021: "RECIPROCAL_GRANT",
  FG022: "REQUESTER_INELIGIBLE",
  FG023: "NOT_REQUESTER",
};

/** Stable machine code carried in the problem body. */
export function governanceErrorCode(reason: GovernanceDeniedReason): string {
  return reason.toLowerCase();
}

// ---- financial audit metadata (DENIED only; strict, server-derived) -----------------
/**
 * Typed details of a DENIED governance event. ALLOWED governance evidence is the
 * immutable FinancialPermissionEvent written by the definer function in the same
 * transaction (FG090), so the financial-audit catalog approves NO ALLOWED reason
 * code for these operations.
 */
export const GovernanceDeniedDetailsSchema = z
  .object({
    requestId: Uuid.optional(),
    assignmentId: Uuid.optional(),
    subjectMembershipId: Uuid.optional(),
    permissionKey: PermissionKey.optional(),
    /** ADR-0025 I4: false when the refusal happened before the actor was verified by an attestation. */
    actorVerified: z.literal(false).optional(),
  })
  .strict();
export type GovernanceDeniedDetails = z.infer<typeof GovernanceDeniedDetailsSchema>;

export const GOVERNANCE_ALLOWED_REASON_CODES: readonly string[] = [];
