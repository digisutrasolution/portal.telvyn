import { timingSafeEqual, type KeyObject } from "node:crypto";
import { z } from "zod";
import { JwsError, signJws, verifyJws } from "./jws";
import { CLOCK_SKEW_SECONDS } from "./caller-assertion";

/**
 * Operation-bound step-up evidence (ADR-0025 I4). Signed only by the
 * authentication service (Ed25519 key held only by `authn`), verified by the
 * financial service with pinned public key(s) selected by `kid`.
 *
 *   { iss: "authn", aud: "finance", sub: userId, sid: sessionId, tid: tenantId,
 *     pur: purpose, od: operation digest, gid: grant id, iat, exp = grant expiry }
 */
export const STEP_UP_ATTESTATION_TYP = "telvyn-stepup+jws";
/** Grant lifetime bound (mirrors STEP_UP_GRANT_TTL_SECONDS / StepUpGrant_lifetime_chk). */
const MAX_LIFETIME_SECONDS = 300;

const Uuid = z.string().uuid();
export const AttestationClaimsSchema = z
  .object({
    iss: z.literal("authn"),
    aud: z.literal("finance"),
    sub: Uuid,
    sid: Uuid,
    tid: Uuid,
    pur: z.string().regex(/^[a-z][a-z0-9_.]{2,63}$/),
    od: z.string().regex(/^[0-9a-f]{64}$/),
    gid: Uuid,
    iat: z.number().int().nonnegative(),
    exp: z.number().int().nonnegative(),
  })
  .strict();
export type AttestationClaims = z.infer<typeof AttestationClaimsSchema>;

export type AttestationFailure =
  | "malformed"
  | "unknown_key"
  | "bad_signature"
  | "expired"
  | "not_yet_valid"
  | "wrong_actor"
  | "wrong_purpose"
  | "wrong_operation"
  | "wrong_grant";

export class AttestationError extends Error {
  constructor(readonly code: AttestationFailure) {
    super(`step-up attestation refused (${code})`);
    this.name = "AttestationError";
  }
}

export function signStepUpAttestation(
  claims: Omit<AttestationClaims, "iss" | "aud" | "iat"> & { iat?: number },
  key: KeyObject,
  kid: string,
): string {
  const full: AttestationClaims = {
    iss: "authn",
    aud: "finance",
    sub: claims.sub.toLowerCase(),
    sid: claims.sid.toLowerCase(),
    tid: claims.tid.toLowerCase(),
    pur: claims.pur,
    od: claims.od,
    gid: claims.gid.toLowerCase(),
    iat: claims.iat ?? Math.floor(Date.now() / 1000),
    exp: claims.exp,
  };
  return signJws(full, key, { typ: STEP_UP_ATTESTATION_TYP, kid });
}

export interface AttestationExpectation {
  userId: string;
  sessionId: string;
  tenantId: string;
  purpose: string;
  /** The digest the verifier RECOMPUTED from the request it is about to execute. */
  operationDigest: string;
  grantId: string;
}

export function verifyStepUpAttestation(
  token: unknown,
  keys: ReadonlyMap<string, KeyObject>,
  expected: AttestationExpectation,
  nowMs: number = Date.now(),
): AttestationClaims {
  let payload: unknown;
  try {
    payload = verifyJws(token, STEP_UP_ATTESTATION_TYP, (h) => (h.kid ? keys.get(h.kid) : undefined));
  } catch (e) {
    if (e instanceof JwsError) throw new AttestationError(e.code);
    throw e;
  }
  const parsed = AttestationClaimsSchema.safeParse(payload);
  if (!parsed.success) throw new AttestationError("malformed");
  const c = parsed.data;
  const now = Math.floor(nowMs / 1000);
  if (c.exp <= c.iat || c.exp - c.iat > MAX_LIFETIME_SECONDS + CLOCK_SKEW_SECONDS) throw new AttestationError("malformed");
  if (c.iat > now + CLOCK_SKEW_SECONDS) throw new AttestationError("not_yet_valid");
  if (c.exp <= now) throw new AttestationError("expired");
  if (
    c.sub !== expected.userId.toLowerCase() ||
    c.sid !== expected.sessionId.toLowerCase() ||
    c.tid !== expected.tenantId.toLowerCase()
  ) {
    throw new AttestationError("wrong_actor");
  }
  if (c.pur !== expected.purpose) throw new AttestationError("wrong_purpose");
  if (!/^[0-9a-f]{64}$/.test(expected.operationDigest) || !timingSafeEqual(Buffer.from(c.od, "hex"), Buffer.from(expected.operationDigest, "hex"))) {
    throw new AttestationError("wrong_operation");
  }
  if (c.gid !== expected.grantId.toLowerCase()) throw new AttestationError("wrong_grant");
  return c;
}
