import "reflect-metadata";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { createInternalApp } from "@/common/internal/internal-app";
import { parseFinanceConfig, type FinanceConfig } from "@/config/finance-env";
import { loadServiceEnvFile } from "@/config/env-file";
import { FinanceModule } from "./finance.module";

/**
 * Financial service entry point (ADR-0025 I1): `node -r @swc-node/register
 * src/finance/main.ts`. Holds telvyn_finance and only PUBLIC keys (authn
 * attestation, api caller); serves only the internal financial operations plus
 * /healthz and /readyz.
 */
export function createFinanceApp(config: FinanceConfig): Promise<NestExpressApplication> {
  return createInternalApp(FinanceModule.forConfig(config), "finance");
}

async function bootstrap(): Promise<void> {
  loadServiceEnvFile();
  const config = parseFinanceConfig(process.env);
  const app = await createFinanceApp(config);
  app.enableShutdownHooks();
  await app.listen(config.port, config.bindHost);
  console.log(`telvyn-finance listening on ${config.bindHost}:${config.port}`);
}

if (require.main === module) {
  bootstrap().catch((e: unknown) => {
    console.error(`telvyn-finance failed to start: ${e instanceof Error ? e.message : "unknown error"}`);
    process.exit(1);
  });
}
