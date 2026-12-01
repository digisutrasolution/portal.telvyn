import { describe, expect, it } from "vitest";
import { STEP_UP_PURPOSES } from "@/common/step-up";
import { WILDCARD_EXCLUDED_KEYS } from "@/authz/permission-catalog";
import { buildFinancialAuditRow, FinancialAuditError, FINANCIAL_AUDIT_OPERATIONS } from "./financial-audit.writer";
import {
  ApproveFinancialPermissionRequestDto,
  CancelFinancialPermissionRequestDto,
  CreateFinancialPermissionRequestDto,
  GOVERNANCE_DENIED_REASON_CODES,
  GOVERNANCE_OPERATION_PERMISSION,
  GOVERNANCE_REFUSAL_STATUS,
  governanceErrorCode,
  ListFinancialPermissionAssignmentsQuery,
  ListFinancialPermissionRequestsQuery,
  RejectFinancialPermissionRequestDto,
  RevokeFinancialPermissionAssignmentDto,
  type GovernanceOperation,
} from "./financial-permission-governance.contract";

const ATT = "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl"; // shape only (not a valid signature): the DTO checks the compact-JWS form
const UUID = "0193b6a0-0000-7000-8000-000000000001";
const valid = {
  subjectMembershipId: UUID,
  permissionKey: "billing.account.provision",
  reasonCode: "NEW_OPERATOR",
  justification: "Onboarding a new billing operator",
  idempotencyKey: "gov-key-000000001",
  stepUpGrantId: UUID, stepUpAttestation: ATT,
};
const OPS = Object.keys(GOVERNANCE_OPERATION_PERMISSION) as GovernanceOperation[];

describe("governance request validation (boundary)", () => {
  it("accepts a valid request and trims the justification", () => {
    const r = CreateFinancialPermissionRequestDto.parse({ ...valid, justification: "  Onboarding a new billing operator  " });
    expect(r.justification).toBe("Onboarding a new billing operator");
  });

  it.each([
    ["permissionKey not billing.*", { permissionKey: "did.read" }],
    ["permissionKey single segment", { permissionKey: "billing.account" }],
    ["permissionKey upper case", { permissionKey: "billing.Account.read" }],
    ["reasonCode lower case", { reasonCode: "new_operator" }],
    ["reasonCode too short", { reasonCode: "AB" }],
    ["justification too short", { justification: "too short" }],
    ["justification too long", { justification: "x".repeat(1001) }],
    ["justification control char", { justification: "Onboarding a new\u0007operator" }],
    ["justification newline", { justification: "Onboarding a new\noperator now" }],
    ["idempotencyKey too short", { idempotencyKey: "short-key" }],
    ["idempotencyKey bad char", { idempotencyKey: "gov key with spaces!" }],
    ["subject not uuid", { subjectMembershipId: "not-a-uuid" }],
    ["grant not uuid", { stepUpGrantId: "123" }],
    ["unknown field", { extra: true }],
  ])("refuses %s", (_name, patch) => {
    expect(CreateFinancialPermissionRequestDto.safeParse({ ...valid, ...patch }).success).toBe(false);
  });

  it("never accepts a TOTP code or other secret in any body (strict)", () => {
    expect(CreateFinancialPermissionRequestDto.safeParse({ ...valid, code: "123456" }).success).toBe(false);
    expect(ApproveFinancialPermissionRequestDto.safeParse({ expectedDetailsHash: `v1:${"a".repeat(64)}`, stepUpGrantId: UUID, stepUpAttestation: ATT, code: "1" }).success).toBe(false);
  });

  it("approve requires a v1 details hash; reject / revoke a reason code; cancel only a grant", () => {
    expect(ApproveFinancialPermissionRequestDto.safeParse({ expectedDetailsHash: `v1:${"a".repeat(64)}`, stepUpGrantId: UUID, stepUpAttestation: ATT }).success).toBe(true);
    expect(ApproveFinancialPermissionRequestDto.safeParse({ expectedDetailsHash: `v1:${"A".repeat(64)}`, stepUpGrantId: UUID, stepUpAttestation: ATT }).success).toBe(false);
    expect(ApproveFinancialPermissionRequestDto.safeParse({ expectedDetailsHash: `v2:${"a".repeat(64)}`, stepUpGrantId: UUID, stepUpAttestation: ATT }).success).toBe(false);
    expect(RejectFinancialPermissionRequestDto.safeParse({ reasonCode: "NOT_JUSTIFIED", stepUpGrantId: UUID, stepUpAttestation: ATT }).success).toBe(true);
    expect(RejectFinancialPermissionRequestDto.safeParse({ stepUpGrantId: UUID, stepUpAttestation: ATT }).success).toBe(false);
    expect(RevokeFinancialPermissionAssignmentDto.safeParse({ reasonCode: "EMERGENCY", stepUpGrantId: UUID, stepUpAttestation: ATT }).success).toBe(true);
    expect(CancelFinancialPermissionRequestDto.safeParse({ stepUpGrantId: UUID, stepUpAttestation: ATT }).success).toBe(true);
    expect(CancelFinancialPermissionRequestDto.safeParse({ stepUpGrantId: UUID, stepUpAttestation: ATT, reasonCode: "X_Y_Z" }).success).toBe(false);
  });

  it("list queries: bounded limit, uuid cursor, enumerated status, no unknown filters", () => {
    expect(ListFinancialPermissionRequestsQuery.parse({})).toEqual({ limit: 25 });
    expect(ListFinancialPermissionRequestsQuery.safeParse({ limit: "101" }).success).toBe(false);
    expect(ListFinancialPermissionRequestsQuery.safeParse({ status: "ACTIVE" }).success).toBe(false);
    expect(ListFinancialPermissionRequestsQuery.safeParse({ cursor: "x" }).success).toBe(false);
    expect(ListFinancialPermissionRequestsQuery.safeParse({ tenantId: UUID }).success).toBe(false);
    expect(ListFinancialPermissionAssignmentsQuery.parse({ status: "REVOKED", userId: UUID, permissionKey: "billing.audit.read", limit: "5" })).toEqual({
      status: "REVOKED",
      userId: UUID,
      permissionKey: "billing.audit.read",
      limit: 5,
    });
  });
});

describe("governance wiring", () => {
  it("every operation is a registered step-up purpose and requires a wildcard-excluded governance key", () => {
    for (const op of OPS) {
      expect(STEP_UP_PURPOSES.has(op)).toBe(true);
      expect(GOVERNANCE_OPERATION_PERMISSION[op]).toMatch(/^billing\.governance\./);
      expect(WILDCARD_EXCLUDED_KEYS.has(GOVERNANCE_OPERATION_PERMISSION[op])).toBe(true);
    }
  });

  it("every refusal has an HTTP status and a stable lower-case code", () => {
    for (const r of GOVERNANCE_DENIED_REASON_CODES) {
      expect(GOVERNANCE_REFUSAL_STATUS[r]).toBeGreaterThanOrEqual(400);
      expect(governanceErrorCode(r)).toMatch(/^[a-z][a-z0-9_]{2,63}$/);
    }
    expect(governanceErrorCode("REQUEST_EXPIRED")).toBe("request_expired");
    expect(GOVERNANCE_REFUSAL_STATUS.REQUEST_EXPIRED).toBe(409);
  });
});

describe("financial audit catalog — governance operations (DENIED only)", () => {
  const actor = { ctx: { userId: UUID, tenantId: UUID, tenantType: "PLATFORM" as const, membershipId: UUID, permissions: new Set<string>() }, req: { ipAddress: null, userAgent: null } };

  it("registers all five governance operations", () => {
    for (const op of OPS) expect(FINANCIAL_AUDIT_OPERATIONS.has(op)).toBe(true);
  });

  it("accepts a typed DENIED event with the operation's governance permission", () => {
    for (const op of OPS) {
      const row = buildFinancialAuditRow(
        actor,
        { operation: op, tenantId: UUID, permission: GOVERNANCE_OPERATION_PERMISSION[op], reasonCode: "STEP_UP_REQUIRED", details: { requestId: UUID } },
        FINANCIAL_AUDIT_OPERATIONS,
        "DENIED",
      );
      expect(row.decision).toBe("DENIED");
      expect(row.operation).toBe(op);
    }
  });

  it("refuses an ALLOWED financial audit event (the FinancialPermissionEvent is the allowed evidence)", () => {
    expect(() =>
      buildFinancialAuditRow(
        actor,
        { operation: "financial_permission.approve", tenantId: UUID, permission: "billing.governance.approve", reasonCode: "STEP_UP_REQUIRED" },
        FINANCIAL_AUDIT_OPERATIONS,
        "ALLOWED",
      ),
    ).toThrow(FinancialAuditError);
  });

  it("refuses unknown details keys, a foreign permission and an unapproved reason code", () => {
    const base = { operation: "financial_permission.request", tenantId: UUID, permission: "billing.governance.request", reasonCode: "PERMISSION_DENIED" };
    expect(() => buildFinancialAuditRow(actor, { ...base, details: { justification: "free text" } }, FINANCIAL_AUDIT_OPERATIONS, "DENIED")).toThrow(FinancialAuditError);
    expect(() => buildFinancialAuditRow(actor, { ...base, permission: "billing.governance.approve" }, FINANCIAL_AUDIT_OPERATIONS, "DENIED")).toThrow(FinancialAuditError);
    expect(() => buildFinancialAuditRow(actor, { ...base, reasonCode: "SOMETHING_ELSE" }, FINANCIAL_AUDIT_OPERATIONS, "DENIED")).toThrow(FinancialAuditError);
  });
});
