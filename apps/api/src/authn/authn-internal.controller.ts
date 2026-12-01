import { Body, Controller, ForbiddenException, HttpCode, Post, UseGuards } from "@nestjs/common";
import { ZodPipe } from "@/common/zod.pipe";
import { StepUpError } from "@/common/step-up";
import { InternalCallerGuard, InternalOperation } from "@/common/internal/callee";
import {
  INTERNAL_ROUTE_PREFIX,
  MfaDisableRequest,
  MfaEnableRequest,
  MfaEnrollRequest,
  MfaVerifyLoginRequest,
  StepUpIssueRequest,
  type MfaEnableResponse,
  type MfaEnrollResponse,
  type MfaVerifyLoginResponse,
  type StepUpIssueResponse,
} from "@/common/internal/operations";
import type { z } from "zod";
import { MfaService } from "./mfa.service";
import { StepUpIssuer } from "./step-up-issuer.service";

/**
 * The authentication service's ONLY operations (ADR-0025 I6). Each is reachable
 * only with a valid caller assertion from the general API for exactly that
 * operation and a strict body. The subject comes from the general API's
 * assertion (it remains the session authority, RR-4), but no MFA state changes
 * and no step-up evidence is issued without proof of the authenticator (a
 * code) — except `mfa.enroll` for a user whose MFA is not enabled.
 */
@Controller(INTERNAL_ROUTE_PREFIX)
@UseGuards(InternalCallerGuard)
export class AuthnInternalController {
  constructor(
    private readonly mfa: MfaService,
    private readonly stepUp: StepUpIssuer,
  ) {}

  @Post("mfa.enroll")
  @HttpCode(200)
  @InternalOperation("mfa.enroll")
  enroll(@Body(new ZodPipe(MfaEnrollRequest)) body: z.infer<typeof MfaEnrollRequest>): Promise<MfaEnrollResponse> {
    return this.mfa.enroll(body.userId);
  }

  @Post("mfa.enable")
  @HttpCode(200)
  @InternalOperation("mfa.enable")
  enable(@Body(new ZodPipe(MfaEnableRequest)) body: z.infer<typeof MfaEnableRequest>): Promise<MfaEnableResponse> {
    return this.mfa.enable(body.userId, body.code);
  }

  @Post("mfa.disable")
  @HttpCode(200)
  @InternalOperation("mfa.disable")
  async disable(@Body(new ZodPipe(MfaDisableRequest)) body: z.infer<typeof MfaDisableRequest>): Promise<{ disabled: boolean }> {
    return { disabled: await this.mfa.disable(body.userId, body.code) };
  }

  @Post("mfa.verify_login")
  @HttpCode(200)
  @InternalOperation("mfa.verify_login")
  async verifyLogin(@Body(new ZodPipe(MfaVerifyLoginRequest)) body: z.infer<typeof MfaVerifyLoginRequest>): Promise<MfaVerifyLoginResponse> {
    return { ok: await this.mfa.verifyCode(body.userId, body.code) };
  }

  @Post("step_up.issue")
  @HttpCode(201)
  @InternalOperation("step_up.issue")
  async issue(@Body(new ZodPipe(StepUpIssueRequest)) body: z.infer<typeof StepUpIssueRequest>): Promise<StepUpIssueResponse> {
    try {
      const g = await this.stepUp.issue(
        { userId: body.userId, sessionId: body.sessionId, tenantId: body.tenantId, purpose: body.purpose },
        body.operation,
        body.code,
      );
      return { grantId: g.grantId, expiresAt: g.expiresAt.toISOString(), attestation: g.attestation };
    } catch (e) {
      // Generic refusal; the reason is returned for the general API's security telemetry only.
      if (e instanceof StepUpError) {
        throw new ForbiddenException({ message: "Step-up verification failed", code: "step_up_failed", reason: e.reason });
      }
      throw e;
    }
  }
}
