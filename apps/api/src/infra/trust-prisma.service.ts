import { OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";

/**
 * Least-privilege database identities of the trust services (Phase 13-3A,
 * ADR-0023 TB-R1; process-separated by ADR-0025 I1).
 *
 *  - `AuthnPrismaService`   (telvyn_authn)   — used ONLY by the authentication
 *    service process: MFA state, recovery codes, TOTP replay guard and step-up
 *    grant ISSUANCE. Nothing financial.
 *  - `FinancePrismaService` (telvyn_finance) — used ONLY by the financial service
 *    process: the SECURITY DEFINER financial functions, step-up grant
 *    CONSUMPTION and the financial audit. No MFA writes, no grant issuance.
 *
 * Each process constructs its client from ITS OWN config (DI factory with the
 * bounded-pool URL); the general API's module graph contains neither. The URL
 * argument is required — there is no fallback to a shared environment.
 */
export class AuthnPrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor(databaseUrl: string) {
    if (!databaseUrl) throw new Error("AuthnPrismaService requires its database URL");
    super({ datasourceUrl: databaseUrl });
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}

export class FinancePrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor(databaseUrl: string) {
    if (!databaseUrl) throw new Error("FinancePrismaService requires its database URL");
    super({ datasourceUrl: databaseUrl });
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
