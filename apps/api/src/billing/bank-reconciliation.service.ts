import { HttpException, Injectable, InternalServerErrorException, Logger, ServiceUnavailableException } from "@nestjs/common";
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
import { financialReadErrorKind } from "./financial-read.errors";
import { governanceSqlstateOf, type GovernanceCaller, type GovernanceOutcome } from "./financial-permission-governance.service";
import { declaredBalanceToMicros, parseBankStatementCsv, type StatementRow } from "./bank-statement-csv";
import {
  RECON_ACCOUNT_DECIDE_OPERATION,
  RECON_ACCOUNT_PROPOSE_OPERATION,
  RECON_EXCEPTION_DECIDE_OPERATION,
  RECON_EXCEPTION_OPEN_OPERATION,
  RECON_EXCEPTION_PROPOSE_OPERATION,
  RECON_IMPORT_OPERATION,
  RECON_IMPORT_MAX_WAIT_MS,
  RECON_IMPORT_TX_TIMEOUT_MS,
  RECON_MATCH_DECIDE_OPERATION,
  RECON_MATCH_PROPOSE_OPERATION,
  RECON_OPERATION_PERMISSION,
  RECON_REFUSAL_STATUS,
  RECON_REOPEN_DECIDE_OPERATION,
  RECON_REOPEN_PROPOSE_OPERATION,
  RECON_SQLSTATE_REFUSAL,
  RECON_TX_MAX_WAIT_MS,
  RECON_TX_TIMEOUT_MS,
  reconErrorCode,
  type CandidateClass,
  type DecideMatchInput,
  type DecideReceivingAccountInput,
  type DecideReopenInput,
  type DecideResolutionInput,
  type ExceptionOpened,
  type ImportStatementInput,
  type MatchDecision,
  type MatchProposed,
  type OpenExceptionInput,
  type ProposeMatchInput,
  type ProposeReceivingAccountInput,
  type ProposeReopenInput,
  type ProposeResolutionInput,
  type ReceivingAccountProposed,
  type ReconDecision,
  type ReconDeniedDetails,
  type ReconDeniedReason,
  type ReconOperation,
  type ReopenProposed,
  type ResolutionProposed,
  type StatementImportResult,
} from "./bank-reconciliation.contract";

/** SQLSTATEs meaning "contention, retry later" (503 `busy`, not a refusal). 23505: a
 *  concurrent writer won the same unique key (e.g. the one-open-exception index); the
 *  retry receives the definitive refusal (RC031 / RC045 / RC046) or succeeds. */
const TRANSIENT_SQLSTATES: ReadonlySet<string> = new Set(["40001", "40P01", "55P03", "23505"]);

const REFUSAL_MESSAGES: Record<ReconDeniedReason, string> = {
  PLATFORM_REQUIRED: "Bank reconciliation is restricted to the platform operator",
  PERMISSION_DENIED: "Missing the reconciliation permission required for this action",
  STEP_UP_REQUIRED: "A valid step-up grant for this reconciliation action is required",
  ACTOR_INELIGIBLE: "Bank reconciliation requires an active, MFA-enabled platform member",
  INVALID_REQUEST: "Invalid reconciliation request",
  ACCOUNT_NOT_AVAILABLE: "The receiving account was not found or is not active",
  NOT_FOUND: "Not found",
  ALREADY_DECIDED: "This item is no longer awaiting this decision",
  STALE_APPROVAL: "The reviewed details no longer match the current item; review it again",
  SEPARATION_OF_DUTIES:
    "Separation of duties: the proposer cannot decide their own proposal, and whoever imported the bank evidence or requested or approved the funding cannot reconcile it",
  PROPOSER_INELIGIBLE: "The proposer no longer holds reconciliation authority",
  INVALID_FILE: "Invalid statement file",
  FILE_ALREADY_IMPORTED: "This file was already imported for this receiving account",
  FILE_ACCOUNT_MISMATCH: "The file contains rows of another receiving account or currency",
  LEDGER_VERIFICATION_FAILED: "The funding's ledger posting could not be verified",
  FUNDING_NOT_RECONCILABLE: "The funding request is not an approved, posted funding",
  BANK_TRANSACTION_NOT_RECONCILABLE: "The bank transaction cannot be reconciled",
  MATCH_INVARIANT_FAILED: "Amount, currency or value date do not match exactly",
  REFERENCE_REVIEW_REQUIRED: "This candidate needs reason REFERENCE_VERIFIED after reviewing the references",
  ALREADY_RECONCILED: "The bank transaction or funding is already in a live match",
  EXCEPTION_ALREADY_OPEN: "An unresolved exception of this kind already exists for this item",
  ACCOUNT_ALREADY_REGISTERED: "This bank account is already registered",
};

export class ReconRefusal extends Error {
  readonly http: HttpException;
  constructor(
    readonly reason: ReconDeniedReason,
    message?: string,
    readonly rowNumber?: number,
  ) {
    super(reason);
    this.http = new HttpException({ message: message ?? REFUSAL_MESSAGES[reason], code: reconErrorCode(reason) }, RECON_REFUSAL_STATUS[reason]);
  }
}
const refuse = (reason: ReconDeniedReason, message?: string, rowNumber?: number) => new ReconRefusal(reason, message, rowNumber);

/** Rolls a preview transaction back while carrying its result out. */
class PreviewRollback<T> extends Error {
  constructor(readonly row: T) {
    super("preview rollback");
  }
}

interface ReconStepUp {
  stepUpGrantId: string;
  stepUpAttestation: string;
}

interface ExecuteOptions {
  stepUp: ReconStepUp | null;
  /** Step-up operation details (the digest is recomputed from them); null for no step-up. */
  digestDetails: Record<string, unknown> | null;
  denial: ReconDeniedDetails;
  timeoutMs?: number;
  maxWaitMs?: number;
  /** Run, then roll everything back and return the row (statement preview). */
  rollback?: boolean;
}

type ImportRow = {
  import_id: string;
  row_count: number;
  new_count: number;
  duplicate_count: number;
  conflict_count: number;
  debit_count: number;
  exception_count: number;
  coverage_from: Date | null;
  coverage_to: Date | null;
};

const iso = (d: Date) => new Date(d).toISOString();
const isoOrNull = (d: Date | null) => (d ? iso(d) : null);
const dateOrNull = (d: Date | null) => (d ? iso(d).slice(0, 10) : null);

function telemetry(action: string, resourceId: string | undefined, metadata: Record<string, unknown>): TelemetryRecord {
  return { action, resource: "bank_reconciliation", ...(resourceId ? { resourceId } : {}), metadata };
}

/**
 * Bank reconciliation writes (Phase 13-3E, ADR-0028). Financial service only
 * (telvyn_finance).
 *
 * Each write is checked here (PLATFORM tenant, the operation's governed key and —
 * for decisions and proposals — an attestation for THIS request's recomputed
 * digest) and again, independently, by the SECURITY DEFINER function: actor and
 * assignment (RC001 / RC002), the step-up grant consumed in THIS transaction and its
 * digest recomputed from the function's own arguments (RC003), separation of duties
 * (RC020 / RC021), the funding's ledger posting (RC040) and every matching invariant.
 * Every change and its ALLOWED financial audit event commit together (RC090 /
 * FA006). No function here creates, reverses or modifies a ledger posting (R1).
 *
 * Refusals roll everything back (including the grant consumption) and are recorded as
 * DENIED financial audit events in their own transaction.
 */
@Injectable()
export class BankReconciliationService {
  private readonly logger = new Logger("BankReconciliation");

  constructor(
    private readonly prisma: FinancePrismaService,
    private readonly stepUp: StepUpConsumer,
    private readonly attestations: StepUpAttestationVerifier,
    private readonly denials: FinancialAuditDenialRecorder,
  ) {}

  // ---- receiving accounts (R2) ------------------------------------------------------
  async proposeAccount(caller: GovernanceCaller, input: ProposeReceivingAccountInput): Promise<GovernanceOutcome<ReceivingAccountProposed>> {
    const { ctx } = caller;
    const row = await this.execute<{ receiving_account_id: string; status: string; details_hash: string; account_hint: string }>(
      caller,
      RECON_ACCOUNT_PROPOSE_OPERATION,
      {
        stepUp: input,
        digestDetails: {
          currency: input.currency,
          label: input.label,
          accountIdentifier: input.accountIdentifier,
          valueDateWindowDays: String(input.valueDateWindowDays),
        },
        denial: { currency: input.currency },
      },
      (tx) => tx.$queryRaw`
        SELECT * FROM billing.bank_recon_account_propose(
          ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${caller.sessionId}::uuid, ${input.stepUpGrantId}::uuid,
          ${input.currency}::"Currency", ${input.label}, ${input.accountIdentifier}, ${input.valueDateWindowDays}::int)`,
    );
    const result = { id: row.receiving_account_id, status: row.status, detailsHash: row.details_hash, accountHint: row.account_hint };
    return { result, telemetry: telemetry("bank_recon.account_proposed", result.id, { currency: input.currency, accountHint: row.account_hint }) };
  }

  async decideAccount(caller: GovernanceCaller, id: string, input: DecideReceivingAccountInput): Promise<GovernanceOutcome<ReconDecision>> {
    const { ctx } = caller;
    const row = await this.execute<{ receiving_account_id: string; status: string; decided_at: Date | null }>(
      caller,
      RECON_ACCOUNT_DECIDE_OPERATION,
      {
        stepUp: input,
        digestDetails: { receivingAccountId: id, decision: input.decision, reasonCode: input.reasonCode, expectedDetailsHash: input.expectedDetailsHash },
        denial: { receivingAccountId: id },
      },
      (tx) => tx.$queryRaw`
        SELECT * FROM billing.bank_recon_account_decide(
          ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${caller.sessionId}::uuid, ${input.stepUpGrantId}::uuid,
          ${id}::uuid, ${input.decision}, ${input.reasonCode}, ${input.expectedDetailsHash})`,
    );
    return {
      result: { id: row.receiving_account_id, status: row.status, decidedAt: isoOrNull(row.decided_at) },
      telemetry: telemetry("bank_recon.account_decided", id, { decision: input.decision, reasonCode: input.reasonCode }),
    };
  }

  // ---- statement import (R3 / R4) -----------------------------------------------------
  async importStatement(caller: GovernanceCaller, input: ImportStatementInput, preview: boolean): Promise<GovernanceOutcome<StatementImportResult>> {
    const { ctx } = caller;
    const denial: ReconDeniedDetails = { receivingAccountId: input.receivingAccountId, ...(preview ? { preview: true as const } : {}) };
    const bytes = Buffer.from(input.contentBase64, "base64");
    let file: { contentSha256: string; rows: StatementRow[] } | null = null;
    const row = await this.execute<ImportRow>(
      caller,
      RECON_IMPORT_OPERATION,
      {
        stepUp: null,
        digestDetails: null,
        denial,
        timeoutMs: RECON_IMPORT_TX_TIMEOUT_MS,
        maxWaitMs: RECON_IMPORT_MAX_WAIT_MS,
        rollback: preview,
      },
      (tx) => {
        const f = file as unknown as { contentSha256: string; rows: StatementRow[] };
        const rowsJson = JSON.stringify(f.rows);
        const opening = input.bankOpeningBalance === undefined ? null : declaredBalanceToMicros(input.bankOpeningBalance);
        const closing = input.bankClosingBalance === undefined ? null : declaredBalanceToMicros(input.bankClosingBalance);
        return tx.$queryRaw`
          SELECT * FROM billing.bank_recon_import(
            ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${input.receivingAccountId}::uuid,
            ${f.contentSha256}, ${input.fileName}, ${rowsJson}::jsonb,
            ${opening}::bigint, ${closing}::bigint)`;
      },
      () => {
        // Base64 must be canonical (it re-encodes to itself), so the hashed bytes are exactly the uploaded ones.
        if (bytes.toString("base64") !== input.contentBase64) throw refuse("INVALID_FILE", "Invalid statement file: the content is not canonical base64");
        const parsed = parseBankStatementCsv(bytes);
        if (parsed.ok) file = parsed;
        else {
          const e = parsed.error;
          const where = e.line === 0 ? "" : ` line ${e.line}${e.column ? ` (${e.column})` : ""}:`;
          throw refuse("INVALID_FILE", `Invalid statement file:${where} ${e.problem}`, e.line);
        }
      },
    );
    const sha = (file as unknown as { contentSha256: string }).contentSha256;
    const result: StatementImportResult = {
      importId: preview ? null : row.import_id,
      preview,
      contentSha256: sha,
      rowCount: row.row_count,
      newCount: row.new_count,
      duplicateCount: row.duplicate_count,
      conflictCount: row.conflict_count,
      debitCount: row.debit_count,
      exceptionCount: row.exception_count,
      coverageFrom: dateOrNull(row.coverage_from),
      coverageTo: dateOrNull(row.coverage_to),
    };
    return {
      result,
      telemetry: telemetry(preview ? "bank_recon.import_previewed" : "bank_recon.statement_imported", result.importId ?? undefined, {
        receivingAccountId: input.receivingAccountId,
        contentSha256: sha,
        rowCount: row.row_count,
        newCount: row.new_count,
        duplicateCount: row.duplicate_count,
        conflictCount: row.conflict_count,
      }),
    };
  }

  // ---- matches (R6 / R7) ----------------------------------------------------------
  async proposeMatch(caller: GovernanceCaller, input: ProposeMatchInput): Promise<GovernanceOutcome<MatchProposed>> {
    const { ctx } = caller;
    const row = await this.execute<{ match_id: string; status: string; candidate_class: CandidateClass; requires_review: boolean; details_hash: string }>(
      caller,
      RECON_MATCH_PROPOSE_OPERATION,
      {
        stepUp: input,
        digestDetails: { bankTransactionId: input.bankTransactionId, fundingRequestId: input.fundingRequestId, reasonCode: input.reasonCode },
        denial: { bankTransactionId: input.bankTransactionId, fundingRequestId: input.fundingRequestId },
      },
      (tx) => tx.$queryRaw`
        SELECT * FROM billing.bank_recon_match_propose(
          ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${caller.sessionId}::uuid, ${input.stepUpGrantId}::uuid,
          ${input.bankTransactionId}::uuid, ${input.fundingRequestId}::uuid, ${input.reasonCode})`,
    );
    const result: MatchProposed = {
      id: row.match_id,
      status: row.status,
      candidateClass: row.candidate_class,
      requiresReview: row.requires_review,
      detailsHash: row.details_hash,
    };
    return {
      result,
      telemetry: telemetry("bank_recon.match_proposed", result.id, {
        bankTransactionId: input.bankTransactionId,
        fundingRequestId: input.fundingRequestId,
        candidateClass: row.candidate_class,
      }),
    };
  }

  async decideMatch(caller: GovernanceCaller, id: string, input: DecideMatchInput): Promise<GovernanceOutcome<MatchDecision>> {
    const { ctx } = caller;
    const row = await this.execute<{ match_id: string; status: string; ledger_transaction_id: string | null; decided_at: Date | null }>(
      caller,
      RECON_MATCH_DECIDE_OPERATION,
      {
        stepUp: input,
        digestDetails: { matchId: id, decision: input.decision, reasonCode: input.reasonCode, expectedDetailsHash: input.expectedDetailsHash },
        denial: { matchId: id },
      },
      (tx) => tx.$queryRaw`
        SELECT * FROM billing.bank_recon_match_decide(
          ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${caller.sessionId}::uuid, ${input.stepUpGrantId}::uuid,
          ${id}::uuid, ${input.decision}, ${input.reasonCode}, ${input.expectedDetailsHash})`,
    );
    return {
      result: { id: row.match_id, status: row.status, decidedAt: isoOrNull(row.decided_at), ledgerTransactionId: row.ledger_transaction_id },
      telemetry: telemetry("bank_recon.match_decided", id, { decision: input.decision, reasonCode: input.reasonCode }),
    };
  }

  async proposeReopen(caller: GovernanceCaller, id: string, input: ProposeReopenInput): Promise<GovernanceOutcome<ReopenProposed>> {
    const { ctx } = caller;
    const row = await this.execute<{ match_id: string; status: string; details_hash: string }>(
      caller,
      RECON_REOPEN_PROPOSE_OPERATION,
      { stepUp: input, digestDetails: { matchId: id, reasonCode: input.reasonCode }, denial: { matchId: id } },
      (tx) => tx.$queryRaw`
        SELECT * FROM billing.bank_recon_reopen_propose(
          ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${caller.sessionId}::uuid, ${input.stepUpGrantId}::uuid,
          ${id}::uuid, ${input.reasonCode})`,
    );
    return {
      result: { id: row.match_id, status: row.status, detailsHash: row.details_hash },
      telemetry: telemetry("bank_recon.reopen_proposed", id, { reasonCode: input.reasonCode }),
    };
  }

  async decideReopen(caller: GovernanceCaller, id: string, input: DecideReopenInput): Promise<GovernanceOutcome<ReconDecision>> {
    const { ctx } = caller;
    const row = await this.execute<{ match_id: string; status: string; decided_at: Date | null }>(
      caller,
      RECON_REOPEN_DECIDE_OPERATION,
      {
        stepUp: input,
        digestDetails: { matchId: id, decision: input.decision, reasonCode: input.reasonCode, expectedDetailsHash: input.expectedDetailsHash },
        denial: { matchId: id },
      },
      (tx) => tx.$queryRaw`
        SELECT * FROM billing.bank_recon_reopen_decide(
          ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${caller.sessionId}::uuid, ${input.stepUpGrantId}::uuid,
          ${id}::uuid, ${input.decision}, ${input.reasonCode}, ${input.expectedDetailsHash})`,
    );
    return {
      result: { id: row.match_id, status: row.status, decidedAt: isoOrNull(row.decided_at) },
      telemetry: telemetry("bank_recon.reopen_decided", id, { decision: input.decision, reasonCode: input.reasonCode }),
    };
  }

  // ---- exceptions (R7) --------------------------------------------------------------
  async openException(caller: GovernanceCaller, input: OpenExceptionInput): Promise<GovernanceOutcome<ExceptionOpened>> {
    const { ctx } = caller;
    const bank = input.bankTransactionId ?? null;
    const funding = input.fundingRequestId ?? null;
    const row = await this.execute<{ exception_id: string; status: string }>(
      caller,
      RECON_EXCEPTION_OPEN_OPERATION,
      {
        stepUp: null,
        digestDetails: null,
        denial: { ...(bank ? { bankTransactionId: bank } : {}), ...(funding ? { fundingRequestId: funding } : {}) },
      },
      (tx) => tx.$queryRaw`
        SELECT * FROM billing.bank_recon_exception_open(
          ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${input.kind}, ${bank}::uuid, ${funding}::uuid, ${input.reasonCode})`,
    );
    return {
      result: { id: row.exception_id, status: row.status },
      telemetry: telemetry("bank_recon.exception_opened", row.exception_id, { kind: input.kind, reasonCode: input.reasonCode }),
    };
  }

  async proposeResolution(caller: GovernanceCaller, id: string, input: ProposeResolutionInput): Promise<GovernanceOutcome<ResolutionProposed>> {
    const { ctx } = caller;
    const row = await this.execute<{ exception_id: string; status: string; details_hash: string }>(
      caller,
      RECON_EXCEPTION_PROPOSE_OPERATION,
      { stepUp: input, digestDetails: { exceptionId: id, resolutionCode: input.resolutionCode }, denial: { exceptionId: id } },
      (tx) => tx.$queryRaw`
        SELECT * FROM billing.bank_recon_exception_propose(
          ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${caller.sessionId}::uuid, ${input.stepUpGrantId}::uuid,
          ${id}::uuid, ${input.resolutionCode})`,
    );
    return {
      result: { id: row.exception_id, status: row.status, detailsHash: row.details_hash },
      telemetry: telemetry("bank_recon.resolution_proposed", id, { resolutionCode: input.resolutionCode }),
    };
  }

  async decideResolution(caller: GovernanceCaller, id: string, input: DecideResolutionInput): Promise<GovernanceOutcome<ReconDecision>> {
    const { ctx } = caller;
    const row = await this.execute<{ exception_id: string; status: string; decided_at: Date | null }>(
      caller,
      RECON_EXCEPTION_DECIDE_OPERATION,
      {
        stepUp: input,
        digestDetails: { exceptionId: id, decision: input.decision, reasonCode: input.reasonCode, expectedDetailsHash: input.expectedDetailsHash },
        denial: { exceptionId: id },
      },
      (tx) => tx.$queryRaw`
        SELECT * FROM billing.bank_recon_exception_decide(
          ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${caller.sessionId}::uuid, ${input.stepUpGrantId}::uuid,
          ${id}::uuid, ${input.decision}, ${input.reasonCode}, ${input.expectedDetailsHash})`,
    );
    return {
      result: { id: row.exception_id, status: row.status, decidedAt: isoOrNull(row.decided_at) },
      telemetry: telemetry("bank_recon.resolution_decided", id, { decision: input.decision, reasonCode: input.reasonCode }),
    };
  }

  // ---- internals --------------------------------------------------------------------

  private async execute<T>(
    caller: GovernanceCaller,
    operation: ReconOperation,
    opts: ExecuteOptions,
    call: (tx: Prisma.TransactionClient) => Promise<T[]>,
    precheck?: () => void,
  ): Promise<T> {
    let actorVerified = false;
    let denial = opts.denial;
    try {
      const { ctx } = caller;
      if (ctx.tenantType !== "PLATFORM") throw refuse("PLATFORM_REQUIRED");
      if (!ctx.permissions.has(RECON_OPERATION_PERMISSION[operation])) throw refuse("PERMISSION_DENIED");

      let od: string | null = null;
      if (opts.stepUp) {
        od = tryOperationDigest(operation, opts.digestDetails);
        if (od === null) throw refuse("INVALID_REQUEST");
        try {
          this.attestations.verify(opts.stepUp.stepUpAttestation, {
            userId: ctx.userId,
            sessionId: caller.sessionId,
            tenantId: ctx.tenantId,
            purpose: operation,
            operationDigest: od,
            grantId: opts.stepUp.stepUpGrantId,
          });
        } catch (e) {
          if (e instanceof AttestationError) throw refuse("STEP_UP_REQUIRED");
          throw e;
        }
      }
      actorVerified = true;
      if (precheck) precheck();

      try {
        return await runInTrackedTransaction(
          this.prisma,
          async (tx) => {
            if (opts.stepUp && od) {
              await this.stepUp.consume(
                opts.stepUp.stepUpGrantId,
                { userId: ctx.userId, sessionId: caller.sessionId, tenantId: ctx.tenantId, purpose: operation, operationDigest: od },
                tx,
              );
            }
            const r = (await call(tx))[0];
            if (!r) throw new Error(`${operation} returned no row`);
            if (opts.rollback) throw new PreviewRollback(r);
            return r;
          },
          { timeout: opts.timeoutMs ?? RECON_TX_TIMEOUT_MS, maxWait: opts.maxWaitMs ?? RECON_TX_MAX_WAIT_MS },
        );
      } catch (e) {
        if (e instanceof PreviewRollback) return e.row as T;
        throw this.classify(e, operation);
      }
    } catch (e) {
      if (!(e instanceof ReconRefusal)) throw e;
      if (e.rowNumber !== undefined) denial = { ...denial, rowNumber: e.rowNumber };
      const details: ReconDeniedDetails = actorVerified ? denial : { ...denial, actorVerified: false };
      await this.recordDenial(caller, operation, details, e.reason);
      throw e.http;
    }
  }

  private classify(e: unknown, operation: ReconOperation): Error {
    if (e instanceof ReconRefusal) return e;
    if (e instanceof StepUpError) return refuse("STEP_UP_REQUIRED");
    const code = governanceSqlstateOf(e);
    const reason = code ? RECON_SQLSTATE_REFUSAL[code] : undefined;
    if (reason) return refuse(reason);
    // P2024 / P2028: no pooled connection in time, or the interactive transaction hit its
    // wait / timeout bound. Prisma rolled the transaction back, so nothing was stored.
    const prismaCode = (e as { code?: unknown } | null | undefined)?.code;
    if ((code && TRANSIENT_SQLSTATES.has(code)) || prismaCode === "P2024" || prismaCode === "P2028") {
      this.logger.warn(`${operation} contention (${code})`);
      return new ServiceUnavailableException({ message: "The reconciliation item is busy; retry shortly", code: "busy" });
    }
    this.logger.error(`${operation} failed: ${code ?? financialReadErrorKind(e)}`);
    return new InternalServerErrorException("The reconciliation action failed");
  }

  private async recordDenial(caller: GovernanceCaller, operation: ReconOperation, details: ReconDeniedDetails, reason: ReconDeniedReason): Promise<void> {
    try {
      await this.denials.recordDenied(
        { ctx: caller.ctx, req: caller.req },
        {
          operation,
          permission: RECON_OPERATION_PERMISSION[operation],
          reasonCode: reason,
          details,
          idempotencyKey: null,
          correlationId: caller.correlationId ?? null,
        },
      );
    } catch (err) {
      this.logger.error(`denied-attempt audit failed for ${operation}/${reason}: ${err instanceof Error ? err.name : "unknown"}`);
      throw new InternalServerErrorException("The request was refused and its audit record could not be written");
    }
  }
}
