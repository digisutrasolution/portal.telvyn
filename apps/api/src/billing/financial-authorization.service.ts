import { Inject, Injectable, InternalServerErrorException, Logger, Optional } from "@nestjs/common";
import type { BillingAccountStatus, BillingMode, Currency } from "@prisma/client";
import type { RequestContext } from "@/common/request-context";
import type { TenantContext } from "@/authz/tenant-context";
import { StepUpError } from "@/common/step-up";
import { StepUpConsumer } from "@/finance/step-up-consumer";
import { assertLiveTransaction, isTrackedTransaction, type TrackedTx } from "@/infra/tracked-transaction";
import { FinancialAuditDenialRecorder, FinancialAuditWriter } from "./financial-audit.writer";
import { isValidIdempotencyKey } from "./billing-account-provisioning.contract";
import {
  FINANCIAL_OPERATION_CATALOG,
  FINANCIAL_OPERATIONS,
  type FinancialActorScope,
  type FinancialOperationDescriptor,
  freezeFinancialOperationCatalog,
  LEDGER_CONTEXT_MINT_OPERATION,
  LEDGER_CONTEXT_MINTED_REASON,
  LEDGER_CONTEXT_SQLSTATE,
  LedgerContextRefusedError,
  type LedgerContextRefusal,
} from "./financial-authorization.contract";
import { createTrustedLedgerContext, type TrustedLedgerContext } from "./ledger-contract";

/** The server-derived caller (TenantGuard context + session) — never request-body values. */
export interface FinancialCaller {
  ctx: TenantContext;
  sessionId: string;
  req: RequestContext;
  correlationId?: string | null;
}

/** What the future operation service asks for. Every value is re-verified. */
export interface LedgerContextRequest {
  operation: string;
  billingAccountId: string;
  stepUpGrantId: string;
  /**
   * ADR-0025 I4: the operation digest the calling operation RECOMPUTED from the
   * request it executes; the grant is consumed only when it was issued for it.
   */
  operationDigest: string;
  idempotencyKey: string;
}

/** The minted capability plus the facts it is bound to (read under the account lock). */
export interface MintedLedgerContext {
  context: TrustedLedgerContext;
  billingAccountId: string;
  tenantId: string;
  currency: Currency;
  mode: BillingMode;
  status: BillingAccountStatus;
  ledgerAccountIds: readonly string[];
  /** 13-3A: the same-transaction LedgerPostingAuthorization (single use). */
  authorizationId: string;
  auditEventId: string;
}

type AuthorizeRow = {
  authorization_id: string;
  permission: string;
  billing_account_id: string;
  tenant_id: string;
  currency: Currency;
  mode: BillingMode;
  status: BillingAccountStatus;
  ledger_account_ids: string[];
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sqlstateOf(err: unknown): string | undefined {
  const e = err as { code?: string; meta?: { code?: string } };
  if (e?.code === "P2010" && typeof e.meta?.code === "string") return e.meta.code;
  if (e?.code === "P2034") return "40001";
  return undefined;
}

/**
 * Trusted ledger-context minting (Phase 13-2B S7; ADR-0022 BA-09, Amendment 8).
 *
 * The ONLY production module allowed to construct a TrustedLedgerContext
 * (architecture test + ESLint import restriction). It mints only inside the
 * caller's tracked, live interactive transaction and only after:
 *   1. the operation is in the validated catalog (production: empty → refused)
 *      AND in the database catalogue (FinancialOperation, 13-3A: empty);
 *   2. the server-derived actor scope and effective permission (S1: explicit,
 *      wildcard-excluded, MFA-effective) match the descriptor;
 *   3. a fresh single-use step-up grant for the operation is consumed in THIS
 *      transaction;
 *   4. billing.ledger_context_authorize (v2, operation-keyed) re-verifies actor,
 *      catalogue permission, MFA, grant, scope and lifecycle in the database,
 *      locks the account (BA-07) and records a single-use posting authorization
 *      bound to this database transaction (ADR-0023 TB-R8);
 *   5. the ALLOWED decision is written to the financial audit in the same
 *      transaction (it rolls back with the operation).
 * The context is bound to that transaction, BillingAccount, currency and its
 * linked ledger accounts, and is single-use (LedgerPostingService).
 * A refusal records a DENIED event (own transaction) and throws
 * LedgerContextRefusedError; the caller's transaction must then roll back.
 *
 * Runs on the financial identity's transaction (telvyn_finance, ADR-0023). The
 * general runtime role holds no EXECUTE on ledger_post or the authorize
 * function, and ledger_post refuses without this transaction's authorization
 * (LG040); a posting cannot commit without an ALLOWED audit event (LG041).
 * In-process provenance still does not defend against a compromised process
 * (ADR-0023 RR-1).
 */
@Injectable()
export class FinancialAuthorizationService {
  private readonly logger = new Logger("FinancialAuthorization");
  private readonly catalog: ReadonlyMap<string, FinancialOperationDescriptor>;

  constructor(
    private readonly stepUp: StepUpConsumer,
    private readonly writer: FinancialAuditWriter,
    private readonly denials: FinancialAuditDenialRecorder,
    @Optional() @Inject(FINANCIAL_OPERATION_CATALOG) catalog?: ReadonlyMap<string, FinancialOperationDescriptor>,
  ) {
    this.catalog = freezeFinancialOperationCatalog(catalog ?? FINANCIAL_OPERATIONS);
  }

  /** The validated operation names (empty in production until a BA-11 entry is approved). */
  operations(): readonly string[] {
    return [...this.catalog.keys()];
  }

  async mintLedgerContext(tx: TrackedTx, caller: FinancialCaller, request: LedgerContextRequest): Promise<MintedLedgerContext> {
    try {
      return await this.authorize(tx, caller, request);
    } catch (e) {
      const reason = this.refusalOf(e);
      if (!reason) throw e;
      await this.recordDenial(caller, request, reason);
      throw new LedgerContextRefusedError(reason);
    }
  }

  private refusalOf(e: unknown): LedgerContextRefusal | undefined {
    if (e instanceof LedgerContextRefusedError) return e.reason;
    if (e instanceof StepUpError) return "STEP_UP_REQUIRED";
    const code = sqlstateOf(e);
    if (code && LEDGER_CONTEXT_SQLSTATE[code]) return LEDGER_CONTEXT_SQLSTATE[code];
    if (code) this.logger.error(`ledger context authorization failed: ${code}`);
    return undefined;
  }

  private async authorize(tx: TrackedTx, caller: FinancialCaller, request: LedgerContextRequest): Promise<MintedLedgerContext> {
    const refuse = (r: LedgerContextRefusal) => new LedgerContextRefusedError(r);
    const { ctx } = caller;

    const descriptor = typeof request?.operation === "string" ? this.catalog.get(request.operation) : undefined;
    if (!descriptor) throw refuse("UNKNOWN_OPERATION");

    if (!isTrackedTransaction(tx)) throw refuse("TRANSACTION_REQUIRED");
    try {
      await assertLiveTransaction(tx);
    } catch {
      throw refuse("TRANSACTION_REQUIRED");
    }

    if (
      typeof request.billingAccountId !== "string" || !UUID_RE.test(request.billingAccountId) ||
      typeof request.stepUpGrantId !== "string" || !UUID_RE.test(request.stepUpGrantId) ||
      typeof request.operationDigest !== "string" || !/^[0-9a-f]{64}$/.test(request.operationDigest) ||
      !isValidIdempotencyKey(request.idempotencyKey) ||
      typeof caller.sessionId !== "string" || !UUID_RE.test(caller.sessionId)
    ) {
      throw refuse("INVALID_REQUEST");
    }

    const scope: FinancialActorScope = ctx.tenantType === "PLATFORM" ? "PLATFORM" : "TENANT";
    if (!descriptor.actorScopes.includes(scope)) throw refuse("SCOPE_DENIED");
    // S1 effective permissions: explicit assignment only for excluded keys, and
    // only while the actor has MFA enabled. Re-checked in the database below.
    if (!ctx.permissions.has(descriptor.permission)) throw refuse("PERMISSION_DENIED");

    await this.stepUp.consume(
      request.stepUpGrantId,
      {
        userId: ctx.userId,
        sessionId: caller.sessionId,
        tenantId: ctx.tenantId,
        purpose: descriptor.operation,
        operationDigest: request.operationDigest,
      },
      tx,
    );

    const rows = await tx.$queryRaw<AuthorizeRow[]>`
      SELECT * FROM billing.ledger_context_authorize(
        ${descriptor.operation}, ${ctx.userId}::uuid, ${ctx.tenantId}::uuid,
        ${request.stepUpGrantId}::uuid, ${request.billingAccountId}::uuid)`;
    const row = rows[0];
    if (!row || row.billing_account_id !== request.billingAccountId) {
      throw new Error("ledger_context_authorize returned no matching row");
    }
    // The database catalogue is authoritative; a divergent in-process descriptor
    // is a deployment defect, never a reason to proceed.
    if (row.permission !== descriptor.permission || !descriptor.allowedStatuses.includes(row.status)) {
      throw new Error("the database operation catalogue disagrees with the application catalogue");
    }
    const ledgerAccountIds = Object.freeze([...row.ledger_account_ids].sort());

    // Same transaction; every value derived from the database result (O6).
    const audit = await this.writer.record(tx, { ctx, req: caller.req }, {
      operation: LEDGER_CONTEXT_MINT_OPERATION,
      tenantId: row.tenant_id,
      billingAccountId: row.billing_account_id,
      permission: descriptor.permission,
      stepUpGrantId: request.stepUpGrantId,
      reasonCode: LEDGER_CONTEXT_MINTED_REASON,
      details: {
        operation: descriptor.operation,
        currency: row.currency,
        accountStatus: row.status,
        ledgerAccountCount: ledgerAccountIds.length,
        authorizationId: row.authorization_id,
      },
      idempotencyKey: request.idempotencyKey,
      correlationId: caller.correlationId ?? null,
    });

    const context = createTrustedLedgerContext({
      owner: { kind: "tenant", tenantId: row.tenant_id },
      actorId: ctx.userId,
      operation: descriptor.operation,
      authorizationId: row.authorization_id,
      binding: { tx, billingAccountId: row.billing_account_id, currency: row.currency, ledgerAccountIds },
    });
    return {
      context,
      billingAccountId: row.billing_account_id,
      tenantId: row.tenant_id,
      currency: row.currency,
      mode: row.mode,
      status: row.status,
      ledgerAccountIds,
      authorizationId: row.authorization_id,
      auditEventId: audit.id,
    };
  }

  /** DENIED decision, own transaction. A recording failure never turns a refusal into success. */
  private async recordDenial(caller: FinancialCaller, request: LedgerContextRequest, reason: LedgerContextRefusal) {
    const op = typeof request?.operation === "string" && /^[a-z][a-z0-9_.]{2,63}$/.test(request.operation) ? request.operation : undefined;
    const acct = typeof request?.billingAccountId === "string" && UUID_RE.test(request.billingAccountId) ? request.billingAccountId : undefined;
    try {
      await this.denials.recordDenied(
        { ctx: caller.ctx, req: caller.req },
        {
          operation: LEDGER_CONTEXT_MINT_OPERATION,
          permission: null,
          reasonCode: reason,
          details: { ...(op ? { operation: op } : {}), ...(acct ? { billingAccountId: acct } : {}) },
          idempotencyKey: isValidIdempotencyKey(request?.idempotencyKey) ? request.idempotencyKey : null,
          correlationId: caller.correlationId ?? null,
        },
      );
    } catch (err) {
      this.logger.error(`denied ledger-context audit failed for ${reason}: ${err instanceof Error ? err.name : "unknown"}`);
      throw new InternalServerErrorException("The request was refused and its audit record could not be written");
    }
  }
}
