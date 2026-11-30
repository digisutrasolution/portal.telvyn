import { describe, expect, it, vi } from "vitest";
import { HttpException } from "@nestjs/common";
import type { FinancePrismaService } from "@/infra/trust-prisma.service";
import { StepUpError, type StepUpService } from "@/auth/step-up.service";
import type { AuditService } from "@/authz/audit.service";
import type { FinancialAuditDenialRecorder } from "./financial-audit.writer";
import { FinancialPermissionGovernanceService, type GovernanceCaller } from "./financial-permission-governance.service";
import { GOVERNANCE_REFUSAL_STATUS, GOVERNANCE_SQLSTATE_REFUSAL } from "./financial-permission-governance.contract";

const USER = "01a21242-0000-7000-8000-00000000c001";
const TENANT = "01a21242-0000-7000-8000-0000000d0001";
const MEMBERSHIP = "01a21242-0000-7000-8000-0000000e0001";
const SESSION = "01a21242-0000-7000-8000-00000000e001";
const GRANT = "01a21242-0000-7000-8000-00000000f001";
const SUBJECT = "01a21242-0000-7000-8000-0000000e0002";
const REQ = "01a21242-0000-7000-8000-0000000a0001";
const ASSIGN = "01a21242-0000-7000-8000-0000000b0001";
const HASH = `v1:${"a".repeat(64)}`;
const EXPIRES = new Date("2026-12-01T12:00:00.000Z");

const ALL_GOV = ["billing.governance.request", "billing.governance.approve", "billing.governance.revoke", "billing.governance.read"];

const caller = (o: { tenantType?: "PLATFORM" | "CUSTOMER"; perms?: string[] } = {}): GovernanceCaller => ({
  ctx: { userId: USER, tenantId: TENANT, tenantType: o.tenantType ?? "PLATFORM", membershipId: MEMBERSHIP, permissions: new Set(o.perms ?? ALL_GOV) },
  sessionId: SESSION,
  req: { ipAddress: "127.0.0.1", userAgent: "unit" },
  correlationId: "corr-1",
});

const createInput = {
  subjectMembershipId: SUBJECT,
  permissionKey: "billing.account.provision",
  reasonCode: "NEW_OPERATOR",
  justification: "Onboarding a new billing operator",
  idempotencyKey: "gov-unit-key-0001",
  stepUpGrantId: GRANT,
};

const pgError = (code: string) => Object.assign(new Error(`raw query failed: SECRET SQL TEXT ${code}`), { code: "P2010", meta: { code } });

type Row = Record<string, unknown>;
function harness(opts: { fn?: (sql: string) => Promise<Row[]>; consume?: () => Promise<void>; readHeld?: boolean; rows?: Row[]; denyFails?: boolean } = {}) {
  const sql: string[] = [];
  const raw: string[] = [];
  let committed = 0;
  const tx = {
    $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join("?");
      sql.push(text);
      raw.push(JSON.stringify(values));
      return (opts.fn ?? (async () => []))(text);
    },
    $executeRawUnsafe: vi.fn(async () => 0),
    financialPermissionAssignment: {
      findFirst: vi.fn(async () => (opts.readHeld === false ? null : { id: ASSIGN })),
      findMany: vi.fn(async () => opts.rows ?? []),
    },
    financialPermissionRequest: {
      findMany: vi.fn(async () => opts.rows ?? []),
      findUnique: vi.fn(async () => (opts.rows ?? [])[0] ?? null),
    },
  };
  const prisma = {
    $transaction: async (cb: (t: unknown) => unknown) => {
      const r = await cb(tx);
      committed++;
      return r;
    },
  } as unknown as FinancePrismaService;
  const stepUp = { consume: vi.fn(opts.consume ?? (async () => undefined)) } as unknown as StepUpService;
  const denials = {
    recordDenied: vi.fn(async () => {
      if (opts.denyFails) throw new Error("db down");
      return { id: "denial-1" };
    }),
  } as unknown as FinancialAuditDenialRecorder;
  const audit = { log: vi.fn(async () => undefined) } as unknown as AuditService;
  const svc = new FinancialPermissionGovernanceService(prisma, stepUp, denials, audit);
  return { svc, sql, raw, tx, stepUp, denials, audit, committed: () => committed };
}

async function refusal(p: Promise<unknown>): Promise<{ status: number; code: unknown; message: unknown }> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(HttpException);
    const h = e as HttpException;
    const body = h.getResponse() as { code?: unknown; message?: unknown };
    return { status: h.getStatus(), code: body.code, message: body.message };
  }
  throw new Error("expected a refusal");
}

describe("FinancialPermissionGovernanceService — maker (request)", () => {
  it("consumes the request step-up for this session, calls fin_gov_request_create and returns the created request", async () => {
    const h = harness({ fn: async () => [{ request_id: REQ, status: "PENDING", details_hash: HASH, expires_at: EXPIRES, replayed: false }] });
    const r = await h.svc.createRequest(caller(), createInput);
    expect(r).toEqual({ id: REQ, status: "PENDING", detailsHash: HASH, expiresAt: EXPIRES.toISOString(), replayed: false });
    expect(h.stepUp.consume).toHaveBeenCalledWith(
      GRANT,
      { userId: USER, sessionId: SESSION, tenantId: TENANT, purpose: "financial_permission.request" },
      expect.anything(),
    );
    expect(h.sql.some((s) => s.includes("billing.fin_gov_request_create("))).toBe(true);
    expect(h.raw.join()).toContain(SESSION);
    expect(h.denials.recordDenied).not.toHaveBeenCalled();
    expect(h.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "financial_permission.requested", resourceId: REQ }));
  });

  it("reports a replay", async () => {
    const h = harness({ fn: async () => [{ request_id: REQ, status: "PENDING", details_hash: HASH, expires_at: EXPIRES, replayed: true }] });
    expect((await h.svc.createRequest(caller(), createInput)).replayed).toBe(true);
    expect(h.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "financial_permission.request_replayed" }));
  });

  it("refuses a non-platform caller before any transaction and records the denial", async () => {
    const h = harness();
    const r = await refusal(h.svc.createRequest(caller({ tenantType: "CUSTOMER" }), createInput));
    expect(r).toMatchObject({ status: 403, code: "platform_required" });
    expect(h.committed()).toBe(0);
    expect(h.stepUp.consume).not.toHaveBeenCalled();
    expect(h.denials.recordDenied).toHaveBeenCalledWith(
      expect.objectContaining({ ctx: expect.objectContaining({ userId: USER }) }),
      expect.objectContaining({
        operation: "financial_permission.request",
        permission: "billing.governance.request",
        reasonCode: "PLATFORM_REQUIRED",
        details: { subjectMembershipId: SUBJECT, permissionKey: "billing.account.provision" },
        idempotencyKey: "gov-unit-key-0001",
        correlationId: "corr-1",
      }),
    );
  });

  it("refuses a caller without the governance key (e.g. a role-only grant) and records the denial", async () => {
    const h = harness();
    const r = await refusal(h.svc.createRequest(caller({ perms: ["did.read", "billing.governance.approve"] }), createInput));
    expect(r).toMatchObject({ status: 403, code: "permission_denied" });
    expect(h.stepUp.consume).not.toHaveBeenCalled();
    expect(h.denials.recordDenied).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ reasonCode: "PERMISSION_DENIED" }));
  });

  it("a failed step-up consumption is step_up_required (403) and the function is never called", async () => {
    const h = harness({
      consume: async () => {
        throw new StepUpError("step_up_required");
      },
    });
    const r = await refusal(h.svc.createRequest(caller(), createInput));
    expect(r).toMatchObject({ status: 403, code: "step_up_required" });
    expect(h.sql.some((s) => s.includes("fin_gov_"))).toBe(false);
    expect(h.denials.recordDenied).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ reasonCode: "STEP_UP_REQUIRED" }));
  });
});

describe("FinancialPermissionGovernanceService — SQLSTATE mapping", () => {
  const expected: Record<string, [number, string]> = {
    FG001: [403, "actor_ineligible"],
    FG002: [403, "permission_denied"],
    FG003: [403, "step_up_required"],
    FG005: [400, "invalid_request"],
    FG006: [409, "idempotency_conflict"],
    FG010: [422, "permission_not_grantable"],
    FG011: [422, "subject_ineligible"],
    FG012: [409, "already_assigned"],
    FG013: [409, "request_conflict"],
    FG014: [404, "not_found"],
    FG015: [409, "already_decided"],
    FG016: [409, "stale_approval"],
    FG020: [403, "separation_of_duties"],
    FG021: [403, "reciprocal_grant"],
    FG022: [409, "requester_ineligible"],
    FG023: [403, "not_requester"],
  };

  it("covers exactly the governance SQLSTATEs", () => {
    expect(Object.keys(GOVERNANCE_SQLSTATE_REFUSAL).sort()).toEqual(Object.keys(expected).sort());
  });

  for (const [sqlstate, [status, code]] of Object.entries(expected)) {
    it(`${sqlstate} -> ${status} ${code}, recorded as DENIED, no SQL text leaked`, async () => {
      const h = harness({
        fn: async () => {
          throw pgError(sqlstate);
        },
      });
      const r = await refusal(h.svc.approveRequest(caller(), REQ, { expectedDetailsHash: HASH, stepUpGrantId: GRANT }));
      expect(r).toMatchObject({ status, code });
      expect(String(r.message)).not.toContain("SECRET");
      expect(h.committed()).toBe(0);
      expect(h.denials.recordDenied).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          operation: "financial_permission.approve",
          permission: "billing.governance.approve",
          reasonCode: GOVERNANCE_SQLSTATE_REFUSAL[sqlstate],
          details: { requestId: REQ },
          idempotencyKey: null,
        }),
      );
      expect(GOVERNANCE_REFUSAL_STATUS[GOVERNANCE_SQLSTATE_REFUSAL[sqlstate]]).toBe(status);
    });
  }

  it("an unknown database error is a generic 500, not recorded as a denial, never echoing SQL", async () => {
    const h = harness({
      fn: async () => {
        throw pgError("XX000");
      },
    });
    const r = await refusal(h.svc.rejectRequest(caller(), REQ, { reasonCode: "NOT_JUSTIFIED", stepUpGrantId: GRANT }));
    expect(r.status).toBe(500);
    expect(JSON.stringify(r)).not.toContain("SECRET");
    expect(h.denials.recordDenied).not.toHaveBeenCalled();
  });

  it("contention is 503 busy and not a denial", async () => {
    const h = harness({
      fn: async () => {
        throw pgError("40P01");
      },
    });
    const r = await refusal(h.svc.cancelRequest(caller(), REQ, { stepUpGrantId: GRANT }));
    expect(r).toMatchObject({ status: 503, code: "busy" });
    expect(h.denials.recordDenied).not.toHaveBeenCalled();
  });

  it("a denial that cannot be recorded fails closed with 500", async () => {
    const h = harness({ denyFails: true });
    const r = await refusal(h.svc.createRequest(caller({ tenantType: "CUSTOMER" }), createInput));
    expect(r.status).toBe(500);
  });
});

describe("FinancialPermissionGovernanceService — checker, cancel, revoke", () => {
  it("approve returns the new assignment and uses the approve purpose", async () => {
    const h = harness({ fn: async () => [{ request_id: REQ, status: "APPROVED", assignment_id: ASSIGN }] });
    const r = await h.svc.approveRequest(caller(), REQ, { expectedDetailsHash: HASH, stepUpGrantId: GRANT });
    expect(r).toEqual({ id: REQ, status: "APPROVED", assignmentId: ASSIGN });
    expect(h.stepUp.consume).toHaveBeenCalledWith(GRANT, expect.objectContaining({ purpose: "financial_permission.approve" }), expect.anything());
    expect(h.sql.some((s) => s.includes("billing.fin_gov_request_approve("))).toBe(true);
    expect(h.raw.join()).toContain(HASH);
  });

  it("an expired request: the expiry transaction COMMITS, then 409 request_expired is returned and recorded", async () => {
    const h = harness({ fn: async () => [{ request_id: REQ, status: "EXPIRED", assignment_id: null }] });
    const r = await refusal(h.svc.approveRequest(caller(), REQ, { expectedDetailsHash: HASH, stepUpGrantId: GRANT }));
    expect(r).toMatchObject({ status: 409, code: "request_expired" });
    expect(h.committed()).toBe(1);
    expect(h.denials.recordDenied).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ reasonCode: "REQUEST_EXPIRED" }));
    expect(h.audit.log).not.toHaveBeenCalled();
  });

  it("reject and cancel use their own purposes and functions", async () => {
    const h = harness({ fn: async () => [{ request_id: REQ, status: "REJECTED" }] });
    expect(await h.svc.rejectRequest(caller(), REQ, { reasonCode: "NOT_JUSTIFIED", stepUpGrantId: GRANT })).toEqual({ id: REQ, status: "REJECTED" });
    expect(h.stepUp.consume).toHaveBeenLastCalledWith(GRANT, expect.objectContaining({ purpose: "financial_permission.reject" }), expect.anything());
    expect(h.sql.some((s) => s.includes("billing.fin_gov_request_reject("))).toBe(true);

    const c = harness({ fn: async () => [{ request_id: REQ, status: "CANCELLED" }] });
    expect(await c.svc.cancelRequest(caller(), REQ, { stepUpGrantId: GRANT })).toEqual({ id: REQ, status: "CANCELLED" });
    expect(c.stepUp.consume).toHaveBeenLastCalledWith(GRANT, expect.objectContaining({ purpose: "financial_permission.cancel" }), expect.anything());
    expect(c.sql.some((s) => s.includes("billing.fin_gov_request_cancel("))).toBe(true);
  });

  it("an expired request on cancel is also 409 request_expired", async () => {
    const h = harness({ fn: async () => [{ request_id: REQ, status: "EXPIRED" }] });
    expect(await refusal(h.svc.cancelRequest(caller(), REQ, { stepUpGrantId: GRANT }))).toMatchObject({ status: 409, code: "request_expired" });
  });

  it("revoke requires billing.governance.revoke and uses the revoke purpose", async () => {
    const denied = harness();
    expect(
      await refusal(denied.svc.revokeAssignment(caller({ perms: ["billing.governance.approve"] }), ASSIGN, { reasonCode: "EMERGENCY", stepUpGrantId: GRANT })),
    ).toMatchObject({ status: 403, code: "permission_denied" });
    expect(denied.denials.recordDenied).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ operation: "financial_permission.revoke", details: { assignmentId: ASSIGN } }),
    );

    const h = harness({ fn: async () => [{ assignment_id: ASSIGN, status: "REVOKED" }] });
    expect(await h.svc.revokeAssignment(caller(), ASSIGN, { reasonCode: "EMERGENCY", stepUpGrantId: GRANT })).toEqual({ id: ASSIGN, status: "REVOKED" });
    expect(h.stepUp.consume).toHaveBeenCalledWith(GRANT, expect.objectContaining({ purpose: "financial_permission.revoke" }), expect.anything());
    expect(h.sql.some((s) => s.includes("billing.fin_gov_assignment_revoke("))).toBe(true);
  });
});

describe("FinancialPermissionGovernanceService — reads", () => {
  const requestRow = (id: string) => ({
    id,
    status: "PENDING",
    permissionKey: "billing.account.provision",
    reasonCode: "NEW_OPERATOR",
    justification: "Onboarding a new billing operator",
    detailsHash: HASH,
    requesterUserId: USER,
    requesterTenantId: TENANT,
    requesterMembershipId: MEMBERSHIP,
    subjectMembershipId: SUBJECT,
    subjectUserId: "01a21242-0000-7000-8000-00000000c002",
    subjectTenantId: TENANT,
    expiresAt: EXPIRES,
    decidedByUserId: null,
    decisionReasonCode: null,
    decidedAt: null,
    assignmentId: null,
    createdAt: EXPIRES,
  });

  it("lists in a READ ONLY transaction after re-verifying the read assignment; keyset page", async () => {
    const ids = ["01a21242-0000-7000-8000-0000000a0003", "01a21242-0000-7000-8000-0000000a0002", "01a21242-0000-7000-8000-0000000a0001"];
    const h = harness({ rows: ids.map(requestRow) });
    const page = await h.svc.listRequests(caller(), { status: "PENDING", limit: 2 });
    expect(page.items.map((i) => i.id)).toEqual(ids.slice(0, 2));
    expect(page.nextCursor).toBe(ids[1]);
    expect(h.tx.$executeRawUnsafe).toHaveBeenCalledWith("SET TRANSACTION READ ONLY");
    expect(h.tx.financialPermissionAssignment.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { membershipId: MEMBERSHIP, permissionKey: "billing.governance.read", status: "ACTIVE" } }),
    );
    expect(h.tx.financialPermissionRequest.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { status: "PENDING" }, orderBy: { id: "desc" }, take: 3 }),
    );
    const projected = Object.keys(page.items[0]);
    expect(projected).not.toContain("idempotencyKey");
    expect(projected).not.toContain("requestStepUpGrantId");
    expect(projected).not.toContain("decisionStepUpGrantId");
  });

  it("refuses when the read assignment is no longer ACTIVE in the database", async () => {
    const h = harness({ readHeld: false });
    expect((await refusal(h.svc.listRequests(caller(), { limit: 25 }))).status).toBe(403);
    expect(h.tx.financialPermissionRequest.findMany).not.toHaveBeenCalled();
  });

  it("refuses a caller without billing.governance.read before opening a transaction", async () => {
    const h = harness();
    expect((await refusal(h.svc.listAssignments(caller({ perms: ["billing.governance.request"] }), { limit: 25 }))).status).toBe(403);
    expect(h.committed()).toBe(0);
  });

  it("get: unknown id is 404", async () => {
    const h = harness({ rows: [] });
    expect((await refusal(h.svc.getRequest(caller(), REQ))).status).toBe(404);
  });

  it("assignment list applies filters and the cursor as id < cursor", async () => {
    const h = harness({ rows: [] });
    await h.svc.listAssignments(caller(), { status: "ACTIVE", userId: USER, permissionKey: "billing.account.read", limit: 10, cursor: ASSIGN });
    expect(h.tx.financialPermissionAssignment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { status: "ACTIVE", userId: USER, permissionKey: "billing.account.read", id: { lt: ASSIGN } },
        take: 11,
      }),
    );
  });
});
