import { describe, expect, it } from "vitest";
import { createHmac, hkdfSync } from "node:crypto";
import {
  CONFIRMATION_MAC_INFO,
  confirmationCodeMac,
  deriveConfirmationMacKey,
  generateConfirmationCode,
  maskEmail,
} from "./step-up-confirmation.service";

const KEY = Buffer.alloc(32, 7).toString("base64");
const ID = "01a21242-0000-7000-8000-00000000c0f1";

describe("out-of-band confirmation primitives (ADR-0026 F9)", () => {
  it("derives the MAC key with HKDF-SHA256 under a dedicated info string (not the raw MFA key)", () => {
    const k = deriveConfirmationMacKey(KEY);
    expect(k).toHaveLength(32);
    expect(CONFIRMATION_MAC_INFO).toBe("telvyn/step-up-confirmation/v1");
    expect(k.equals(Buffer.from(hkdfSync("sha256", Buffer.alloc(32, 7), Buffer.alloc(0), CONFIRMATION_MAC_INFO, 32)))).toBe(true);
    expect(k.equals(Buffer.alloc(32, 7))).toBe(false);
    expect(() => deriveConfirmationMacKey(Buffer.alloc(16).toString("base64"))).toThrow();
  });

  it("binds the MAC to the confirmation id and the code", () => {
    const k = deriveConfirmationMacKey(KEY);
    const mac = confirmationCodeMac(k, ID, "12345678");
    expect(mac).toMatch(/^[0-9a-f]{64}$/);
    expect(mac).toBe(createHmac("sha256", k).update(`${ID}:12345678`).digest("hex"));
    expect(confirmationCodeMac(k, ID.toUpperCase(), "12345678")).toBe(mac);
    expect(confirmationCodeMac(k, ID, "12345679")).not.toBe(mac);
    expect(confirmationCodeMac(k, "01a21242-0000-7000-8000-00000000c0f2", "12345678")).not.toBe(mac);
  });

  it("codes are 8 decimal digits (leading zeros kept)", () => {
    for (let i = 0; i < 200; i++) expect(generateConfirmationCode()).toMatch(/^\d{8}$/);
  });

  it("masks the destination address", () => {
    expect(maskEmail("operator@telvyn.example")).toBe("o***@telvyn.example");
    expect(maskEmail("bad")).toBe("***");
  });
});
