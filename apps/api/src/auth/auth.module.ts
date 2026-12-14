import { Module, type MiddlewareConsumer, type NestModule } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { JwtModule } from "@nestjs/jwt";
import { loadEnv } from "@/config/env";
import { PrismaService } from "@/infra/prisma.service";
import { RedisService } from "@/infra/redis.service";
import { AuthController } from "./auth.controller";
import { AuthService } from "./auth.service";
import { TokenService } from "./token.service";
import { AccountFlowsService } from "./account-flows.service";
import { SecurityEventsService } from "./security-events.service";
import { RateLimitService } from "./rate-limit.service";
import { JwtAuthGuard } from "./jwt-auth.guard";
import { StepUpController } from "./step-up.controller";
import { AuthnClient } from "./authn.client";
import { CsrfOriginMiddleware } from "./csrf-origin.middleware";
import { ExplicitAccessGuard } from "@/authz/explicit-access.guard";

/**
 * General API authentication surface. Since ADR-0025 (TB-RR-1) MFA state, TOTP
 * verification and step-up issuance live in the separate authentication service;
 * this module holds only the session authority (password, sessions, JWT) and the
 * `AuthnClient` that calls `authn` over the authenticated internal protocol. It
 * contains no AuthnPrismaService, no MfaService and no MFA key.
 */
@Module({
  imports: [
    JwtModule.register({
      secret: loadEnv().JWT_ACCESS_SECRET,
      signOptions: { issuer: "telvyn-api", audience: "telvyn-portal" },
      verifyOptions: { issuer: "telvyn-api", audience: "telvyn-portal" },
    }),
  ],
  controllers: [AuthController, StepUpController],
  providers: [
    PrismaService,
    RedisService,
    AuthService,
    TokenService,
    AuthnClient,
    AccountFlowsService,
    SecurityEventsService,
    RateLimitService,
    JwtAuthGuard,
    // Global (APP_GUARD applies to every route of the API process): refuses any route
    // with neither @Public(reason) nor its own guard. See ExplicitAccessGuard.
    { provide: APP_GUARD, useClass: ExplicitAccessGuard },
  ],
  exports: [JwtAuthGuard, AuthService, TokenService],
})
export class AuthModule implements NestModule {
  /** CSRF defence on the cookie-bearing `/v1/auth/*` surface (see CsrfOriginMiddleware). */
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CsrfOriginMiddleware).forRoutes(AuthController);
  }
}
