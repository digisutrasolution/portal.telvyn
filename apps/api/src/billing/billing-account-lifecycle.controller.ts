import { Body, Controller, Headers, Param, ParseUUIDPipe, Post, Req, Res, UseGuards } from "@nestjs/common";
import type { Request, Response } from "express";
import { ZodPipe } from "@/common/zod.pipe";
import { Auth, JwtAuthGuard } from "@/auth/jwt-auth.guard";
import type { AccessClaims } from "@/auth/token.service";
import { TenantGuard } from "@/authz/tenant.guard";
import { CurrentTenant } from "@/authz/authz.decorators";
import type { TenantContext } from "@/authz/tenant-context";
import type { BillingAccountTransitionResult } from "./billing-account-lifecycle.service";
import { FinanceClient, assertedActor, sanitizeCorrelationId } from "./finance.client";
import { TransitionBillingAccountDto, type TransitionBillingAccountInput } from "./billing-account-lifecycle.contract";

/**
 * Platform billing-account lifecycle API (Phase 13-2B S6).
 *
 * Executed by the financial service (ADR-0025 I7). Authorization is
 * deny-by-default and enforced INSIDE BillingAccountLifecycleService in `finance` (platform tenant + a lifecycle permission + a
 * fresh step-up grant) and again, per edge, by billing.billing_account_transition
 * — not by the generic PermissionGuard/PlatformGuard — so every refused attempt
 * by an authenticated member is recorded as a DENIED financial audit event.
 *
 * Responses: 201 a new transition; 200 a replay of an earlier completed request
 * with the same Idempotency-Key and identical parameters.
 */
@Controller("v1/platform/billing-accounts/:id/transitions")
@UseGuards(JwtAuthGuard, TenantGuard)
export class BillingAccountLifecycleController {
  constructor(private readonly finance: FinanceClient) {}

  @Post()
  async transition(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(TransitionBillingAccountDto)) body: TransitionBillingAccountInput,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const out = await this.finance.execute<BillingAccountTransitionResult>(
      "billing_account.transition",
      {
        actor: assertedActor(auth, ctx),
        billingAccountId: id,
        request: body,
        idempotencyKey: idempotencyKey ?? null,
        correlationId: sanitizeCorrelationId(correlationId),
      },
      ctx,
      req,
    );
    res.status(out.status);
    return out.result;
  }
}
