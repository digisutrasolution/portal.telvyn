import { SetMetadata, createParamDecorator, type ExecutionContext } from "@nestjs/common";
import type { TenantContext } from "./tenant-context";

export const PERMISSIONS_KEY = "required_permissions";

export const ANY_MEMBER_KEY = "any_member_route";

/** Declare the permissions a route requires (deny-by-default; all must be held). */
export const RequirePermissions = (...permissions: string[]) => SetMetadata(PERMISSIONS_KEY, permissions);

/**
 * Explicit opt-out from a permission requirement for a route behind PermissionGuard:
 * any authenticated user with a live, active membership of the session tenant may call
 * it (JwtAuthGuard + TenantGuard still apply). The reason is mandatory and recorded as
 * route metadata so the route-coverage audit can list every such route. Without either
 * this or @RequirePermissions, PermissionGuard refuses the route (fail closed, WS-E).
 */
export const AllowAnyMember = (reason: string) => {
  if (reason.trim().length < 10) throw new Error("AllowAnyMember requires a substantive reason");
  return SetMetadata(ANY_MEMBER_KEY, reason);
};

/** Inject the server-derived tenant context into a handler parameter. */
export const CurrentTenant = createParamDecorator((_data: unknown, ctx: ExecutionContext): TenantContext => {
  const req = ctx.switchToHttp().getRequest<{ tenantContext: TenantContext }>();
  return req.tenantContext;
});
