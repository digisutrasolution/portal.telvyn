import type { KeyObject } from "node:crypto";
import { AuthnPrismaService } from "@/infra/trust-prisma.service";
import { OperationDetailsError, operationDigest } from "@/common/operation-digest";
import { signStepUpAttestation } from "@/common/internal/step-up-attestation";
import { STEP_UP_GRANT_TTL_SECONDS, STEP_UP_PURPOSES, STEP_UP_PURPOSE_PATTERN, StepUpError, type StepUpBinding } from "@/common/step-up";
import { CONFIRMATION_CODE_PATTERN, CONFIRMATION_REQUIRED_PURPOSES } from "@/billing/prepaid-funding.contract";
import { MfaService } from "./mfa.service";
import { StepUpConfirmationService } from "./step-up-confirmation.service";

export interface AttestationSigner {
  key: KeyObject;
  kid: string;
}

/** The out-of-band confirmation presented with a money-moving step-up (ADR-0026 F9). */
export interface PresentedConfirmation {
  confirmationId: string;
  code: string;
}

export interface IssuedStepUp {
  grantId: string;
  expiresAt: Date;
  /** Compact JWS for the financial service (ADR-0025 I4). */
  attestation: string;
  operationDigest: string;
}

/**
 * Step-up issuance — authentication service only (ADR-0022 BA-15; ADR-0025 I4).
 *
 *  1. the purpose is server-defined and the operation details match its strict
 *     schema → operation digest `od` (shared canonicalization);
 *  2. a live session of this user bound to this tenant, an ACTIVE user with MFA,
 *     an ACTIVE membership in an ACTIVE tenant;
 *  3. a FRESH TOTP code (never a recovery code) — replay guard + failure limit;
 *  4. INSERT the grant with `operationDigest = od` as telvyn_authn (the only
 *     runtime identity that may insert grants, AZ011), lifetime 300 s on the
 *     database clock;
 *  5. sign the attestation {sub, sid, tid, pur, od, gid, exp = grant expiry}
 *     with the key only this process holds.
 *
 * The financial service consumes the grant only for a request whose recomputed
 * digest equals `od`.
 *
 * Money-moving purposes (ADR-0026 F9, RR-TXSIG-001) additionally need the code of
 * an open out-of-band confirmation bound to the same user, session, tenant,
 * purpose and `od`. It is checked BEFORE the TOTP (a wrong confirmation code does
 * not burn the user's TOTP step), and the confirmation is confirmed in the SAME
 * transaction that inserts the grant with `confirmationId` — the database refuses
 * the grant otherwise (SG005). Other purposes take no confirmation.
 */
export class StepUpIssuer {
  constructor(
    private readonly prisma: AuthnPrismaService,
    private readonly mfa: MfaService,
    private readonly signer: AttestationSigner,
    private readonly confirmations: StepUpConfirmationService,
  ) {}

  async issue(binding: StepUpBinding, operation: unknown, code: string, confirmation?: PresentedConfirmation | null): Promise<IssuedStepUp> {
    if (!STEP_UP_PURPOSE_PATTERN.test(binding.purpose) || !STEP_UP_PURPOSES.has(binding.purpose)) {
      throw new StepUpError("invalid_purpose");
    }
    let od: string;
    try {
      od = operationDigest(binding.purpose, operation);
    } catch (e) {
      if (e instanceof OperationDetailsError) throw new StepUpError("invalid_operation");
      throw e;
    }
    const needsConfirmation = CONFIRMATION_REQUIRED_PURPOSES.has(binding.purpose);
    if (needsConfirmation && !confirmation) throw new StepUpError("confirmation_required");
    if (!needsConfirmation && confirmation) throw new StepUpError("invalid_operation");
    if (!(await this.isEligible(binding))) throw new StepUpError("not_eligible");
    if (confirmation) {
      if (!CONFIRMATION_CODE_PATTERN.test(confirmation.code)) throw new StepUpError("invalid_confirmation");
      if (!(await this.confirmations.verify(binding, od, confirmation.confirmationId, confirmation.code))) {
        throw new StepUpError("invalid_confirmation");
      }
    }
    if (!(await this.mfa.verifyTotpOnly(binding.userId, code))) throw new StepUpError("invalid_code");

    const confirmationId = confirmation?.confirmationId ?? null;
    const grant = await this.prisma.$transaction(async (tx) => {
      if (confirmationId && !(await this.confirmations.confirmInTx(tx, confirmationId))) {
        throw new StepUpError("invalid_confirmation");
      }
      const rows = await tx.$queryRaw<Array<{ id: string; expiresAt: Date }>>`
        INSERT INTO "StepUpGrant" ("userId", "sessionId", "tenantId", "purpose", "operationDigest", "confirmationId", "expiresAt")
        VALUES (${binding.userId}::uuid, ${binding.sessionId}::uuid, ${binding.tenantId}::uuid, ${binding.purpose}, ${od},
                ${confirmationId}::uuid, now() + make_interval(secs => ${STEP_UP_GRANT_TTL_SECONDS}))
        RETURNING "id", "expiresAt"`;
      return rows[0];
    });
    if (!grant) throw new Error("step-up grant insert returned no row");
    const attestation = signStepUpAttestation(
      {
        sub: binding.userId,
        sid: binding.sessionId,
        tid: binding.tenantId,
        pur: binding.purpose,
        od,
        gid: grant.id,
        exp: Math.floor(new Date(grant.expiresAt).getTime() / 1000),
      },
      this.signer.key,
      this.signer.kid,
    );
    return { grantId: grant.id, expiresAt: new Date(grant.expiresAt), attestation, operationDigest: od };
  }

  /** Live session of this user, bound to this tenant; active user with MFA; active membership. */
  async isEligible(b: StepUpBinding): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<Array<{ ok: number }>>`
      SELECT 1 AS ok
      FROM "Session" s
      JOIN "User" u ON u."id" = s."userId"
      JOIN "Membership" m ON m."userId" = u."id" AND m."tenantId" = ${b.tenantId}::uuid
      JOIN "Tenant" t ON t."id" = m."tenantId"
      WHERE s."id" = ${b.sessionId}::uuid AND s."userId" = ${b.userId}::uuid
        AND s."tenantId" = ${b.tenantId}::uuid
        AND s."revokedAt" IS NULL AND s."expiresAt" > now()
        AND u."status" = 'ACTIVE' AND u."deletedAt" IS NULL AND u."mfaEnabled"
        AND m."status" = 'ACTIVE' AND m."deletedAt" IS NULL
        AND t."status" = 'ACTIVE' AND t."deletedAt" IS NULL`;
    return rows.length === 1;
  }
}
