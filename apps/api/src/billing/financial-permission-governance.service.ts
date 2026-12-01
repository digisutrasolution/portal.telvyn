import {
  ForbiddenException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import type { RequestContext } from "@/common/request-context";
import type { TenantContext } from "@/authz/tenant-context";
import { FinancePrismaService } from "@/infra/trust-prisma.service";
import { runInTrackedTransaction } from "@/infra/tracked-transaction";
import { StepUpError } from "@/common/step-up";
import { tryOperationDigest } from "@/common/operation-digest";
import { AttestationError } from "@/common/internal/step-up-attestation";
import type { TelemetryRecord } from "@/common/internal/operations";
import { StepUpConsumer } from "@/finance/step-up-consumer";
import { StepUpAttestationVerifier } from "@/finance/finance-actor";
import { FinancialAuditDenialRecorder } from "./financial-audit.writer";
import { financialReadErrorKind, financialReadHttpError } from "./financial-read.errors";
import { pageOf, type Page } from "./financial-read.contract";
import {
  FIN_PERM_APPROVE_OPERATION,
  FIN_PERM_CANCEL_OPERATION,
  FIN_PERM_REJECT_OPERATION,
  FIN_PERM_REQUEST_OPERATION,
  FIN_PERM_REVOKE_OPERATION,
  GOVERNANCE_OPERATION_PERMISSION,
  GOVERNANCE_READ_PERMISSION,
  GOVERNANCE_READ_STATEMENT_TIMEOUT_MS,
  GOVERNANCE_REFUSAL_STATUS,
  GOVERNANCE_SQLSTATE_REFUSAL,
  GOVERNANCE_TRANSIENT_SQLSTATES,
  GOVERNANCE_TX_MAX_WAIT_MS,
  GOVERNANCE_TX_TIMEOUT_MS,
  governanceErrorCode,
  type ApproveFinancialPermissionRequestInput,
  type CancelFinancialPermissionRequestInput,
  type CreateFinancialPermissionRequestInput,
  type FinancialPermissionAssignmentRevoked,
  type FinancialPermissionAssignmentStatus,
  type FinancialPermissionAssignmentView,
  type FinancialPermissionRequestCreated,
  type FinancialPermissionRequestDecision,
  type FinancialPermissionRequestStatus,
  type FinancialPermissionRequestView,
  type GovernanceDeniedDetails,
  type GovernanceDeniedReason,
  type GovernanceOperation,
  type ListFinancialPermissionAssignmentsInput,
  type ListFinancialPermissionRequestsInput,
  type RejectFinancialPermissionRequestInput,
  type RevokeFinancialPermissionAssignmentInput,
} from "./financial-permission-governance.contract";

/** The server-derived caller: tenant context + the authenticated session id (JWT `sid`). */
export interface GovernanceCaller {
  ctx: TenantContext;
  sessionId: string;
  req: RequestContext;
  correlationId?: string | null;
}

/**
 * A governance result plus the operational audit record (security telemetry) the
 * general API writes for it — the financial service holds no telvyn_app identity.
 */
export interface GovernanceOutcome<T> {
  result: T;
  telemetry: TelemetryRecord;
}

/** The step-up evidence presented with a governance action (ADR-0025 I4). */
export interface GovernanceStepUp {
  stepUpGrantId: string;
  stepUpAttestation: string;
}

type CreateRow = { request_id: string; status: string; details_hash: string; expires_at: Date; replayed: boolean };
type ApproveRow = { request_id: string; status: string; assignment_id: string | null };
type DecisionRow = { request_id: string; status: string };
type RevokeRow = { assignment_id: string; status: string };

const REFUSAL_MESSAGES: Record<GovernanceDeniedReason, string> = {
  PLATFORM_REQUIRED: "Financial permission governance is restricted to the platform operator",
  PERMISSION_DENIED: "Missing the governance permission required for this action",
  STEP_UP_REQUIRED: "A valid step-up grant for this governance action is required",
  ACTOR_INELIGIBLE: "Financial permission governance requires an active, MFA-enabled platform member",
  INVALID_REQUEST: "Invalid financial permission governance request",
  IDEMPOTENCY_CONFLICT: "This idempotency key was already used for a different request",
  PERMISSION_NOT_GRANTABLE: "This permission cannot be granted through maker-checker",
  SUBJECT_INELIGIBLE: "The subject membership is not eligible for this permission",
  ALREADY_ASSIGNED: "The subject already holds this permission",
  REQUEST_CONFLICT: "A pending request already exists for this subject and permission",
  NOT_FOUND: "Not found",
  ALREADY_DECIDED: "This request or assignment is no longer open",
  STALE_APPROVAL: "The reviewed request details do not match the current request",
  SEPARATION_OF_DUTIES: "Separation of duties: the requester, the subject and the checker must be different people",
  RECIPROCAL_GRANT: "Reciprocal financial-authority grants are not allowed",
  REQUESTER_INELIGIBLE: "The requester no longer holds request authority",
  NOT_REQUESTER: "Only the requester may cancel a request",
  REQUEST_EXPIRED: "The request expired before this action and is now closed",
};

/** A refusal: the HTTP error (with a stable `code`) plus the financial-audit reason code. */
export class GovernanceRefusal extends Error {
  readonly http: HttpException;
  constructor(readonly reason: GovernanceDeniedReason) {
    super(reason);
    this.http = new HttpException(
      { message: REFUSAL_MESSAGES[reason], code: governanceErrorCode(reason) },
      GOVERNANCE_REFUSAL_STATUS[reason],
    );
  }
}
const refuse = (reason: GovernanceDeniedReason) => new GovernanceRefusal(reason);

/** PostgreSQL SQLSTATE from a Prisma raw-query error; P2034 (write conflict / deadlock) maps to 40001. */
export function governanceSqlstateOf(err: unknown): string | undefined {
  const e = err as { code?: string; meta?: { code?: string } } | null | undefined;
  if (e?.code === "P2010" && typeof e.meta?.code === "string") return e.meta.code;
  if (e?.code === "P2034") return "40001";
  return undefined;
}

const iso = (d: Date) => new Date(d).toISOString();
const isoOrNull = (d: Date | null) => (d ? iso(d) : null);

const REQUEST_VIEW_SELECT = {
  id: true,
  status: true,
  permissionKey: true,
  reasonCode: true,
  justification: true,
  detailsHash: true,
  requesterUserId: true,
  requesterTenantId: true,
  requesterMembershipId: true,
  subjectMembershipId: true,
  subjectUserId: true,
  subjectTenantId: true,
  expiresAt: true,
  decidedByUserId: true,
  decisionReasonCode: true,
  decidedAt: true,
  assignmentId: true,
  createdAt: true,
} satisfies Prisma.FinancialPermissionRequestSelect;
type RequestRecord = Prisma.FinancialPermissionRequestGetPayload<{ select: typeof REQUEST_VIEW_SELECT }>;

const ASSIGNMENT_VIEW_SELECT = {
  id: true,
  membershipId: true,
  userId: true,
  tenantId: true,
  permissionKey: true,
  kind: true,
  status: true,
  requestId: true,
  grantedAt: true,
  revokedAt: true,
  revokedByUserId: true,
  revocationKind: true,
  revocationReasonCode: true,
} satisfies Prisma.FinancialPermissionAssignmentSelect;
type AssignmentRecord = Prisma.FinancialPermissionAssignmentGetPayload<{ select: typeof ASSIGNMENT_VIEW_SELECT }>;

const requestView = (r: RequestRecord): FinancialPermissionRequestView => ({
  id: r.id,
  status: r.status as FinancialPermissionRequestStatus,
  permissionKey: r.permissionKey,
  reasonCode: r.reasonCode,
  justification: r.justification,
  detailsHash: r.detailsHash,
  requesterUserId: r.requesterUserId,
  requesterTenantId: r.requesterTenantId,
  requesterMembershipId: r.requesterMembershipId,
  subjectMembershipId: r.subjectMembershipId,
  subjectUserId: r.subjectUserId,
  subjectTenantId: r.subjectTenantId,
  expiresAt: iso(r.expiresAt),
  decidedByUserId: r.decidedByUserId,
  decisionReasonCode: r.decisionReasonCode,
  decidedAt: isoOrNull(r.decidedAt),
  assignmentId: r.assignmentId,
  createdAt: iso(r.createdAt),
});

const assignmentView = (a: AssignmentRecord): FinancialPermissionAssignmentView => ({
  id: a.id,
  membershipId: a.membershipId,
  userId: a.userId,
  tenantId: a.tenantId,
  permissionKey: a.permissionKey,
  kind: a.kind,
  status: a.status as FinancialPermissionAssignmentStatus,
  requestId: a.requestId,
  grantedAt: iso(a.grantedAt),
  revokedAt: isoOrNull(a.revokedAt),
  revokedByUserId: a.revokedByUserId,
  revocationKind: a.revocationKind,
  revocationReasonCode: a.revocationReasonCode,
});

/**
 * Financial permission governance — maker-checker (Phase 13-3B, ADR-0024).
 *
 * Every action is deny-by-default and checked twice: here (PLATFORM tenant +
 * the action's governance key, effective only through an ACTIVE assignment and
 * MFA) and again by the SECURITY DEFINER function, which re-verifies the actor
 * (FG001), the governance assignment (FG002), the step-up grant consumed in THIS
 * transaction for THIS purpose / user / tenant / live session (FG003) and
 * separation of duties (FG020 / FG021 / FG023).
 *
 * ONE tracked transaction on the financial identity (telvyn_finance): consume
 * the single-use step-up grant → call billing.fin_gov_* (which writes the
 * request / assignment change and its immutable FinancialPermissionEvent; a
 * deferred trigger refuses COMMIT without it, FG090). Any refusal rolls
 * everything back, including the grant consumption, and is recorded as a DENIED
 * financial audit event in its own transaction. The one exception is an expired
 * request: the function commits the EXPIRED transition (system event) and the
 * caller receives 409 `request_expired` after that commit.
 *
 * Reads run in a READ ONLY transaction on the same identity (it holds SELECT on
 * the governance tables), re-verify the caller's ACTIVE billing.governance.read
 * assignment inside that transaction, and are recorded in the operational
 * audit log. Projections never include step-up grant ids or idempotency keys.
 * TOTP codes and grant secrets are never logged or returned.
 */
@Injectable()
export class FinancialPermissionGovernanceService {
  private readonly logger = new Logger("FinancialPermissionGovernance");

  constructor(
    private readonly prisma: FinancePrismaService,
    private readonly stepUp: StepUpConsumer,
    private readonly attestations: StepUpAttestationVerifier,
    private readonly denials: FinancialAuditDenialRecorder,
  ) {}

  // ---- maker ------------------------------------------------------------------------

  async createRequest(
    caller: GovernanceCaller,
    input: CreateFinancialPermissionRequestInput,
  ): Promise<GovernanceOutcome<FinancialPermissionRequestCreated>> {
    const { ctx } = caller;
    const row = await this.execute<CreateRow>(
      caller,
      FIN_PERM_REQUEST_OPERATION,
      input,
      {
        subjectMembershipId: input.subjectMembershipId,
        permissionKey: input.permissionKey,
        reasonCode: input.reasonCode,
        justification: input.justification,
        idempotencyKey: input.idempotencyKey,
      },
      { subjectMembershipId: input.subjectMembershipId, permissionKey: input.permissionKey },
      input.idempotencyKey,
      (tx) => tx.$queryRaw<CreateRow[]>`
        SELECT * FROM billing.fin_gov_request_create(
          ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${caller.sessionId}::uuid, ${input.stepUpGrantId}::uuid,
          ${input.subjectMembershipId}::uuid, ${input.permissionKey}, ${input.reasonCode}, ${input.justification},
          ${input.idempotencyKey})`,
    );
    const result: FinancialPermissionRequestCreated = {
      id: row.request_id,
      status: row.status as FinancialPermissionRequestStatus,
      detailsHash: row.details_hash,
      expiresAt: iso(row.expires_at),
      replayed: row.replayed,
    };
    return {
      result,
      telemetry: {
        action: result.replayed ? "financial_permission.request_replayed" : "financial_permission.requested",
        resource: "financial_permission_request",
        resourceId: result.id,
        metadata: { permissionKey: input.permissionKey, subjectMembershipId: input.subjectMembershipId, reasonCode: input.reasonCode },
      },
    };
  }

  async cancelRequest(
    caller: GovernanceCaller,
    requestId: string,
    input: CancelFinancialPermissionRequestInput,
  ): Promise<GovernanceOutcome<FinancialPermissionRequestDecision>> {
    const { ctx } = caller;
    const row = await this.execute<DecisionRow>(caller, FIN_PERM_CANCEL_OPERATION, input, { requestId }, { requestId }, null, (tx) =>
      tx.$queryRaw<DecisionRow[]>`
        SELECT * FROM billing.fin_gov_request_cancel(
          ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${caller.sessionId}::uuid, ${input.stepUpGrantId}::uuid, ${requestId}::uuid)`,
    );
    return {
      result: { id: row.request_id, status: row.status as FinancialPermissionRequestStatus },
      telemetry: telemetry("financial_permission.request_cancelled", "financial_permission_request", row.request_id, {}),
    };
  }

  // ---- checker ----------------------------------------------------------------------

  async approveRequest(
    caller: GovernanceCaller,
    requestId: string,
    input: ApproveFinancialPermissionRequestInput,
  ): Promise<GovernanceOutcome<FinancialPermissionRequestDecision>> {
    const { ctx } = caller;
    const od = { requestId, expectedDetailsHash: input.expectedDetailsHash };
    const row = await this.execute<ApproveRow>(caller, FIN_PERM_APPROVE_OPERATION, input, od, { requestId }, null, (tx) =>
      tx.$queryRaw<ApproveRow[]>`
        SELECT * FROM billing.fin_gov_request_approve(
          ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${caller.sessionId}::uuid, ${input.stepUpGrantId}::uuid,
          ${requestId}::uuid, ${input.expectedDetailsHash})`,
    );
    if (!row.assignment_id) throw new InternalServerErrorException("The approval did not return its assignment");
    return {
      result: { id: row.request_id, status: row.status as FinancialPermissionRequestStatus, assignmentId: row.assignment_id },
      telemetry: telemetry("financial_permission.request_approved", "financial_permission_request", row.request_id, {
        assignmentId: row.assignment_id,
      }),
    };
  }

  async rejectRequest(
    caller: GovernanceCaller,
    requestId: string,
    input: RejectFinancialPermissionRequestInput,
  ): Promise<GovernanceOutcome<FinancialPermissionRequestDecision>> {
    const { ctx } = caller;
    const od = { requestId, reasonCode: input.reasonCode };
    const row = await this.execute<DecisionRow>(caller, FIN_PERM_REJECT_OPERATION, input, od, { requestId }, null, (tx) =>
      tx.$queryRaw<DecisionRow[]>`
        SELECT * FROM billing.fin_gov_request_reject(
          ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${caller.sessionId}::uuid, ${input.stepUpGrantId}::uuid,
          ${requestId}::uuid, ${input.reasonCode})`,
    );
    return {
      result: { id: row.request_id, status: row.status as FinancialPermissionRequestStatus },
      telemetry: telemetry("financial_permission.request_rejected", "financial_permission_request", row.request_id, {
        reasonCode: input.reasonCode,
      }),
    };
  }

  // ---- emergency revocation ---------------------------------------------------------

  async revokeAssignment(
    caller: GovernanceCaller,
    assignmentId: string,
    input: RevokeFinancialPermissionAssignmentInput,
  ): Promise<GovernanceOutcome<FinancialPermissionAssignmentRevoked>> {
    const { ctx } = caller;
    const od = { assignmentId, reasonCode: input.reasonCode };
    const row = await this.execute<RevokeRow>(caller, FIN_PERM_REVOKE_OPERATION, input, od, { assignmentId }, null, (tx) =>
      tx.$queryRaw<RevokeRow[]>`
        SELECT * FROM billing.fin_gov_assignment_revoke(
          ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${caller.sessionId}::uuid, ${input.stepUpGrantId}::uuid,
          ${assignmentId}::uuid, ${input.reasonCode})`,
    );
    if (row.status !== "REVOKED") throw new InternalServerErrorException("The revocation returned an unexpected status");
    return {
      result: { id: row.assignment_id, status: "REVOKED" },
      telemetry: telemetry("financial_permission.assignment_revoked", "financial_permission_assignment", row.assignment_id, {
        reasonCode: input.reasonCode,
      }),
    };
  }

  // ---- reads ------------------------------------------------------------------------

  async listRequests(
    caller: GovernanceCaller,
    q: ListFinancialPermissionRequestsInput,
  ): Promise<GovernanceOutcome<Page<FinancialPermissionRequestView>>> {
    const rows = await this.read(caller, (tx) =>
      tx.financialPermissionRequest.findMany({
        where: { ...(q.status ? { status: q.status } : {}), ...(q.cursor ? { id: { lt: q.cursor } } : {}) },
        orderBy: { id: "desc" },
        take: q.limit + 1,
        select: REQUEST_VIEW_SELECT,
      }),
    );
    const page = pageOf(rows.map(requestView), q.limit);
    return {
      result: page,
      telemetry: telemetry("financial_permission.requests_read", "financial_permission_request", undefined, {
        status: q.status ?? null,
        returned: page.items.length,
      }),
    };
  }

  /** `result` is null when the request does not exist (the general API logs the read, then answers 404). */
  async getRequest(caller: GovernanceCaller, id: string): Promise<GovernanceOutcome<FinancialPermissionRequestView | null>> {
    const row = await this.read(caller, (tx) => tx.financialPermissionRequest.findUnique({ where: { id }, select: REQUEST_VIEW_SELECT }));
    return {
      result: row ? requestView(row) : null,
      telemetry: telemetry("financial_permission.request_read", "financial_permission_request", id, { found: row !== null }),
    };
  }

  async listAssignments(
    caller: GovernanceCaller,
    q: ListFinancialPermissionAssignmentsInput,
  ): Promise<GovernanceOutcome<Page<FinancialPermissionAssignmentView>>> {
    const rows = await this.read(caller, (tx) =>
      tx.financialPermissionAssignment.findMany({
        where: {
          ...(q.status ? { status: q.status } : {}),
          ...(q.userId ? { userId: q.userId } : {}),
          ...(q.permissionKey ? { permissionKey: q.permissionKey } : {}),
          ...(q.cursor ? { id: { lt: q.cursor } } : {}),
        },
        orderBy: { id: "desc" },
        take: q.limit + 1,
        select: ASSIGNMENT_VIEW_SELECT,
      }),
    );
    const page = pageOf(rows.map(assignmentView), q.limit);
    return {
      result: page,
      telemetry: telemetry("financial_permission.assignments_read", "financial_permission_assignment", undefined, {
        status: q.status ?? null,
        userId: q.userId ?? null,
        permissionKey: q.permissionKey ?? null,
        returned: page.items.length,
      }),
    };
  }

  // ---- internals --------------------------------------------------------------------

  /**
   * Authorize, then run ONE tracked transaction: consume the step-up grant for
   * `operation`, call the definer function. Refusals are recorded as DENIED
   * financial audit events (own transaction) and surface as their HTTP error.
   */
  private async execute<T extends { status: string }>(
    caller: GovernanceCaller,
    operation: GovernanceOperation,
    stepUp: GovernanceStepUp,
    operationDetails: Record<string, unknown>,
    denialDetails: GovernanceDeniedDetails,
    idempotencyKey: string | null,
    call: (tx: Prisma.TransactionClient) => Promise<T[]>,
  ): Promise<T> {
    let actorVerified = false;
    try {
      const { ctx } = caller;
      const stepUpGrantId = stepUp.stepUpGrantId;
      if (ctx.tenantType !== "PLATFORM") throw refuse("PLATFORM_REQUIRED");
      if (!ctx.permissions.has(GOVERNANCE_OPERATION_PERMISSION[operation])) throw refuse("PERMISSION_DENIED");

      // ADR-0025 I4: the evidence must prove THIS action — digest recomputed from the request.
      const od = tryOperationDigest(operation, operationDetails);
      if (od === null) throw refuse("INVALID_REQUEST");
      try {
        this.attestations.verify(stepUp.stepUpAttestation, {
          userId: ctx.userId,
          sessionId: caller.sessionId,
          tenantId: ctx.tenantId,
          purpose: operation,
          operationDigest: od,
          grantId: stepUpGrantId,
        });
      } catch (e) {
        if (e instanceof AttestationError) throw refuse("STEP_UP_REQUIRED");
        throw e;
      }
      actorVerified = true;

      let row: T;
      try {
        row = await runInTrackedTransaction(
          this.prisma,
          async (tx) => {
            // Single-use step-up, consumed inside THIS transaction (rolled back on refusal).
            await this.stepUp.consume(
              stepUpGrantId,
              { userId: ctx.userId, sessionId: caller.sessionId, tenantId: ctx.tenantId, purpose: operation, operationDigest: od },
              tx,
            );
            const rows = await call(tx);
            const r = rows[0];
            if (!r) throw new Error(`${operation} returned no row`);
            return r;
          },
          { timeout: GOVERNANCE_TX_TIMEOUT_MS, maxWait: GOVERNANCE_TX_MAX_WAIT_MS },
        );
      } catch (e) {
        throw this.classify(e, operation);
      }
      // The function committed the PENDING -> EXPIRED transition (system event); the action itself did not happen.
      if (row.status === "EXPIRED") throw refuse("REQUEST_EXPIRED");
      return row;
    } catch (e) {
      if (!(e instanceof GovernanceRefusal)) throw e;
      // The actor is the general API's assertion until an attestation verified it.
      const details: GovernanceDeniedDetails = actorVerified ? denialDetails : { ...denialDetails, actorVerified: false };
      await this.recordDenial(caller, operation, details, idempotencyKey, e.reason);
      throw e.http;
    }
  }

  /** Map a failed transaction to a refusal, a 503 (contention) or a generic 500 — never echoing database text. */
  private classify(e: unknown, operation: GovernanceOperation): Error {
    if (e instanceof GovernanceRefusal) return e;
    if (e instanceof StepUpError) return refuse("STEP_UP_REQUIRED");
    const code = governanceSqlstateOf(e);
    const reason = code ? GOVERNANCE_SQLSTATE_REFUSAL[code] : undefined;
    if (reason) return refuse(reason);
    if (code && GOVERNANCE_TRANSIENT_SQLSTATES.has(code)) {
      this.logger.warn(`${operation} contention (${code})`);
      return new ServiceUnavailableException({ message: "The governance record is busy; retry shortly", code: "busy" });
    }
    this.logger.error(`${operation} failed: ${code ?? financialReadErrorKind(e)}`);
    return new InternalServerErrorException("The financial permission governance action failed");
  }

  /** DENIED attempt, own transaction (F2). A recording failure never turns a refusal into success. */
  private async recordDenial(
    caller: GovernanceCaller,
    operation: GovernanceOperation,
    details: GovernanceDeniedDetails,
    idempotencyKey: string | null,
    reason: GovernanceDeniedReason,
  ): Promise<void> {
    try {
      await this.denials.recordDenied(
        { ctx: caller.ctx, req: caller.req },
        {
          operation,
          permission: GOVERNANCE_OPERATION_PERMISSION[operation],
          reasonCode: reason,
          details,
          idempotencyKey,
          correlationId: caller.correlationId ?? null,
        },
      );
    } catch (err) {
      this.logger.error(`denied-attempt audit failed for ${operation}/${reason}: ${err instanceof Error ? err.name : "unknown"}`);
      throw new InternalServerErrorException("The request was refused and its audit record could not be written");
    }
  }

  /** READ ONLY transaction + statement timeout + in-transaction re-check of the read assignment. */
  private async read<T>(caller: GovernanceCaller, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    const { ctx } = caller;
    if (ctx.tenantType !== "PLATFORM" || !ctx.permissions.has(GOVERNANCE_READ_PERMISSION)) {
      throw new ForbiddenException("Missing the governance read authority required for this request");
    }
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
          await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${GOVERNANCE_READ_STATEMENT_TIMEOUT_MS}`);
          const held = await tx.financialPermissionAssignment.findFirst({
            where: { membershipId: ctx.membershipId, permissionKey: GOVERNANCE_READ_PERMISSION, status: "ACTIVE" },
            select: { id: true },
          });
          if (!held) throw new ForbiddenException("Missing the governance read authority required for this request");
          return fn(tx);
        },
        { timeout: GOVERNANCE_READ_STATEMENT_TIMEOUT_MS * 2, maxWait: GOVERNANCE_TX_MAX_WAIT_MS },
      );
    } catch (e) {
      if (e instanceof HttpException) throw e;
      const mapped = financialReadHttpError(e);
      if (mapped && mapped.getStatus() === 503) this.logger.warn(`governance read at capacity: ${financialReadErrorKind(e)}`);
      if (mapped) throw mapped;
      this.logger.error(`governance read failed: ${financialReadErrorKind(e)}`);
      throw new InternalServerErrorException("The financial permission governance read failed");
    }
  }
}

/** Operational audit record for the general API (IP / user agent are added there, never in the financial audit). */
function telemetry(action: string, resource: string, resourceId: string | undefined, metadata: Record<string, unknown>): TelemetryRecord {
  return { action, resource, ...(resourceId ? { resourceId } : {}), metadata };
}
