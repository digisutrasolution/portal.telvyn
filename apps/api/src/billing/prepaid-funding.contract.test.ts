import { describe, expect, it } from "vitest";
import { operationDigest, canonicalJson } from "@/common/operation-digest";
import { STEP_UP_PURPOSES } from "@/common/step-up";
import { PERMISSIONS, WILDCARD_EXCLUDED_KEYS } from "@/authz/permission-catalog";
import {
  ApproveFundingRequestDto,
  BeginConfirmationDto,
  CONFIRMATION_REQUIRED_PURPOSES,
  CreateFundingRequestDto,
  FUNDING_DENIED_REASON_CODES,
  FUNDING_REFUSAL_STATUS,
  FUNDING_SQLSTATE_REFUSAL,
  maxAmountMinor,
} from "./prepaid-funding.contract";

const ACCOUNT = "01a21242-0000-7000-8000-0000000ba001";
const base = {
  billingAccountId: ACCOUNT,
  currency: "USD",
  amountMinor: "250000",
  bankReference: "FT26335ABC123",
  valueDate: "2026-12-01",
  idempotencyKey: "fund-unit-key-0001",
  stepUpGrantId: "01a21242-0000-7000-8000-00000000f001",
  stepUpAttestation: "aaaaaaaaaa.bbbbbbbbbb.cccccccccc",
};
const ok = (o: Record<string, unknown>) => CreateFundingRequestDto.safeParse({ ...base, ...o }).success;

describe("CreateFundingRequestDto (ADR-0026 F4)", () => {
  it("accepts a well-formed request and upper-cases / trims the bank reference", () => {
    const p = CreateFundingRequestDto.parse({ ...base, bankReference: " ft-26/335.a " });
    expect(p.bankReference).toBe("FT-26/335.A");
  });

  it("money is a canonical decimal string of minor units — never a JSON number, sign, leading zero or fraction", () => {
    expect(ok({ amountMinor: 250000 })).toBe(false);
    for (const bad of ["0", "-1", "+1", "01", "1.5", "1e3", " 1", ""]) expect(ok({ amountMinor: bad }), bad).toBe(false);
    expect(ok({ amountMinor: "1" })).toBe(true);
  });

  it("caps an amount at 10^9 currency units (USD 2 digits, JPY 0)", () => {
    expect(maxAmountMinor("USD")).toBe(100_000_000_000n);
    expect(maxAmountMinor("JPY")).toBe(1_000_000_000n);
    expect(ok({ amountMinor: "100000000000" })).toBe(true);
    expect(ok({ amountMinor: "100000000001" })).toBe(false);
    expect(ok({ currency: "JPY", amountMinor: "1000000001" })).toBe(false);
  });

  it("refuses malformed bank references and impossible dates", () => {
    for (const bad of ["ABC", "-ABCD", "AB CD", "A".repeat(36), "ABC\u0000D", "ÄBCD"]) expect(ok({ bankReference: bad }), bad).toBe(false);
    for (const bad of ["2026-02-30", "2026-13-01", "26-12-01", "2026-12-01T00:00:00Z"]) expect(ok({ valueDate: bad }), bad).toBe(false);
  });

  it("is strict: no extra fields (e.g. a client-chosen tenant or mode)", () => {
    expect(ok({ tenantId: ACCOUNT })).toBe(false);
    expect(ok({ mode: "POSTPAID" })).toBe(false);
  });

  it("approve requires the reviewed details hash", () => {
    expect(ApproveFundingRequestDto.safeParse({ stepUpGrantId: base.stepUpGrantId, stepUpAttestation: base.stepUpAttestation }).success).toBe(false);
  });
});

describe("funding step-up purposes and digests (ADR-0026 F8/F9)", () => {
  it("the four funding purposes are step-up purposes; request and approve need an out-of-band confirmation", () => {
    for (const p of ["prepaid.funding.request", "prepaid.funding.approve", "prepaid.funding.reject", "prepaid.funding.cancel"]) {
      expect(STEP_UP_PURPOSES.has(p), p).toBe(true);
    }
    expect([...CONFIRMATION_REQUIRED_PURPOSES].sort()).toEqual(["prepaid.funding.approve", "prepaid.funding.request"]);
    expect(BeginConfirmationDto.safeParse({ purpose: "prepaid.funding.reject", operation: {} }).success).toBe(false);
  });

  it("canonical form: string money, sorted keys, upper-cased reference", () => {
    const details = { ...base, bankReference: "ft26335abc123" } as Record<string, unknown>;
    delete details.stepUpGrantId;
    delete details.stepUpAttestation;
    const upper = { ...details, bankReference: "FT26335ABC123" };
    expect(operationDigest("prepaid.funding.request", details)).toBe(operationDigest("prepaid.funding.request", upper));
    expect(canonicalJson({ purpose: "prepaid.funding.request", details: upper })).toBe(
      '{"details":{"amountMinor":"250000","bankReference":"FT26335ABC123","billingAccountId":"01a21242-0000-7000-8000-0000000ba001",' +
        '"currency":"USD","idempotencyKey":"fund-unit-key-0001","valueDate":"2026-12-01"},"purpose":"prepaid.funding.request"}',
    );
  });
});

describe("TypeScript / database digest parity (RR-2)", () => {
  // Expected values were computed by billing.operation_digest(...) on PostgreSQL 18 (migration
  // 20261201120000, scratch database 10, 2026-12-02); the definers recompute the digest from
  // their own arguments, so any divergence would refuse every funding action (FN003).
  it("prepaid.funding.request", () => {
    const { stepUpGrantId: _g, stepUpAttestation: _a, ...details } = base;
    expect(operationDigest("prepaid.funding.request", details)).toBe("3818e2b23331e43945375c8ad625fc820bb605e0d0b944e90304e3c8a5500a07");
  });
  it("prepaid.funding.approve", () => {
    expect(
      operationDigest("prepaid.funding.approve", { requestId: "01a21242-0000-7000-8000-0000000a0001", expectedDetailsHash: `v1:${"b".repeat(64)}` }),
    ).toBe("ae35d909d2f6d16a6a42c9a702aa3ee7468f93b90474d6203fda62642b8ddb5c");
  });
});

describe("funding refusals (ADR-0026 F10)", () => {
  it("every SQLSTATE maps to a catalogued reason with an HTTP status", () => {
    for (const [code, reason] of Object.entries(FUNDING_SQLSTATE_REFUSAL)) {
      expect(code).toMatch(/^FN0\d\d$/);
      expect(FUNDING_DENIED_REASON_CODES).toContain(reason);
      expect(FUNDING_REFUSAL_STATUS[reason]).toBeGreaterThanOrEqual(400);
    }
    expect(FUNDING_REFUSAL_STATUS.DUPLICATE_BANK_REFERENCE).toBe(409);
    expect(FUNDING_REFUSAL_STATUS.SEPARATION_OF_DUTIES).toBe(403);
  });

  it("billing.funding.manual is a wildcard-excluded billing permission", () => {
    expect(PERMISSIONS.find((p) => p.key === "billing.funding.manual")).toMatchObject({ group: "billing", wildcardExcluded: true });
    expect(WILDCARD_EXCLUDED_KEYS).toContain("billing.funding.manual");
  });
});
