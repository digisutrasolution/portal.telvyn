import { z } from "zod";
import { STEP_UP_PURPOSE_PATTERN } from "@/common/step-up";
import { ProvisionBillingAccountDto } from "@/billing/billing-account-provisioning.contract";
import { TransitionBillingAccountDto } from "@/billing/billing-account-lifecycle.contract";
import {
  ApproveFundingRequestDto,
  CancelFundingRequestDto,
  CreateFundingRequestDto,
  ListFundingRequestsQuery,
  RejectFundingRequestDto,
} from "@/billing/prepaid-funding.contract";
import {
  DecideMatchDto,
  DecideReceivingAccountDto,
  DecideReopenDto,
  DecideResolutionDto,
  ImportStatementDto,
  OpenExceptionDto,
  ProposeMatchDto,
  ProposeReceivingAccountDto,
  ProposeReopenDto,
  ProposeResolutionDto,
} from "@/billing/bank-reconciliation.contract";
import {
  ApproveFinancialPermissionRequestDto,
  CancelFinancialPermissionRequestDto,
  CreateFinancialPermissionRequestDto,
  ListFinancialPermissionAssignmentsQuery,
  ListFinancialPermissionRequestsQuery,
  RejectFinancialPermissionRequestDto,
  RevokeFinancialPermissionAssignmentDto,
} from "@/billing/financial-permission-governance.contract";

/**
 * The internal operations (ADR-0025 I6/I7) and their STRICT request schemas,
 * shared by the general API's client and the callee controllers. No other
 * operation exists as a route.
 *
 * The actor fields are the general API's ASSERTION of who is calling (it remains
 * the session authority, RR-4): the authentication service still requires proof
 * of the authenticator (a code) and the financial service still requires a valid
 * step-up attestation for every write and re-derives authority from the database.
 */
export const AUTHN_OPERATIONS = [
  "mfa.enroll",
  "mfa.enable",
  "mfa.disable",
  "mfa.verify_login",
  "step_up.issue",
  // ADR-0026 F9: start an out-of-band confirmation for a money-moving purpose.
  "step_up.confirm_begin",
] as const;
export type AuthnOperation = (typeof AUTHN_OPERATIONS)[number];

export const FINANCE_OPERATIONS = [
  "billing_account.provision",
  "billing_account.transition",
  "financial_permission.request",
  "financial_permission.approve",
  "financial_permission.reject",
  "financial_permission.cancel",
  "financial_permission.revoke",
  // Governance READS (deviation from ADR-0025 I7, see finance/finance-internal.controller.ts):
  // the governance tables are readable only by telvyn_finance; there is no
  // telvyn_app SECURITY DEFINER read function for them.
  "financial_permission.list_requests",
  "financial_permission.get_request",
  "financial_permission.list_assignments",
  // Phase 13-3C prepaid manual funding (ADR-0026 F11). Reads go through finance for the
  // same reason as governance: telvyn_app holds no privilege on PrepaidFundingRequest.
  "prepaid_funding.request",
  "prepaid_funding.approve",
  "prepaid_funding.reject",
  "prepaid_funding.cancel",
  "prepaid_funding.list",
  "prepaid_funding.get",
  // Phase 13-3E bank reconciliation writes (ADR-0028). Reads run in the general API through
  // telvyn_app SECURITY DEFINER read functions (billing.bank_recon_*_read).
  "bank_recon.account_propose",
  "bank_recon.account_decide",
  "bank_recon.import_preview",
  "bank_recon.import",
  "bank_recon.match_propose",
  "bank_recon.match_decide",
  "bank_recon.reopen_propose",
  "bank_recon.reopen_decide",
  "bank_recon.exception_open",
  "bank_recon.exception_propose",
  "bank_recon.exception_decide",
] as const;
export type FinanceOperation = (typeof FINANCE_OPERATIONS)[number];

/** Internal route prefix on authn and finance. */
export const INTERNAL_ROUTE_PREFIX = "internal/v1";

const Uuid = z.string().uuid();
const TotpCode = z.string().regex(/^\d{6}$/);
const LoginCode = z.string().trim().min(6).max(32);
const IdempotencyKeyRaw = z.string().max(256).nullable();
const CorrelationId = z.string().regex(/^[A-Za-z0-9\-_.:]{1,128}$/).nullable();

// ---- authn ------------------------------------------------------------------------------
export const MfaEnrollRequest = z.object({ userId: Uuid }).strict();
export const MfaEnableRequest = z.object({ userId: Uuid, code: TotpCode }).strict();
export const MfaDisableRequest = z.object({ userId: Uuid, code: LoginCode }).strict();
export const MfaVerifyLoginRequest = z.object({ userId: Uuid, code: LoginCode }).strict();
export const StepUpIssueRequest = z
  .object({
    userId: Uuid,
    sessionId: Uuid,
    tenantId: Uuid,
    purpose: z.string().regex(STEP_UP_PURPOSE_PATTERN),
    /** The immutable details of the protected request (validated per purpose). */
    operation: z.record(z.unknown()),
    code: TotpCode,
    /** ADR-0026 F9: required (both) for a money-moving purpose, absent otherwise. */
    confirmationId: Uuid.optional(),
    confirmationCode: z.string().regex(/^\d{8}$/).optional(),
  })
  .strict()
  .refine((v) => (v.confirmationId === undefined) === (v.confirmationCode === undefined), "confirmationId and confirmationCode go together");

export const StepUpConfirmBeginRequest = z
  .object({
    userId: Uuid,
    sessionId: Uuid,
    tenantId: Uuid,
    purpose: z.string().regex(STEP_UP_PURPOSE_PATTERN),
    operation: z.record(z.unknown()),
  })
  .strict();

export interface MfaEnrollResponse {
  otpauthUri: string;
}
export interface MfaEnableResponse {
  recoveryCodes: string[];
}
export interface MfaVerifyLoginResponse {
  ok: boolean;
}
export interface StepUpConfirmBeginResponse {
  confirmationId: string;
  expiresAt: string;
  channel: "EMAIL";
  destinationHint: string;
}
export interface StepUpIssueResponse {
  grantId: string;
  expiresAt: string;
  attestation: string;
}
/** Body of an authn step-up refusal (403): the reason is for telemetry only, never public. */
export const StepUpRefusalBody = z.object({ code: z.literal("step_up_failed"), reason: z.string() }).passthrough();

// ---- finance -----------------------------------------------------------------------------
/** The general API's assertion of the actor; finance re-derives authority from the DB. */
export const AssertedActor = z.object({ userId: Uuid, sessionId: Uuid, tenantId: Uuid }).strict();
export type AssertedActor = z.infer<typeof AssertedActor>;

export const ProvisionInternalRequest = z
  .object({ actor: AssertedActor, request: ProvisionBillingAccountDto, idempotencyKey: IdempotencyKeyRaw, correlationId: CorrelationId })
  .strict();

export const TransitionInternalRequest = z
  .object({
    actor: AssertedActor,
    billingAccountId: Uuid,
    request: TransitionBillingAccountDto,
    idempotencyKey: IdempotencyKeyRaw,
    correlationId: CorrelationId,
  })
  .strict();

export const GovernanceRequestInternal = z
  .object({ actor: AssertedActor, request: CreateFinancialPermissionRequestDto, correlationId: CorrelationId })
  .strict();

export const GovernanceApproveInternal = z
  .object({ actor: AssertedActor, requestId: Uuid, request: ApproveFinancialPermissionRequestDto, correlationId: CorrelationId })
  .strict();

export const GovernanceRejectInternal = z
  .object({ actor: AssertedActor, requestId: Uuid, request: RejectFinancialPermissionRequestDto, correlationId: CorrelationId })
  .strict();

export const GovernanceCancelInternal = z
  .object({ actor: AssertedActor, requestId: Uuid, request: CancelFinancialPermissionRequestDto, correlationId: CorrelationId })
  .strict();

export const GovernanceRevokeInternal = z
  .object({ actor: AssertedActor, assignmentId: Uuid, request: RevokeFinancialPermissionAssignmentDto, correlationId: CorrelationId })
  .strict();

export const GovernanceListRequestsInternal = z
  .object({ actor: AssertedActor, query: ListFinancialPermissionRequestsQuery })
  .strict();

export const GovernanceGetRequestInternal = z.object({ actor: AssertedActor, requestId: Uuid }).strict();

export const GovernanceListAssignmentsInternal = z
  .object({ actor: AssertedActor, query: ListFinancialPermissionAssignmentsQuery })
  .strict();

/**
 * Operational audit (security telemetry) the GENERAL API writes after a finance
 * operation: the finance process holds no telvyn_app credential, so it returns
 * what is needed and the api controller logs it with its own request context.
 */
export interface TelemetryRecord {
  action: string;
  resource: string;
  resourceId?: string;
  metadata: Record<string, unknown>;
}

/** Successful finance response: the public result, the HTTP status and the telemetry to log. */
export interface FinanceResult<T> {
  status: number;
  result: T;
  telemetry: TelemetryRecord | null;
}

/** Internal error body. `title` / `problemCode` are present only for public-safe business refusals. */
export interface InternalErrorBody {
  code: string;
  title?: string;
  problemCode?: string;
  reason?: string;
}

// ---- prepaid funding (ADR-0026 F11) -----------------------------------------------------
export const FundingCreateInternal = z
  .object({ actor: AssertedActor, request: CreateFundingRequestDto, correlationId: CorrelationId })
  .strict();
export const FundingApproveInternal = z
  .object({ actor: AssertedActor, requestId: Uuid, request: ApproveFundingRequestDto, correlationId: CorrelationId })
  .strict();
export const FundingRejectInternal = z
  .object({ actor: AssertedActor, requestId: Uuid, request: RejectFundingRequestDto, correlationId: CorrelationId })
  .strict();
export const FundingCancelInternal = z
  .object({ actor: AssertedActor, requestId: Uuid, request: CancelFundingRequestDto, correlationId: CorrelationId })
  .strict();
export const FundingListInternal = z.object({ actor: AssertedActor, query: ListFundingRequestsQuery }).strict();
export const FundingGetInternal = z.object({ actor: AssertedActor, requestId: Uuid }).strict();

// ---- bank reconciliation (ADR-0028) ------------------------------------------------------
export const ReconAccountProposeInternal = z
  .object({ actor: AssertedActor, request: ProposeReceivingAccountDto, correlationId: CorrelationId })
  .strict();
export const ReconAccountDecideInternal = z
  .object({ actor: AssertedActor, receivingAccountId: Uuid, request: DecideReceivingAccountDto, correlationId: CorrelationId })
  .strict();
export const ReconImportInternal = z.object({ actor: AssertedActor, request: ImportStatementDto, correlationId: CorrelationId }).strict();
export const ReconMatchProposeInternal = z.object({ actor: AssertedActor, request: ProposeMatchDto, correlationId: CorrelationId }).strict();
export const ReconMatchDecideInternal = z
  .object({ actor: AssertedActor, matchId: Uuid, request: DecideMatchDto, correlationId: CorrelationId })
  .strict();
export const ReconReopenProposeInternal = z
  .object({ actor: AssertedActor, matchId: Uuid, request: ProposeReopenDto, correlationId: CorrelationId })
  .strict();
export const ReconReopenDecideInternal = z
  .object({ actor: AssertedActor, matchId: Uuid, request: DecideReopenDto, correlationId: CorrelationId })
  .strict();
export const ReconExceptionOpenInternal = z.object({ actor: AssertedActor, request: OpenExceptionDto, correlationId: CorrelationId }).strict();
export const ReconExceptionProposeInternal = z
  .object({ actor: AssertedActor, exceptionId: Uuid, request: ProposeResolutionDto, correlationId: CorrelationId })
  .strict();
export const ReconExceptionDecideInternal = z
  .object({ actor: AssertedActor, exceptionId: Uuid, request: DecideResolutionDto, correlationId: CorrelationId })
  .strict();
