import { Body, Controller, ForbiddenException, HttpCode, Post, UseGuards } from "@nestjs/common";
import type { z } from "zod";
import { ZodPipe } from "@/common/zod.pipe";
import type { RequestContext } from "@/common/request-context";
import type { TenantContext } from "@/authz/tenant-context";
import { InternalCallerGuard, InternalOperation } from "@/common/internal/callee";
import {
  GovernanceApproveInternal,
  GovernanceCancelInternal,
  GovernanceGetRequestInternal,
  GovernanceListAssignmentsInternal,
  GovernanceListRequestsInternal,
  GovernanceRejectInternal,
  GovernanceRequestInternal,
  GovernanceRevokeInternal,
  FundingApproveInternal,
  FundingCancelInternal,
  FundingCreateInternal,
  FundingGetInternal,
  FundingListInternal,
  FundingRejectInternal,
  INTERNAL_ROUTE_PREFIX,
  ProvisionInternalRequest,
  ReconAccountDecideInternal,
  ReconAccountProposeInternal,
  ReconExceptionDecideInternal,
  ReconExceptionOpenInternal,
  ReconExceptionProposeInternal,
  ReconImportInternal,
  ReconMatchDecideInternal,
  ReconMatchProposeInternal,
  ReconReopenDecideInternal,
  ReconReopenProposeInternal,
  TransitionInternalRequest,
  type AssertedActor,
  type FinanceResult,
} from "@/common/internal/operations";
import { BillingAccountProvisioningService, type ProvisionedBillingAccount } from "@/billing/billing-account-provisioning.service";
import { BillingAccountLifecycleService, type BillingAccountTransitionResult } from "@/billing/billing-account-lifecycle.service";
import {
  FinancialPermissionGovernanceService,
  type GovernanceCaller,
  type GovernanceOutcome,
} from "@/billing/financial-permission-governance.service";
import { PrepaidFundingService } from "@/billing/prepaid-funding.service";
import { BankReconciliationService } from "@/billing/bank-reconciliation.service";
import { FinanceActorResolver } from "./finance-actor";

/** The financial audit never stores request network data (O6); this process has none to give. */
const NO_REQUEST_CONTEXT: RequestContext = { ipAddress: null, userAgent: null };

/**
 * The financial service's ONLY operations (ADR-0025 I7): the seven step-up
 * protected writes, the four prepaid-funding writes and two funding reads
 * (Phase 13-3C, ADR-0026 F11), the eleven bank-reconciliation writes (Phase 13-3E,
 * ADR-0028; the statement preview is an import rolled back), plus the three governance READS (deviation, documented in
 * ADR-0025 §Implementation notes: the governance tables are readable only by
 * telvyn_finance and there is no telvyn_app definer read function for them).
 *
 * Every route requires a valid caller assertion from the general API for exactly
 * that operation and a strict body. The actor is the general API's assertion;
 * authority and tenant type are re-derived from the database
 * (FinanceActorResolver), and every write additionally requires a step-up
 * attestation that the service verifies against the digest it recomputes from
 * the request (inside the services, so a refusal is audited).
 */
@Controller(INTERNAL_ROUTE_PREFIX)
@UseGuards(InternalCallerGuard)
export class FinanceInternalController {
  constructor(
    private readonly actors: FinanceActorResolver,
    private readonly provisioning: BillingAccountProvisioningService,
    private readonly lifecycle: BillingAccountLifecycleService,
    private readonly governance: FinancialPermissionGovernanceService,
    private readonly funding: PrepaidFundingService,
    private readonly recon: BankReconciliationService,
  ) {}

  @Post("billing_account.provision")
  @HttpCode(200)
  @InternalOperation("billing_account.provision")
  async provision(
    @Body(new ZodPipe(ProvisionInternalRequest)) body: z.infer<typeof ProvisionInternalRequest>,
  ): Promise<FinanceResult<ProvisionedBillingAccount>> {
    const ctx = await this.actor(body.actor);
    const account = await this.provisioning.provision(
      { ctx, sessionId: body.actor.sessionId, req: NO_REQUEST_CONTEXT, correlationId: body.correlationId },
      body.request,
      body.idempotencyKey ?? undefined,
    );
    return {
      status: account.replayed ? 200 : 201,
      result: account,
      telemetry: {
        action: account.replayed ? "billing_account.provision_replayed" : "billing_account.provisioned",
        resource: "billing_account",
        resourceId: account.id,
        metadata: { targetTenantId: account.tenantId, accountNumber: account.accountNumber },
      },
    };
  }

  @Post("billing_account.transition")
  @HttpCode(200)
  @InternalOperation("billing_account.transition")
  async transition(
    @Body(new ZodPipe(TransitionInternalRequest)) body: z.infer<typeof TransitionInternalRequest>,
  ): Promise<FinanceResult<BillingAccountTransitionResult>> {
    const ctx = await this.actor(body.actor);
    const r = await this.lifecycle.transition(
      { ctx, sessionId: body.actor.sessionId, req: NO_REQUEST_CONTEXT, correlationId: body.correlationId },
      body.billingAccountId,
      body.request,
      body.idempotencyKey ?? undefined,
    );
    return {
      status: r.replayed ? 200 : 201,
      result: r,
      telemetry: {
        action: r.replayed ? "billing_account.transition_replayed" : "billing_account.transitioned",
        resource: "billing_account",
        resourceId: r.billingAccountId,
        metadata: { from: r.fromStatus, to: r.toStatus, reasonCode: r.reasonCode, transitionId: r.transitionId },
      },
    };
  }

  @Post("financial_permission.request")
  @HttpCode(200)
  @InternalOperation("financial_permission.request")
  async request(@Body(new ZodPipe(GovernanceRequestInternal)) body: z.infer<typeof GovernanceRequestInternal>) {
    const out = await this.governance.createRequest(await this.caller(body.actor, body.correlationId), body.request);
    return finance(out.result.replayed ? 200 : 201, out);
  }

  @Post("financial_permission.approve")
  @HttpCode(200)
  @InternalOperation("financial_permission.approve")
  async approve(@Body(new ZodPipe(GovernanceApproveInternal)) body: z.infer<typeof GovernanceApproveInternal>) {
    return finance(200, await this.governance.approveRequest(await this.caller(body.actor, body.correlationId), body.requestId, body.request));
  }

  @Post("financial_permission.reject")
  @HttpCode(200)
  @InternalOperation("financial_permission.reject")
  async reject(@Body(new ZodPipe(GovernanceRejectInternal)) body: z.infer<typeof GovernanceRejectInternal>) {
    return finance(200, await this.governance.rejectRequest(await this.caller(body.actor, body.correlationId), body.requestId, body.request));
  }

  @Post("financial_permission.cancel")
  @HttpCode(200)
  @InternalOperation("financial_permission.cancel")
  async cancel(@Body(new ZodPipe(GovernanceCancelInternal)) body: z.infer<typeof GovernanceCancelInternal>) {
    return finance(200, await this.governance.cancelRequest(await this.caller(body.actor, body.correlationId), body.requestId, body.request));
  }

  @Post("financial_permission.revoke")
  @HttpCode(200)
  @InternalOperation("financial_permission.revoke")
  async revoke(@Body(new ZodPipe(GovernanceRevokeInternal)) body: z.infer<typeof GovernanceRevokeInternal>) {
    return finance(
      200,
      await this.governance.revokeAssignment(await this.caller(body.actor, body.correlationId), body.assignmentId, body.request),
    );
  }

  @Post("financial_permission.list_requests")
  @HttpCode(200)
  @InternalOperation("financial_permission.list_requests")
  async listRequests(@Body(new ZodPipe(GovernanceListRequestsInternal)) body: z.infer<typeof GovernanceListRequestsInternal>) {
    return finance(200, await this.governance.listRequests(await this.caller(body.actor, null), body.query));
  }

  @Post("financial_permission.get_request")
  @HttpCode(200)
  @InternalOperation("financial_permission.get_request")
  async getRequest(@Body(new ZodPipe(GovernanceGetRequestInternal)) body: z.infer<typeof GovernanceGetRequestInternal>) {
    return finance(200, await this.governance.getRequest(await this.caller(body.actor, null), body.requestId));
  }

  @Post("financial_permission.list_assignments")
  @HttpCode(200)
  @InternalOperation("financial_permission.list_assignments")
  async listAssignments(@Body(new ZodPipe(GovernanceListAssignmentsInternal)) body: z.infer<typeof GovernanceListAssignmentsInternal>) {
    return finance(200, await this.governance.listAssignments(await this.caller(body.actor, null), body.query));
  }

  // ---- prepaid manual funding (Phase 13-3C, ADR-0026 F11) ----------------------------

  @Post("prepaid_funding.request")
  @HttpCode(200)
  @InternalOperation("prepaid_funding.request")
  async fundingRequest(@Body(new ZodPipe(FundingCreateInternal)) body: z.infer<typeof FundingCreateInternal>) {
    const out = await this.funding.createRequest(await this.caller(body.actor, body.correlationId), body.request);
    return finance(out.result.replayed ? 200 : 201, out);
  }

  @Post("prepaid_funding.approve")
  @HttpCode(200)
  @InternalOperation("prepaid_funding.approve")
  async fundingApprove(@Body(new ZodPipe(FundingApproveInternal)) body: z.infer<typeof FundingApproveInternal>) {
    return finance(200, await this.funding.approveRequest(await this.caller(body.actor, body.correlationId), body.requestId, body.request));
  }

  @Post("prepaid_funding.reject")
  @HttpCode(200)
  @InternalOperation("prepaid_funding.reject")
  async fundingReject(@Body(new ZodPipe(FundingRejectInternal)) body: z.infer<typeof FundingRejectInternal>) {
    return finance(200, await this.funding.rejectRequest(await this.caller(body.actor, body.correlationId), body.requestId, body.request));
  }

  @Post("prepaid_funding.cancel")
  @HttpCode(200)
  @InternalOperation("prepaid_funding.cancel")
  async fundingCancel(@Body(new ZodPipe(FundingCancelInternal)) body: z.infer<typeof FundingCancelInternal>) {
    return finance(200, await this.funding.cancelRequest(await this.caller(body.actor, body.correlationId), body.requestId, body.request));
  }

  @Post("prepaid_funding.list")
  @HttpCode(200)
  @InternalOperation("prepaid_funding.list")
  async fundingList(@Body(new ZodPipe(FundingListInternal)) body: z.infer<typeof FundingListInternal>) {
    return finance(200, await this.funding.listRequests(await this.caller(body.actor, null), body.query));
  }

  @Post("prepaid_funding.get")
  @HttpCode(200)
  @InternalOperation("prepaid_funding.get")
  async fundingGet(@Body(new ZodPipe(FundingGetInternal)) body: z.infer<typeof FundingGetInternal>) {
    return finance(200, await this.funding.getRequest(await this.caller(body.actor, null), body.requestId));
  }

  // ---- bank reconciliation (Phase 13-3E, ADR-0028) -----------------------------------

  @Post("bank_recon.account_propose")
  @HttpCode(200)
  @InternalOperation("bank_recon.account_propose")
  async reconAccountPropose(@Body(new ZodPipe(ReconAccountProposeInternal)) body: z.infer<typeof ReconAccountProposeInternal>) {
    return finance(201, await this.recon.proposeAccount(await this.caller(body.actor, body.correlationId), body.request));
  }

  @Post("bank_recon.account_decide")
  @HttpCode(200)
  @InternalOperation("bank_recon.account_decide")
  async reconAccountDecide(@Body(new ZodPipe(ReconAccountDecideInternal)) body: z.infer<typeof ReconAccountDecideInternal>) {
    return finance(200, await this.recon.decideAccount(await this.caller(body.actor, body.correlationId), body.receivingAccountId, body.request));
  }

  @Post("bank_recon.import_preview")
  @HttpCode(200)
  @InternalOperation("bank_recon.import_preview")
  async reconImportPreview(@Body(new ZodPipe(ReconImportInternal)) body: z.infer<typeof ReconImportInternal>) {
    return finance(200, await this.recon.importStatement(await this.caller(body.actor, body.correlationId), body.request, true));
  }

  @Post("bank_recon.import")
  @HttpCode(200)
  @InternalOperation("bank_recon.import")
  async reconImport(@Body(new ZodPipe(ReconImportInternal)) body: z.infer<typeof ReconImportInternal>) {
    return finance(201, await this.recon.importStatement(await this.caller(body.actor, body.correlationId), body.request, false));
  }

  @Post("bank_recon.match_propose")
  @HttpCode(200)
  @InternalOperation("bank_recon.match_propose")
  async reconMatchPropose(@Body(new ZodPipe(ReconMatchProposeInternal)) body: z.infer<typeof ReconMatchProposeInternal>) {
    return finance(201, await this.recon.proposeMatch(await this.caller(body.actor, body.correlationId), body.request));
  }

  @Post("bank_recon.match_decide")
  @HttpCode(200)
  @InternalOperation("bank_recon.match_decide")
  async reconMatchDecide(@Body(new ZodPipe(ReconMatchDecideInternal)) body: z.infer<typeof ReconMatchDecideInternal>) {
    return finance(200, await this.recon.decideMatch(await this.caller(body.actor, body.correlationId), body.matchId, body.request));
  }

  @Post("bank_recon.reopen_propose")
  @HttpCode(200)
  @InternalOperation("bank_recon.reopen_propose")
  async reconReopenPropose(@Body(new ZodPipe(ReconReopenProposeInternal)) body: z.infer<typeof ReconReopenProposeInternal>) {
    return finance(200, await this.recon.proposeReopen(await this.caller(body.actor, body.correlationId), body.matchId, body.request));
  }

  @Post("bank_recon.reopen_decide")
  @HttpCode(200)
  @InternalOperation("bank_recon.reopen_decide")
  async reconReopenDecide(@Body(new ZodPipe(ReconReopenDecideInternal)) body: z.infer<typeof ReconReopenDecideInternal>) {
    return finance(200, await this.recon.decideReopen(await this.caller(body.actor, body.correlationId), body.matchId, body.request));
  }

  @Post("bank_recon.exception_open")
  @HttpCode(200)
  @InternalOperation("bank_recon.exception_open")
  async reconExceptionOpen(@Body(new ZodPipe(ReconExceptionOpenInternal)) body: z.infer<typeof ReconExceptionOpenInternal>) {
    return finance(201, await this.recon.openException(await this.caller(body.actor, body.correlationId), body.request));
  }

  @Post("bank_recon.exception_propose")
  @HttpCode(200)
  @InternalOperation("bank_recon.exception_propose")
  async reconExceptionPropose(@Body(new ZodPipe(ReconExceptionProposeInternal)) body: z.infer<typeof ReconExceptionProposeInternal>) {
    return finance(200, await this.recon.proposeResolution(await this.caller(body.actor, body.correlationId), body.exceptionId, body.request));
  }

  @Post("bank_recon.exception_decide")
  @HttpCode(200)
  @InternalOperation("bank_recon.exception_decide")
  async reconExceptionDecide(@Body(new ZodPipe(ReconExceptionDecideInternal)) body: z.infer<typeof ReconExceptionDecideInternal>) {
    return finance(200, await this.recon.decideResolution(await this.caller(body.actor, body.correlationId), body.exceptionId, body.request));
  }

  private async actor(actor: AssertedActor): Promise<TenantContext> {
    const ctx = await this.actors.resolve(actor);
    if (!ctx) throw new ForbiddenException("No active membership for this tenant");
    return ctx;
  }

  private async caller(actor: AssertedActor, correlationId: string | null): Promise<GovernanceCaller> {
    return { ctx: await this.actor(actor), sessionId: actor.sessionId, req: NO_REQUEST_CONTEXT, correlationId };
  }
}

function finance<T>(status: number, out: GovernanceOutcome<T>): FinanceResult<T> {
  return { status, result: out.result, telemetry: out.telemetry };
}
