import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from "@nestjs/common";
import { PrismaService } from "@/infra/prisma.service";
import type { AuthedRequest } from "@/auth/jwt-auth.guard";
import { MEMBERSHIP_AUTHORITY_SELECT, membershipAuthority } from "./membership-authority";
import { setTenantContext, type TenantContext } from "./tenant-context";

/**
 * Resolves the server-derived tenant context from the authenticated session's
 * `tid` claim (ADR-0004) — NEVER from request body/params/query. Re-verifies a
 * live membership on every request and loads the effective permission set, then
 * runs the rest of the request inside the AsyncLocalStorage context so the
 * scoped Prisma client can enforce isolation. Runs after JwtAuthGuard.
 *
 * Phase 13-3B (ADR-0024): the user must be ACTIVE and not soft-deleted; roles
 * that are soft-deleted or belong to another tenant are ignored; protected
 * `billing.*` keys are effective only through an ACTIVE
 * FinancialPermissionAssignment (role grants of them confer nothing) and only
 * with MFA (see membershipAuthority / effectiveAuthority).
 */
@Injectable()
export class TenantGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthedRequest & { tenantContext?: TenantContext }>();
    const tenantId = req.auth.tid;
    if (!tenantId) throw new ForbiddenException("No active tenant for this session");

    // Membership is the authority — a revoked/suspended membership (or user)
    // loses access immediately, regardless of what the token claims.
    const membership = await this.prisma.membership.findUnique({
      where: { userId_tenantId: { userId: req.auth.sub, tenantId } },
      select: MEMBERSHIP_AUTHORITY_SELECT,
    });
    const permissions = membershipAuthority(membership);
    if (!membership || !permissions) throw new ForbiddenException("No active membership for this tenant");

    const ctx: TenantContext = {
      userId: req.auth.sub,
      tenantId,
      tenantType: membership.tenant.type,
      membershipId: membership.id,
      permissions,
    };
    req.tenantContext = ctx;

    // Fill the request store (seeded by TenantContextMiddleware) so the scoped
    // Prisma client sees the context in the route handler.
    setTenantContext(ctx);
    return true;
  }
}
