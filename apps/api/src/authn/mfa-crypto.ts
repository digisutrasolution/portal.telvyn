import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { decryptSecret } from "@/common/crypto.util";

/**
 * TOTP secret envelope (ADR-0025 I5). Current format, encrypted with
 * MFA_ENCRYPTION_KEY (held only by the authentication service):
 *
 *   m1:<iv b64url>:<tag b64url>:<ciphertext b64url>      AES-256-GCM, 96-bit IV
 *
 * Legacy ciphertext (`iv.ct.tag`, encrypted with the former shared
 * APP_ENCRYPTION_KEY) decrypts ONLY when MFA_LEGACY_DECRYPTION_KEY is injected
 * during the bounded migration window, and is re-encrypted on the next
 * successful verification. Without that key legacy ciphertext fails closed.
 * The `decrypt` seam is where a KMS envelope (AWS KMS / GCP KMS / Vault Transit)
 * plugs in for production.
 */
export const MFA_ENVELOPE_PREFIX = "m1:";

export interface MfaKeys {
  /** base64 32-byte key. */
  current: string;
  /** base64 32-byte legacy key, or null outside the migration window. */
  legacy: string | null;
}

export function encryptMfaSecret(plaintext: string, keyB64: string): string {
  const key = Buffer.from(keyB64, "base64");
  if (key.length !== 32) throw new Error("MFA key must be 32 bytes");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${MFA_ENVELOPE_PREFIX}${iv.toString("base64url")}:${tag.toString("base64url")}:${ct.toString("base64url")}`;
}

export class MfaDecryptError extends Error {
  constructor() {
    super("MFA secret cannot be decrypted");
    this.name = "MfaDecryptError";
  }
}

/** Decrypt; `legacy` tells the caller to re-encrypt after a successful proof. */
export function decryptMfaSecret(payload: string, keys: MfaKeys): { secret: string; legacy: boolean } {
  try {
    if (payload.startsWith(MFA_ENVELOPE_PREFIX)) {
      const [ivB64, tagB64, ctB64, extra] = payload.slice(MFA_ENVELOPE_PREFIX.length).split(":");
      if (!ivB64 || !tagB64 || !ctB64 || extra !== undefined) throw new MfaDecryptError();
      const iv = Buffer.from(ivB64, "base64url");
      const tag = Buffer.from(tagB64, "base64url");
      if (iv.length !== 12 || tag.length !== 16) throw new MfaDecryptError();
      const decipher = createDecipheriv("aes-256-gcm", Buffer.from(keys.current, "base64"), iv);
      decipher.setAuthTag(tag);
      const secret = Buffer.concat([decipher.update(Buffer.from(ctB64, "base64url")), decipher.final()]).toString("utf8");
      return { secret, legacy: false };
    }
    if (!keys.legacy) throw new MfaDecryptError();
    return { secret: decryptSecret(payload, keys.legacy), legacy: true };
  } catch {
    throw new MfaDecryptError();
  }
}
