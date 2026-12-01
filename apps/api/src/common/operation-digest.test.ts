import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { LIFECYCLE_REASON_CODES } from "@/billing/billing-account-lifecycle.contract";
import { canonicalJson, operationDigest, OperationDetailsError, tryOperationDigest } from "./operation-digest";

/** ADR-0025 I4 — od = SHA-256(canonicalJson({purpose, details})) after strict per-purpose validation. */
const PURPOSE = "billing_account.provision";
const OP = { targetTenantId: "01900000-0000-7000-8000-0000000000e1", currency: "USD", label: "Main", isDefault: false, idempotencyKey: "unit-digest-0001" };

describe("canonicalJson", () => {
  it("sorts keys at every depth and drops whitespace", () => {
    expect(canonicalJson({ b: 1, a: { d: [true, null], c: "x" } })).toBe('{"a":{"c":"x","d":[true,null]},"b":1}');
  });
  it("hashes strings byte-exact: NFC and NFD forms of the same text are DIFFERENT details (no normalization)", () => {
    const nfc = "Café";
    const nfd = "Café";
    expect(canonicalJson({ label: nfc })).not.toBe(canonicalJson({ label: nfd }));
    expect(canonicalJson({ ["é"]: 1 })).not.toBe(canonicalJson({ ["é"]: 1 }));
    expect(operationDigest(PURPOSE, { ...OP, label: nfc })).not.toBe(operationDigest(PURPOSE, { ...OP, label: nfd }));
  });
  it("omits undefined members and refuses values JSON cannot represent exactly", () => {
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
    expect(() => canonicalJson({ a: Number.NaN })).toThrow(OperationDetailsError);
    expect(() => canonicalJson({ a: new Date(0) })).toThrow(OperationDetailsError);
    expect(() => canonicalJson({ a: BigInt(1) })).toThrow(OperationDetailsError);
  });
});

describe("operationDigest", () => {
  it("is the SHA-256 hex of the canonical {purpose, details}", () => {
    const expected = createHash("sha256").update(canonicalJson({ purpose: PURPOSE, details: OP }), "utf8").digest("hex");
    expect(operationDigest(PURPOSE, OP)).toBe(expected);
    expect(operationDigest(PURPOSE, OP)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is independent of key order and UUID case (same request, same digest)", () => {
    const reordered = { idempotencyKey: OP.idempotencyKey, isDefault: false, label: "Main", currency: "USD", targetTenantId: OP.targetTenantId.toUpperCase() };
    expect(operationDigest(PURPOSE, reordered)).toBe(operationDigest(PURPOSE, OP));
  });

  it("changes when any detail or the purpose changes", () => {
    const base = operationDigest(PURPOSE, OP);
    expect(operationDigest(PURPOSE, { ...OP, label: "Other" })).not.toBe(base);
    expect(operationDigest(PURPOSE, { ...OP, isDefault: true })).not.toBe(base);
    expect(operationDigest(PURPOSE, { ...OP, idempotencyKey: "unit-digest-0002" })).not.toBe(base);
  });

  it("refuses unknown purposes, unknown fields and missing fields", () => {
    expect(() => operationDigest("billing_account.unknown", OP)).toThrow(OperationDetailsError);
    expect(() => operationDigest(PURPOSE, { ...OP, extra: 1 })).toThrow(OperationDetailsError);
    const { label: _l, ...missing } = OP;
    expect(() => operationDigest(PURPOSE, missing)).toThrow(OperationDetailsError);
    expect(tryOperationDigest(PURPOSE, missing)).toBeNull();
    expect(tryOperationDigest("__proto__", {})).toBeNull();
  });

  it("covers the lifecycle and governance purposes", () => {
    const id = "01900000-0000-7000-8000-0000000000f1";
    for (const [purpose, details] of [
      ["billing_account.transition", { billingAccountId: id, toStatus: "SUSPENDED", reasonCode: LIFECYCLE_REASON_CODES[0], idempotencyKey: "unit-digest-0003" }],
      ["financial_permission.approve", { requestId: id, expectedDetailsHash: `v1:${"a".repeat(64)}` }],
      ["financial_permission.cancel", { requestId: id }],
    ] as const) {
      expect(tryOperationDigest(purpose, details), purpose).toMatch(/^[0-9a-f]{64}$/);
    }
    // Purposes never share a digest for identical details.
    expect(operationDigest("financial_permission.cancel", { requestId: id })).not.toBe(
      operationDigest("financial_permission.reject", { requestId: id, reasonCode: "E2E_FIXTURE" }),
    );
  });
});
