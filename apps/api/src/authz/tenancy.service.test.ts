import { describe, expect, it, vi } from "vitest";
import type { PrismaService } from "@/infra/prisma.service";
import { TenancyService } from "./tenancy.service";
import type { TenantContext } from "./tenant-context";

const ctx: TenantContext = {
  userId: "01960000-0000-7000-8000-0000000000a1",
  tenantId: "01960000-0000-7000-8000-0000000000c1",
  tenantType: "CUSTOMER",
  membershipId: "01960000-0000-7000-8000-0000000000m1",
  permissions: new Set(["telecom.read", "did.read"]),
};

function service() {
  const prisma = {
    tenant: { findUniqueOrThrow: vi.fn().mockResolvedValue({ name: "Acme Telecom" }) },
    role: { findMany: vi.fn().mockResolvedValue([{ id: "r1", key: "operator", name: "Operator", isSystem: true }]) },
  };
  return { prisma, svc: new TenancyService(prisma as unknown as PrismaService) };
}

describe("TenancyService.memberContext (SHELL-TENANT-001)", () => {
  it("returns the active tenant's name, looked up by the server-derived tenant id only", async () => {
    const { prisma, svc } = service();
    const result = await svc.memberContext(ctx);
    expect(prisma.tenant.findUniqueOrThrow).toHaveBeenCalledWith({ where: { id: ctx.tenantId }, select: { name: true } });
    expect(result).toEqual({
      userId: ctx.userId,
      tenantId: ctx.tenantId,
      tenantName: "Acme Telecom",
      tenantType: "CUSTOMER",
      roles: [{ id: "r1", key: "operator", name: "Operator", isSystem: true }],
      permissions: ["did.read", "telecom.read"],
    });
  });

  it("fails rather than inventing a name when the tenant row is missing", async () => {
    const { prisma, svc } = service();
    prisma.tenant.findUniqueOrThrow.mockRejectedValue(new Error("No Tenant found"));
    await expect(svc.memberContext(ctx)).rejects.toThrow("No Tenant found");
  });
});
