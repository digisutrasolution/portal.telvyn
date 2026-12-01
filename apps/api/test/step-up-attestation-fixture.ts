/**
 * Step-up attestation fixture for the E2E lane (TB-RR-1, ADR-0025 I4).
 *
 * Since process isolation a protected financial request must carry BOTH a
 * single-use grant whose `operationDigest` matches the request and a step-up
 * attestation signed by the authentication service. Most E2E files insert their
 * grants directly as the schema owner (bypassing TOTP — the HTTP issuance path is
 * tested in financial-authz-foundation / process-isolation) and only learn the
 * request details when they send it. This fixture is the owner's stand-in for
 * authn issuance at that moment:
 *
 *  1. `bindStepUp` re-issues a still-UNUSED owner grant (no digest, not consumed,
 *     not expired, unreferenced) under the SAME id, user, session, tenant,
 *     purpose and expiry, now bound to the digest of the exact operation. A grant
 *     that was already bound, consumed, expired or referenced is left untouched
 *     (its consumption then fails exactly as the test intends).
 *  2. It signs the attestation with the in-process authn key (runtime-generated,
 *     test process only — `inProcessTestKeys()`), for the REQUEST's actor
 *     (user, session, active tenant), the endpoint's purpose, the recomputed
 *     digest and the grant id. Grant-binding mismatches (other purpose, session
 *     or tenant on the grant row) are therefore refused by the database-side
 *     consumption, as before; attestation refusals are covered by the unit tests
 *     and process-isolation.e2e.
 *
 * Test-only infrastructure; never imported by application code.
 */
import type { PrismaClient } from "@prisma/client";
import { tryOperationDigest } from "../src/common/operation-digest";
import { signStepUpAttestation } from "../src/common/internal/step-up-attestation";
import { inProcessTestKeys } from "../src/config/inprocess-services";

export interface StepUpActor {
  userId: string;
  sessionId: string;
  tenantId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Digest placeholder for requests whose details do not validate (the request is refused before any check). */
const NO_DIGEST = "0".repeat(64);

/** Sign an attestation for exactly this actor / purpose / digest / grant with the in-process authn key. */
export function signTestAttestation(actor: StepUpActor, purpose: string, operationDigest: string, grantId: string): string {
  const k = inProcessTestKeys();
  const now = Math.floor(Date.now() / 1000);
  return signStepUpAttestation(
    { sub: actor.userId, sid: actor.sessionId, tid: actor.tenantId, pur: purpose, od: operationDigest, gid: grantId, iat: now, exp: now + 300 },
    k.attestationSigningKey,
    k.attestationKeyId,
  );
}

/** Re-issue an unused owner grant under the same id, bound to `od` (see module comment). */
async function rebind(fix: PrismaClient, grantId: string, od: string): Promise<void> {
  try {
    await fix.$transaction(async (tx) => {
      const rows = await tx.$queryRawUnsafe<Array<{ userId: string; sessionId: string; tenantId: string; purpose: string; expiresAt: Date }>>(
        `DELETE FROM "StepUpGrant"
          WHERE "id" = $1::uuid AND "operationDigest" IS NULL AND "consumedAt" IS NULL AND "expiresAt" > now() + interval '1 second'
          RETURNING "userId", "sessionId", "tenantId", "purpose", "expiresAt"`,
        grantId,
      );
      const g = rows[0];
      if (!g) return;
      await tx.$executeRawUnsafe(
        `INSERT INTO "StepUpGrant" ("id","userId","sessionId","tenantId","purpose","expiresAt","operationDigest")
         VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5,$6::timestamptz,$7)`,
        grantId,
        g.userId,
        g.sessionId,
        g.tenantId,
        g.purpose,
        g.expiresAt,
        od,
      );
    });
  } catch (e) {
    // A grant already referenced by an audit / governance row (FK RESTRICT) stays as it is.
    const code = (e as { meta?: { code?: string }; message?: string }).meta?.code ?? "";
    if (code !== "23503" && !/23503|foreign key/i.test((e as Error).message ?? "")) throw e;
  }
}

/**
 * Bind the presented grant to this operation and return the attestation to send
 * as `stepUpAttestation` (undefined when the request carries no grant id).
 */
export async function bindStepUp(
  fix: PrismaClient,
  actor: StepUpActor,
  purpose: string,
  grantId: unknown,
  details: Record<string, unknown>,
): Promise<string | undefined> {
  if (typeof grantId !== "string") return undefined;
  const od = tryOperationDigest(purpose, details);
  if (od !== null && UUID.test(grantId)) await rebind(fix, grantId, od);
  return signTestAttestation(actor, purpose, od ?? NO_DIGEST, grantId);
}

/** Insert a grant already bound to an operation (owner stand-in for authn issuance). */
export async function issueBoundGrant(
  fix: PrismaClient,
  actor: StepUpActor,
  purpose: string,
  details: Record<string, unknown>,
  lifetimeSeconds = 300,
): Promise<{ grantId: string; attestation: string; operationDigest: string }> {
  const od = tryOperationDigest(purpose, details);
  if (od === null) throw new Error(`issueBoundGrant: details do not match ${purpose}`);
  const rows = await fix.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "StepUpGrant" ("userId","sessionId","tenantId","purpose","expiresAt","operationDigest")
     VALUES ($1::uuid,$2::uuid,$3::uuid,$4, now() + make_interval(secs => $5::double precision), $6) RETURNING "id"`,
    actor.userId,
    actor.sessionId,
    actor.tenantId,
    purpose,
    lifetimeSeconds,
    od,
  );
  const grantId = rows[0].id;
  return { grantId, attestation: signTestAttestation(actor, purpose, od, grantId), operationDigest: od };
}
