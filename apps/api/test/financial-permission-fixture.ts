/**
 * Schema-owner FIXTURE assignments of protected financial permissions for E2E
 * suites (Phase 13-3B, ADR-0024 G1/G9).
 *
 * Since 13-3B a `billing.*` key is effective ONLY through an ACTIVE
 * FinancialPermissionAssignment; a Role / RolePermission / MembershipRole grant of
 * it confers nothing. Suites that need an actor holding such a key therefore
 * insert a `kind = 'FIXTURE'` assignment as the schema owner (telvyn_migrator,
 * the fixture connection), which the assignment guard accepts ONLY on a database
 * carrying the E2E instance marker (FG095; drift G-R7 refuses FIXTURE rows on any
 * unmarked database). Each assignment commits in ONE transaction with its OWNER
 * `ASSIGNMENT_GRANTED` event — the deferred trigger FG090 refuses the commit
 * otherwise.
 *
 * Fixture-only, never production: the fixture connection is the schema owner,
 * which no application process holds. Assignment and event rows can never be
 * deleted (FG091, RESTRICT FKs), so callers use fresh users / memberships and
 * never clean them up.
 */
import type { PrismaClient } from "@prisma/client";

export const FIXTURE_REASON_CODE = "E2E_FIXTURE";
export const FIXTURE_REVOKE_REASON_CODE = "E2E_FIXTURE_REVOKED";

const TX = { timeout: 20_000, maxWait: 10_000 };

/** Is `key` a protected financial key (resolved only from assignments since 13-3B)? */
export const isProtectedFinancialKey = (key: string) => key.startsWith("billing.");

/**
 * Inserts one ACTIVE FIXTURE assignment per key for `membershipId`, each with its
 * OWNER ASSIGNMENT_GRANTED event, all in ONE owner transaction. Returns the
 * assignment ids in the order of `keys`.
 */
export async function grantFixtureAssignments(fix: PrismaClient, membershipId: string, keys: readonly string[]): Promise<string[]> {
  if (keys.length === 0) return [];
  const bad = keys.filter((k) => !isProtectedFinancialKey(k));
  if (bad.length) throw new Error(`fixture assignments are for billing.* keys only: ${bad.join(", ")}`);
  return fix.$transaction(async (tx) => {
    const ids: string[] = [];
    for (const key of keys) {
      const r = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `INSERT INTO "FinancialPermissionAssignment" ("membershipId","userId","tenantId","permissionId","permissionKey","kind")
         SELECT m."id", m."userId", m."tenantId", p."id", p."key", 'FIXTURE'
           FROM "Membership" m, "Permission" p
          WHERE m."id" = $1::uuid AND p."key" = $2
         RETURNING "id"`,
        membershipId,
        key,
      );
      if (r.length !== 1) throw new Error(`fixture assignment: membership ${membershipId} or permission ${key} not found`);
      await tx.$executeRawUnsafe(
        `INSERT INTO "FinancialPermissionEvent" ("eventType","assignmentId","actorKind","permissionKey","subjectMembershipId","reasonCode","details")
         VALUES ('ASSIGNMENT_GRANTED', $1::uuid, 'OWNER', $2, $3::uuid, $4, jsonb_build_object('kind', 'FIXTURE'))`,
        r[0].id,
        key,
        membershipId,
        FIXTURE_REASON_CODE,
      );
      ids.push(r[0].id);
    }
    return ids;
  }, TX);
}

/**
 * Revokes (ACTIVE -> REVOKED, terminal) every ACTIVE assignment of `membershipId`
 * (optionally only `keys`) as the schema owner, each with its OWNER
 * ASSIGNMENT_REVOKED event, in ONE transaction. `revokedByUserId` is recorded as
 * the MANUAL revoker (the state-coherence CHECK requires one). Returns the count.
 */
export async function revokeFixtureAssignments(
  fix: PrismaClient,
  membershipId: string,
  revokedByUserId: string,
  keys?: readonly string[],
): Promise<number> {
  return fix.$transaction(async (tx) => {
    const rows = await tx.$queryRawUnsafe<Array<{ id: string; permissionKey: string }>>(
      `UPDATE "FinancialPermissionAssignment"
          SET "status" = 'REVOKED', "revokedAt" = now(), "revokedByUserId" = $2::uuid, "revocationKind" = 'MANUAL',
              "revocationReasonCode" = $3, "updatedAt" = now()
        WHERE "membershipId" = $1::uuid AND "status" = 'ACTIVE' AND ($4::text[] IS NULL OR "permissionKey" = ANY ($4::text[]))
        RETURNING "id", "permissionKey"`,
      membershipId,
      revokedByUserId,
      FIXTURE_REVOKE_REASON_CODE,
      keys ? [...keys] : null,
    );
    for (const r of rows) {
      await tx.$executeRawUnsafe(
        `INSERT INTO "FinancialPermissionEvent" ("eventType","assignmentId","actorKind","permissionKey","subjectMembershipId","reasonCode","details")
         VALUES ('ASSIGNMENT_REVOKED', $1::uuid, 'OWNER', $2, $3::uuid, $4, jsonb_build_object('revocationKind', 'MANUAL', 'kind', 'FIXTURE'))`,
        r.id,
        r.permissionKey,
        membershipId,
        FIXTURE_REVOKE_REASON_CODE,
      );
    }
    return rows.length;
  }, TX);
}

/**
 * An owner-created custom role holding `keys` (RolePermission) assigned to the
 * membership — used ONLY to prove that a role-granted `billing.*` key confers
 * nothing since 13-3B. Returns the role id.
 */
export async function grantRoleOnly(fix: PrismaClient, membershipId: string, tenantId: string, roleKey: string, keys: readonly string[]): Promise<string> {
  const ps = await fix.permission.findMany({ where: { key: { in: [...keys] } }, select: { id: true } });
  if (ps.length !== keys.length) throw new Error(`role-only fixture: unknown permission among ${keys.join(", ")}`);
  const role = await fix.role.create({
    data: { tenantId, key: roleKey, name: `role-only ${roleKey}`, isSystem: false, permissions: { create: ps.map((p) => ({ permissionId: p.id })) } },
  });
  await fix.membershipRole.create({ data: { membershipId, roleId: role.id } });
  return role.id;
}
