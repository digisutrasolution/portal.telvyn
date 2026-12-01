import { describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { AttestationError, STEP_UP_ATTESTATION_TYP, signStepUpAttestation, verifyStepUpAttestation, type AttestationExpectation } from "./step-up-attestation";
import { signJws } from "./jws";
import { operationDigest } from "@/common/operation-digest";

/** ADR-0025 I4 — the authn → finance step-up attestation. Keys generated per run. */
const authn = generateKeyPairSync("ed25519");
const KID = "unit-1";
const KEYS = new Map([[KID, authn.publicKey]]);
const U = "01900000-0000-7000-8000-00000000000a";
const S = "01900000-0000-7000-8000-00000000000b";
const T = "01900000-0000-7000-8000-00000000000c";
const G = "01900000-0000-7000-8000-00000000000d";
const PURPOSE = "billing_account.provision";
const OPERATION = { targetTenantId: "01900000-0000-7000-8000-0000000000e1", currency: "USD", label: "Main", isDefault: false, idempotencyKey: "unit-attest-0001" };
const OD = operationDigest(PURPOSE, OPERATION);

const expected = (over: Partial<AttestationExpectation> = {}): AttestationExpectation => ({
  userId: U,
  sessionId: S,
  tenantId: T,
  purpose: PURPOSE,
  operationDigest: OD,
  grantId: G,
  ...over,
});

function issue(over: { exp?: number; iat?: number; od?: string; pur?: string; gid?: string } = {}, key = authn.privateKey, kid = KID) {
  const now = Math.floor(Date.now() / 1000);
  return signStepUpAttestation(
    { sub: U, sid: S, tid: T, pur: over.pur ?? PURPOSE, od: over.od ?? OD, gid: over.gid ?? G, iat: over.iat ?? now, exp: over.exp ?? now + 300 },
    key,
    kid,
  );
}

function refusal(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof AttestationError) return e.code;
    throw e;
  }
  return "ACCEPTED";
}

describe("step-up attestation (ADR-0025 I4)", () => {
  it("verifies an attestation for exactly this actor, purpose, operation and grant", () => {
    const c = verifyStepUpAttestation(issue(), KEYS, expected());
    expect(c).toMatchObject({ iss: "authn", aud: "finance", sub: U, pur: PURPOSE, od: OD, gid: G });
  });

  it("refuses a signature by any other key, and an unknown key id", () => {
    const forger = generateKeyPairSync("ed25519");
    expect(refusal(() => verifyStepUpAttestation(issue({}, forger.privateKey), KEYS, expected()))).toBe("bad_signature");
    expect(refusal(() => verifyStepUpAttestation(issue({}, authn.privateKey, "other-kid"), KEYS, expected()))).toBe("unknown_key");
  });

  it("refuses a body tampered after signing (operation digest swapped)", () => {
    const genuine = issue();
    const other = issue({ od: "f".repeat(64) });
    const [h, , s] = genuine.split(".");
    const [, p2] = other.split(".");
    expect(refusal(() => verifyStepUpAttestation(`${h}.${p2}.${s}`, KEYS, expected()))).toBe("bad_signature");
  });

  it("refuses another actor, purpose, operation or grant", () => {
    const t = issue();
    expect(refusal(() => verifyStepUpAttestation(t, KEYS, expected({ userId: G })))).toBe("wrong_actor");
    expect(refusal(() => verifyStepUpAttestation(t, KEYS, expected({ sessionId: G })))).toBe("wrong_actor");
    expect(refusal(() => verifyStepUpAttestation(t, KEYS, expected({ tenantId: G })))).toBe("wrong_actor");
    expect(refusal(() => verifyStepUpAttestation(t, KEYS, expected({ purpose: "billing_account.transition" })))).toBe("wrong_purpose");
    const otherOp = operationDigest(PURPOSE, { ...OPERATION, label: "Other" });
    expect(refusal(() => verifyStepUpAttestation(t, KEYS, expected({ operationDigest: otherOp })))).toBe("wrong_operation");
    expect(refusal(() => verifyStepUpAttestation(t, KEYS, expected({ operationDigest: "not-hex" })))).toBe("wrong_operation");
    expect(refusal(() => verifyStepUpAttestation(t, KEYS, expected({ grantId: U })))).toBe("wrong_grant");
  });

  it("compares identifiers case-insensitively (UUID canonical form)", () => {
    expect(refusal(() => verifyStepUpAttestation(issue(), KEYS, expected({ userId: U.toUpperCase(), grantId: G.toUpperCase() })))).toBe("ACCEPTED");
  });

  it("refuses an expired attestation and one not yet valid", () => {
    const now = Math.floor(Date.now() / 1000);
    expect(refusal(() => verifyStepUpAttestation(issue({ iat: now - 400, exp: now - 100 }), KEYS, expected()))).toBe("expired");
    expect(refusal(() => verifyStepUpAttestation(issue({ iat: now + 60, exp: now + 300 }), KEYS, expected()))).toBe("not_yet_valid");
  });

  it("refuses a lifetime above the 300 s grant bound (+5 s skew)", () => {
    const now = Math.floor(Date.now() / 1000);
    expect(refusal(() => verifyStepUpAttestation(issue({ iat: now, exp: now + 306 }), KEYS, expected()))).toBe("malformed");
    expect(refusal(() => verifyStepUpAttestation(issue({ iat: now, exp: now + 305 }), KEYS, expected()))).toBe("ACCEPTED");
  });

  it("refuses unknown claims, a wrong issuer/audience and the caller-assertion typ", () => {
    const now = Math.floor(Date.now() / 1000);
    const base = { iss: "authn", aud: "finance", sub: U, sid: S, tid: T, pur: PURPOSE, od: OD, gid: G, iat: now, exp: now + 300 };
    const t = (claims: Record<string, unknown>, typ = STEP_UP_ATTESTATION_TYP) => signJws(claims, authn.privateKey, { typ, kid: KID });
    expect(refusal(() => verifyStepUpAttestation(t({ ...base, role: "admin" }), KEYS, expected()))).toBe("malformed");
    expect(refusal(() => verifyStepUpAttestation(t({ ...base, iss: "api" }), KEYS, expected()))).toBe("malformed");
    expect(refusal(() => verifyStepUpAttestation(t({ ...base, aud: "authn" }), KEYS, expected()))).toBe("malformed");
    expect(refusal(() => verifyStepUpAttestation(t(base, "telvyn-caller+jws"), KEYS, expected()))).toBe("malformed");
    expect(refusal(() => verifyStepUpAttestation(undefined, KEYS, expected()))).toBe("malformed");
    expect(refusal(() => verifyStepUpAttestation("", KEYS, expected()))).toBe("malformed");
  });

  it("refuses non-canonical base64url segments", () => {
    const [h, p, s] = issue().split(".");
    expect(refusal(() => verifyStepUpAttestation(`${h}=.${p}.${s}`, KEYS, expected()))).toBe("malformed");
    expect(refusal(() => verifyStepUpAttestation(`${h}.${p}+.${s}`, KEYS, expected()))).toBe("malformed");
  });
});
