import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { loadEnv } from "@/config/env";

/**
 * Separate runtime database identities (Phase 13-3A, ADR-0023 TB-R1).
 *
 * The general application client (`PrismaService`, role telvyn_app) holds no
 * financial write authority and cannot change MFA state. Two further clients
 * connect as their own least-privilege roles:
 *
 *  - `AuthnPrismaService`   (telvyn_authn)   — MFA state, recovery codes, TOTP
 *    replay guard and step-up grant ISSUANCE. Nothing financial.
 *  - `FinancePrismaService` (telvyn_finance) — financial execution: the
 *    SECURITY DEFINER financial functions, step-up grant CONSUMPTION and the
 *    financial audit. No MFA writes, no grant issuance, no permission writes.
 *
 * This is a CREDENTIAL boundary (a leaked connection string of one identity
 * does not confer the others' authority), not a PROCESS boundary: code running
 * inside this process holds all three (ADR-0023 RR-1).
 */
@Injectable()
export class AuthnPrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor() {
    super({ datasourceUrl: loadEnv().AUTHN_DATABASE_URL });
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}

@Injectable()
export class FinancePrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor() {
    super({ datasourceUrl: loadEnv().FINANCE_DATABASE_URL });
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
