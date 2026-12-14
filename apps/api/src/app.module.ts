import { Controller, Get, MiddlewareConsumer, Module, NestModule, type DynamicModule } from "@nestjs/common";
import type { ApiInternalConfig } from "./config/api-env";
import { InternalClientModule } from "./common/internal/internal-client.module";
import { AuthModule } from "./auth/auth.module";
import { AuthzModule } from "./authz/authz.module";
import { TelecomModule } from "./telecom/telecom.module";
import { FraudModule } from "./fraud/fraud.module";
import { BillingModule } from "./billing/billing.module";
import { TenantContextMiddleware } from "./authz/tenant-context.middleware";
import { Public } from "./common/public.decorator";

@Controller()
class HealthController {
  @Get("healthz")
  @Public("liveness probe; returns a constant, no data")
  health() {
    return { status: "ok" };
  }
}

/**
 * The general API process (ADR-0025). `forRoot` receives the internal-link
 * configuration (authn / finance URLs + the caller signing key) through DI —
 * it is not part of the global env — so the test harness can point one process
 * at in-process services and production at the separate service hosts.
 */
@Module({
  imports: [AuthModule, AuthzModule, TelecomModule, FraudModule, BillingModule],
  controllers: [HealthController],
})
export class AppModule implements NestModule {
  static forRoot(internal: ApiInternalConfig): DynamicModule {
    return { module: AppModule, imports: [InternalClientModule.forRoot(internal)] };
  }

  configure(consumer: MiddlewareConsumer): void {
    // Seed the tenant-context store for every request (ADR-0004).
    consumer.apply(TenantContextMiddleware).forRoutes("*");
  }
}
