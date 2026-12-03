import { describe, expect, it, vi } from "vitest";
import { HttpException } from "@nestjs/common";
import { generateKeyPairSync } from "node:crypto";
import type { FinancePrismaService } from "@/infra/trust-prisma.service";
import { StepUpError } from "@/common/step-up";
import { OPERATION_DETAILS_SCHEMAS, operationDigest } from "@/common/operation-digest";
import { signStepUpAttestation } from "@/common/internal/step-up-attestation";
import type { FinanceConfig } from "@/config/finance-env";
import type { StepUpConsumer } from "@/finance/step-up-consumer";
import { StepUpAttestationVerifier } from "@/finance/finance-actor";
import type { FinancialAuditDenialRecorder } from "./financial-audit.writer";
import { FINANCIAL_AUDIT_OPERATIONS } from "./financial-audit.writer";
import type { GovernanceCaller } from "./financial-permission-governance.service";
import { BankReconciliationService } from "./bank-reconciliation.service";
import {
  ImportStatementDto,
  ProposeReceivingAccountDto,
  RECON_OPERATIONS,
  RECON_REFUSAL_STATUS,
  RECON_SQLSTATE_REFUSAL,
  RECON_STEP_UP_OPERATIONS,
} from "./bank-reconciliation.contract";
import { STATEMENT_HEADER } from "./bank-statement-csv";

const USER = "01a21242-0000-7000-8000-00000000c001";
const TENANT = "01a21242-0000-7000-8000-0000000d0001";
const MEMBERSHIP = "01a21242-0000-7000-8000-0000000e0001";
const SESSION = "01a21242-0000-7000-8000-00000000e001";
const GRANT = "01a21242-0000-7000-8000-00000000f001";
const RACCT = "01a21242-0000-7000-8000-0000000ba001";
const BANK = "01a21242-0000-7000-8000-0000000b0001";
const FUND = "01a21242-0000-7000-8000-0000000a0001";
const MATCH = "01a21242-0000-7000-8000-0000000c0001";
const IMPORT = "01a21242-0000-7000-8000-0000000d1001";
const HASH = `v1:${"c".repeat(64)}`;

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

const caller = (o: { tenantType?: "PLATFORM" | "CUSTOMER"; perms?: string[] } = {}): GovernanceCaller => ({
  ctx: {
    userId: USER,
    tenantId: TENANT,
    tenantType: o.tenantType ?? "PLATFORM",
    membershipId: MEMBERSHIP,
    permissions: new Set(o.perms ?? ["billing.recon.import", "billing.recon.propose", "billing.recon.approve"]),
  },
  sessionId: SESSION,
  req: { ipAddress: null, userAgent: null },
  correlationId: "corr-1",
});

const pgError = (code: string) => Object.assign(new Error(`raw query failed: SECRET SQL TEXT ${code}`), { code: "P2010", meta: { code } });

type Row = Record<string, unknown>;
function harness(fn?: (sql: string) => Promise<Row[]>, consume?: () => Promise<void>) {
  const sql: string[] = [];
  const values: unknown[][] = [];
  let committed = 0;
  let rolledBack = 0;
  const tx = {
    $queryRaw: (strings: TemplateStringsArray, ...v: unknown[]) => {
      const text = strings.join("?");
      sql.push(text);
      values.push(v);
      return (fn ?? (async () => []))(text);
    },
  };
  const prisma = {
    $transaction: async (cb: (t: unknown) => unknown) => {
      try {
        const r = await cb(tx);
        committed += 1;
        return r;
      } catch (e) {
        rolledBack += 1;
        throw e;
      }
    },
  } as unknown as FinancePrismaService;
  const stepUp = { consume: vi.fn(consume ?? (async () => undefined)) } as unknown as StepUpConsumer;
  const denials = { recordDenied: vi.fn(async () => ({ id: "denial-1" })) } as unknown as FinancialAuditDenialRecorder;
  return {
    svc: new BankReconciliationService(prisma, stepUp, verifier, denials),
    sql,
    values,
    stepUp,
    denials,
    counts: () => ({ committed, rolledBack }),
  };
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

const matchDetails = { bankTransactionId: BANK, fundingRequestId: FUND, reasonCode: "EXACT_MATCH" as const };
const proposeMatchInput = () => ({ ...matchDetails, stepUpGrantId: GRANT, stepUpAttestation: attest("bank_recon.match.propose", matchDetails) });
const decideDetails = { matchId: MATCH, decision: "CONFIRM" as const, reasonCode: "BANK_RECEIPT_VERIFIED", expectedDetailsHash: HASH };
const decideMatchInput = () => ({
  decision: decideDetails.decision,
  reasonCode: decideDetails.reasonCode,
  expectedDetailsHash: HASH,
  stepUpGrantId: GRANT,
  stepUpAttestation: attest("bank_recon.match.decide", decideDetails),
});

const csv = (...rows: string[]) =>
  Buffer.from(`${[STATEMENT_HEADER.join(","), ...rows].join("\n")}\n`, "utf8").toString("base64");
const ROW = "BTX-1,GB33BUKB20201555555555,FT26335ABC123,2026-12-01,2026-12-01,USD,CREDIT,2500.00,Synthetic receipt";
const importRow = {
  import_id: IMPORT,
  row_count: 1,
  new_count: 1,
  duplicate_count: 0,
  conflict_count: 0,
  debit_count: 0,
  exception_count: 0,
  coverage_from: new Date("2026-12-01T00:00:00Z"),
  coverage_to: new Date("2026-12-01T00:00:00Z"),
};

describe("digest registry and audit catalog parity (ADR-0028 R10 / R11)", () => {
  it("every step-up operation has a strict details schema; import and exception-open have none", () => {
    for (const op of RECON_STEP_UP_OPERATIONS) expect(OPERATION_DETAILS_SCHEMAS).toHaveProperty([op]);
    expect(OPERATION_DETAILS_SCHEMAS).not.toHaveProperty(["bank_recon.import"]);
    expect(OPERATION_DETAILS_SCHEMAS).not.toHaveProperty(["bank_recon.exception.open"]);
  });
  it("every operation is catalogued for DENIED rows only (no ALLOWED reason code for the TypeScript writer)", () => {
    for (const op of RECON_OPERATIONS) {
      const spec = FINANCIAL_AUDIT_OPERATIONS.get(op);
      expect(spec).toBeDefined();
      expect(spec?.allowed.reasonCodes).toEqual([]);
    }
  });
  it("every SQLSTATE maps to a refusal with an HTTP status", () => {
    for (const reason of Object.values(RECON_SQLSTATE_REFUSAL)) expect(RECON_REFUSAL_STATUS[reason]).toBeGreaterThanOrEqual(403);
    expect(Object.keys(RECON_SQLSTATE_REFUSAL)).toEqual(expect.arrayContaining(["RC045", "RC046", "RC047"]));
  });
  it("the account identifier digest uses the normalized identifier (spaces / hyphens removed, upper case)", () => {
    const a = operationDigest("bank_recon.account.propose", { currency: "USD", label: "Ops", accountIdentifier: "gb33 bukb-2020", valueDateWindowDays: "3" });
    const b = operationDigest("bank_recon.account.propose", { currency: "USD", label: "Ops", accountIdentifier: "GB33BUKB2020", valueDateWindowDays: "3" });
    expect(a).toBe(b);
    expect(ProposeReceivingAccountDto.safeParse({ currency: "USD", label: "=cmd", accountIdentifier: "GB33BUKB2020", valueDateWindowDays: 3, stepUpGrantId: GRANT, stepUpAttestation: "a.b.c-xxxxxxxxxxxxxxx" }).success).toBe(false);
  });
});

describe("BankReconciliationService — maker / checker", () => {
  it("proposes a match: consumes the step-up bound to the recomputed digest, calls bank_recon_match_propose", async () => {
    const h = harness(async () => [{ match_id: MATCH, status: "PROPOSED", candidate_class: "EXACT", requires_review: false, details_hash: HASH }]);
    const r = await h.svc.proposeMatch(caller(), proposeMatchInput());
    expect(r.result).toEqual({ id: MATCH, status: "PROPOSED", candidateClass: "EXACT", requiresReview: false, detailsHash: HASH });
    expect(h.stepUp.consume).toHaveBeenCalledWith(
      GRANT,
      { userId: USER, sessionId: SESSION, tenantId: TENANT, purpose: "bank_recon.match.propose", operationDigest: operationDigest("bank_recon.match.propose", matchDetails) },
      expect.anything(),
    );
    expect(h.sql[0]).toContain("billing.bank_recon_match_propose(");
    expect(h.values[0]).toEqual([USER, TENANT, SESSION, GRANT, BANK, FUND, "EXACT_MATCH"]);
    expect(h.denials.recordDenied).not.toHaveBeenCalled();
  });
  it("confirms a match and returns the funding's EXISTING ledger transaction (no posting call)", async () => {
    const h = harness(async () => [{ match_id: MATCH, status: "CONFIRMED", ledger_transaction_id: "lt-1", decided_at: new Date("2026-12-03T00:00:00Z") }]);
    const r = await h.svc.decideMatch(caller(), MATCH, decideMatchInput());
    expect(r.result).toMatchObject({ id: MATCH, status: "CONFIRMED", ledgerTransactionId: "lt-1" });
    expect(h.sql).toHaveLength(1);
    expect(h.sql[0]).toContain("billing.bank_recon_match_decide(");
    expect(h.sql.join(" ")).not.toMatch(/ledger_post|LedgerTransaction/);
  });
  it("refuses a step-up attestation bound to other details (stale reviewed hash) before any database call", async () => {
    const h = harness();
    const input = { ...decideMatchInput(), expectedDetailsHash: `v1:${"d".repeat(64)}` };
    const r = await refusal(h.svc.decideMatch(caller(), MATCH, input));
    expect(r).toMatchObject({ status: 403, code: "step_up_required" });
    expect(h.sql).toHaveLength(0);
    expect(h.denials.recordDenied).toHaveBeenCalledOnce();
  });
  it("refuses a non-platform tenant and a missing key, recording DENIED with actorVerified=false", async () => {
    let h = harness();
    expect(await refusal(h.svc.proposeMatch(caller({ tenantType: "CUSTOMER" }), proposeMatchInput()))).toMatchObject({ status: 403, code: "platform_required" });
    expect(h.denials.recordDenied).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ operation: "bank_recon.match.propose", reasonCode: "PLATFORM_REQUIRED", details: expect.objectContaining({ actorVerified: false }) }),
    );
    h = harness();
    expect(await refusal(h.svc.decideMatch(caller({ perms: ["billing.recon.propose"] }), MATCH, decideMatchInput()))).toMatchObject({
      status: 403,
      code: "permission_denied",
    });
  });
  it.each(Object.entries(RECON_SQLSTATE_REFUSAL))("maps SQLSTATE %s to %s without leaking SQL text", async (code, reason) => {
    const h = harness(async () => {
      throw pgError(code);
    });
    const r = await refusal(h.svc.proposeMatch(caller(), proposeMatchInput()));
    expect(r.code).toBe(reason.toLowerCase());
    expect(r.status).toBe(RECON_REFUSAL_STATUS[reason]);
    expect(String(r.message)).not.toMatch(/SECRET|SQL/);
    expect(h.denials.recordDenied).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ reasonCode: reason }));
  });
  it("lock contention is 503 busy (not a refusal, not audited as DENIED)", async () => {
    const h = harness(async () => {
      throw pgError("55P03");
    });
    const r = await refusal(h.svc.proposeMatch(caller(), proposeMatchInput()));
    expect(r).toMatchObject({ status: 503, code: "busy" });
    expect(h.denials.recordDenied).not.toHaveBeenCalled();
  });
  it("a step-up consumption failure is STEP_UP_REQUIRED", async () => {
    const h = harness(undefined, async () => {
      throw new StepUpError("step_up_required");
    });
    expect(await refusal(h.svc.proposeMatch(caller(), proposeMatchInput()))).toMatchObject({ status: 403, code: "step_up_required" });
  });
});

describe("BankReconciliationService — statement import (no step-up)", () => {
  const input = (rows: string[] = [ROW]) => ImportStatementDto.parse({ receivingAccountId: RACCT, fileName: "statement-dec.csv", contentBase64: csv(...rows) });

  it("imports: hashes the exact bytes, passes typed rows to bank_recon_import, commits, no step-up", async () => {
    const h = harness(async () => [importRow]);
    const r = await h.svc.importStatement(caller(), input(), false);
    expect(r.result).toMatchObject({ importId: IMPORT, preview: false, rowCount: 1, newCount: 1, coverageFrom: "2026-12-01" });
    expect(r.result.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(h.stepUp.consume).not.toHaveBeenCalled();
    expect(h.sql[0]).toContain("billing.bank_recon_import(");
    const rows = JSON.parse(h.values[0][5] as string);
    expect(rows[0]).toMatchObject({ accountIdentifier: "GB33BUKB20201555555555", amountMicros: "2500000000", direction: "CREDIT" });
    expect(h.counts()).toEqual({ committed: 1, rolledBack: 0 });
  });
  it("preview: the same call, rolled back; no import id is returned", async () => {
    const h = harness(async () => [importRow]);
    const r = await h.svc.importStatement(caller(), input(), true);
    expect(r.result).toMatchObject({ importId: null, preview: true, newCount: 1 });
    expect(h.counts()).toEqual({ committed: 0, rolledBack: 1 });
    expect(r.telemetry.action).toBe("bank_recon.import_previewed");
  });
  it("an invalid file is refused before the database with the line and column, and audited as DENIED", async () => {
    const h = harness();
    const r = await refusal(h.svc.importStatement(caller(), input([ROW.replace("2500.00", "=1+1")]), false));
    expect(r).toMatchObject({ status: 422, code: "invalid_file" });
    expect(String(r.message)).toMatch(/line 2 \(amount\)/);
    expect(h.sql).toHaveLength(0);
    expect(h.denials.recordDenied).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ operation: "bank_recon.import", reasonCode: "INVALID_FILE", details: expect.objectContaining({ rowNumber: 2 }) }),
    );
  });
  it("non-canonical base64 is refused", async () => {
    const h = harness();
    const r = await refusal(h.svc.importStatement(caller(), { receivingAccountId: RACCT, fileName: "s.csv", contentBase64: `${csv(ROW).slice(0, -2)}A=` }, false));
    expect(r).toMatchObject({ status: 422, code: "invalid_file" });
  });
  it("a file already imported (RC031) is 409", async () => {
    const h = harness(async () => {
      throw pgError("RC031");
    });
    expect(await refusal(h.svc.importStatement(caller(), input(), false))).toMatchObject({ status: 409, code: "file_already_imported" });
  });
  it("requires billing.recon.import", async () => {
    const h = harness();
    expect(await refusal(h.svc.importStatement(caller({ perms: ["billing.recon.propose"] }), input(), false))).toMatchObject({
      status: 403,
      code: "permission_denied",
    });
  });
});
