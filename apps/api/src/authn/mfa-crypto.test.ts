import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { encryptSecret } from "@/common/crypto.util";
import { MFA_ENVELOPE_PREFIX, MfaDecryptError, decryptMfaSecret, encryptMfaSecret } from "./mfa-crypto";
import { TotpFailureLimiter } from "./totp-failure-limiter";

/** ADR-0025 I5 — TOTP secret envelope and the per-user failure limit. Keys generated per run. */
const key = () => randomBytes(32).toString("base64");

describe("MFA secret envelope (ADR-0025 I5)", () => {
  it("round-trips with the current key and marks the result non-legacy", () => {
    const k = key();
    const c = encryptMfaSecret("JBSWY3DPEHPK3PXP", k);
    expect(c.startsWith(MFA_ENVELOPE_PREFIX)).toBe(true);
    expect(c).not.toContain("JBSWY3DPEHPK3PXP");
    expect(decryptMfaSecret(c, { current: k, legacy: null })).toEqual({ secret: "JBSWY3DPEHPK3PXP", legacy: false });
    expect(encryptMfaSecret("JBSWY3DPEHPK3PXP", k)).not.toBe(c); // random IV
  });

  it("refuses another key and any tampered segment", () => {
    const k = key();
    const c = encryptMfaSecret("JBSWY3DPEHPK3PXP", k);
    expect(() => decryptMfaSecret(c, { current: key(), legacy: null })).toThrow(MfaDecryptError);
    const [iv, tag, ct] = c.slice(MFA_ENVELOPE_PREFIX.length).split(":");
    const flip = (s: string) => {
      const b = Buffer.from(s, "base64url");
      b[0] ^= 1;
      return b.toString("base64url");
    };
    for (const bad of [`${flip(iv)}:${tag}:${ct}`, `${iv}:${flip(tag)}:${ct}`, `${iv}:${tag}:${flip(ct)}`, `${iv}:${tag}`, `${iv}:${tag}:${ct}:x`]) {
      expect(() => decryptMfaSecret(`${MFA_ENVELOPE_PREFIX}${bad}`, { current: k, legacy: null })).toThrow(MfaDecryptError);
    }
  });

  it("decrypts legacy ciphertext only with the migration-window key, flagged for re-encryption", () => {
    const legacyKey = key();
    const legacy = encryptSecret("JBSWY3DPEHPK3PXP", legacyKey);
    expect(() => decryptMfaSecret(legacy, { current: key(), legacy: null })).toThrow(MfaDecryptError);
    expect(() => decryptMfaSecret(legacy, { current: key(), legacy: key() })).toThrow(MfaDecryptError);
    expect(decryptMfaSecret(legacy, { current: key(), legacy: legacyKey })).toEqual({ secret: "JBSWY3DPEHPK3PXP", legacy: true });
  });

  it("refuses a key that is not 32 bytes", () => {
    expect(() => encryptMfaSecret("x", randomBytes(16).toString("base64"))).toThrow();
  });
});

describe("TOTP failure limiter", () => {
  it("blocks a user after 5 failures within the window and resets after it or on success", () => {
    let t = 1_000_000;
    const l = new TotpFailureLimiter(5, 300_000, () => t);
    for (let i = 0; i < 5; i++) {
      expect(l.allowed("u1")).toBe(true);
      l.recordFailure("u1");
    }
    expect(l.allowed("u1")).toBe(false);
    expect(l.allowed("u2")).toBe(true); // per user
    t += 300_000;
    expect(l.allowed("u1")).toBe(true);
    l.recordFailure("u1");
    l.recordSuccess("u1");
    expect(l.allowed("u1")).toBe(true);
  });
});
