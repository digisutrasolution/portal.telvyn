import { Injectable } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { StepUpError, type StepUpBinding } from "@/common/step-up";

export interface StepUpConsumption extends StepUpBinding {
  /** The digest the financial service RECOMPUTED from the request it executes. */
  operationDigest: string;
}

/**
 * Step-up grant consumption — financial service only (ADR-0022 BA-15; ADR-0025
 * I4). One UPDATE on the caller's FINANCIAL transaction (telvyn_finance — the
 * only runtime identity that may stamp "consumedAt") that re-checks every
 * binding: user, session, tenant, purpose, operation digest, single use,
 * expiry (strict), session liveness, user status and MFA. A replayed, expired,
 * foreign-session, foreign-tenant, wrong-purpose, wrong-operation or revoked
 * grant fails closed, and two concurrent consumers cannot both succeed. The
 * protected change and the consumption commit or roll back together. The
 * database guards (SG001–SG004) and the definer functions' "consumed in this
 * transaction" checks (BP003 / BL003 / FG003) apply on top.
 *
 * Depends on nothing from the authentication service: no authn client, no MFA.
 */
@Injectable()
export class StepUpConsumer {
  async consume(grantId: string, c: StepUpConsumption, db: Prisma.TransactionClient): Promise<void> {
    if (!/^[0-9a-f]{64}$/.test(c.operationDigest)) throw new StepUpError("step_up_required");
    const rows = await db.$queryRaw<Array<{ id: string }>>`
      UPDATE "StepUpGrant" g SET "consumedAt" = now()
      FROM "Session" s, "User" u
      WHERE g."id" = ${grantId}::uuid
        AND g."userId" = ${c.userId}::uuid
        AND g."sessionId" = ${c.sessionId}::uuid
        AND g."tenantId" = ${c.tenantId}::uuid
        AND g."purpose" = ${c.purpose}
        AND g."operationDigest" = ${c.operationDigest}
        AND g."consumedAt" IS NULL
        AND g."expiresAt" > now()
        AND s."id" = g."sessionId" AND s."userId" = g."userId"
        AND s."revokedAt" IS NULL AND s."expiresAt" > now()
        AND u."id" = g."userId" AND u."status" = 'ACTIVE' AND u."deletedAt" IS NULL AND u."mfaEnabled"
      RETURNING g."id"`;
    if (rows.length !== 1) throw new StepUpError("step_up_required");
  }
}
