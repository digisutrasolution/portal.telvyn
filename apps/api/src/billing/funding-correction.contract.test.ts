import { describe, expect, it } from "vitest";
import { canonicalJson, OperationDetailsError, OPERATION_DETAILS_SCHEMAS } from "@/common/operation-digest";
import { STEP_UP_PURPOSES } from "@/common/step-up";
import { PERMISSIONS } from "@/authz/permission-catalog";
import { CONFIRMATION_REQUIRED_PURPOSES } from "./prepaid-funding.contract";
import {
  CORRECTION_CONFIRMATION_PURPOSES,
  CORRECTION_CORE_DETAILS_SCHEMAS,
  correctionCoreDigest,
  FUNDING_REVERSAL_APPROVE_PURPOSE,
  FUNDING_REVERSAL_REQUEST_PURPOSE,
  isCorrectionPurpose,
  REFUND_APPROVE_PURPOSE,
  REFUND_REQUEST_PURPOSE,
} from "./funding-correction.contract";

/**
 * Step 13 N6 (ADR-0029 V4 / D7): core digest bindings of the future reversal and refund
 * purposes. The pinned vectors are also pinned on the database side
 * (scripts/db/ledger-drift-check.sql, FUNDING_CORRECTION_PREREQ_DRIFT_OK) and compared live
 * in test/funding-correction-prereqs.e2e.test.ts.
 */
const ACCOUNT = "01a21242-0000-7000-8000-0000000ba001";
const reversal = {
  billingAccountId: ACCOUNT,
  currency: "USD",
  amountMinor: "250000",
  originalTransactionId: "01a21242-0000-7000-8000-0000000c0001",
  idempotencyKey: "rev-unit-key-0001",
};
const refund = {
  billingAccountId: ACCOUNT,
  currency: "USD",
  amountMinor: "250000",
  destinationFingerprint: `v1:${"ab".repeat(32)}`,
  idempotencyKey: "refund-unit-key-0001",
};
const approve = { requestId: "01a21242-0000-7000-8000-0000000d0001", expectedDetailsHash: `v1:${"cd".repeat(32)}` };

const PURPOSES = [FUNDING_REVERSAL_REQUEST_PURPOSE, FUNDING_REVERSAL_APPROVE_PURPOSE, REFUND_REQUEST_PURPOSE, REFUND_APPROVE_PURPOSE];

describe("funding correction purposes (Step 13 N6)", () => {
  it("are exactly the four money-moving purposes, all needing an out-of-band confirmation", () => {
    expect(PURPOSES).toEqual([
      "prepaid.funding.reverse.request",
      "prepaid.funding.reverse.approve",
      "prepaid.refund.request",
      "prepaid.refund.approve",
    ]);
    expect([...CORRECTION_CONFIRMATION_PURPOSES].sort()).toEqual([...PURPOSES].sort());
    expect(Object.keys(CORRECTION_CORE_DETAILS_SCHEMAS).sort()).toEqual([...PURPOSES].sort());
    for (const p of PURPOSES) expect(p).toMatch(/^[a-z][a-z0-9_.]{2,63}$/);
  });

  it("stay INERT: none is a public step-up purpose, so no confirmation or grant can be issued for them", () => {
    for (const p of PURPOSES) {
      expect(STEP_UP_PURPOSES.has(p), p).toBe(false);
      expect(CONFIRMATION_REQUIRED_PURPOSES.has(p), p).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(OPERATION_DETAILS_SCHEMAS, p), p).toBe(false);
    }
  });

  it("add no permission: billing.funding.reverse and billing.refund.manual are not in the catalogue (N4 not implemented)", () => {
    const keys = new Set(PERMISSIONS.map((p) => p.key));
    expect(keys.has("billing.funding.reverse")).toBe(false);
    expect(keys.has("billing.refund.manual")).toBe(false);
  });

  it("isCorrectionPurpose accepts only the four purposes", () => {
    for (const p of PURPOSES) expect(isCorrectionPurpose(p)).toBe(true);
    for (const p of ["prepaid.funding.request", "prepaid.refund.settle", "prepaid.funding.reverse", "", null, 1, "__proto__", "toString"]) {
      expect(isCorrectionPurpose(p), String(p)).toBe(false);
    }
  });
});

describe("core digest bindings (ADR-0029 V4; D12 fields deliberately absent)", () => {
  it("reversal request binds account, amount, currency, original transaction and key — pinned vector", () => {
    expect(canonicalJson({ purpose: FUNDING_REVERSAL_REQUEST_PURPOSE, details: reversal })).toBe(
      '{"details":{"amountMinor":"250000","billingAccountId":"01a21242-0000-7000-8000-0000000ba001","currency":"USD",' +
        '"idempotencyKey":"rev-unit-key-0001","originalTransactionId":"01a21242-0000-7000-8000-0000000c0001"},' +
        '"purpose":"prepaid.funding.reverse.request"}',
    );
    expect(correctionCoreDigest(FUNDING_REVERSAL_REQUEST_PURPOSE, reversal)).toBe(
      "19ad9c53bbe897681b62cdade835d261ec87cd08229ddf22652c21f465cf3cdd",
    );
  });

  it("refund request binds account, amount, currency, destination fingerprint and key — pinned vector", () => {
    expect(correctionCoreDigest(REFUND_REQUEST_PURPOSE, refund)).toBe("43f90c290b72f04ba7756d93699d9996ded79d58bdc6929bcf1b4f1516a561e9");
  });

  it("approvals bind the request and the reviewed details hash — pinned vector", () => {
    expect(correctionCoreDigest(FUNDING_REVERSAL_APPROVE_PURPOSE, approve)).toBe(
      "1e0d580de9c831ee46467555a2245c12a219dd9f9a00993b2fcab00fd75bdc1f",
    );
    // The purpose is part of the digest: a refund approval never matches a reversal approval.
    expect(correctionCoreDigest(REFUND_APPROVE_PURPOSE, approve)).not.toBe(correctionCoreDigest(FUNDING_REVERSAL_APPROVE_PURPOSE, approve));
  });

  it("normalizes UUID case so client, API and database derive one digest", () => {
    const upper = { ...reversal, billingAccountId: ACCOUNT.toUpperCase(), originalTransactionId: reversal.originalTransactionId.toUpperCase() };
    expect(correctionCoreDigest(FUNDING_REVERSAL_REQUEST_PURPOSE, upper)).toBe(correctionCoreDigest(FUNDING_REVERSAL_REQUEST_PURPOSE, reversal));
  });

  it("every bound field changes the digest", () => {
    const base = correctionCoreDigest(FUNDING_REVERSAL_REQUEST_PURPOSE, reversal);
    for (const [k, v] of Object.entries({
      billingAccountId: "01a21242-0000-7000-8000-0000000ba002",
      currency: "EUR",
      amountMinor: "250001",
      originalTransactionId: "01a21242-0000-7000-8000-0000000c0002",
      idempotencyKey: "rev-unit-key-0002",
    })) {
      expect(correctionCoreDigest(FUNDING_REVERSAL_REQUEST_PURPOSE, { ...reversal, [k]: v }), k).not.toBe(base);
    }
    const rbase = correctionCoreDigest(REFUND_REQUEST_PURPOSE, refund);
    expect(correctionCoreDigest(REFUND_REQUEST_PURPOSE, { ...refund, destinationFingerprint: `v1:${"ac".repeat(32)}` })).not.toBe(rbase);
  });

  it("is strict: unknown purposes, extra fields (e.g. a reason code before D12), missing fields and bad formats are refused", () => {
    const bad = (p: string, d: unknown) => expect(() => correctionCoreDigest(p, d)).toThrow(OperationDetailsError);
    bad("prepaid.refund.settle", refund);
    bad(FUNDING_REVERSAL_REQUEST_PURPOSE, { ...reversal, reasonCode: "POSTED_IN_ERROR" });
    bad(REFUND_REQUEST_PURPOSE, { ...refund, evidenceRef: ACCOUNT });
    bad(REFUND_REQUEST_PURPOSE, { ...refund, destinationAccount: "DE89370400440532013000" });
    for (const k of Object.keys(reversal)) {
      const d: Record<string, unknown> = { ...reversal };
      delete d[k];
      bad(FUNDING_REVERSAL_REQUEST_PURPOSE, d);
    }
    for (const amountMinor of [250000, "0", "-1", "01", "1.5", ""]) bad(FUNDING_REVERSAL_REQUEST_PURPOSE, { ...reversal, amountMinor });
    bad(FUNDING_REVERSAL_REQUEST_PURPOSE, { ...reversal, currency: "XXX" });
    bad(FUNDING_REVERSAL_REQUEST_PURPOSE, { ...reversal, originalTransactionId: "not-a-uuid" });
    bad(FUNDING_REVERSAL_REQUEST_PURPOSE, { ...reversal, idempotencyKey: "short" });
    for (const fp of [`${"ab".repeat(32)}`, `v2:${"ab".repeat(32)}`, `v1:${"AB".repeat(32)}`, `v1:${"ab".repeat(31)}`, "1234"]) {
      bad(REFUND_REQUEST_PURPOSE, { ...refund, destinationFingerprint: fp });
    }
    bad(FUNDING_REVERSAL_APPROVE_PURPOSE, { ...approve, expectedDetailsHash: "cd".repeat(32) });
    bad(REFUND_APPROVE_PURPOSE, { requestId: approve.requestId });
  });
});
