import "reflect-metadata";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { createInternalApp } from "@/common/internal/internal-app";
import { parseAuthnConfig, type AuthnConfig } from "@/config/authn-env";
import { loadServiceEnvFile } from "@/config/env-file";
import { AuthnModule } from "./authn.module";

/**
 * Authentication service entry point (ADR-0025 I1): `node -r @swc-node/register
 * src/authn/main.ts`. Holds telvyn_authn, MFA_ENCRYPTION_KEY and the attestation
 * signing key; serves only the internal authn operations plus /healthz, /readyz.
 */
export function createAuthnApp(config: AuthnConfig): Promise<NestExpressApplication> {
  return createInternalApp(AuthnModule.forConfig(config), "authn");
}

async function bootstrap(): Promise<void> {
  loadServiceEnvFile();
  const config = parseAuthnConfig(process.env);
  const app = await createAuthnApp(config);
  app.enableShutdownHooks();
  await app.listen(config.port, config.bindHost);
  console.log(`telvyn-authn listening on ${config.bindHost}:${config.port}`);
}

if (require.main === module) {
  bootstrap().catch((e: unknown) => {
    console.error(`telvyn-authn failed to start: ${e instanceof Error ? e.message : "unknown error"}`);
    process.exit(1);
  });
}
