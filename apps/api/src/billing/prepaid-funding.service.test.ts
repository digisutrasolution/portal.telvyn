import { describe, expect, it, vi } from "vitest";
import { HttpException } from "@nestjs/common";
import { generateKeyPairSync } from "node:crypto";
import type { FinancePrismaService } from "@/infra/trust-prisma.service";
import { StepUpError } from "@/common/step-up";
import { operationDigest } from "@/common/operation-digest";
import { signStepUpAttestation } from "@/common/internal/step-up-attestation";
import type { FinanceConfig } from "@/config/finance-env";
import type { StepUpConsumer } from "@/finance/step-up-consumer";
import { StepUpAttestationVerifier } from "@/finance/finance-actor";
import type { FinancialAuditDenialRecorder } from "./financial-audit.writer";
import type { GovernanceCaller } from "./financial-permission-governance.service";
import { PrepaidFundingService } from "./prepaid-funding.service";
import { FUNDING_REFUSAL_STATUS, FUNDING_SQLSTATE_REFUSAL, CreateFundingRequestDto } from "./prepaid-funding.contract";

const USER = "01a21242-0000-7000-8000-00000000c001";
const TENANT = "01a21242-0000-7000-8000-0000000d0001";
const MEMBERSHIP = "01a21242-0000-7000-8000-0000000e0001";
const SESSION = "01a21242-0000-7000-8000-00000000e001";
const GRANT = "01a21242-0000-7000-8000-00000000f001";
const ACCOUNT = "01a21242-0000-7000-8000-0000000ba001";
const REQ = "01a21242-0000-7000-8000-0000000a0001";
const LEDGER_TX = "01a21242-0000-7000-8000-0000000c7001";
const HASH = `v1:${"b".repeat(64)}`;
const EXPIRES = new Date("2026-12-02T12:00:00.000Z");

const ATTESTATION = generateKeyPairSync("ed25519");
const KID = "unit-attestation";
const verifier = new StepUpAttestationVerifier({ attestationPublicKeys: new Map([[KID, ATTESTATION.publicKey]]) } as unknown as FinanceConfig);

function attest(purpose: string, details: Record<string, unknown>, grantId = GRANT): string {
  const now = Math.floor(Date.now() / 1000);
  return signStepUpAttestation(
    { sub: USER, sid: SESSION, tid: TENANT, pur: purpose, od: operationDigest(purpose, details), gid: grantId, iat: now, exp: now + 300 },
    ATTESTATION.privateKey,
    KID,
  );
}

const requestDetails = {
  billingAccountId: ACCOUNT,
  currency: "USD" as const,
  amountMinor: "250000",
  bankReference: "FT26335ABC123",
  valueDate: "2026-12-01",
  idempotencyKey: "fund-unit-key-0001",
};
const createInput = () =>
  CreateFundingRequestDto.parse({ ...requestDetails, stepUpGrantId: GRANT, stepUpAttestation: attest("prepaid.funding.request", requestDetails) });
const approveInput = () => ({
  expectedDetailsHash: HASH,
  stepUpGrantId: GRANT,
  stepUpAttestation: attest("prepaid.funding.approve", { requestId: REQ, expectedDetailsHash: HASH }),
});

const caller = (o: { tenantType?: "PLATFORM" | "CUSTOMER"; perms?: string[] } = {}): GovernanceCaller => ({
  ctx: {
    userId: USER,
    tenantId: TENANT,
    tenantType: o.tenantType ?? "PLATFORM",
    membershipId: MEMBERSHIP,
    permissions: new Set(o.perms ?? ["billing.funding.manual"]),
  },
  sessionId: SESSION,
  req: { ipAddress: null, userAgent: null },
  correlationId: "corr-1",
});

const pgError = (code: string) => Object.assign(new Error(`raw query failed: SECRET SQL TEXT ${code}`), { code: "P2010", meta: { code } });

type Row = Record<string, unknown>;
function harness(opts: { fn?: (sql: string) => Promise<Row[]>; consume?: () => Promise<void>; readHeld?: boolean; rows?: Row[] } = {}) {
  const sql: string[] = [];
  const values: unknown[][] = [];
  const tx = {
    $queryRaw: (strings: TemplateStringsArray, ...v: unknown[]) => {
      const text = strings.join("?");
      sql.push(text);
      values.push(v);
      return (opts.fn ?? (async () => []))(text);
    },
    $executeRawUnsafe: vi.fn(async () => 0),
    financialPermissionAssignment: { findFirst: vi.fn(async () => (opts.readHeld === false ? null : { id: "a" })) },
    prepaidFundingRequest: {
      findMany: vi.fn(async () => opts.rows ?? []),
      findUnique: vi.fn(async () => (opts.rows ?? [])[0] ?? null),
    },
  };
  const prisma = { $transaction: async (cb: (t: unknown) => unknown) => cb(tx) } as unknown as FinancePrismaService;
  const stepUp = { consume: vi.fn(opts.consume ?? (async () => undefined)) } as unknown as StepUpConsumer;
  const denials = { recordDenied: vi.fn(async () => ({ id: "denial-1" })) } as unknown as FinancialAuditDenialRecorder;
  return { svc: new PrepaidFundingService(prisma, stepUp, verifier, denials), sql, values, tx, stepUp, denials };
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

describe("PrepaidFundingService — maker (request)", () => {
  it("consumes the request step-up bound to the recomputed digest and calls prepaid_funding_request_create", async () => {
    const h = harness({ fn: async () => [{ request_id: REQ, status: "PENDING", details_hash: HASH, expires_at: EXPIRES, replayed: false }] });
    const r = await h.svc.createRequest(caller(), createInput());
    expect(r.result).toEqual({ id: REQ, status: "PENDING", detailsHash: HASH, expiresAt: EXPIRES.toISOString(), replayed: false });
    expect(h.stepUp.consume).toHaveBeenCalledWith(
      GRANT,
      {
        userId: USER,
        sessionId: SESSION,
        tenantId: TENANT,
        purpose: "prepaid.funding.request",
        operationDigest: operationDigest("prepaid.funding.request", requestDetails),
      },
      expect.anything(),
    );
    expect(h.sql[0]).toContain("billing.prepaid_funding_request_create(");
    expect(h.values[0]).toEqual([USER, TENANT, SESSION, GRANT, ACCOUNT, "USD", "250000", "FT26335ABC123", "2026-12-01", "fund-unit-key-0001"]);
    expect(r.telemetry.action).toBe("prepaid_funding.requested");
    expect(h.denials.recordDenied).not.toHaveBeenCalled();
  });

  it("normalizes the bank reference before the digest (lower-case input → the same digest as upper-case)", () => {
    const parsed = CreateFundingRequestDto.parse({ ...createInput(), bankReference: "  ft26335abc123 " });
    expect(parsed.bankReference).toBe("FT26335ABC123");
  });

  it("refuses a non-platform tenant (403 platform_required) and records the DENIED attempt as unverified", async () => {
    const h = harness();
    const r = await refusal(h.svc.createRequest(caller({ tenantType: "CUSTOMER" }), createInput()));
    expect(r).toMatchObject({ status: 403, code: "platform_required" });
    expect(h.stepUp.consume).not.toHaveBeenCalled();
    expect(h.denials.recordDenied).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        operation: "prepaid.funding.request",
        permission: "billing.funding.manual",
        reasonCode: "PLATFORM_REQUIRED",
        details: { billingAccountId: ACCOUNT, currency: "USD", actorVerified: false },
      }),
    );
  });

  it("refuses without billing.funding.manual (403 permission_denied)", async () => {
    const h = harness();
    expect(await refusal(h.svc.createRequest(caller({ perms: ["billing.governance.request"] }), createInput()))).toMatchObject({
      status: 403,
      code: "permission_denied",
    });
  });

  it("refuses an attestation for different details (403 step_up_required) — a TOTP for X never executes Y", async () => {
    const h = harness();
    const input = { ...createInput(), amountMinor: "999999" };
    expect(await refusal(h.svc.createRequest(caller(), input))).toMatchObject({ status: 403, code: "step_up_required" });
    expect(h.stepUp.consume).not.toHaveBeenCalled();
  });

  it("maps a refused grant consumption to 403 step_up_required", async () => {
    const h = harness({
      consume: async () => {
        throw new StepUpError("step_up_required");
      },
    });
    expect(await refusal(h.svc.createRequest(caller(), createInput()))).toMatchObject({ status: 403, code: "step_up_required" });
  });

  it.each(Object.entries(FUNDING_SQLSTATE_REFUSAL))("maps SQLSTATE %s to its refusal without echoing database text", async (code, reason) => {
    const h = harness({ fn: async () => Promise.reject(pgError(code)) });
    const r = await refusal(h.svc.createRequest(caller(), createInput()));
    expect(r.status).toBe(FUNDING_REFUSAL_STATUS[reason]);
    expect(r.code).toBe(reason.toLowerCase());
    expect(String(r.message)).not.toContain("SECRET");
    expect(h.denials.recordDenied).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ reasonCode: reason }));
  });

  it.each(["55P03", "40001", "40P01"])("maps contention %s to 503 busy (not a refusal, no DENIED event)", async (code) => {
    const h = harness({ fn: async () => Promise.reject(pgError(code)) });
    const r = await refusal(h.svc.createRequest(caller(), createInput()));
    expect(r).toMatchObject({ status: 503, code: "busy" });
    expect(h.denials.recordDenied).not.toHaveBeenCalled();
  });

  it("an unknown database failure is a generic 500 without database text", async () => {
    const h = harness({ fn: async () => Promise.reject(pgError("XX000")) });
    const r = await refusal(h.svc.createRequest(caller(), createInput()));
    expect(r.status).toBe(500);
    expect(String(r.message)).not.toContain("SECRET");
  });
});

describe("PrepaidFundingService — checker", () => {
  it("approve returns the ONE ledger transaction the definer posted", async () => {
    const h = harness({ fn: async () => [{ request_id: REQ, status: "APPROVED", ledger_transaction_id: LEDGER_TX, decided_at: EXPIRES }] });
    const r = await h.svc.approveRequest(caller(), REQ, approveInput());
    expect(r.result).toEqual({ id: REQ, status: "APPROVED", decidedAt: EXPIRES.toISOString(), ledgerTransactionId: LEDGER_TX });
    expect(h.sql[0]).toContain("billing.prepaid_funding_request_approve(");
    expect(h.values[0]).toEqual([USER, TENANT, SESSION, GRANT, REQ, HASH]);
  });

  it("an expired request is 409 request_expired (the function committed the expiry)", async () => {
    const h = harness({ fn: async () => [{ request_id: REQ, status: "EXPIRED", ledger_transaction_id: null, decided_at: EXPIRES }] });
    expect(await refusal(h.svc.approveRequest(caller(), REQ, approveInput()))).toMatchObject({ status: 409, code: "request_expired" });
    expect(h.denials.recordDenied).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ reasonCode: "REQUEST_EXPIRED" }));
  });

  it("self-approval refused by the database maps to 403 separation_of_duties", async () => {
    const h = harness({ fn: async () => Promise.reject(pgError("FN020")) });
    expect(await refusal(h.svc.approveRequest(caller(), REQ, approveInput()))).toMatchObject({ status: 403, code: "separation_of_duties" });
  });

  it("an approval attestation for another request is refused before any database work", async () => {
    const h = harness();
    const other = "01a21242-0000-7000-8000-0000000a0002";
    expect(await refusal(h.svc.approveRequest(caller(), other, approveInput()))).toMatchObject({ status: 403, code: "step_up_required" });
    expect(h.sql).toHaveLength(0);
  });

  it("reject and cancel call their definers with the bound arguments", async () => {
    const rej = harness({ fn: async () => [{ request_id: REQ, status: "REJECTED", decided_at: EXPIRES }] });
    await rej.svc.rejectRequest(caller(), REQ, {
      reasonCode: "NO_FUNDS_RECEIVED",
      stepUpGrantId: GRANT,
      stepUpAttestation: attest("prepaid.funding.reject", { requestId: REQ, reasonCode: "NO_FUNDS_RECEIVED" }),
    });
    expect(rej.values[0]).toEqual([USER, TENANT, SESSION, GRANT, REQ, "NO_FUNDS_RECEIVED"]);
    const can = harness({ fn: async () => [{ request_id: REQ, status: "CANCELLED", decided_at: EXPIRES }] });
    await can.svc.cancelRequest(caller(), REQ, { stepUpGrantId: GRANT, stepUpAttestation: attest("prepaid.funding.cancel", { requestId: REQ }) });
    expect(can.values[0]).toEqual([USER, TENANT, SESSION, GRANT, REQ]);
  });
});

describe("PrepaidFundingService — reads", () => {
  const row = {
    id: REQ,
    status: "PENDING",
    tenantId: TENANT,
    billingAccountId: ACCOUNT,
    currency: "USD",
    amountMinor: 250000n,
    bankReference: "FT26335ABC123",
    valueDate: new Date("2026-12-01T00:00:00Z"),
    detailsHash: HASH,
    requesterUserId: USER,
    expiresAt: EXPIRES,
    decidedByUserId: null,
    decisionReasonCode: null,
    decidedAt: null,
    ledgerTransactionId: null,
    createdAt: EXPIRES,
  };

  it("projects money as a decimal string and the value date as YYYY-MM-DD, in a READ ONLY transaction", async () => {
    const h = harness({ rows: [row] });
    const r = await h.svc.getRequest(caller(), REQ);
    expect(r.result).toMatchObject({ amountMinor: "250000", valueDate: "2026-12-01", status: "PENDING" });
    expect(h.tx.$executeRawUnsafe).toHaveBeenCalledWith("SET TRANSACTION READ ONLY");
    expect(Object.keys(r.result ?? {})).not.toContain("idempotencyKey");
    expect(Object.keys(r.result ?? {})).not.toContain("requestStepUpGrantId");
  });

  it("re-checks the ACTIVE funding assignment inside the read transaction", async () => {
    const h = harness({ readHeld: false, rows: [row] });
    await expect(h.svc.listRequests(caller(), { limit: 25 })).rejects.toMatchObject({ status: 403 });
  });

  it("refuses a non-platform caller before any read", async () => {
    const h = harness({ rows: [row] });
    await expect(h.svc.listRequests(caller({ tenantType: "CUSTOMER" }), { limit: 25 })).rejects.toMatchObject({ status: 403 });
    expect(h.tx.prepaidFundingRequest.findMany).not.toHaveBeenCalled();
  });
});
