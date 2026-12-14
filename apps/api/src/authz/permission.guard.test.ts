import "reflect-metadata";
import { describe, expect, it } from "vitest";
import { ForbiddenException, type ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { PermissionGuard } from "./permission.guard";
import { AllowAnyMember, RequirePermissions } from "./authz.decorators";
import type { TenantContext } from "./tenant-context";

class Routes {
  @RequirePermissions("did.read")
  permissioned() {}

  undeclared() {}

  @AllowAnyMember("self-scoped bootstrap context for the test")
  anyMember() {}
}

const tenantContext = (permissions: string[]): TenantContext =>
  ({ userId: "u", tenantId: "t", tenantType: "CUSTOMER", membershipId: "m", permissions }) as unknown as TenantContext;

function contextFor(handler: keyof Routes, ctx: TenantContext | undefined): ExecutionContext {
  return {
    getHandler: () => Routes.prototype[handler],
    getClass: () => Routes,
    switchToHttp: () => ({ getRequest: () => ({ tenantContext: ctx }) }),
  } as unknown as ExecutionContext;
}

describe("PermissionGuard (deny-by-default, fail closed)", () => {
  const guard = new PermissionGuard(new Reflector());

  it("allows a member holding the declared permission", () => {
    expect(guard.canActivate(contextFor("permissioned", tenantContext(["did.read"])))).toBe(true);
  });

  it("refuses a member missing the declared permission", () => {
    expect(() => guard.canActivate(contextFor("permissioned", tenantContext([])))).toThrow(ForbiddenException);
  });

  it("refuses a route that declares no permission, even for a holder of '*'", () => {
    expect(() => guard.canActivate(contextFor("undeclared", tenantContext(["*"])))).toThrow(
      "Route declares no permission requirement",
    );
  });

  it("allows an explicit @AllowAnyMember route for any member", () => {
    expect(guard.canActivate(contextFor("anyMember", tenantContext([])))).toBe(true);
  });

  it("refuses every route without a tenant context", () => {
    for (const h of ["permissioned", "undeclared", "anyMember"] as const) {
      expect(() => guard.canActivate(contextFor(h, undefined))).toThrow("Missing tenant context");
    }
  });

  it("rejects an AllowAnyMember without a substantive reason", () => {
    expect(() => AllowAnyMember("  ")).toThrow();
  });
});
