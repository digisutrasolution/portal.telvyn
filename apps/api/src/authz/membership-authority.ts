import type { Prisma } from "@prisma/client";
import { effectiveAuthority } from "./authorization";

/**
 * The membership projection both TenantGuard and TenancyService.authorityOf
 * derive authority from (Phase 13-3B, ADR-0024). One definition, so the request
 * guard and the in-transaction re-derivation can never drift apart.
 *
 * Least privilege: the general runtime role (telvyn_app) may read ONLY the
 * columns id, membershipId, permissionKey and status of
 * FinancialPermissionAssignment — this select filters on status and reads
 * permissionKey (Prisma adds the membershipId join key); never add other
 * columns of that table here.
 */
export const MEMBERSHIP_AUTHORITY_SELECT = {
  id: true,
  tenantId: true,
  status: true,
  deletedAt: true,
  tenant: { select: { type: true, status: true, deletedAt: true } },
  user: { select: { status: true, deletedAt: true, mfaEnabled: true } },
  roles: {
    select: {
      role: {
        select: { tenantId: true, deletedAt: true, permissions: { select: { permission: { select: { key: true } } } } },
      },
    },
  },
  financialPermissionAssignments: { where: { status: "ACTIVE" }, select: { permissionKey: true } },
} satisfies Prisma.MembershipSelect;

export type MembershipAuthorityRow = Prisma.MembershipGetPayload<{ select: typeof MEMBERSHIP_AUTHORITY_SELECT }>;

/**
 * Effective permission set of a membership, or null when it confers nothing:
 * the membership, its tenant or its user is not ACTIVE or is soft-deleted.
 * Roles that are soft-deleted, or that belong to a different tenant (only system
 * roles — tenantId null — and the membership's own tenant's roles count), are
 * ignored. Protected `billing.*` keys come only from ACTIVE assignments.
 */
export function membershipAuthority(m: MembershipAuthorityRow | null | undefined): Set<string> | null {
  if (!m || m.status !== "ACTIVE" || m.deletedAt) return null;
  if (m.tenant.status !== "ACTIVE" || m.tenant.deletedAt) return null;
  if (m.user.status !== "ACTIVE" || m.user.deletedAt) return null;
  const roleGrants = m.roles
    .filter((r) => !r.role.deletedAt && (r.role.tenantId === null || r.role.tenantId === m.tenantId))
    .flatMap((r) => r.role.permissions.map((p) => p.permission.key));
  const assigned = m.financialPermissionAssignments.map((a) => a.permissionKey);
  return effectiveAuthority(roleGrants, assigned, m.user.mfaEnabled);
}
