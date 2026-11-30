import { describe, it, expect } from "vitest";
import { Currency } from "@prisma/client";
import type { PrismaService } from "@/infra/prisma.service";
import { microsFromBigInt } from "./money";
import { LedgerError } from "./ledger-errors";
import { type LedgerPostInput, createTrustedLedgerContext, ledgerContextBinding } from "./ledger-contract";
import { runInTrackedTransaction } from "@/infra/tracked-transaction";
import { LedgerPostingService } from "./ledger-posting.service";

/** 13-3A: a syntactically valid posting-authorization id (unit tests never reach the database). */
const TEST_AUTHORIZATION_ID = "01930000-0000-7000-8000-00000000a001";

const A1 = "01a21242-0000-7000-8000-00000000a001";
const A2 = "01a21242-0000-7000-8000-00000000a002";
const TENANT = "01a21242-0000-7000-8000-0000000d0001";
const ACTOR = "01a21242-0000-7000-8000-00000000c001";
const TXID = "01a21242-0000-7000-8000-0000000000ff";

type RawCall = { sql: string; values: unknown[] };

/** Fake interactive tx recording $queryRaw calls; `onPost` controls the ledger_post call. */
function fakeTx(onPost: (payload: unknown) => Promise<Array<{ id: string }>>) {
  const calls: RawCall[] = [];
  const $queryRaw = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join("?");
    calls.push({ sql, values });
    if (sql.includes("ledger_post")) return onPost(JSON.parse(values[0] as string));
    return Promise.resolve([]); // set_config
  };
  return { tx: { $queryRaw } as never, calls };
}

function serviceWith(onPost: (payload: unknown) => Promise<Array<{ id: string }>>) {
  const { tx, calls } = fakeTx(onPost);
  const prisma = { $transaction: (cb: (t: unknown) => unknown) => cb(tx) } as unknown as PrismaService;
  return { svc: new LedgerPostingService(prisma), calls };
}

function input(overrides: Partial<LedgerPostInput> = {}): LedgerPostInput {
  return {
    currency: Currency.USD,
    effectiveAt: new Date("2026-11-25T00:00:00Z"),
    idempotencyKey: "k-1",
    legs: [
      { accountId: A1, amountMicros: microsFromBigInt(1_250_000n) },
      { accountId: A2, amountMicros: microsFromBigInt(-1_250_000n) },
    ],
    ...overrides,
  };
}
const gucValue = (calls: RawCall[], name: string) => calls.find((c) => c.sql.includes(name))?.values[0];

describe("LedgerPostingService — authorization boundary", () => {
  it("rejects a non-trusted (forged/plain) context before any DB call", async () => {
    const { svc, calls } = serviceWith(async () => [{ id: TXID }]);
    const forged = { owner: { kind: "platform" }, actorId: null, operation: "fund" } as never;
    await expect(svc.post(forged, input())).rejects.toMatchObject({ kind: "MISSING_AUTHORIZATION_CONTEXT" });
    expect(calls.length).toBe(0);
  });
});

describe("LedgerPostingService — trusted context establishes GUCs (not the caller)", () => {
  it("platform context → is_platform=on, empty tenant + actor; payload ownerTenantId null", async () => {
    let seen: Record<string, unknown> = {};
    const { svc, calls } = serviceWith(async (p) => { seen = p as Record<string, unknown>; return [{ id: TXID }]; });
    const ctx = createTrustedLedgerContext({ authorizationId: TEST_AUTHORIZATION_ID, owner: { kind: "platform" }, actorId: null, operation: "fund" });
    const r = await svc.post(ctx, input());
    expect(r).toEqual({ transactionId: TXID, committed: true });
    expect(gucValue(calls, "app.tenant_id")).toBe("");
    expect(gucValue(calls, "app.is_platform")).toBe("on");
    expect(gucValue(calls, "app.actor_id")).toBe("");
    expect(seen.ownerTenantId).toBeNull();
    expect(seen.legs).toEqual([
      { accountId: A1, amountMicros: "1250000" }, // exact integer-micros strings
      { accountId: A2, amountMicros: "-1250000" },
    ]);
  });

  it("tenant context → tenant_id + actor set, is_platform=off; payload owner/actor from context", async () => {
    let seen: Record<string, unknown> = {};
    const { svc, calls } = serviceWith(async (p) => { seen = p as Record<string, unknown>; return [{ id: TXID }]; });
    const ctx = createTrustedLedgerContext({ authorizationId: TEST_AUTHORIZATION_ID, owner: { kind: "tenant", tenantId: TENANT }, actorId: ACTOR, operation: "adjust" });
    await svc.post(ctx, input());
    expect(gucValue(calls, "app.tenant_id")).toBe(TENANT);
    expect(gucValue(calls, "app.is_platform")).toBe("off");
    expect(gucValue(calls, "app.actor_id")).toBe(ACTOR);
    expect(seen.ownerTenantId).toBe(TENANT);
    expect(seen.actorId).toBe(ACTOR);
    expect(seen.operation).toBe("adjust");
  });

  it("all three GUCs are always set explicitly (no inherited context)", async () => {
    const { svc, calls } = serviceWith(async () => [{ id: TXID }]);
    await svc.post(createTrustedLedgerContext({ authorizationId: TEST_AUTHORIZATION_ID, owner: { kind: "platform" }, actorId: null, operation: "fund" }), input());
    expect(calls.filter((c) => c.sql.includes("set_config")).length).toBe(3);
  });
});

describe("LedgerPostingService — SQLSTATE → typed error mapping", () => {
  const cases: Array<[string, string]> = [
    ["LG002", "INVALID_LEDGER_STRUCTURE"],
    ["LG003", "CURRENCY_MISMATCH"],
    ["LG004", "OWNERSHIP_MISMATCH"],
    ["LG020", "IDEMPOTENCY_CONFLICT"],
    ["LG030", "MISSING_AUTHORIZATION_CONTEXT"],
    ["LG032", "INVALID_MONEY_INPUT"],
    ["LG040", "MISSING_AUTHORIZATION_CONTEXT"], // 13-3A: no same-transaction posting authorization
    ["LG041", "DEFERRED_INVARIANT"], // 13-3A: no ALLOWED audit evidence at commit
    ["42501", "DATABASE_PRIVILEGE"],
    ["40001", "CONCURRENCY"],
  ];
  for (const [sqlstate, kind] of cases) {
    it(`maps ${sqlstate} → ${kind} and does not return a transaction id`, async () => {
      const { svc } = serviceWith(async () => { throw { code: "P2010", meta: { code: sqlstate, message: `x ${sqlstate}` } }; });
      const ctx = createTrustedLedgerContext({ authorizationId: TEST_AUTHORIZATION_ID, owner: { kind: "platform" }, actorId: null, operation: "fund" });
      // A context is single-use (S7): one attempt, both assertions on its error.
      const err = await svc.post(ctx, input()).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(LedgerError);
      expect(err).toMatchObject({ kind });
    });
  }
  it("maps an unknown error to UNKNOWN without leaking it", async () => {
    const { svc } = serviceWith(async () => { throw new Error("connection reset: host=secret pw=secret"); });
    const ctx = createTrustedLedgerContext({ authorizationId: TEST_AUTHORIZATION_ID, owner: { kind: "platform" }, actorId: null, operation: "fund" });
    await expect(svc.post(ctx, input())).rejects.toMatchObject({ kind: "UNKNOWN", message: "unexpected ledger failure" });
  });

  // F03-D: a COMMIT-time deferred-trigger failure surfaces as an Unknown error
  // WITHOUT meta.code (classified by message text). This verifies the application
  // rejection contract (B); the actual PostgreSQL deferred-constraint failures (A)
  // are exercised by the 43 DB-level ledger tests (LG005 / unbalanced at COMMIT).
  it("maps a deferred COMMIT-time trigger message to DEFERRED_INVARIANT (no meta.code)", async () => {
    const { svc } = serviceWith(async () => {
      throw { message: "Error querying the database: ERROR: idempotency key 01.. committed without a result transaction" };
    });
    const ctx = createTrustedLedgerContext({ authorizationId: TEST_AUTHORIZATION_ID, owner: { kind: "platform" }, actorId: null, operation: "fund" });
    await expect(svc.post(ctx, input())).rejects.toMatchObject({ kind: "DEFERRED_INVARIANT" });
  });
});

describe("LedgerPostingService — single-use and bound contexts (S7, ADR-0022 BA-09)", () => {
  const BA = "01a21242-0000-7000-8000-0000000ba001";
  const A3 = "01a21242-0000-7000-8000-00000000a003";

  function trackedHarness() {
    const { tx, calls } = fakeTx(async () => [{ id: TXID }]);
    const prisma = { $transaction: (cb: (t: unknown) => unknown) => cb(tx) } as unknown as PrismaService;
    return { svc: new LedgerPostingService(prisma), prisma, tx, calls };
  }
  const bound = (tx: object, ids: string[] = [A1, A2], currency: Currency = Currency.USD) =>
    createTrustedLedgerContext({ authorizationId: TEST_AUTHORIZATION_ID, 
      owner: { kind: "tenant", tenantId: TENANT },
      actorId: ACTOR,
      operation: "test.op",
      binding: { tx, billingAccountId: BA, currency, ledgerAccountIds: ids },
    });

  it("a context posts once; the second use is refused before any database call", async () => {
    const { svc, calls } = serviceWith(async () => [{ id: TXID }]);
    const ctx = createTrustedLedgerContext({ authorizationId: TEST_AUTHORIZATION_ID, owner: { kind: "platform" }, actorId: null, operation: "fund" });
    await svc.post(ctx, input());
    const before = calls.length;
    await expect(svc.post(ctx, input())).rejects.toMatchObject({ kind: "MISSING_AUTHORIZATION_CONTEXT" });
    expect(calls.length).toBe(before);
  });

  it("a failed attempt still consumes the context (no retry with the same capability)", async () => {
    const { svc } = serviceWith(async () => { throw { code: "P2010", meta: { code: "40001" } }; });
    const ctx = createTrustedLedgerContext({ authorizationId: TEST_AUTHORIZATION_ID, owner: { kind: "platform" }, actorId: null, operation: "fund" });
    await expect(svc.post(ctx, input())).rejects.toMatchObject({ kind: "CONCURRENCY" });
    await expect(svc.post(ctx, input())).rejects.toMatchObject({ kind: "MISSING_AUTHORIZATION_CONTEXT" });
  });

  it("a bound context posts on its own tracked transaction, to its accounts, in its currency", async () => {
    const { svc, prisma } = trackedHarness();
    const r = await runInTrackedTransaction(prisma, async (tx) => svc.postInTransaction(tx, bound(tx), input()));
    expect(r).toEqual({ transactionId: TXID, committed: false });
  });

  it("a bound context is refused on another transaction, before any database call", async () => {
    const { svc, prisma, calls } = trackedHarness();
    const ctx = bound({});
    await expect(runInTrackedTransaction(prisma, async (tx) => svc.postInTransaction(tx, ctx, input()))).rejects.toMatchObject({
      kind: "MISSING_AUTHORIZATION_CONTEXT",
    });
    expect(calls.length).toBe(0);
  });

  it("a bound context cannot be used through the self-contained post() path", async () => {
    const { svc, tx } = trackedHarness();
    await expect(svc.post(bound(tx), input())).rejects.toMatchObject({ kind: "MISSING_AUTHORIZATION_CONTEXT" });
  });

  it("a bound context is refused once its transaction has finished", async () => {
    const { svc, prisma } = trackedHarness();
    let ctx: ReturnType<typeof bound> | undefined;
    let held: unknown;
    await runInTrackedTransaction(prisma, async (tx) => {
      ctx = bound(tx);
      held = tx;
    });
    await expect(svc.postInTransaction(held as never, ctx as never, input())).rejects.toMatchObject({ kind: "MISSING_AUTHORIZATION_CONTEXT" });
  });

  it("a different currency is refused", async () => {
    const { svc, prisma } = trackedHarness();
    await expect(
      runInTrackedTransaction(prisma, async (tx) => svc.postInTransaction(tx, bound(tx, [A1, A2], Currency.EUR), input())),
    ).rejects.toMatchObject({ kind: "CURRENCY_MISMATCH" });
  });

  it("a leg outside the authorized ledger accounts is refused", async () => {
    const { svc, prisma, calls } = trackedHarness();
    await expect(runInTrackedTransaction(prisma, async (tx) => svc.postInTransaction(tx, bound(tx, [A1, A3]), input()))).rejects.toMatchObject({
      kind: "OWNERSHIP_MISMATCH",
    });
    expect(calls.length).toBe(0);
  });

  it("the binding is frozen, sorted and not reachable from the context object", () => {
    const tx = {};
    const ctx = bound(tx, [A2, A1]);
    const b = ledgerContextBinding(ctx);
    expect(b?.ledgerAccountIds).toEqual([A1, A2]);
    expect(Object.isFrozen(b)).toBe(true);
    expect(Object.isFrozen(b?.ledgerAccountIds)).toBe(true);
    expect(Reflect.ownKeys(ctx).some((k) => (ctx as unknown as Record<PropertyKey, unknown>)[k] === tx)).toBe(false);
    expect(ledgerContextBinding({ ...ctx } as never)).toBeUndefined();
  });

  it("an incomplete binding is rejected at construction", () => {
    expect(() =>
      createTrustedLedgerContext({ authorizationId: TEST_AUTHORIZATION_ID, owner: { kind: "platform" }, actorId: null, operation: "x.op", binding: { tx: {}, billingAccountId: BA, currency: Currency.USD, ledgerAccountIds: [] } }),
    ).toThrow(LedgerError);
    expect(() =>
      createTrustedLedgerContext({ authorizationId: TEST_AUTHORIZATION_ID, owner: { kind: "platform" }, actorId: null, operation: "x.op", binding: { tx: {}, billingAccountId: "nope", currency: Currency.USD, ledgerAccountIds: [A1] } }),
    ).toThrow(LedgerError);
  });
});
