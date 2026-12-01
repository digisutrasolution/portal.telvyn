import { Body, Controller, ForbiddenException, HttpCode, Post, Req, UseGuards } from "@nestjs/common";
import type { Request } from "express";
import { requestContext } from "@/common/request-context";
import { ZodPipe } from "@/common/zod.pipe";
import { STEP_UP_PURPOSES } from "@/common/step-up";
import { TenantGuard } from "@/authz/tenant.guard";
import { CurrentTenant } from "@/authz/authz.decorators";
import type { TenantContext } from "@/authz/tenant-context";
import { Auth, JwtAuthGuard } from "./jwt-auth.guard";
import type { AccessClaims } from "./token.service";
import { RateLimitService, RATE_RULES } from "./rate-limit.service";
import { SecurityEventsService } from "./security-events.service";
import { AuthnClient } from "./authn.client";
import { StepUpIssueDto, type StepUpIssueInput } from "./dto";
import { BeginConfirmationDto, type BeginConfirmationInput } from "@/billing/prepaid-funding.contract";

/**
 * Financial step-up issuance (ADR-0022 Amendment 5 BA-15; Phase 13-2B S5;
 * ADR-0025 I4). The caller proves a FRESH TOTP code for ONE named operation
 * (`purpose` + the immutable `operation` details of the protected request). The
 * authentication service verifies the code, records a single-use grant bound to
 * user, session, active tenant, purpose and the operation digest (valid 300 s)
 * and returns a signed step-up attestation; this controller returns both. The
 * client presents `stepUpGrantId` + `stepUpAttestation` on that one request; the
 * financial service recomputes the digest from it and refuses any mismatch.
 * Identity, session and tenant come from the authenticated token and the
 * server-built TenantContext — never the body.
 *
 * Every refusal is the same generic 403 (no detail on which check failed). If
 * the authentication service is unavailable: 503 + Retry-After. Issuance and
 * failures are recorded as security telemetry (SecurityEvent) — not as financial
 * audit (O6). The attestation is never logged.
 */
@Controller("v1/auth/step-up")
@UseGuards(JwtAuthGuard, TenantGuard)
export class StepUpController {
  constructor(
    private readonly authn: AuthnClient,
    private readonly rate: RateLimitService,
    private readonly events: SecurityEventsService,
  ) {}

  @Post()
  @HttpCode(201)
  async issue(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Body(new ZodPipe(StepUpIssueDto)) body: StepUpIssueInput,
    @Req() req: Request,
  ) {
    const rc = requestContext(req);
    await this.rate.consume(RATE_RULES.stepUp, auth.sub);
    if (!STEP_UP_PURPOSES.has(body.purpose)) {
      await this.events.record("step_up.failed", rc, auth.sub, { purpose: body.purpose, reason: "invalid_purpose" });
      throw new ForbiddenException("Step-up verification failed");
    }
    const outcome = await this.authn.issueStepUp({
      userId: auth.sub,
      sessionId: auth.sid,
      tenantId: ctx.tenantId,
      purpose: body.purpose,
      operation: body.operation,
      code: body.code,
      ...(body.confirmationId && body.confirmationCode
        ? { confirmationId: body.confirmationId, confirmationCode: body.confirmationCode }
        : {}),
    });
    if (!outcome.ok) {
      await this.events.record("step_up.failed", rc, auth.sub, { purpose: body.purpose, reason: outcome.reason.slice(0, 32) });
      throw new ForbiddenException("Step-up verification failed");
    }
    await this.events.record("step_up.issued", rc, auth.sub, { purpose: body.purpose, grantId: outcome.grant.grantId });
    return {
      grantId: outcome.grant.grantId,
      purpose: body.purpose,
      expiresAt: outcome.grant.expiresAt,
      attestation: outcome.grant.attestation,
    };
  }

  /**
   * ADR-0026 F9 (RR-TXSIG-001): start the out-of-band confirmation a money-moving
   * step-up needs. The authentication service renders the operation from the
   * database and sends the details + a one-time code to the user's email of
   * record; this process never sees the code. Same generic 403 on any refusal.
   */
  @Post("confirmations")
  @HttpCode(201)
  async beginConfirmation(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Body(new ZodPipe(BeginConfirmationDto)) body: BeginConfirmationInput,
    @Req() req: Request,
  ) {
    const rc = requestContext(req);
    await this.rate.consume(RATE_RULES.stepUp, auth.sub);
    const outcome = await this.authn.beginConfirmation({
      userId: auth.sub,
      sessionId: auth.sid,
      tenantId: ctx.tenantId,
      purpose: body.purpose,
      operation: body.operation,
    });
    if (!outcome.ok) {
      await this.events.record("step_up.confirmation_failed", rc, auth.sub, { purpose: body.purpose, reason: outcome.reason.slice(0, 32) });
      throw new ForbiddenException("Step-up verification failed");
    }
    await this.events.record("step_up.confirmation_started", rc, auth.sub, {
      purpose: body.purpose,
      confirmationId: outcome.confirmation.confirmationId,
    });
    return outcome.confirmation;
  }
}
