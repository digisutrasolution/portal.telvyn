import { sign as edSign, verify as edVerify, type KeyObject } from "node:crypto";
import { z } from "zod";

/**
 * Minimal compact JWS with EdDSA (Ed25519) only — ADR-0025 I3/I4. Built on
 * node:crypto; no algorithm negotiation: the header must say exactly
 * `alg: "EdDSA"` and the expected `typ`, every segment must be canonical
 * base64url, and the signature must verify with the PINNED key the caller
 * resolves (never a key named by the token itself).
 */

/** Machine codes for refusals. Never carry detail about which byte failed. */
export type JwsFailure = "malformed" | "unknown_key" | "bad_signature";

export class JwsError extends Error {
  constructor(readonly code: JwsFailure) {
    super(`jws refused (${code})`);
    this.name = "JwsError";
  }
}

/** Upper bound for any token we accept (DoS bound before any crypto). */
export const JWS_MAX_LENGTH = 4096;
const SEGMENT = /^[A-Za-z0-9_-]+$/;

const HeaderSchema = z
  .object({ alg: z.literal("EdDSA"), typ: z.string().min(1).max(32), kid: z.string().min(1).max(64).optional() })
  .strict();
export type JwsHeader = z.infer<typeof HeaderSchema>;

function b64url(data: Buffer | string): string {
  return Buffer.from(data).toString("base64url");
}

function decodeSegment(seg: string): Buffer {
  if (!SEGMENT.test(seg)) throw new JwsError("malformed");
  const buf = Buffer.from(seg, "base64url");
  // Canonical form only: re-encoding must give back the same text.
  if (buf.toString("base64url") !== seg) throw new JwsError("malformed");
  return buf;
}

function parseJson(buf: Buffer): unknown {
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    throw new JwsError("malformed");
  }
}

export function signJws(payload: Record<string, unknown>, key: KeyObject, header: { typ: string; kid?: string }): string {
  if (key.type !== "private" || key.asymmetricKeyType !== "ed25519") throw new Error("an Ed25519 private key is required");
  const h: JwsHeader = { alg: "EdDSA", typ: header.typ, ...(header.kid ? { kid: header.kid } : {}) };
  const signingInput = `${b64url(JSON.stringify(h))}.${b64url(JSON.stringify(payload))}`;
  const sig = edSign(null, Buffer.from(signingInput, "ascii"), key);
  return `${signingInput}.${b64url(sig)}`;
}

/**
 * Verify a compact JWS and return its (unvalidated) payload. `resolveKey`
 * receives the parsed header and returns the pinned public key for it, or
 * undefined (→ unknown_key). `typ` must equal `expectedTyp`.
 */
export function verifyJws(
  token: unknown,
  expectedTyp: string,
  resolveKey: (header: JwsHeader) => KeyObject | undefined,
): unknown {
  if (typeof token !== "string" || token.length === 0 || token.length > JWS_MAX_LENGTH) throw new JwsError("malformed");
  const parts = token.split(".");
  if (parts.length !== 3) throw new JwsError("malformed");
  const [h, p, s] = parts;
  const header = HeaderSchema.safeParse(parseJson(decodeSegment(h)));
  if (!header.success || header.data.typ !== expectedTyp) throw new JwsError("malformed");
  const payloadBytes = decodeSegment(p);
  const sig = decodeSegment(s);
  if (sig.length !== 64) throw new JwsError("malformed");
  const key = resolveKey(header.data);
  if (!key || key.type !== "public" || key.asymmetricKeyType !== "ed25519") throw new JwsError("unknown_key");
  let ok = false;
  try {
    ok = edVerify(null, Buffer.from(`${h}.${p}`, "ascii"), key, sig);
  } catch {
    ok = false;
  }
  if (!ok) throw new JwsError("bad_signature");
  return parseJson(payloadBytes);
}
