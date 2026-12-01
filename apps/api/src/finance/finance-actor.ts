import { Inject, Injectable } from "@nestjs/common";
import type { KeyObject } from "node:crypto";
import { FinancePrismaService } from "@/infra/trust-prisma.service";
import { effectiveAuthority } from "@/authz/authorization";
import type { TenantContext } from "@/authz/tenant-context";
import { FINANCE_CONFIG, type FinanceConfig } from "@/config/finance-env";
import type { AssertedActor } from "@/common/internal/operations";
import { verifyStepUpAttestation, type AttestationExpectation } from "@/common/internal/step-up-attestation";

/**
 * The financial service's view of the actor (ADR-0025 I4/I7). The general API
 * only ASSERTS who is calling (user, session, tenant); permissions and the
 * tenant type are NEVER taken from it. They are re-derived here from the
 * database: the tenant row, the user row (status / MFA — column-level SELECT
 * only) and the membership's ACTIVE FinancialPermissionAssignment rows. Only
 * protected `billing.*` authority matters in this process, and it is effective
 * only through ACTIVE assignments and with MFA (effectiveAuthority); role grants
 * are not consulted. The definer functions remain authoritative on top.
 *
 * Returns null when the asserted user or tenant does not exist or the user has
 * no membership in the tenant — the request is then refused without a
 * financial audit event (it cannot be attributed).
 */
@Injectable()
export class FinanceActorResolver {
  constructor(private readonly prisma: FinancePrismaService) {}

  async resolve(actor: AssertedActor): Promise<TenantContext | null> {
    const [tenant, user, membership] = await Promise.all([
      this.prisma.tenant.findUnique({ where: { id: actor.tenantId }, select: { type: true, status: true, deletedAt: true } }),
      this.prisma.user.findUnique({ where: { id: actor.userId }, select: { status: true, deletedAt: true, mfaEnabled: true } }),
      this.prisma.membership.findUnique({
        where: { userId_tenantId: { userId: actor.userId, tenantId: actor.tenantId } },
        select: { id: true, status: true, deletedAt: true },
      }),
    ]);
    if (!tenant || !user || !membership) return null;
    const live =
      membership.status === "ACTIVE" &&
      !membership.deletedAt &&
      tenant.status === "ACTIVE" &&
      !tenant.deletedAt &&
      user.status === "ACTIVE" &&
      !user.deletedAt;
    const assigned = live
      ? await this.prisma.financialPermissionAssignment.findMany({
          where: { membershipId: membership.id, status: "ACTIVE" },
          select: { permissionKey: true },
        })
      : [];
    return {
      userId: actor.userId,
      tenantId: actor.tenantId,
      tenantType: tenant.type,
      membershipId: membership.id,
      permissions: effectiveAuthority(
        [],
        assigned.map((a) => a.permissionKey),
        user.mfaEnabled,
      ),
    };
  }
}

/** Verifies authn step-up attestations with the pinned key list (kid) from FINANCE_CONFIG. */
@Injectable()
export class StepUpAttestationVerifier {
  private readonly keys: ReadonlyMap<string, KeyObject>;

  constructor(@Inject(FINANCE_CONFIG) config: FinanceConfig) {
    this.keys = config.attestationPublicKeys;
  }

  /** Throws AttestationError when the evidence does not prove exactly this operation for this actor. */
  verify(token: unknown, expected: AttestationExpectation): void {
    verifyStepUpAttestation(token, this.keys, expected);
  }
}
