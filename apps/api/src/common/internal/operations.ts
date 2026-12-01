import { z } from "zod";
import { STEP_UP_PURPOSE_PATTERN } from "@/common/step-up";
import { ProvisionBillingAccountDto } from "@/billing/billing-account-provisioning.contract";
import { TransitionBillingAccountDto } from "@/billing/billing-account-lifecycle.contract";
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
export const AUTHN_OPERATIONS = ["mfa.enroll", "mfa.enable", "mfa.disable", "mfa.verify_login", "step_up.issue"] as const;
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
