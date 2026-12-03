import { describe, expect, it } from "vitest";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  CALLER_ASSERTION_TYP,
  INTERNAL_BODY_MAX_BYTES,
  INTERNAL_LARGE_BODY_MAX_BYTES,
  INTERNAL_LARGE_BODY_OPERATIONS,
  InternalCallError,
  internalBodyLimit,
  JtiReplayCache,
  signCallerAssertion,
  verifyCallerAssertion,
  type CallerVerification,
} from "./caller-assertion";
import { signJws } from "./jws";
import * as Ops from "./operations";

/**
 * ADR-0025 I3 — caller assertions. Keys are generated per run; nothing is
 * persisted. Each refusal must be the specific machine code (never a pass).
 */
const caller = generateKeyPairSync("ed25519");
const OP = "billing_account.provision";
const BODY = Buffer.from(JSON.stringify({ hello: "world" }), "utf8");

function verification(over: Partial<CallerVerification> = {}): CallerVerification {
  return {
    callerKey: caller.publicKey,
    expectedIssuer: "api",
    audience: "finance",
    operation: OP,
    rawBody: BODY,
    replay: new JtiReplayCache(),
    ...over,
  };
}

const sign = (over: Partial<{ iss: "api" | "authn" | "finance"; aud: "api" | "authn" | "finance"; op: string; body: Buffer | string }> = {}, opts = {}) =>
  signCallerAssertion({ iss: "api", aud: "finance", op: OP, body: BODY, ...over }, caller.privateKey, opts);

function refusal(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof InternalCallError) return e.code;
    throw e;
  }
  return "ACCEPTED";
}

describe("caller assertion (ADR-0025 I3)", () => {
  it("accepts a fresh assertion for exactly this issuer, audience, operation and body", () => {
    const claims = verifyCallerAssertion(sign(), verification());
    expect(claims).toMatchObject({ iss: "api", aud: "finance", op: OP });
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(30);
  });

  it("refuses a signature made with any other key (forged)", () => {
    const forger = generateKeyPairSync("ed25519");
    const forged = signCallerAssertion({ iss: "api", aud: "finance", op: OP, body: BODY }, forger.privateKey);
    expect(refusal(() => verifyCallerAssertion(forged, verification()))).toBe("bad_signature");
  });

  it("refuses a token whose signature segment was altered", () => {
    const t = sign();
    const [h, p, s] = t.split(".");
    const flipped = Buffer.from(s, "base64url");
    flipped[0] ^= 0x01;
    expect(refusal(() => verifyCallerAssertion(`${h}.${p}.${flipped.toString("base64url")}`, verification()))).toBe("bad_signature");
  });

  it("refuses a re-signed payload swapped under a genuine header (payload tamper)", () => {
    const t = sign();
    const other = sign({ op: "billing_account.transition" });
    const [h, , s] = t.split(".");
    const [, p2] = other.split(".");
    expect(refusal(() => verifyCallerAssertion(`${h}.${p2}.${s}`, verification()))).toBe("bad_signature");
  });

  it("refuses the wrong issuer, audience and operation", () => {
    expect(refusal(() => verifyCallerAssertion(sign({ iss: "authn" }), verification()))).toBe("wrong_issuer");
    expect(refusal(() => verifyCallerAssertion(sign({ aud: "authn" }), verification()))).toBe("wrong_audience");
    expect(refusal(() => verifyCallerAssertion(sign({ op: "billing_account.transition" }), verification()))).toBe("wrong_operation");
  });

  it("refuses a body that differs by a single byte from the signed one", () => {
    const tampered = Buffer.from(JSON.stringify({ hello: "worle" }), "utf8");
    expect(refusal(() => verifyCallerAssertion(sign(), verification({ rawBody: tampered })))).toBe("body_mismatch");
    expect(refusal(() => verifyCallerAssertion(sign(), verification({ rawBody: Buffer.concat([BODY, Buffer.from(" ")]) })))).toBe("body_mismatch");
  });

  it("refuses an expired assertion and one issued in the future (beyond 5 s skew)", () => {
    const old = sign({}, { nowMs: Date.now() - 120_000 });
    expect(refusal(() => verifyCallerAssertion(old, verification()))).toBe("expired");
    const future = sign({}, { nowMs: Date.now() + 60_000 });
    expect(refusal(() => verifyCallerAssertion(future, verification()))).toBe("not_yet_valid");
  });

  it("caps the lifetime at 30 s even when a longer TTL is requested", () => {
    const claims = verifyCallerAssertion(sign({}, { ttlSeconds: 3600 }), verification());
    expect(claims.exp - claims.iat).toBe(30);
  });

  it("refuses a hand-made token with a lifetime over 30 s", () => {
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: "api", aud: "finance", op: OP, bsh: "0".repeat(64), jti: "a".repeat(24), iat: now, exp: now + 600 };
    const t = signJws(claims, caller.privateKey, { typ: CALLER_ASSERTION_TYP });
    // The body digest is checked before freshness; use the matching digest.
    const t2 = signJws({ ...claims, bsh: createHash("sha256").update(BODY).digest("hex") }, caller.privateKey, { typ: CALLER_ASSERTION_TYP });
    expect(refusal(() => verifyCallerAssertion(t, verification()))).toBe("body_mismatch");
    expect(refusal(() => verifyCallerAssertion(t2, verification()))).toBe("malformed_assertion");
  });

  it("refuses a replayed jti within its lifetime (single use)", () => {
    const v = verification();
    const t = sign();
    expect(refusal(() => verifyCallerAssertion(t, v))).toBe("ACCEPTED");
    expect(refusal(() => verifyCallerAssertion(t, v))).toBe("replayed");
  });

  it("fails closed when the replay cache is full of live entries (503, never evicts)", () => {
    const v = verification({ replay: new JtiReplayCache(1) });
    verifyCallerAssertion(sign(), v);
    const e = (() => {
      try {
        verifyCallerAssertion(sign(), v);
      } catch (err) {
        return err as InternalCallError;
      }
      return null;
    })();
    expect(e?.code).toBe("replay_cache_full");
    expect(e?.status).toBe(503);
  });

  it("refuses an oversize body (413) before any cryptography", () => {
    const big = Buffer.alloc(INTERNAL_BODY_MAX_BYTES + 1, 0x61);
    const e = (() => {
      try {
        verifyCallerAssertion("not-even-a-token", verification({ rawBody: big }));
      } catch (err) {
        return err as InternalCallError;
      }
      return null;
    })();
    expect(e?.code).toBe("body_too_large");
    expect(e?.status).toBe(413);
  });

  it("ADR-0028 R3: only the two statement operations accept a larger body (2 MiB); every other stays at 16 KiB", () => {
    expect([...INTERNAL_LARGE_BODY_OPERATIONS].sort()).toEqual(["bank_recon.import", "bank_recon.import_preview"]);
    for (const op of Ops.FINANCE_OPERATIONS) {
      expect(internalBodyLimit(op)).toBe(INTERNAL_LARGE_BODY_OPERATIONS.has(op) ? INTERNAL_LARGE_BODY_MAX_BYTES : INTERNAL_BODY_MAX_BYTES);
    }
    for (const op of Ops.AUTHN_OPERATIONS) expect(internalBodyLimit(op)).toBe(INTERNAL_BODY_MAX_BYTES);
    expect(internalBodyLimit("")).toBe(INTERNAL_BODY_MAX_BYTES);
    const mid = Buffer.alloc(INTERNAL_BODY_MAX_BYTES + 1, 0x61);
    // A large body for an ordinary operation is refused before any cryptography…
    expect(refusal(() => verifyCallerAssertion("not-even-a-token", verification({ rawBody: mid })))).toBe("body_too_large");
    // …but for the import it proceeds to the signature check (and fails there, not on size).
    expect(refusal(() => verifyCallerAssertion("not-even-a-token", verification({ rawBody: mid, operation: "bank_recon.import" })))).toBe("malformed_assertion");
    const huge = Buffer.alloc(INTERNAL_LARGE_BODY_MAX_BYTES + 1, 0x61);
    expect(refusal(() => verifyCallerAssertion("not-even-a-token", verification({ rawBody: huge, operation: "bank_recon.import" })))).toBe("body_too_large");
  });

  it("refuses missing, malformed, unknown-field and wrong-typ tokens", () => {
    expect(refusal(() => verifyCallerAssertion(undefined, verification()))).toBe("malformed_assertion");
    expect(refusal(() => verifyCallerAssertion("a.b", verification()))).toBe("malformed_assertion");
    expect(refusal(() => verifyCallerAssertion("x".repeat(5000), verification()))).toBe("malformed_assertion");
    const now = Math.floor(Date.now() / 1000);
    const base = { iss: "api", aud: "finance", op: OP, bsh: createHash("sha256").update(BODY).digest("hex"), jti: "b".repeat(24), iat: now, exp: now + 10 };
    const extra = signJws({ ...base, role: "admin" }, caller.privateKey, { typ: CALLER_ASSERTION_TYP });
    expect(refusal(() => verifyCallerAssertion(extra, verification()))).toBe("malformed_assertion");
    const wrongTyp = signJws(base, caller.privateKey, { typ: "telvyn-stepup+jws" });
    expect(refusal(() => verifyCallerAssertion(wrongTyp, verification()))).toBe("malformed_assertion");
    // A key id in the header is never honoured for caller assertions (pinned key only).
    const withKid = signJws(base, caller.privateKey, { typ: CALLER_ASSERTION_TYP, kid: "x" });
    expect(refusal(() => verifyCallerAssertion(withKid, verification()))).toBe("bad_signature");
  });

  it("refuses an alg other than EdDSA (no algorithm negotiation)", () => {
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: CALLER_ASSERTION_TYP })).toString("base64url");
    const t = sign();
    const [, p, s] = t.split(".");
    expect(refusal(() => verifyCallerAssertion(`${header}.${p}.${s}`, verification()))).toBe("malformed_assertion");
  });
});

describe("internal request schemas are strict (unknown fields refused)", () => {
  it("every operation's schema rejects an unknown top-level field", () => {
    const schemas = {
      MfaEnrollRequest: Ops.MfaEnrollRequest,
      MfaEnableRequest: Ops.MfaEnableRequest,
      MfaDisableRequest: Ops.MfaDisableRequest,
      MfaVerifyLoginRequest: Ops.MfaVerifyLoginRequest,
      StepUpIssueRequest: Ops.StepUpIssueRequest,
      ProvisionInternalRequest: Ops.ProvisionInternalRequest,
      TransitionInternalRequest: Ops.TransitionInternalRequest,
      GovernanceRequestInternal: Ops.GovernanceRequestInternal,
      GovernanceApproveInternal: Ops.GovernanceApproveInternal,
      GovernanceRejectInternal: Ops.GovernanceRejectInternal,
      GovernanceCancelInternal: Ops.GovernanceCancelInternal,
      GovernanceRevokeInternal: Ops.GovernanceRevokeInternal,
      GovernanceListRequestsInternal: Ops.GovernanceListRequestsInternal,
      GovernanceGetRequestInternal: Ops.GovernanceGetRequestInternal,
      GovernanceListAssignmentsInternal: Ops.GovernanceListAssignmentsInternal,
      StepUpConfirmBeginRequest: Ops.StepUpConfirmBeginRequest,
      FundingCreateInternal: Ops.FundingCreateInternal,
      FundingApproveInternal: Ops.FundingApproveInternal,
      FundingRejectInternal: Ops.FundingRejectInternal,
      FundingCancelInternal: Ops.FundingCancelInternal,
      FundingListInternal: Ops.FundingListInternal,
      FundingGetInternal: Ops.FundingGetInternal,
    };
    const uid = "01900000-0000-7000-8000-000000000001";
    const actor = { userId: uid, sessionId: uid, tenantId: uid };
    for (const [name, schema] of Object.entries(schemas)) {
      expect(schema.safeParse({ unexpected: true }).success, name).toBe(false);
    }
    // The asserted actor itself admits no extra claims (e.g. a self-declared role).
    expect(Ops.AssertedActor.safeParse({ ...actor, role: "platform_admin" }).success).toBe(false);
    expect(Ops.MfaEnrollRequest.safeParse({ userId: uid, extra: 1 }).success).toBe(false);
  });
});
