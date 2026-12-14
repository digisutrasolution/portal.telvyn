import "reflect-metadata";
import { describe, expect, it } from "vitest";
import { ForbiddenException, UseGuards, type CanActivate, type ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { ExplicitAccessGuard } from "./explicit-access.guard";
import { Public } from "@/common/public.decorator";

class SomeGuard implements CanActivate {
  canActivate() {
    return true;
  }
}

class Mixed {
  @Public("probe for the test, no data returned")
  publicRoute() {}

  @UseGuards(SomeGuard)
  guardedRoute() {}

  forgotten() {}

  @Public("contradiction for the test case")
  @UseGuards(SomeGuard)
  both() {}
}

@UseGuards(SomeGuard)
class GuardedController {
  inherits() {}
}

@Public("whole controller is public for the test")
class PublicController {
  inherits() {}
}

const ctx = (cls: { prototype: object }, handler: string): ExecutionContext =>
  ({
    getHandler: () => (cls.prototype as Record<string, unknown>)[handler],
    getClass: () => cls,
  }) as unknown as ExecutionContext;

describe("ExplicitAccessGuard (global, fail closed)", () => {
  const guard = new ExplicitAccessGuard(new Reflector());

  it("allows an explicitly @Public route", () => {
    expect(guard.canActivate(ctx(Mixed, "publicRoute"))).toBe(true);
  });

  it("defers to the route's own guards when it declares any (method or class level)", () => {
    expect(guard.canActivate(ctx(Mixed, "guardedRoute"))).toBe(true);
    expect(guard.canActivate(ctx(GuardedController, "inherits"))).toBe(true);
  });

  it("allows a route inside a controller marked @Public", () => {
    expect(guard.canActivate(ctx(PublicController, "inherits"))).toBe(true);
  });

  it("refuses a route with neither a marker nor a guard (absence of metadata is never public)", () => {
    expect(() => guard.canActivate(ctx(Mixed, "forgotten"))).toThrow(new ForbiddenException("Route declares no access policy"));
  });

  it("refuses a route that is both @Public and guarded", () => {
    expect(() => guard.canActivate(ctx(Mixed, "both"))).toThrow("Route is both public and guarded");
  });

  it("rejects a @Public marker without a substantive reason", () => {
    expect(() => Public("")).toThrow();
  });
});
