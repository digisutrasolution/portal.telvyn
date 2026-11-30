import { Body, Controller, Headers, Param, ParseUUIDPipe, Post, Req, Res, UseGuards } from "@nestjs/common";
import type { Request, Response } from "express";
import { requestContext } from "@/common/request-context";
import { ZodPipe } from "@/common/zod.pipe";
import { Auth, JwtAuthGuard } from "@/auth/jwt-auth.guard";
import type { AccessClaims } from "@/auth/token.service";
import { TenantGuard } from "@/authz/tenant.guard";
import { CurrentTenant } from "@/authz/authz.decorators";
import type { TenantContext } from "@/authz/tenant-context";
import { BillingAccountLifecycleService } from "./billing-account-lifecycle.service";
import { TransitionBillingAccountDto, type TransitionBillingAccountInput } from "./billing-account-lifecycle.contract";

const CORRELATION_ID = /^[A-Za-z0-9\-_.:]{1,128}$/;

/**
 * Platform billing-account lifecycle API (Phase 13-2B S6).
 *
 * Authorization is deny-by-default and enforced INSIDE
 * BillingAccountLifecycleService (platform tenant + a lifecycle permission + a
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
  constructor(private readonly lifecycle: BillingAccountLifecycleService) {}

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
    const result = await this.lifecycle.transition(
      {
        ctx,
        sessionId: auth.sid,
        req: requestContext(req),
        correlationId: correlationId && CORRELATION_ID.test(correlationId) ? correlationId : null,
      },
      id,
      body,
      idempotencyKey,
    );
    res.status(result.replayed ? 200 : 201);
    return result;
  }
}
