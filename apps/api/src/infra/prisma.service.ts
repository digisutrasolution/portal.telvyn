import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { Prisma, PrismaClient } from "@prisma/client";
import { loadEnv } from "@/config/env";
import { withPool } from "@/config/secrets";
import { withRlsContext, withTenantScope, type RlsPrisma, type ScopedPrisma } from "./scoped-prisma";
import { rlsContextSql, type RlsActor } from "./rls-context";

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  /**
   * Tenant-scoped view of the client (ADR-0004). Services handling tenant-owned
   * models MUST use `prisma.scoped.*`; it injects the server-derived tenantId
   * and refuses unscoped access. The base client is used only for global
   * entities (User, Session, Tenant lookup by id at login).
   */
  readonly scoped: ScopedPrisma;

  /**
   * ADR-0030 prototype: base-client semantics with the request's RLS context, for writes whose
   * ownership was already proven through `scoped` (update/delete by id). Refuses RLS models
   * outside a tenant request.
   */
  readonly rls: RlsPrisma;

  constructor() {
    // General runtime identity (telvyn_app), bounded pool (OPS-POOL-001).
    const env = loadEnv();
    super({ datasourceUrl: withPool(env.DATABASE_URL, env.DB_POOL_SIZE, env.DB_POOL_TIMEOUT_SECONDS) });
    this.scoped = withTenantScope(this);
    this.rls = withRlsContext(this);
  }

  /**
   * ADR-0030 prototype: an interactive transaction whose FIRST statement sets the transaction-local
   * RLS context for `actor` (server-derived only). Use for multi-statement units on RLS tables
   * (optimistic-concurrency updates, per-tenant worker steps).
   */
  withRls<T>(actor: RlsActor, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    const sql = rlsContextSql(actor);
    return this.$transaction(async (tx) => {
      await tx.$executeRaw(sql);
      return fn(tx);
    });
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
