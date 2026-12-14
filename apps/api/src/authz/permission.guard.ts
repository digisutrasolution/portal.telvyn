import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { TenantContext } from "./tenant-context";
import { isAuthorized } from "./authorization";
import { ANY_MEMBER_KEY, PERMISSIONS_KEY } from "./authz.decorators";

/**
 * Deny-by-default RBAC gate. Reads the route's @RequirePermissions and checks
 * them against the tenant context's expanded permission set. Runs after
 * JwtAuthGuard + TenantGuard.
 *
 * Fail closed (WS-E route-coverage audit): a route behind this guard that declares
 * NO permission is refused unless it explicitly opts out with @AllowAnyMember(reason).
 * A forgotten @RequirePermissions therefore becomes a loud 403, never an open route.
 */
@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const targets = [context.getHandler(), context.getClass()];
    const required = this.reflector.getAllAndOverride<string[]>(PERMISSIONS_KEY, targets) ?? [];

    const req = context.switchToHttp().getRequest<{ tenantContext?: TenantContext }>();
    const ctx = req.tenantContext;
    if (!ctx) throw new ForbiddenException("Missing tenant context");

    if (required.length === 0) {
      const anyMember = this.reflector.getAllAndOverride<string | undefined>(ANY_MEMBER_KEY, targets);
      if (anyMember) return true;
      throw new ForbiddenException("Route declares no permission requirement");
    }

    if (!isAuthorized(ctx.permissions, required)) {
      throw new ForbiddenException(`Missing required permission(s): ${required.join(", ")}`);
    }
    return true;
  }
}
