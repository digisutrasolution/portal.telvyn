import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { BillingAccountStatus } from "@prisma/client";
import type { RequestContext } from "@/common/request-context";
import type { TenantContext } from "@/authz/tenant-context";
import { FinancePrismaService } from "@/infra/trust-prisma.service";
import { runInTrackedTransaction } from "@/infra/tracked-transaction";
import { StepUpError } from "@/common/step-up";
import { tryOperationDigest } from "@/common/operation-digest";
import { AttestationError } from "@/common/internal/step-up-attestation";
import { StepUpConsumer } from "@/finance/step-up-consumer";
import { StepUpAttestationVerifier } from "@/finance/finance-actor";
import { FinancialAuditDenialRecorder, FinancialAuditWriter } from "./financial-audit.writer";
import { isValidIdempotencyKey, PROVISIONING_FINGERPRINT_VERSION } from "./billing-account-provisioning.contract";
import {
  BILLING_ACCOUNT_LIFECYCLE_PERMISSIONS,
  BILLING_ACCOUNT_TRANSITION_OPERATION as OPERATION,
  edgePermission,
  LIFECYCLE_MAX_RETRIES,
  LIFECYCLE_RETRYABLE_SQLSTATES,
  LIFECYCLE_TX_MAX_WAIT_MS,
  LIFECYCLE_TX_TIMEOUT_MS,
  lifecycleBackoffMs,
  transitionFingerprint,
  type TransitionBillingAccountInput,
  type TransitionDeniedReason,
} from "./billing-account-lifecycle.contract";

export interface LifecycleCaller {
  ctx: TenantContext;
  sessionId: string;
  req: RequestContext;
  correlationId?: string | null;
}

/** Tracks whether the actor was verified by a step-up attestation (ADR-0025 I4) before a refusal. */
interface AttemptState {
  actorVerified: boolean;
}

export interface BillingAccountTransitionResult {
  transitionId: string;
  billingAccountId: string;
  tenantId: string;
  accountNumber: string;
  fromStatus: BillingAccountStatus;
  toStatus: BillingAccountStatus;
  reasonCode: string;
  transitionedAt: string;
  /** true when this request replayed an earlier completed transition (same Idempotency-Key). */
  replayed: boolean;
}

type TransitionRow = {
  transition_id: string;
  billing_account_id: string;
  tenant_id: string;
  account_number: string;
  from_status: BillingAccountStatus;
  to_status: BillingAccountStatus;
  reason_code: string;
  transitioned_at: Date;
  replayed: boolean;
};

class Refusal extends Error {
  constructor(
    readonly reason: TransitionDeniedReason,
    readonly http: HttpException,
  ) {
    super(reason);
  }
}

const refusals: Record<TransitionDeniedReason, () => HttpException> = {
  PLATFORM_REQUIRED: () => new ForbiddenException("Billing account lifecycle changes are restricted to the platform operator"),
  PERMISSION_DENIED: () => new ForbiddenException("Missing the lifecycle permission required for this transition"),
  STEP_UP_REQUIRED: () => new ForbiddenException("A valid step-up grant for billing_account.transition is required"),
  INVALID_REQUEST: () => new BadRequestException("Invalid transition request"),
  ACCOUNT_NOT_FOUND: () => new NotFoundException("Billing account not found"),
  IDEMPOTENCY_CONFLICT: () => new ConflictException("This Idempotency-Key was already used for a different request"),
  TRANSITION_NOT_ALLOWED: () => new ConflictException("This status change is not allowed from the account's current status"),
  CLOSURE_BLOCKED: () => new ConflictException("The account cannot be closed: its ledger balance is not zero"),
  ACCOUNT_CONFLICT: () => new ConflictException("Another open default account exists for this currency"),
  ACCOUNT_BUSY: () => new ServiceUnavailableException("The billing account is busy; retry with the same Idempotency-Key"),
};
const refuse = (reason: TransitionDeniedReason) => new Refusal(reason, refusals[reason]());

/** SQLSTATEs raised by billing.billing_account_transition (migration 20261128180000) and the S3 guard. */
const SQLSTATE_REFUSAL: Record<string, TransitionDeniedReason> = {
  BL001: "PLATFORM_REQUIRED",
  BL002: "PERMISSION_DENIED",
  BL003: "STEP_UP_REQUIRED",
  BL004: "ACCOUNT_NOT_FOUND",
  BL005: "INVALID_REQUEST",
  BL006: "IDEMPOTENCY_CONFLICT",
  BL007: "TRANSITION_NOT_ALLOWED",
  BL008: "CLOSURE_BLOCKED",
  BL009: "ACCOUNT_CONFLICT",
  BA002: "TRANSITION_NOT_ALLOWED",
};

/** PostgreSQL SQLSTATE from a Prisma raw-query error; P2034 (write conflict / deadlock) maps to 40001. */
export function sqlstateOf(err: unknown): string | undefined {
  const e = err as { code?: string; meta?: { code?: string } };
  if (e?.code === "P2010" && typeof e.meta?.code === "string") return e.meta.code;
  if (e?.code === "P2034") return "40001";
  return undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * BillingAccount lifecycle transitions (Phase 13-2B S6; ADR-0022 Amendment 5
 * BA-06 / BA-07, Amendment 6; owner decisions S6-D1..D4).
 *
 * Platform only; the actor needs the edge's wildcard-excluded permission
 * (`billing.account.suspend` for ACTIVE↔SUSPENDED, `billing.account.close` for
 * every closure edge), MFA, a fresh single-use step-up grant and an approved
 * reason code — on every transition. ONE tracked transaction (10 s): consume the
 * grant → billing.billing_account_transition (re-checks authority; locks the
 * account in id order with lock_timeout 2 s; replays an identical request; checks
 * the matrix and, for CLOSED, a zero ledger balance; changes the status; appends
 * the history row) → for a new transition, the ALLOWED financial audit event. A
 * deferred constraint (BL010) refuses COMMIT of a transition without its audit
 * event. Lock waits / deadlocks / serialization failures are retried up to 3
 * times with jitter in this outermost service, then refused (503, fail closed).
 */
@Injectable()
export class BillingAccountLifecycleService {
  private readonly logger = new Logger("BillingAccountLifecycle");

  constructor(
    private readonly prisma: FinancePrismaService,
    private readonly stepUp: StepUpConsumer,
    private readonly attestations: StepUpAttestationVerifier,
    private readonly writer: FinancialAuditWriter,
    private readonly denials: FinancialAuditDenialRecorder,
  ) {}

  async transition(
    caller: LifecycleCaller,
    billingAccountId: string,
    input: TransitionBillingAccountInput,
    idempotencyKey: unknown,
  ): Promise<BillingAccountTransitionResult> {
    // Security telemetry (operational AuditLog) is written by the general API from the result.
    const state: AttemptState = { actorVerified: false };
    try {
      return await this.authorizedTransition(caller, billingAccountId, input, idempotencyKey, state);
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      await this.recordDenial(caller, billingAccountId, input, idempotencyKey, e.reason, state);
      throw e.http;
    }
  }

  private async authorizedTransition(
    caller: LifecycleCaller,
    billingAccountId: string,
    input: TransitionBillingAccountInput,
    idempotencyKey: unknown,
    state: AttemptState,
  ): Promise<BillingAccountTransitionResult> {
    const { ctx } = caller;
    if (ctx.tenantType !== "PLATFORM") throw refuse("PLATFORM_REQUIRED");
    if (!BILLING_ACCOUNT_LIFECYCLE_PERMISSIONS.some((p) => ctx.permissions.has(p))) throw refuse("PERMISSION_DENIED");
    if (!isValidIdempotencyKey(idempotencyKey)) throw refuse("INVALID_REQUEST");

    // ADR-0025 I4: evidence for THIS transition — the digest is recomputed from the request.
    const od = tryOperationDigest(OPERATION, {
      billingAccountId,
      toStatus: input.toStatus,
      reasonCode: input.reasonCode,
      idempotencyKey,
    });
    if (od === null) throw refuse("INVALID_REQUEST");
    try {
      this.attestations.verify(input.stepUpAttestation, {
        userId: ctx.userId,
        sessionId: caller.sessionId,
        tenantId: ctx.tenantId,
        purpose: OPERATION,
        operationDigest: od,
        grantId: input.stepUpGrantId,
      });
    } catch (e) {
      if (e instanceof AttestationError) throw refuse("STEP_UP_REQUIRED");
      throw e;
    }
    state.actorVerified = true;

    const fingerprint = transitionFingerprint({
      actorUserId: ctx.userId,
      actorTenantId: ctx.tenantId,
      billingAccountId,
      toStatus: input.toStatus,
      reasonCode: input.reasonCode,
    });

    for (let retry = 0; ; retry++) {
      try {
        return await this.attempt(caller, billingAccountId, input, idempotencyKey, fingerprint, od);
      } catch (e) {
        if (e instanceof Refusal) throw e;
        if (e instanceof StepUpError) throw refuse("STEP_UP_REQUIRED");
        const code = sqlstateOf(e);
        if (code && LIFECYCLE_RETRYABLE_SQLSTATES.has(code)) {
          if (retry < LIFECYCLE_MAX_RETRIES) {
            this.logger.warn(`transition contention (${code}); retry ${retry + 1}/${LIFECYCLE_MAX_RETRIES}`);
            await sleep(lifecycleBackoffMs(retry + 1)); // the whole tx (incl. grant consumption) rolled back
            continue;
          }
          throw refuse("ACCOUNT_BUSY");
        }
        const reason = code ? SQLSTATE_REFUSAL[code] : undefined;
        if (reason) throw refuse(reason);
        this.logger.error(`transition failed: ${code ?? (e instanceof Error ? e.name : "unknown")}`);
        throw e;
      }
    }
  }

  private async attempt(
    caller: LifecycleCaller,
    billingAccountId: string,
    input: TransitionBillingAccountInput,
    idempotencyKey: string,
    fingerprint: string,
    od: string,
  ): Promise<BillingAccountTransitionResult> {
    const { ctx } = caller;
    return runInTrackedTransaction(
      this.prisma,
      async (tx) => {
        await this.stepUp.consume(
          input.stepUpGrantId,
          { userId: ctx.userId, sessionId: caller.sessionId, tenantId: ctx.tenantId, purpose: OPERATION, operationDigest: od },
          tx,
        );
        const rows = await tx.$queryRaw<TransitionRow[]>`
          SELECT * FROM billing.billing_account_transition(
            ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${input.stepUpGrantId}::uuid, ${billingAccountId}::uuid,
            ${input.toStatus}::"BillingAccountStatus", ${input.reasonCode}, ${idempotencyKey}, ${fingerprint})`;
        const r = rows[0];
        if (!r) throw new Error("billing_account_transition returned no row");

        const result: BillingAccountTransitionResult = {
          transitionId: r.transition_id,
          billingAccountId: r.billing_account_id,
          tenantId: r.tenant_id,
          accountNumber: r.account_number,
          fromStatus: r.from_status,
          toStatus: r.to_status,
          reasonCode: r.reason_code,
          transitionedAt: new Date(r.transitioned_at).toISOString(),
          replayed: r.replayed,
        };
        if (!r.replayed) {
          const permission = edgePermission(r.from_status, r.to_status);
          if (!permission) throw new Error("database returned an edge outside the approved matrix");
          // Same transaction; every value derived from the database result (O6).
          await this.writer.record(tx, { ctx, req: caller.req }, {
            operation: OPERATION,
            tenantId: result.tenantId,
            billingAccountId: result.billingAccountId,
            permission,
            stepUpGrantId: input.stepUpGrantId,
            reasonCode: result.reasonCode,
            before: { status: result.fromStatus },
            after: { status: result.toStatus, accountNumber: result.accountNumber },
            details: { fingerprintVersion: PROVISIONING_FINGERPRINT_VERSION, transitionId: result.transitionId },
            idempotencyKey,
            correlationId: caller.correlationId ?? null,
          });
        }
        return result;
      },
      { timeout: LIFECYCLE_TX_TIMEOUT_MS, maxWait: LIFECYCLE_TX_MAX_WAIT_MS },
    );
  }

  /** DENIED attempt, own transaction (F2). A recording failure never turns a refusal into success. */
  private async recordDenial(
    caller: LifecycleCaller,
    billingAccountId: string,
    input: TransitionBillingAccountInput,
    idempotencyKey: unknown,
    reason: TransitionDeniedReason,
    state: AttemptState,
  ) {
    try {
      await this.denials.recordDenied(
        { ctx: caller.ctx, req: caller.req },
        {
          operation: OPERATION,
          permission: null,
          reasonCode: reason,
          details: {
            billingAccountId,
            toStatus: input.toStatus,
            // The actor is the general API's assertion until an attestation verified it.
            ...(state.actorVerified ? {} : { actorVerified: false as const }),
          },
          idempotencyKey: isValidIdempotencyKey(idempotencyKey) ? idempotencyKey : null,
          correlationId: caller.correlationId ?? null,
        },
      );
    } catch (err) {
      this.logger.error(`denied-attempt audit failed for ${reason}: ${err instanceof Error ? err.name : "unknown"}`);
      throw new InternalServerErrorException("The request was refused and its audit record could not be written");
    }
  }
}
