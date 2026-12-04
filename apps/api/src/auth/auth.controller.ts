import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { loadEnv } from "@/config/env";
import { requestContext } from "@/common/request-context";
import { rateLimitIpKey } from "@/common/client-ip";
import { ZodPipe } from "@/common/zod.pipe";
import { AuthService } from "./auth.service";
import { TokenService, type IssuedTokens } from "./token.service";
import { AuthnClient } from "./authn.client";
import { AccountFlowsService } from "./account-flows.service";
import { SecurityEventsService } from "./security-events.service";
import { RateLimitService, RATE_RULES } from "./rate-limit.service";
import { Auth, JwtAuthGuard } from "./jwt-auth.guard";
import type { AccessClaims } from "./token.service";
import {
  LoginDto,
  MfaVerifyDto,
  RefreshDto,
  PasswordResetRequestDto,
  PasswordResetConfirmDto,
  EmailVerifyConfirmDto,
  MfaEnableDto,
  MfaDisableDto,
  type LoginInput,
  type MfaVerifyInput,
  type RefreshInput,
  type PasswordResetRequestInput,
  type PasswordResetConfirmInput,
  type EmailVerifyConfirmInput,
  type MfaEnableInput,
  type MfaDisableInput,
} from "./dto";

import { Public } from "@/common/public.decorator";

const REFRESH_COOKIE = "tv_refresh";

/**
 * Auth endpoints per packages/contracts/openapi/telvyn.v1.yaml.
 * Browser clients get the refresh token ONLY as an httpOnly SameSite=Strict
 * cookie scoped to /v1/auth. Non-browser clients opt into body transport with
 * the `x-token-transport: body` header (contract: refreshToken optional).
 */
@Controller("v1/auth")
export class AuthController {
  private readonly env = loadEnv();

  constructor(
    private readonly auth: AuthService,
    private readonly tokens: TokenService,
    private readonly authn: AuthnClient,
    private readonly flows: AccountFlowsService,
    private readonly events: SecurityEventsService,
    private readonly rate: RateLimitService,
  ) {}

  // ---------- login / mfa / refresh / logout ----------

  @Post("login")
  @Public("credential login; per-IP and per-account rate limits, progressive lockout, CSRF middleware")
  @HttpCode(200)
  async login(@Body(new ZodPipe(LoginDto)) body: LoginInput, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const ctx = requestContext(req);
    await this.rate.consume(RATE_RULES.loginIp, rateLimitIpKey(ctx.ipAddress));
    await this.rate.consume(RATE_RULES.loginEmail, body.email);

    const outcome = await this.auth.login(body.email, body.password, ctx);
    if (outcome.kind === "mfa") return { mfaRequired: true, mfaToken: outcome.mfaToken };

    await this.rate.reset(RATE_RULES.loginEmail.bucket, body.email);
    return this.deliverTokens(outcome.tokens, req, res);
  }

  @Post("mfa/verify")
  @Public("completes login with a 5-minute MFA challenge token plus TOTP; rate-limited")
  @HttpCode(200)
  async mfaVerify(@Body(new ZodPipe(MfaVerifyDto)) body: MfaVerifyInput, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const ctx = requestContext(req);
    await this.rate.consume(RATE_RULES.mfaVerify, rateLimitIpKey(ctx.ipAddress));
    const tokens = await this.auth.completeMfaLogin(body.mfaToken, body.code, ctx);
    return this.deliverTokens(tokens, req, res);
  }

  @Post("refresh")
  @Public("refresh-token rotation with reuse detection; httpOnly cookie or body token; rate-limited")
  @HttpCode(200)
  async refresh(@Body(new ZodPipe(RefreshDto)) body: RefreshInput, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const ctx = requestContext(req);
    await this.rate.consume(RATE_RULES.refresh, rateLimitIpKey(ctx.ipAddress));
    const presented = (req.cookies?.[REFRESH_COOKIE] as string | undefined) ?? body.refreshToken;
    if (!presented) throw new UnauthorizedException("Missing refresh token");
    const tokens = await this.tokens.rotate(presented, ctx);
    return this.deliverTokens(tokens, req, res);
  }

  @Post("logout")
  @HttpCode(204)
  @UseGuards(JwtAuthGuard)
  async logout(@Auth() auth: AccessClaims, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    await this.auth.revokeSession(auth.sub, auth.sid, "logout", requestContext(req));
    this.clearRefreshCookie(res);
  }

  @Post("logout-all")
  @HttpCode(204)
  @UseGuards(JwtAuthGuard)
  async logoutAll(@Auth() auth: AccessClaims, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    await this.auth.revokeAllSessions(auth.sub, requestContext(req));
    this.clearRefreshCookie(res);
  }

  // ---------- identity / sessions / history ----------

  @Get("me")
  @UseGuards(JwtAuthGuard)
  me(@Auth() auth: AccessClaims) {
    return this.auth.me(auth.sub);
  }

  @Get("sessions")
  @UseGuards(JwtAuthGuard)
  sessions(@Auth() auth: AccessClaims) {
    return this.auth.listSessions(auth.sub, auth.sid);
  }

  @Delete("sessions/:id")
  @HttpCode(204)
  @UseGuards(JwtAuthGuard)
  async revokeSession(@Auth() auth: AccessClaims, @Param("id", ParseUUIDPipe) id: string, @Req() req: Request) {
    await this.auth.revokeSession(auth.sub, id, "revoked_by_user", requestContext(req));
  }

  @Get("login-history")
  @UseGuards(JwtAuthGuard)
  loginHistory(@Auth() auth: AccessClaims) {
    return this.events.listLoginHistory(auth.sub);
  }

  @Get("security-events")
  @UseGuards(JwtAuthGuard)
  securityEvents(@Auth() auth: AccessClaims) {
    return this.events.listSecurityEvents(auth.sub);
  }

  // ---------- password reset / email verification ----------

  @Post("password-reset/request")
  @Public("always 202 (no enumeration); rate-limited; sends a single-use token")
  @HttpCode(202)
  async passwordResetRequest(@Body(new ZodPipe(PasswordResetRequestDto)) body: PasswordResetRequestInput, @Req() req: Request) {
    const ctx = requestContext(req);
    await this.rate.consume(RATE_RULES.resetRequest, rateLimitIpKey(ctx.ipAddress));
    await this.flows.requestPasswordReset(body.email, ctx);
    return { accepted: true };
  }

  @Post("password-reset/confirm")
  @Public("consumes a hashed single-use, time-limited reset token")
  @HttpCode(204)
  async passwordResetConfirm(@Body(new ZodPipe(PasswordResetConfirmDto)) body: PasswordResetConfirmInput, @Req() req: Request) {
    const ctx = requestContext(req);
    await this.rate.consume(RATE_RULES.resetConfirm, rateLimitIpKey(ctx.ipAddress));
    await this.flows.confirmPasswordReset(body.token, body.newPassword, ctx);
  }

  @Post("email-verification/request")
  @HttpCode(202)
  @UseGuards(JwtAuthGuard)
  async emailVerificationRequest(@Auth() auth: AccessClaims, @Req() req: Request) {
    await this.flows.requestEmailVerification(auth.sub, requestContext(req));
    return { accepted: true };
  }

  @Post("email-verification/confirm")
  @Public("consumes a hashed single-use, time-limited verification token")
  @HttpCode(204)
  async emailVerificationConfirm(@Body(new ZodPipe(EmailVerifyConfirmDto)) body: EmailVerifyConfirmInput, @Req() req: Request) {
    const ctx = requestContext(req);
    await this.rate.consume(RATE_RULES.emailVerify, rateLimitIpKey(ctx.ipAddress));
    await this.flows.confirmEmailVerification(body.token, ctx);
  }

  // ---------- MFA lifecycle (authed; disable is step-up) ----------

  @Post("mfa/enroll")
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  async mfaEnroll(@Auth() auth: AccessClaims, @Req() req: Request) {
    await this.auth.me(auth.sub); // live, non-deleted user (401 otherwise)
    // ADR-0025 I6: refused (409) while MFA is enabled — enrollment never overwrites an active secret.
    const result = await this.authn.enroll(auth.sub);
    await this.events.record("auth.mfa_enroll_started", requestContext(req), auth.sub);
    return result;
  }

  @Post("mfa/enable")
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  async mfaEnable(@Auth() auth: AccessClaims, @Body(new ZodPipe(MfaEnableDto)) body: MfaEnableInput, @Req() req: Request) {
    const result = await this.authn.enable(auth.sub, body.code);
    await this.events.record("auth.mfa_enabled", requestContext(req), auth.sub);
    return result;
  }

  @Post("mfa/disable")
  @HttpCode(204)
  @UseGuards(JwtAuthGuard)
  async mfaDisable(@Auth() auth: AccessClaims, @Body(new ZodPipe(MfaDisableDto)) body: MfaDisableInput, @Req() req: Request) {
    const ctx = requestContext(req);
    // Step-up: current password (checked here, the session authority) AND a valid
    // TOTP/recovery code, proven to and applied by the authentication service.
    const passwordOk = await this.auth.verifyPassword(auth.sub, body.password);
    const disabled = passwordOk && (await this.authn.disable(auth.sub, body.code));
    if (!passwordOk || !disabled) throw new UnauthorizedException("Step-up verification failed");
    await this.events.record("auth.mfa_disabled", ctx, auth.sub);
  }

  // ---------- helpers ----------

  private deliverTokens(tokens: IssuedTokens, req: Request, res: Response) {
    const bodyTransport = req.headers["x-token-transport"] === "body";
    if (!bodyTransport) {
      res.cookie(REFRESH_COOKIE, tokens.refreshToken, {
        httpOnly: true,
        secure: this.env.COOKIE_SECURE,
        sameSite: "strict",
        path: "/v1/auth",
        maxAge: this.env.REFRESH_TTL_DAYS * 86_400_000,
      });
    }
    return {
      accessToken: tokens.accessToken,
      expiresIn: tokens.expiresIn,
      ...(bodyTransport ? { refreshToken: tokens.refreshToken } : {}),
    };
  }

  private clearRefreshCookie(res: Response) {
    res.clearCookie(REFRESH_COOKIE, { path: "/v1/auth" });
  }
}
