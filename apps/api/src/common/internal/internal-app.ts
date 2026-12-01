import { NestFactory } from "@nestjs/core";
import type { DynamicModule } from "@nestjs/common";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { InternalErrorFilter, internalRawBody } from "./callee";

/**
 * Shared bootstrap of an internal service (authn / finance): no default body
 * parser (the raw-body middleware keeps the exact bytes the caller assertion
 * signs, 16 KiB cap), sanitized `{code}` errors, no CORS, no cookies. The
 * standalone entry points add graceful shutdown hooks.
 */
export async function createInternalApp(module: DynamicModule, service: "authn" | "finance"): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(module, {
    bodyParser: false,
    logger: ["error", "warn", "log"],
  });
  app.disable("x-powered-by");
  app.getHttpAdapter().getInstance().set("etag", false);
  app.use(internalRawBody);
  app.useGlobalFilters(new InternalErrorFilter(service));
  return app;
}
