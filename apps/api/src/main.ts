import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import type { Request, Response, NextFunction } from "express";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import { AppModule } from "./app.module";
import { loadEnv } from "./config/env";
import { isInProcessTestTopology, parseApiInternalConfig, type ApiInternalConfig } from "./config/api-env";
import { loadServiceEnvFile } from "./config/env-file";
import { startInProcessServices } from "./config/inprocess-services";
import { ProblemFilter } from "./common/problem.filter";

/**
 * Build the general API. Production / development: the internal-link config
 * comes from the environment (AUTHN_SERVICE_URL, FINANCE_SERVICE_URL,
 * API_CALLER_SIGNING_KEY[_FILE]). E2E harness (NODE_ENV=test AND
 * TELVYN_INPROCESS_SERVICES=1 only): authn and finance are started in-process
 * with their own configs and runtime-generated keys, and are closed with the app.
 */
export async function createApp(): Promise<NestExpressApplication> {
  const env = loadEnv();
  const isProd = env.NODE_ENV === "production";
  let internal: ApiInternalConfig;
  let closeServices: (() => Promise<void>) | null = null;
  if (isInProcessTestTopology(process.env)) {
    const services = await startInProcessServices(process.env);
    internal = services.internal;
    closeServices = services.close;
  } else {
    internal = parseApiInternalConfig(process.env);
  }
  let app: NestExpressApplication;
  try {
    app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(internal), { logger: ["error", "warn", "log"] });
  } catch (e) {
    if (closeServices) await closeServices();
    throw e;
  }
  if (closeServices) {
    const stopServices = closeServices;
    const closeApp = app.close.bind(app);
    app.close = async () => {
      try {
        await closeApp();
      } finally {
        await stopServices();
      }
    };
  }

  app.disable("x-powered-by");

  // Security headers (helmet), tuned for a pure JSON API: responses never load
  // scripts/styles/frames, so the CSP is maximally strict. HSTS is production-
  // only so local HTTP dev is never pinned to HTTPS. See docs/SECURITY.md.
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          "default-src": ["'none'"],
          "frame-ancestors": ["'none'"],
          "base-uri": ["'none'"],
          "form-action": ["'none'"],
        },
      },
      hsts: isProd ? { maxAge: 31_536_000, includeSubDomains: true, preload: false } : false,
      referrerPolicy: { policy: "no-referrer" },
      crossOriginResourcePolicy: { policy: "same-site" },
      crossOriginOpenerPolicy: { policy: "same-origin" },
      frameguard: { action: "deny" }, // stricter than helmet's SAMEORIGIN default; matches CSP frame-ancestors 'none'
      // helmet default keeps X-Content-Type-Options: nosniff.
    }),
  );
  // Permissions-Policy (helmet does not set it): deny powerful features. The
  // telecom softphone (future WebRTC phase) will re-grant microphone here.
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader(
      "Permissions-Policy",
      "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
    );
    next();
  });

  app.use(cookieParser());
  app.useGlobalFilters(new ProblemFilter());
  app.enableCors({
    origin: [env.WEB_ORIGIN],
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Token-Transport", "Idempotency-Key"],
  });
  app.getHttpAdapter().getInstance().set("etag", false);
  return app;
}

async function bootstrap(): Promise<void> {
  // ADR-0025 I2: no implicit .env autoload; TELVYN_ENV_FILE is an explicit opt-in (refused in production).
  loadServiceEnvFile();
  const env = loadEnv();
  const app = await createApp();
  app.enableShutdownHooks();
  await app.listen(env.API_PORT);
  console.log(`telvyn-api listening on :${env.API_PORT}`);
}

if (require.main === module) {
  bootstrap().catch((e: unknown) => {
    console.error(`telvyn-api failed to start: ${e instanceof Error ? e.message : "unknown error"}`);
    process.exit(1);
  });
}
