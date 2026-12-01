import { createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";

/**
 * Ed25519 key loading for internal-call assertions and step-up attestations
 * (ADR-0025 I3/I4). Accepts a PEM (PKCS#8 private / SPKI public) or the base64
 * encoding of such a PEM (one-line environment variables). Any other key type
 * is refused. Key material is never echoed in errors.
 */
export class KeyFormatError extends Error {
  constructor(what: string) {
    super(`${what} is not a valid Ed25519 key`);
    this.name = "KeyFormatError";
  }
}

function pemText(input: string): string {
  const t = input.trim();
  if (t.startsWith("-----BEGIN ")) return t;
  const decoded = Buffer.from(t, "base64").toString("utf8").trim();
  if (decoded.startsWith("-----BEGIN ")) return decoded;
  throw new Error("not PEM");
}

export function parseEd25519PrivateKey(input: string, what = "private key"): KeyObject {
  try {
    const key = createPrivateKey({ key: pemText(input), format: "pem" });
    if (key.asymmetricKeyType !== "ed25519") throw new Error("type");
    return key;
  } catch {
    throw new KeyFormatError(what);
  }
}

export function parseEd25519PublicKey(input: string, what = "public key"): KeyObject {
  try {
    const key = createPublicKey({ key: pemText(input), format: "pem" });
    if (key.asymmetricKeyType !== "ed25519") throw new Error("type");
    return key;
  } catch {
    throw new KeyFormatError(what);
  }
}

/** Key id pattern for attestation keys (rotation list). */
export const KEY_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
