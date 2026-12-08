import "reflect-metadata";
import { describe, expect, it, vi } from "vitest";
import { ForbiddenException, type ExecutionContext } from "@nestjs/common";
import { TenantGuard } from "./tenant.guard";
import type { PrismaService } from "@/infra/prisma.service";
import type { TenantContext } from "./tenant-context";

const USER = "00000000-0000-7000-8000-0000000000a1";
const TENANT_A = "00000000-0000-7000-8000-00000000000a";
const TENANT_B = "00000000-0000-7000-8000-00000000000b";

/** A membership row of USER in TENANT_A only, shaped like MEMBERSHIP_AUTHORITY_SELECT. */
const membershipA = (over: Record<string, unknown> = {}) => ({
  id: "m-a",
  tenantId: TENANT_A,
  status: "ACTIVE",
  deletedAt: null,
  tenant: { type: "CUSTOMER", status: "ACTIVE", deletedAt: null },
  user: { status: "ACTIVE", deletedAt: null, mfaEnabled: false },
  roles: [{ role: { tenantId: null, deletedAt: null, permissions: [{ permission: { key: "did.read" } }] } }],
  financialPermissionAssignments: [],
  ...over,
});

function setup() {
  const findUnique = vi.fn(async ({ where }: { where: { userId_tenantId: { userId: string; tenantId: string } } }) =>
    where.userId_tenantId.userId === USER && where.userId_tenantId.tenantId === TENANT_A ? membershipA() : null,
  );
  const prisma = { membership: { findUnique } } as unknown as PrismaService;
  return { guard: new TenantGuard(prisma), findUnique };
}

function request(tid: string | undefined, extra: Record<string, unknown> = {}) {
  const req: Record<string, unknown> & { tenantContext?: TenantContext } = { auth: { sub: USER, sid: "s", tid }, ...extra };
  const ctx = { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
  return { req, ctx };
}

describe("TenantGuard (cross-tenant access)", () => {
  it("derives the tenant from the token and admits a live member", async () => {
    const { guard } = setup();
    const { req, ctx } = request(TENANT_A);
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(req.tenantContext?.tenantId).toBe(TENANT_A);
    expect([...(req.tenantContext?.permissions ?? [])]).toContain("did.read");
  });

  it("refuses a token for a tenant the user is not a member of", async () => {
    const { guard } = setup();
    await expect(guard.canActivate(request(TENANT_B).ctx)).rejects.toThrow(ForbiddenException);
  });

  it("ignores a client-supplied tenant id in body, query, params or headers", async () => {
    const { guard, findUnique } = setup();
    const { req, ctx } = request(TENANT_A, {
      body: { tenantId: TENANT_B },
      query: { tenantId: TENANT_B },
      params: { tenantId: TENANT_B },
      headers: { "x-tenant-id": TENANT_B },
    });
    await guard.canActivate(ctx);
    expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { userId_tenantId: { userId: USER, tenantId: TENANT_A } } }));
    expect(req.tenantContext?.tenantId).toBe(TENANT_A);
  });

  it("refuses a session without an active tenant", async () => {
    const { guard, findUnique } = setup();
    await expect(guard.canActivate(request(undefined).ctx)).rejects.toThrow("No active tenant for this session");
    expect(findUnique).not.toHaveBeenCalled();
  });

  it("refuses a suspended membership, a suspended tenant and a deleted user", async () => {
    for (const over of [{ status: "SUSPENDED" }, { tenant: { type: "CUSTOMER", status: "SUSPENDED", deletedAt: null } }, { user: { status: "ACTIVE", deletedAt: new Date(), mfaEnabled: false } }]) {
      const prisma = { membership: { findUnique: vi.fn(async () => membershipA(over)) } } as unknown as PrismaService;
      await expect(new TenantGuard(prisma).canActivate(request(TENANT_A).ctx)).rejects.toThrow("No active membership for this tenant");
    }
  });
});
