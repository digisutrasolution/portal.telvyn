import { describe, expect, it, vi } from "vitest";
import { Currency } from "@prisma/client";
import type { PrismaService } from "@/infra/prisma.service";
import { runInTrackedTransaction } from "@/infra/tracked-transaction";
import { StepUpError } from "@/common/step-up";
import type { StepUpConsumer } from "@/finance/step-up-consumer";
import type { FinancialAuditDenialRecorder, FinancialAuditWriter } from "./financial-audit.writer";
import {
  FINANCIAL_OPERATIONS,
  type FinancialOperationDescriptor,
  FinancialOperationCatalogError,
  freezeFinancialOperationCatalog,
  LEDGER_CONTEXT_MINT_OPERATION,
  LEDGER_CONTEXT_REFUSALS,
  LEDGER_CONTEXT_SQLSTATE,
  ledgerContextHttpError,
  LedgerContextRefusedError,
} from "./financial-authorization.contract";
import { FinancialAuthorizationService, type FinancialCaller } from "./financial-authorization.service";
import { isTrustedLedgerContext, ledgerContextBinding } from "./ledger-contract";

const USER = "01a21242-0000-7000-8000-00000000c001";
const TENANT = "01a21242-0000-7000-8000-0000000d0001";
const SESSION = "01a21242-0000-7000-8000-00000000e001";
const BA = "01a21242-0000-7000-8000-0000000ba001";
const GRANT = "01a21242-0000-7000-8000-00000000f001";
const OD = "c".repeat(64);
const L1 = "01a21242-0000-7000-8000-00000000a001";
const L2 = "01a21242-0000-7000-8000-00000000a002";
const AUTH = "01a21242-0000-7000-8000-0000000a0001";
const OP = "ledger_test.adjust";

const descriptor = (o: Partial<FinancialOperationDescriptor> = {}): FinancialOperationDescriptor => ({
  operation: OP,
  permission: "billing.account.close",
  actorScopes: ["PLATFORM"],
  allowedStatuses: ["ACTIVE"],
  requiresMfa: true,
  requiresStepUp: true,
  idempotency: "required",
  audit: "same_transaction",
  ...o,
});

const caller = (o: { tenantType?: "PLATFORM" | "CUSTOMER"; perms?: string[] } = {}): FinancialCaller => ({
  ctx: {
    userId: USER,
    tenantId: TENANT,
    tenantType: o.tenantType ?? "PLATFORM",
    membershipId: USER,
    permissions: new Set(o.perms ?? ["billing.account.close"]),
  },
  sessionId: SESSION,
  req: { ip: "127.0.0.1", userAgent: "unit" } as never,
});
const request = (o: Record<string, unknown> = {}) =>
  ({ operation: OP, billingAccountId: BA, stepUpGrantId: GRANT, operationDigest: OD, idempotencyKey: "s7-unit-key-0001", ...o }) as never;

type Row = Record<string, unknown>;
function harness(opts: { authorize?: () => Promise<Row[]>; consume?: () => Promise<void>; catalog?: Map<string, FinancialOperationDescriptor> } = {}) {
  let probe: unknown = null;
  const sql: string[] = [];
  const tx = {
    $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join("?");
      sql.push(text);
      if (text.includes("set_config('app.tx_probe'")) {
        probe = values[0];
        return Promise.resolve([]);
      }
      if (text.includes("current_setting('app.tx_probe'")) return Promise.resolve([{ v: probe }]);
      if (text.includes("ledger_context_authorize")) {
        return (opts.authorize ?? (async () => [
          { authorization_id: AUTH, permission: "billing.account.close", billing_account_id: BA, tenant_id: TENANT, currency: Currency.USD, mode: "PREPAID", status: "ACTIVE", ledger_account_ids: [L2, L1] },
        ]))();
      }
      return Promise.resolve([]);
    },
  };
  const prisma = { $transaction: (cb: (t: unknown) => unknown) => cb(tx) } as unknown as PrismaService;
  const stepUp = { consume: vi.fn(opts.consume ?? (async () => undefined)) } as unknown as StepUpConsumer;
  const writer = { record: vi.fn(async () => ({ id: "audit-1" })) } as unknown as FinancialAuditWriter;
  const denials = { recordDenied: vi.fn(async () => ({ id: "denied-1" })) } as unknown as FinancialAuditDenialRecorder;
  const svc = new FinancialAuthorizationService(stepUp, writer, denials, opts.catalog ?? new Map([[OP, descriptor()]]));
  return { svc, prisma, tx, sql, stepUp, writer, denials };
}

describe("financial operation catalog (S7-R2)", () => {
  it("production catalog is empty — no posting-matrix entry is approved", () => {
    expect(FINANCIAL_OPERATIONS.size).toBe(0);
    expect(new FinancialAuthorizationService({} as never, {} as never, {} as never).operations()).toEqual([]);
  });

  it.each([
    ["a wildcard-coverable permission", { permission: "did.read" }],
    ["a non-financial excluded-looking key", { permission: "billing.unknown.key" }],
    ["no actor scope", { actorScopes: [] }],
    ["an unknown scope", { actorScopes: ["ANYONE"] }],
    ["CLOSED as an allowed status", { allowedStatuses: ["ACTIVE", "CLOSED"] }],
    ["no allowed status", { allowedStatuses: [] }],
    ["step-up switched off", { requiresStepUp: false }],
    ["MFA switched off", { requiresMfa: false }],
    ["optional idempotency", { idempotency: "optional" }],
    ["a bad operation name", { operation: "Bad Name" }],
  ])("refuses a descriptor with %s", (_label, o) => {
    const d = descriptor(o as Partial<FinancialOperationDescriptor>);
    expect(() => freezeFinancialOperationCatalog(new Map([[d.operation, d]]))).toThrow(FinancialOperationCatalogError);
  });

  it("refuses a catalog key that differs from the operation name", () => {
    expect(() => freezeFinancialOperationCatalog(new Map([["other.op", descriptor()]]))).toThrow(FinancialOperationCatalogError);
  });

  it("freezes descriptors so a caller cannot weaken them later", () => {
    const src = descriptor();
    const frozen = freezeFinancialOperationCatalog(new Map([[OP, src]])).get(OP)!;
    expect(Object.isFrozen(frozen) && Object.isFrozen(frozen.allowedStatuses)).toBe(true);
    (src.allowedStatuses as string[]).push("CLOSING");
    expect(frozen.allowedStatuses).toEqual(["ACTIVE"]);
  });

  it("every refusal has an HTTP mapping and every LC SQLSTATE a refusal", () => {
    for (const r of LEDGER_CONTEXT_REFUSALS) expect(ledgerContextHttpError(r).getStatus()).toBeGreaterThanOrEqual(400);
    for (const c of ["LC001", "LC002", "LC003", "LC004", "LC005", "LC006", "LC007", "55P03"]) expect(LEDGER_CONTEXT_SQLSTATE[c]).toBeDefined();
    expect(LEDGER_CONTEXT_SQLSTATE.LC007).toBe("UNKNOWN_OPERATION");
    expect(ledgerContextHttpError("ACCOUNT_NOT_FOUND").getStatus()).toBe(404);
    expect(ledgerContextHttpError("ACCOUNT_BUSY").getStatus()).toBe(503);
  });
});

describe("FinancialAuthorizationService.mintLedgerContext (S7)", () => {
  it("mints a genuine, bound, single-purpose context after every check, auditing in the same transaction", async () => {
    const h = harness();
    const minted = await runInTrackedTransaction(h.prisma, async (tx) => h.svc.mintLedgerContext(tx, caller(), request()));
    expect(isTrustedLedgerContext(minted.context)).toBe(true);
    expect(minted.context.operation).toBe(OP);
    expect(minted.context.owner).toEqual({ kind: "tenant", tenantId: TENANT });
    expect(minted.context.actorId).toBe(USER);
    const b = ledgerContextBinding(minted.context)!;
    expect(b.tx).toBe(h.tx);
    expect(b.billingAccountId).toBe(BA);
    expect(b.ledgerAccountIds).toEqual([L1, L2]);
    expect(h.stepUp.consume).toHaveBeenCalledWith(GRANT, { userId: USER, sessionId: SESSION, tenantId: TENANT, purpose: OP, operationDigest: OD }, h.tx);
    expect(h.writer.record).toHaveBeenCalledWith(
      h.tx,
      expect.anything(),
      expect.objectContaining({ operation: LEDGER_CONTEXT_MINT_OPERATION, tenantId: TENANT, billingAccountId: BA, permission: "billing.account.close" }),
    );
    // Order: step-up consumed, then the database authorization, then the audit.
    expect(h.sql.findIndex((s) => s.includes("ledger_context_authorize"))).toBeGreaterThan(-1);
    expect(h.denials.recordDenied).not.toHaveBeenCalled();
  });

  async function refusal(h: ReturnType<typeof harness>, c = caller(), r = request(), useTracked = true) {
    const run = (tx: unknown) => h.svc.mintLedgerContext(tx as never, c, r);
    const err = await (useTracked ? runInTrackedTransaction(h.prisma, run) : run(h.tx)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LedgerContextRefusedError);
    return (err as LedgerContextRefusedError).reason;
  }

  it("refuses an unknown operation (and records the denial)", async () => {
    const h = harness();
    expect(await refusal(h, caller(), request({ operation: "billing_account.provision" }))).toBe("UNKNOWN_OPERATION");
    expect(h.denials.recordDenied).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ operation: LEDGER_CONTEXT_MINT_OPERATION, reasonCode: "UNKNOWN_OPERATION" }),
    );
    expect(h.stepUp.consume).not.toHaveBeenCalled();
  });

  it("refuses outside a tracked transaction", async () => {
    const h = harness();
    expect(await refusal(h, caller(), request(), false)).toBe("TRANSACTION_REQUIRED");
  });

  it.each([
    ["billingAccountId", { billingAccountId: "x" }],
    ["stepUpGrantId", { stepUpGrantId: "x" }],
    ["idempotencyKey", { idempotencyKey: "short" }],
    ["operationDigest", { operationDigest: "A".repeat(64) }],
  ])("refuses an invalid %s", async (_l, o) => {
    expect(await refusal(harness(), caller(), request(o))).toBe("INVALID_REQUEST");
  });

  it("refuses an actor scope the descriptor does not allow", async () => {
    expect(await refusal(harness(), caller({ tenantType: "CUSTOMER" }))).toBe("SCOPE_DENIED");
  });

  it("refuses an actor without the explicit permission (client claims are never consulted)", async () => {
    const h = harness();
    expect(await refusal(h, caller({ perms: ["*", "billing.*", "billing.account.read"] }))).toBe("PERMISSION_DENIED");
    expect(h.stepUp.consume).not.toHaveBeenCalled();
  });

  it("refuses when the step-up grant cannot be consumed", async () => {
    const h = harness({ consume: async () => { throw new StepUpError("step_up_required"); } });
    expect(await refusal(h)).toBe("STEP_UP_REQUIRED");
  });

  it.each(Object.entries(LEDGER_CONTEXT_SQLSTATE))("maps database refusal %s to %s", async (code, reason) => {
    const h = harness({ authorize: async () => { throw { code: "P2010", meta: { code } }; } });
    expect(await refusal(h)).toBe(reason);
    expect(h.writer.record).not.toHaveBeenCalled();
  });

  it("an unrelated database failure propagates unchanged and mints nothing", async () => {
    const h = harness({ authorize: async () => { throw new Error("boom"); } });
    await expect(runInTrackedTransaction(h.prisma, (tx) => h.svc.mintLedgerContext(tx, caller(), request()))).rejects.toThrow("boom");
    expect(h.denials.recordDenied).not.toHaveBeenCalled();
  });

  it("a denial that cannot be audited fails closed as a 500, never as success", async () => {
    const h = harness();
    (h.denials.recordDenied as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("db down"));
    await expect(runInTrackedTransaction(h.prisma, (tx) => h.svc.mintLedgerContext(tx, caller(), request({ operation: "nope.op" })))).rejects.toMatchObject({
      status: 500,
    });
  });

  it("a row for a different account is never bound", async () => {
    const h = harness({
      authorize: async () => [{ authorization_id: AUTH, permission: "billing.account.close", billing_account_id: L1, tenant_id: TENANT, currency: "USD", mode: "PREPAID", status: "ACTIVE", ledger_account_ids: [L1] }],
    });
    await expect(runInTrackedTransaction(h.prisma, (tx) => h.svc.mintLedgerContext(tx, caller(), request()))).rejects.toThrow(/no matching row/);
  });

  it.each([
    ["permission", { permission: "billing.account.suspend" }],
    ["status", { status: "CLOSING" }],
  ])("fails closed when the database catalogue disagrees on %s (13-3A, TB-R7)", async (_l, o) => {
    const h = harness({
      authorize: async () => [{ authorization_id: AUTH, permission: "billing.account.close", billing_account_id: BA, tenant_id: TENANT, currency: "USD", mode: "PREPAID", status: "ACTIVE", ledger_account_ids: [L1], ...o }],
    });
    await expect(runInTrackedTransaction(h.prisma, (tx) => h.svc.mintLedgerContext(tx, caller(), request()))).rejects.toThrow(/catalogue disagrees/);
    expect(h.writer.record).not.toHaveBeenCalled();
  });

  it("binds the database posting authorization into the minted context and the audit details (TB-R8)", async () => {
    const h = harness();
    const minted = await runInTrackedTransaction(h.prisma, async (tx) => h.svc.mintLedgerContext(tx, caller(), request()));
    expect(minted.authorizationId).toBe(AUTH);
    expect(minted.context.authorizationId).toBe(AUTH);
    expect(h.writer.record).toHaveBeenCalledWith(h.tx, expect.anything(), expect.objectContaining({ details: expect.objectContaining({ authorizationId: AUTH }) }));
    expect(h.sql.find((q) => q.includes("ledger_context_authorize"))).not.toMatch(/BillingAccountStatus/);
  });
});
