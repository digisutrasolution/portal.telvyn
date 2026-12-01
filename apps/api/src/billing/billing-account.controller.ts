import { Body, Controller, Headers, Post, Req, Res, UseGuards } from "@nestjs/common";
import type { Request, Response } from "express";
import { ZodPipe } from "@/common/zod.pipe";
import { Auth, JwtAuthGuard } from "@/auth/jwt-auth.guard";
import type { AccessClaims } from "@/auth/token.service";
import { TenantGuard } from "@/authz/tenant.guard";
import { CurrentTenant } from "@/authz/authz.decorators";
import type { TenantContext } from "@/authz/tenant-context";
import type { ProvisionedBillingAccount } from "./billing-account-provisioning.service";
import { FinanceClient, assertedActor, sanitizeCorrelationId } from "./finance.client";
import { ProvisionBillingAccountDto, type ProvisionBillingAccountInput } from "./billing-account-provisioning.contract";

/**
 * Platform billing-account provisioning API (Phase 13-2B S5).
 *
 * Executed by the financial service (ADR-0025 I7): this controller forwards the
 * authenticated actor, the strict body (including the step-up attestation) and
 * the raw Idempotency-Key. Authorization is deny-by-default and enforced INSIDE
 * BillingAccountProvisioningService in `finance` (platform tenant + explicit, MFA-effective
 * `billing.account.provision` + a fresh single-use step-up grant) and again by
 * the database function billing.billing_account_provision — not by the generic
 * PermissionGuard/PlatformGuard — so that every refused attempt by an
 * authenticated member is recorded as a DENIED financial audit event (BA-14).
 * Unauthenticated requests and members without an active tenant are refused by
 * JwtAuthGuard / TenantGuard before reaching it.
 *
 * Responses: 201 a new account; 200 a replay of an earlier completed request with
 * the same Idempotency-Key and identical parameters.
 */
@Controller("v1/platform/billing-accounts")
@UseGuards(JwtAuthGuard, TenantGuard)
export class BillingAccountController {
  constructor(private readonly finance: FinanceClient) {}

  @Post()
  async provision(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Body(new ZodPipe(ProvisionBillingAccountDto)) body: ProvisionBillingAccountInput,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const out = await this.finance.execute<ProvisionedBillingAccount>(
      "billing_account.provision",
      {
        actor: assertedActor(auth, ctx),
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
