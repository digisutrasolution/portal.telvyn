import {
  ForbiddenException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { Prisma } from "@prisma/client";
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
import { governanceSqlstateOf, type GovernanceCaller, type GovernanceOutcome } from "./financial-permission-governance.service";
import {
  FUNDING_APPROVE_OPERATION,
  FUNDING_CANCEL_OPERATION,
  FUNDING_READ_STATEMENT_TIMEOUT_MS,
  FUNDING_REFUSAL_STATUS,
  FUNDING_REJECT_OPERATION,
  FUNDING_REQUEST_OPERATION,
  FUNDING_SQLSTATE_REFUSAL,
  FUNDING_TX_MAX_WAIT_MS,
  FUNDING_TX_TIMEOUT_MS,
  PREPAID_FUNDING_PERMISSION,
  fundingErrorCode,
  type ApproveFundingRequestInput,
  type CancelFundingRequestInput,
  type CreateFundingRequestInput,
  type FundingDeniedDetails,
  type FundingDeniedReason,
  type FundingOperation,
  type FundingRequestCreated,
  type FundingRequestDecision,
  type FundingRequestStatus,
  type FundingRequestView,
  type ListFundingRequestsInput,
  type RejectFundingRequestInput,
} from "./prepaid-funding.contract";

/** SQLSTATEs meaning "contention, retry later" (503 `busy`, not a refusal). */
const TRANSIENT_SQLSTATES: ReadonlySet<string> = new Set(["40001", "40P01", "55P03"]);

const REFUSAL_MESSAGES: Record<FundingDeniedReason, string> = {
  PLATFORM_REQUIRED: "Prepaid funding is restricted to the platform operator",
  PERMISSION_DENIED: "Missing the funding permission required for this action",
  STEP_UP_REQUIRED: "A valid, confirmed step-up grant for this funding action is required",
  ACTOR_INELIGIBLE: "Prepaid funding requires an active, MFA-enabled platform member",
  INVALID_REQUEST: "Invalid funding request",
  ACCOUNT_NOT_FOUND: "Billing account not found",
  ACCOUNT_NOT_FUNDABLE: "This billing account cannot be funded (prepaid accounts in their own currency only)",
  ACCOUNT_STATUS_NOT_ALLOWED: "The billing account's status does not allow funding",
  NOT_FOUND: "Not found",
  ALREADY_DECIDED: "This funding request is no longer pending",
  IDEMPOTENCY_CONFLICT: "This idempotency key was already used for a different funding request",
  DUPLICATE_BANK_REFERENCE: "This bank reference is already recorded",
  STALE_APPROVAL: "The reviewed request details do not match the current request",
  REQUEST_EXPIRED: "The request expired before this action and is now closed",
  OPERATION_UNAVAILABLE: "Prepaid funding is not available",
  SEPARATION_OF_DUTIES: "Separation of duties: the requester cannot approve or reject their own funding request",
  REQUESTER_INELIGIBLE: "The requester no longer holds funding authority",
  NOT_REQUESTER: "Only the requester may cancel a funding request",
};

export class FundingRefusal extends Error {
  readonly http: HttpException;
  constructor(readonly reason: FundingDeniedReason) {
    super(reason);
    this.http = new HttpException({ message: REFUSAL_MESSAGES[reason], code: fundingErrorCode(reason) }, FUNDING_REFUSAL_STATUS[reason]);
  }
}
const refuse = (reason: FundingDeniedReason) => new FundingRefusal(reason);

interface FundingStepUp {
  stepUpGrantId: string;
  stepUpAttestation: string;
}

type CreateRow = { request_id: string; status: string; details_hash: string; expires_at: Date; replayed: boolean };
type ApproveRow = { request_id: string; status: string; ledger_transaction_id: string | null; decided_at: Date | null };
type DecisionRow = { request_id: string; status: string; decided_at: Date | null };

const iso = (d: Date) => new Date(d).toISOString();
const isoOrNull = (d: Date | null) => (d ? iso(d) : null);

const VIEW_SELECT = {
  id: true,
  status: true,
  tenantId: true,
  billingAccountId: true,
  currency: true,
  amountMinor: true,
  bankReference: true,
  valueDate: true,
  detailsHash: true,
  requesterUserId: true,
  expiresAt: true,
  decidedByUserId: true,
  decisionReasonCode: true,
  decidedAt: true,
  ledgerTransactionId: true,
  createdAt: true,
} satisfies Prisma.PrepaidFundingRequestSelect;
type ViewRecord = Prisma.PrepaidFundingRequestGetPayload<{ select: typeof VIEW_SELECT }>;

const view = (r: ViewRecord): FundingRequestView => ({
  id: r.id,
  status: r.status as FundingRequestStatus,
  tenantId: r.tenantId,
  billingAccountId: r.billingAccountId,
  currency: r.currency,
  amountMinor: r.amountMinor.toString(),
  bankReference: r.bankReference,
  valueDate: iso(r.valueDate).slice(0, 10),
  detailsHash: r.detailsHash,
  requesterUserId: r.requesterUserId,
  expiresAt: iso(r.expiresAt),
  decidedByUserId: r.decidedByUserId,
  decisionReasonCode: r.decisionReasonCode,
  decidedAt: isoOrNull(r.decidedAt),
  ledgerTransactionId: r.ledgerTransactionId,
  createdAt: iso(r.createdAt),
});

function telemetry(action: string, resourceId: string | undefined, metadata: Record<string, unknown>): TelemetryRecord {
  return { action, resource: "prepaid_funding_request", ...(resourceId ? { resourceId } : {}), metadata };
}

/**
 * Prepaid manual funding — maker-checker (Phase 13-3C, ADR-0026). Financial
 * service only (telvyn_finance).
 *
 * Each write is checked here (PLATFORM tenant, billing.funding.manual, an
 * attestation for THIS request's recomputed digest) and again, independently,
 * by the SECURITY DEFINER function, which re-verifies the actor and assignment
 * (FN001/FN002), the step-up grant consumed in THIS transaction, its out-of-band
 * confirmation for the money-moving purposes and the digest it recomputes from
 * its own arguments (FN003, RR-2), separation of duties (FN020/FN022) and the
 * account (FN005-FN007). An approval posts exactly ONE ledger transaction —
 * debit platform cash_clearing, credit the tenant's customer_funds — and writes
 * the request change and its ALLOWED financial audit event (carrying that ledger
 * transaction id) in the same transaction (FN090 / LG041 / FA006).
 *
 * Refusals roll everything back (including the grant consumption) and are
 * recorded as DENIED financial audit events in their own transaction. An expired
 * request is the exception: the function commits PENDING -> EXPIRED and the
 * caller receives 409 `request_expired`.
 */
@Injectable()
export class PrepaidFundingService {
  private readonly logger = new Logger("PrepaidFunding");

  constructor(
    private readonly prisma: FinancePrismaService,
    private readonly stepUp: StepUpConsumer,
    private readonly attestations: StepUpAttestationVerifier,
    private readonly denials: FinancialAuditDenialRecorder,
  ) {}

  async createRequest(caller: GovernanceCaller, input: CreateFundingRequestInput): Promise<GovernanceOutcome<FundingRequestCreated>> {
    const { ctx } = caller;
    const details = {
      billingAccountId: input.billingAccountId,
      currency: input.currency,
      amountMinor: input.amountMinor,
      bankReference: input.bankReference,
      valueDate: input.valueDate,
      idempotencyKey: input.idempotencyKey,
    };
    const row = await this.execute<CreateRow>(
      caller,
      FUNDING_REQUEST_OPERATION,
      input,
      details,
      { billingAccountId: input.billingAccountId, currency: input.currency },
      input.idempotencyKey,
      (tx) => tx.$queryRaw<CreateRow[]>`
        SELECT * FROM billing.prepaid_funding_request_create(
          ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${caller.sessionId}::uuid, ${input.stepUpGrantId}::uuid,
          ${input.billingAccountId}::uuid, ${input.currency}::"Currency", ${input.amountMinor}::bigint,
          ${input.bankReference}, ${input.valueDate}::date, ${input.idempotencyKey})`,
    );
    const result: FundingRequestCreated = {
      id: row.request_id,
      status: row.status as FundingRequestStatus,
      detailsHash: row.details_hash,
      expiresAt: iso(row.expires_at),
      replayed: row.replayed,
    };
    return {
      result,
      telemetry: telemetry(result.replayed ? "prepaid_funding.request_replayed" : "prepaid_funding.requested", result.id, {
        billingAccountId: input.billingAccountId,
        currency: input.currency,
        amountMinor: input.amountMinor,
      }),
    };
  }

  async approveRequest(
    caller: GovernanceCaller,
    requestId: string,
    input: ApproveFundingRequestInput,
  ): Promise<GovernanceOutcome<FundingRequestDecision>> {
    const { ctx } = caller;
    const od = { requestId, expectedDetailsHash: input.expectedDetailsHash };
    const row = await this.execute<ApproveRow>(caller, FUNDING_APPROVE_OPERATION, input, od, { requestId }, null, (tx) =>
      tx.$queryRaw<ApproveRow[]>`
        SELECT * FROM billing.prepaid_funding_request_approve(
          ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${caller.sessionId}::uuid, ${input.stepUpGrantId}::uuid,
          ${requestId}::uuid, ${input.expectedDetailsHash})`,
    );
    if (!row.ledger_transaction_id) throw new InternalServerErrorException("The approval did not return its ledger transaction");
    return {
      result: {
        id: row.request_id,
        status: row.status as FundingRequestStatus,
        decidedAt: isoOrNull(row.decided_at),
        ledgerTransactionId: row.ledger_transaction_id,
      },
      telemetry: telemetry("prepaid_funding.approved", row.request_id, { ledgerTransactionId: row.ledger_transaction_id }),
    };
  }

  async rejectRequest(
    caller: GovernanceCaller,
    requestId: string,
    input: RejectFundingRequestInput,
  ): Promise<GovernanceOutcome<FundingRequestDecision>> {
    const { ctx } = caller;
    const od = { requestId, reasonCode: input.reasonCode };
    const row = await this.execute<DecisionRow>(caller, FUNDING_REJECT_OPERATION, input, od, { requestId }, null, (tx) =>
      tx.$queryRaw<DecisionRow[]>`
        SELECT * FROM billing.prepaid_funding_request_reject(
          ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${caller.sessionId}::uuid, ${input.stepUpGrantId}::uuid,
          ${requestId}::uuid, ${input.reasonCode})`,
    );
    return {
      result: { id: row.request_id, status: row.status as FundingRequestStatus, decidedAt: isoOrNull(row.decided_at) },
      telemetry: telemetry("prepaid_funding.rejected", row.request_id, { reasonCode: input.reasonCode }),
    };
  }

  async cancelRequest(
    caller: GovernanceCaller,
    requestId: string,
    input: CancelFundingRequestInput,
  ): Promise<GovernanceOutcome<FundingRequestDecision>> {
    const { ctx } = caller;
    const row = await this.execute<DecisionRow>(caller, FUNDING_CANCEL_OPERATION, input, { requestId }, { requestId }, null, (tx) =>
      tx.$queryRaw<DecisionRow[]>`
        SELECT * FROM billing.prepaid_funding_request_cancel(
          ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${caller.sessionId}::uuid, ${input.stepUpGrantId}::uuid, ${requestId}::uuid)`,
    );
    return {
      result: { id: row.request_id, status: row.status as FundingRequestStatus, decidedAt: isoOrNull(row.decided_at) },
      telemetry: telemetry("prepaid_funding.cancelled", row.request_id, {}),
    };
  }

  async listRequests(caller: GovernanceCaller, q: ListFundingRequestsInput): Promise<GovernanceOutcome<Page<FundingRequestView>>> {
    const rows = await this.read(caller, (tx) =>
      tx.prepaidFundingRequest.findMany({
        where: {
          ...(q.status ? { status: q.status } : {}),
          ...(q.billingAccountId ? { billingAccountId: q.billingAccountId } : {}),
          ...(q.cursor ? { id: { lt: q.cursor } } : {}),
        },
        orderBy: { id: "desc" },
        take: q.limit + 1,
        select: VIEW_SELECT,
      }),
    );
    const page = pageOf(rows.map(view), q.limit);
    return {
      result: page,
      telemetry: telemetry("prepaid_funding.requests_read", undefined, {
        status: q.status ?? null,
        billingAccountId: q.billingAccountId ?? null,
        returned: page.items.length,
      }),
    };
  }

  /** `result` is null when the request does not exist (the general API logs the read, then answers 404). */
  async getRequest(caller: GovernanceCaller, id: string): Promise<GovernanceOutcome<FundingRequestView | null>> {
    const row = await this.read(caller, (tx) => tx.prepaidFundingRequest.findUnique({ where: { id }, select: VIEW_SELECT }));
    return { result: row ? view(row) : null, telemetry: telemetry("prepaid_funding.request_read", id, { found: row !== null }) };
  }

  // ---- internals --------------------------------------------------------------------

  private async execute<T extends { status: string }>(
    caller: GovernanceCaller,
    operation: FundingOperation,
    stepUp: FundingStepUp,
    operationDetails: Record<string, unknown>,
    denialDetails: FundingDeniedDetails,
    idempotencyKey: string | null,
    call: (tx: Prisma.TransactionClient) => Promise<T[]>,
  ): Promise<T> {
    let actorVerified = false;
    try {
      const { ctx } = caller;
      if (ctx.tenantType !== "PLATFORM") throw refuse("PLATFORM_REQUIRED");
      if (!ctx.permissions.has(PREPAID_FUNDING_PERMISSION)) throw refuse("PERMISSION_DENIED");

      const od = tryOperationDigest(operation, operationDetails);
      if (od === null) throw refuse("INVALID_REQUEST");
      try {
        this.attestations.verify(stepUp.stepUpAttestation, {
          userId: ctx.userId,
          sessionId: caller.sessionId,
          tenantId: ctx.tenantId,
          purpose: operation,
          operationDigest: od,
          grantId: stepUp.stepUpGrantId,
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
            await this.stepUp.consume(
              stepUp.stepUpGrantId,
              { userId: ctx.userId, sessionId: caller.sessionId, tenantId: ctx.tenantId, purpose: operation, operationDigest: od },
              tx,
            );
            const r = (await call(tx))[0];
            if (!r) throw new Error(`${operation} returned no row`);
            return r;
          },
          { timeout: FUNDING_TX_TIMEOUT_MS, maxWait: FUNDING_TX_MAX_WAIT_MS },
        );
      } catch (e) {
        throw this.classify(e, operation);
      }
      // The function committed PENDING -> EXPIRED (system outcome); the action itself did not happen.
      if (row.status === "EXPIRED") throw refuse("REQUEST_EXPIRED");
      return row;
    } catch (e) {
      if (!(e instanceof FundingRefusal)) throw e;
      const details: FundingDeniedDetails = actorVerified ? denialDetails : { ...denialDetails, actorVerified: false };
      await this.recordDenial(caller, operation, details, idempotencyKey, e.reason);
      throw e.http;
    }
  }

  private classify(e: unknown, operation: FundingOperation): Error {
    if (e instanceof FundingRefusal) return e;
    if (e instanceof StepUpError) return refuse("STEP_UP_REQUIRED");
    const code = governanceSqlstateOf(e);
    const reason = code ? FUNDING_SQLSTATE_REFUSAL[code] : undefined;
    if (reason) return refuse(reason);
    if (code && TRANSIENT_SQLSTATES.has(code)) {
      this.logger.warn(`${operation} contention (${code})`);
      return new ServiceUnavailableException({ message: "The funding record is busy; retry shortly", code: "busy" });
    }
    this.logger.error(`${operation} failed: ${code ?? financialReadErrorKind(e)}`);
    return new InternalServerErrorException("The prepaid funding action failed");
  }

  private async recordDenial(
    caller: GovernanceCaller,
    operation: FundingOperation,
    details: FundingDeniedDetails,
    idempotencyKey: string | null,
    reason: FundingDeniedReason,
  ): Promise<void> {
    try {
      await this.denials.recordDenied(
        { ctx: caller.ctx, req: caller.req },
        {
          operation,
          permission: PREPAID_FUNDING_PERMISSION,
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

  /** READ ONLY transaction + statement timeout + in-transaction re-check of the funding assignment. */
  private async read<T>(caller: GovernanceCaller, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    const { ctx } = caller;
    if (ctx.tenantType !== "PLATFORM" || !ctx.permissions.has(PREPAID_FUNDING_PERMISSION)) {
      throw new ForbiddenException("Missing the funding authority required for this request");
    }
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
          await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${FUNDING_READ_STATEMENT_TIMEOUT_MS}`);
          const held = await tx.financialPermissionAssignment.findFirst({
            where: { membershipId: ctx.membershipId, permissionKey: PREPAID_FUNDING_PERMISSION, status: "ACTIVE" },
            select: { id: true },
          });
          if (!held) throw new ForbiddenException("Missing the funding authority required for this request");
          return fn(tx);
        },
        { timeout: FUNDING_READ_STATEMENT_TIMEOUT_MS * 2, maxWait: FUNDING_TX_MAX_WAIT_MS },
      );
    } catch (e) {
      if (e instanceof HttpException) throw e;
      const mapped = financialReadHttpError(e);
      if (mapped) throw mapped;
      this.logger.error(`funding read failed: ${financialReadErrorKind(e)}`);
      throw new InternalServerErrorException("The prepaid funding read failed");
    }
  }
}
