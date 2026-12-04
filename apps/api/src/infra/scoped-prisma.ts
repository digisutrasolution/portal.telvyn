import { PrismaClient } from "@prisma/client";
import { getTenantContext } from "@/authz/tenant-context";
import { TenantScopeError, applyTenantScope } from "@/authz/tenant-scope";
import { RLS_MODELS, rlsContextSql } from "./rls-context";

/**
 * Prisma client extension enforcing ADR-0004: every operation on a
 * tenant-owned model is scoped to the server-derived context tenantId, and an
 * unscoped access on such a model throws (deny-by-default). This is the single
 * sanctioned data path for tenant-owned entities.
 *
 * ADR-0030 prototype: inside a tenant request every scoped operation also runs as a two-statement
 * batch transaction `[set_config(app.tenant_id/app.user_id, local), query]`, so PostgreSQL RLS sees
 * the same server-derived tenant (this includes relation includes of RLS tables from other models).
 */
export function withTenantScope(prisma: PrismaClient) {
  return prisma.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          const ctx = getTenantContext();
          const scoped = applyTenantScope(
            model,
            operation,
            (args ?? {}) as Record<string, unknown>,
            ctx?.tenantId,
          );
          if (!ctx) return query(scoped as typeof args);
          const [, result] = await prisma.$transaction([
            prisma.$executeRaw(rlsContextSql({ tenantId: ctx.tenantId, userId: ctx.userId })),
            query(scoped as typeof args),
          ]);
          return result;
        },
      },
    },
  });
}

export type ScopedPrisma = ReturnType<typeof withTenantScope>;

/**
 * ADR-0030 prototype: base-client query semantics (no where rewriting) for operations whose
 * ownership was already proven through `scoped` (e.g. update-by-id after a scoped load), but with
 * the request's RLS context. Operations on an RLS model without a request context are refused.
 */
export function withRlsContext(prisma: PrismaClient) {
  return prisma.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          if (!RLS_MODELS.has(model)) return query(args);
          const ctx = getTenantContext();
          if (!ctx) throw new TenantScopeError(model, operation);
          const [, result] = await prisma.$transaction([
            prisma.$executeRaw(rlsContextSql({ tenantId: ctx.tenantId, userId: ctx.userId })),
            query(args),
          ]);
          return result;
        },
      },
    },
  });
}

export type RlsPrisma = ReturnType<typeof withRlsContext>;
