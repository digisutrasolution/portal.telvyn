import { createHash, randomBytes, timingSafeEqual, type KeyObject } from "node:crypto";
import { z } from "zod";
import { JwsError, signJws, verifyJws } from "./jws";

/**
 * Internal-call workload identity (ADR-0025 I3).
 *
 * Every internal request carries a caller assertion — a compact EdDSA JWS with
 * `iss` (caller service), `aud` (callee service), `op` (exactly one internal
 * operation), `bsh` (SHA-256 of the exact request body bytes), `jti` (random),
 * `iat` and `exp` (≤ 30 s after iat). The callee verifies, in order and fail
 * closed: signature with the PINNED public key of the only permitted caller,
 * issuer, audience, operation, body digest, freshness (5 s skew) and single use
 * of `jti` within its lifetime.
 */
export type ServiceName = "api" | "authn" | "finance";

export const INTERNAL_ASSERTION_HEADER = "x-telvyn-caller";
export const CALLER_ASSERTION_TYP = "telvyn-caller+jws";
export const CALLER_ASSERTION_MAX_TTL_SECONDS = 30;
export const CLOCK_SKEW_SECONDS = 5;
export const INTERNAL_BODY_MAX_BYTES = 16 * 1024;
/**
 * ADR-0028 R3: the bank-statement operations carry one ≤ 1 MiB file as base64 inside
 * the signed JSON body, so ONLY these operations accept up to 2 MiB. Every other
 * operation keeps the 16 KiB cap.
 */
export const INTERNAL_LARGE_BODY_MAX_BYTES = 2 * 1024 * 1024;
export const INTERNAL_LARGE_BODY_OPERATIONS: ReadonlySet<string> = new Set(["bank_recon.import_preview", "bank_recon.import"]);

/** The body cap of one internal operation. */
export function internalBodyLimit(operation: string): number {
  return INTERNAL_LARGE_BODY_OPERATIONS.has(operation) ? INTERNAL_LARGE_BODY_MAX_BYTES : INTERNAL_BODY_MAX_BYTES;
}
export const INTERNAL_OPERATION_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

export type InternalCallFailure =
  | "malformed_assertion"
  | "bad_signature"
  | "wrong_issuer"
  | "wrong_audience"
  | "wrong_operation"
  | "body_mismatch"
  | "expired"
  | "not_yet_valid"
  | "replayed"
  | "replay_cache_full"
  | "body_too_large"
  | "invalid_body";

export class InternalCallError extends Error {
  constructor(readonly code: InternalCallFailure) {
    super(`internal call refused (${code})`);
    this.name = "InternalCallError";
  }

  /** HTTP status the callee answers with (body is `{code}` only). */
  get status(): number {
    if (this.code === "body_too_large") return 413;
    if (this.code === "invalid_body") return 400;
    if (this.code === "replay_cache_full") return 503;
    return 401;
  }
}

const ServiceSchema = z.enum(["api", "authn", "finance"]);
export const CallerClaimsSchema = z
  .object({
    iss: ServiceSchema,
    aud: ServiceSchema,
    op: z.string().max(64).regex(INTERNAL_OPERATION_PATTERN),
    bsh: z.string().regex(/^[0-9a-f]{64}$/),
    jti: z.string().regex(/^[A-Za-z0-9_-]{22,64}$/),
    iat: z.number().int().nonnegative(),
    exp: z.number().int().nonnegative(),
  })
  .strict();
export type CallerClaims = z.infer<typeof CallerClaimsSchema>;

export function bodyDigest(body: Buffer | string): string {
  return createHash("sha256").update(body).digest("hex");
}

export function signCallerAssertion(
  input: { iss: ServiceName; aud: ServiceName; op: string; body: Buffer | string },
  key: KeyObject,
  opts: { nowMs?: number; ttlSeconds?: number } = {},
): string {
  const iat = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  const ttl = Math.min(opts.ttlSeconds ?? CALLER_ASSERTION_MAX_TTL_SECONDS, CALLER_ASSERTION_MAX_TTL_SECONDS);
  const claims: CallerClaims = {
    iss: input.iss,
    aud: input.aud,
    op: input.op,
    bsh: bodyDigest(input.body),
    jti: randomBytes(18).toString("base64url"),
    iat,
    exp: iat + ttl,
  };
  return signJws(claims, key, { typ: CALLER_ASSERTION_TYP });
}

/**
 * Single-use `jti` cache, per process (ADR-0025 Open: a cross-replica cache is a
 * deployment follow-up). Entries live until their assertion can no longer be
 * fresh (exp + skew). Bounded: when full of live entries it refuses new calls
 * (fail closed) instead of evicting a live jti.
 */
export class JtiReplayCache {
  private readonly seen = new Map<string, number>();

  constructor(private readonly maxEntries = 100_000) {}

  /** Record `jti`; false when it was already used. Throws when the cache is full. */
  claim(jti: string, expSeconds: number, nowMs: number): boolean {
    this.sweep(nowMs);
    if (this.seen.has(jti)) return false;
    if (this.seen.size >= this.maxEntries) throw new InternalCallError("replay_cache_full");
    this.seen.set(jti, (expSeconds + CLOCK_SKEW_SECONDS) * 1000);
    return true;
  }

  get size(): number {
    return this.seen.size;
  }

  private sweep(nowMs: number): void {
    for (const [k, until] of this.seen) if (until < nowMs) this.seen.delete(k);
  }
}

export interface CallerVerification {
  /** The pinned public key of the only permitted caller. */
  callerKey: KeyObject;
  expectedIssuer: ServiceName;
  /** This service. */
  audience: ServiceName;
  /** The route's one operation. */
  operation: string;
  rawBody: Buffer;
  replay: JtiReplayCache;
  nowMs?: number;
}

export function verifyCallerAssertion(token: unknown, v: CallerVerification): CallerClaims {
  if (v.rawBody.length > internalBodyLimit(v.operation)) throw new InternalCallError("body_too_large");
  let payload: unknown;
  try {
    payload = verifyJws(token, CALLER_ASSERTION_TYP, (h) => (h.kid === undefined ? v.callerKey : undefined));
  } catch (e) {
    if (e instanceof JwsError) throw new InternalCallError(e.code === "malformed" ? "malformed_assertion" : "bad_signature");
    throw e;
  }
  const parsed = CallerClaimsSchema.safeParse(payload);
  if (!parsed.success) throw new InternalCallError("malformed_assertion");
  const c = parsed.data;
  if (c.iss !== v.expectedIssuer) throw new InternalCallError("wrong_issuer");
  if (c.aud !== v.audience) throw new InternalCallError("wrong_audience");
  if (c.op !== v.operation) throw new InternalCallError("wrong_operation");
  const actual = Buffer.from(bodyDigest(v.rawBody), "hex");
  if (!timingSafeEqual(actual, Buffer.from(c.bsh, "hex"))) throw new InternalCallError("body_mismatch");
  const nowMs = v.nowMs ?? Date.now();
  const now = Math.floor(nowMs / 1000);
  if (c.exp <= c.iat || c.exp - c.iat > CALLER_ASSERTION_MAX_TTL_SECONDS) throw new InternalCallError("malformed_assertion");
  if (c.iat > now + CLOCK_SKEW_SECONDS) throw new InternalCallError("not_yet_valid");
  if (c.exp + CLOCK_SKEW_SECONDS < now) throw new InternalCallError("expired");
  if (!v.replay.claim(c.jti, c.exp, nowMs)) throw new InternalCallError("replayed");
  return c;
}
