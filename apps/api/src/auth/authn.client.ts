import { HttpException, HttpStatus, Injectable } from "@nestjs/common";
import { InternalServiceClient } from "@/common/internal/internal-client";
import type {
  MfaEnableResponse,
  MfaEnrollResponse,
  MfaVerifyLoginResponse,
  StepUpConfirmBeginResponse,
  StepUpIssueResponse,
} from "@/common/internal/operations";

export type StepUpConfirmOutcome =
  | { ok: true; confirmation: StepUpConfirmBeginResponse }
  | { ok: false; reason: string };

export type StepUpIssueOutcome =
  | { ok: true; grant: StepUpIssueResponse }
  | { ok: false; reason: string };

/**
 * The general API's typed view of the authentication service (ADR-0025 I6).
 * The API holds no MFA key, no telvyn_authn credential and no attestation key;
 * every MFA proof and every step-up issuance happens in `authn`. Transport
 * failure / 5xx → 503 + Retry-After (never success, never retried).
 */
@Injectable()
export class AuthnClient {
  constructor(private readonly client: InternalServiceClient) {}

  async enroll(userId: string): Promise<MfaEnrollResponse> {
    const res = await this.client.callAuthn("mfa.enroll", { userId });
    if (res.status !== 200) this.client.relay(res);
    return res.body as MfaEnrollResponse;
  }

  async enable(userId: string, code: string): Promise<MfaEnableResponse> {
    const res = await this.client.callAuthn("mfa.enable", { userId, code });
    if (res.status !== 200) this.client.relay(res);
    return res.body as MfaEnableResponse;
  }

  /** True when the code was proven and MFA is now disabled. */
  async disable(userId: string, code: string): Promise<boolean> {
    const res = await this.client.callAuthn("mfa.disable", { userId, code });
    if (res.status !== 200) this.client.relay(res);
    return (res.body as { disabled?: unknown })?.disabled === true;
  }

  /** TOTP or recovery code for login. */
  async verifyLogin(userId: string, code: string): Promise<boolean> {
    const res = await this.client.callAuthn("mfa.verify_login", { userId, code });
    if (res.status !== 200) this.client.relay(res);
    return (res.body as MfaVerifyLoginResponse)?.ok === true;
  }

  async issueStepUp(input: {
    userId: string;
    sessionId: string;
    tenantId: string;
    purpose: string;
    operation: Record<string, unknown>;
    code: string;
    confirmationId?: string;
    confirmationCode?: string;
  }): Promise<StepUpIssueOutcome> {
    const res = await this.client.callAuthn("step_up.issue", input);
    if (res.status === 201) return { ok: true, grant: res.body as StepUpIssueResponse };
    const body = (res.body ?? {}) as { code?: unknown; reason?: unknown };
    if (res.status === 403 && body.code === "step_up_failed") {
      return { ok: false, reason: typeof body.reason === "string" ? body.reason : "unknown" };
    }
    this.client.relay(res);
  }

  /** ADR-0026 F9: start an out-of-band confirmation (the code never passes through this process). */
  async beginConfirmation(input: {
    userId: string;
    sessionId: string;
    tenantId: string;
    purpose: string;
    operation: Record<string, unknown>;
  }): Promise<StepUpConfirmOutcome> {
    const res = await this.client.callAuthn("step_up.confirm_begin", input);
    if (res.status === 201) return { ok: true, confirmation: res.body as StepUpConfirmBeginResponse };
    const body = (res.body ?? {}) as { code?: unknown; reason?: unknown };
    if (res.status === 403 && body.code === "step_up_failed") {
      return { ok: false, reason: typeof body.reason === "string" ? body.reason : "unknown" };
    }
    if (res.status === 429 && body.code === "rate_limited") {
      throw new HttpException({ message: "Too many confirmations; retry later", code: "rate_limited" }, HttpStatus.TOO_MANY_REQUESTS);
    }
    this.client.relay(res);
  }
}
