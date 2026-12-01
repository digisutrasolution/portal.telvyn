/**
 * Phase 13-1D — LedgerPostingService integration against real PostgreSQL 18.
 *
 * Phase 13-3A (ADR-0023 TB-R8..R11): a posting commits only with a same-transaction
 * LedgerPostingAuthorization and an ALLOWED audit row, neither of which any runtime
 * identity can create directly, and the authorized runtime path cannot yet produce a
 * balanced posting (13-3C). The adapter's invariants are therefore exercised through
 * schema-owner fixtures (test/ledger-authorization-fixture.ts): the owner connection
 * creates the authorization, runs the REAL adapter (`postInTransaction`) and writes the
 * audit row in one transaction. Tenant-owned postings only — a platform-owned posting
 * cannot be authorized at all (asserted below). Runtime identities appear only in
 * negative probes. No migrations are applied; ledger history is immutable, so
 * run-unique namespaces are used and nothing is deleted.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Currency } from "@prisma/client";
import { fixturePrisma } from "./fixture-db";
import { PrismaService } from "@/infra/prisma.service";
import { FinancePrismaService } from "@/infra/trust-prisma.service";
import { parseDecimalToMicros } from "@/billing/money";
import { type LedgerPostInput, createTrustedLedgerContext } from "@/billing/ledger-contract";
import { LedgerPostingService } from "@/billing/ledger-posting.service";
import {
  type FixtureAuthorization,
  ensureFixtureOperation,
  fixtureActor,
  fixtureBillingAccount,
  ownerAuthorizedPost,
  ownerAuthorizedPostInTx,
} from "./ledger-authorization-fixture";

const fix = fixturePrisma;
const app = new PrismaService(); // telvyn_app — negative probes only
const finance = new FinancePrismaService(process.env.FINANCE_DATABASE_URL as string); // telvyn_finance — negative probes only
// The adapter runs on the owner fixture transaction (postInTransaction); `svc.post`
// on the finance identity is exercised only for its refusal.
const svc = new LedgerPostingService(fix as unknown as FinancePrismaService);
const financeSvc = new LedgerPostingService(finance);

const RUN = `131d-${Date.now().toString(36)}`;
const OP = "e2e_fixture.ledger_posting";
let TA = "";
let TB = "";
let ACTOR = "";
let BA_A = "";
let BA_B = "";
const ACC: Record<string, string> = {};

async function mkAccount(key: string, tenantId: string | null, code: string, type: "ASSET" | "LIABILITY" | "REVENUE", nb: "DEBIT" | "CREDIT", currency: Currency = Currency.USD) {
  const r = await fix.ledgerAccount.create({ data: { tenantId, currency, code, name: code, type, normalBalance: nb } });
  ACC[key] = r.id;
}
/** Owner-fixture authorization for tenant A (or B) covering that tenant's accounts. */
const authFor = (tenant: "A" | "B"): FixtureAuthorization =>
  tenant === "A"
    ? { operation: OP, actorUserId: ACTOR, actorTenantId: TA, tenantId: TA, billingAccountId: BA_A, currency: Currency.USD, ledgerAccountIds: [ACC.taAsset, ACC.taLiab] }
    : { operation: OP, actorUserId: ACTOR, actorTenantId: TB, tenantId: TB, billingAccountId: BA_B, currency: Currency.USD, ledgerAccountIds: [ACC.tbAsset, ACC.tbLiab] };
const post = (tenant: "A" | "B", input: LedgerPostInput) => ownerAuthorizedPost(fix, svc, authFor(tenant), input);

beforeAll(async () => {
  const ta = await fix.tenant.create({ data: { slug: `${RUN}-ta`, name: `${RUN}-ta`, type: "CUSTOMER" } });
  const tb = await fix.tenant.create({ data: { slug: `${RUN}-tb`, name: `${RUN}-tb`, type: "CUSTOMER" } });
  TA = ta.id;
  TB = tb.id;
  await mkAccount("platCash", null, `${RUN}-PCASH`, "ASSET", "DEBIT");
  await mkAccount("platRev", null, `${RUN}-PREV`, "REVENUE", "CREDIT");
  await mkAccount("taAsset", TA, `${RUN}-TA-A`, "ASSET", "DEBIT");
  await mkAccount("taLiab", TA, `${RUN}-TA-L`, "LIABILITY", "CREDIT");
  await mkAccount("tbAsset", TB, `${RUN}-TB-A`, "ASSET", "DEBIT");
  await mkAccount("tbLiab", TB, `${RUN}-TB-L`, "LIABILITY", "CREDIT");
  await ensureFixtureOperation(fix, OP);
  ACTOR = await fixtureActor(fix, RUN);
  BA_A = await fixtureBillingAccount(fix, TA, RUN);
  BA_B = await fixtureBillingAccount(fix, TB, RUN);
}, 60_000);

afterAll(async () => {
  await Promise.all([app.$disconnect(), finance.$disconnect()]);
});

/** A balanced posting between tenant A's two accounts. */
function tenantInput(key: string, decimal = "1.25", tenant: "A" | "B" = "A"): LedgerPostInput {
  const [debit, credit] = tenant === "A" ? [ACC.taAsset, ACC.taLiab] : [ACC.tbAsset, ACC.tbLiab];
  return {
    currency: Currency.USD,
    effectiveAt: new Date("2026-11-25T00:00:00Z"),
    idempotencyKey: key,
    legs: [
      { accountId: debit, amountMicros: parseDecimalToMicros(decimal) },
      { accountId: credit, amountMicros: parseDecimalToMicros(`-${decimal}`) },
    ],
  };
}

async function txnOwner(id: string): Promise<string | null> {
  const r = (await fix.$queryRawUnsafe(`SELECT "ownerTenantId"::text o FROM "LedgerTransaction" WHERE "id"=$1::uuid`, id)) as Array<{ o: string | null }>;
  return r[0]?.o ?? null;
}

describe("13-1D adapter — authorized posting (owner-fixture authorization, TB-R11)", () => {
  it("posts an authorized tenant transaction owned by that tenant and commits (balanced)", async () => {
    const id = await post("A", tenantInput(`${RUN}-t1`, "5"));
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await txnOwner(id)).toBe(TA);
    const legs = (await fix.$queryRawUnsafe(`SELECT count(*)::int n, coalesce(sum("amountMicros"::numeric),0)::text s FROM "LedgerLeg" WHERE "transactionId"=$1::uuid`, id)) as Array<{ n: number; s: string }>;
    expect(legs[0]).toEqual({ n: 2, s: "0" });
    // The authorization was consumed by exactly this transaction; the audit row references it.
    const auth = (await fix.$queryRawUnsafe(`SELECT count(*)::int n FROM "LedgerPostingAuthorization" WHERE "ledgerTransactionId"=$1::uuid AND "consumedAt" IS NOT NULL`, id)) as Array<{ n: number }>;
    expect(auth[0].n).toBe(1);
    expect(await fix.financialAuditEvent.count({ where: { ledgerTransactionId: id, decision: "ALLOWED" } })).toBe(1);
  });

  it("stores exact micro amounts (serialized as integer strings, no precision loss)", async () => {
    const id = await post("A", tenantInput(`${RUN}-exact`, "1.234567"));
    const legs = (await fix.$queryRawUnsafe(`SELECT "amountMicros"::text a FROM "LedgerLeg" WHERE "transactionId"=$1::uuid ORDER BY "amountMicros" DESC`, id)) as Array<{ a: string }>;
    expect(legs.map((l) => l.a)).toEqual(["1234567", "-1234567"]);
  });

  it("a platform-owned posting cannot be authorized at all (fail closed until 13-3C)", async () => {
    // LedgerPostingAuthorization always names an owner tenant and billing account, so
    // ledger_post never accepts a platform-owned payload (LG040) — even from the owner.
    await expect(
      fix.$transaction(async (tx) => {
        const ctx = createTrustedLedgerContext({ owner: { kind: "platform" }, actorId: ACTOR, operation: OP, authorizationId: "01930000-0000-7000-8000-00000000a0a0" });
        await svc.postInTransaction(tx, ctx, {
          currency: Currency.USD, effectiveAt: new Date("2026-11-25T00:00:00Z"), idempotencyKey: `${RUN}-plat`,
          legs: [{ accountId: ACC.platCash, amountMicros: parseDecimalToMicros("1") }, { accountId: ACC.platRev, amountMicros: parseDecimalToMicros("-1") }],
        });
      }),
    ).rejects.toMatchObject({ sqlstate: "LG040" });
  });
});

describe("13-1D adapter — authorization + ownership", () => {
  it("rejects a forged (non-trusted) context before touching the DB", async () => {
    const forged = { owner: { kind: "tenant", tenantId: TA }, actorId: ACTOR, operation: OP, authorizationId: "01930000-0000-7000-8000-00000000a0a1" } as never;
    await expect(svc.post(forged, tenantInput(`${RUN}-forged`))).rejects.toMatchObject({ kind: "MISSING_AUTHORIZATION_CONTEXT" });
  });

  it("rejects a cross-tenant payload (tenant A authorization, tenant B account) (LG004)", async () => {
    await expect(post("A", {
      currency: Currency.USD, effectiveAt: new Date("2026-11-25T00:00:00Z"), idempotencyKey: `${RUN}-xt`,
      legs: [{ accountId: ACC.taAsset, amountMicros: parseDecimalToMicros("1") }, { accountId: ACC.tbLiab, amountMicros: parseDecimalToMicros("-1") }],
    })).rejects.toMatchObject({ kind: "OWNERSHIP_MISMATCH" });
  });

  it("rejects an unbalanced post (structure) through the adapter", async () => {
    await expect(post("A", {
      currency: Currency.USD, effectiveAt: new Date("2026-11-25T00:00:00Z"), idempotencyKey: `${RUN}-ub`,
      legs: [{ accountId: ACC.taAsset, amountMicros: parseDecimalToMicros("1") }, { accountId: ACC.taLiab, amountMicros: parseDecimalToMicros("-0.9") }],
    })).rejects.toMatchObject({ kind: "INVALID_LEDGER_STRUCTURE" });
  });

  it("the financial identity alone cannot post: no authorization in its transaction (LG040)", async () => {
    const ctx = createTrustedLedgerContext({ owner: { kind: "tenant", tenantId: TA }, actorId: ACTOR, operation: OP, authorizationId: "01930000-0000-7000-8000-00000000a0a2" });
    await expect(financeSvc.post(ctx, tenantInput(`${RUN}-fin`))).rejects.toMatchObject({ sqlstate: "LG040" });
  });
});

describe("13-1D adapter — idempotency", () => {
  // Contexts and authorizations are single-use: each request gets its own.
  it("replays an identical request to the same transaction", async () => {
    const a = await post("A", tenantInput(`${RUN}-idem`));
    const b = await post("A", tenantInput(`${RUN}-idem`));
    expect(b).toBe(a);
  });
  it("rejects the same key with a changed payload (conflict)", async () => {
    await post("A", tenantInput(`${RUN}-conf`, "1"));
    await expect(post("A", tenantInput(`${RUN}-conf`, "2"))).rejects.toMatchObject({ kind: "IDEMPOTENCY_CONFLICT" });
  });
});

describe("13-1D adapter — transaction + connection safety", () => {
  it("rolls back cleanly inside a caller transaction (no transaction persists)", async () => {
    await expect(fix.$transaction(async (tx) => {
      await ownerAuthorizedPostInTx(tx, svc, authFor("A"), tenantInput(`${RUN}-rollback`));
      throw new Error("force-rollback");
    })).rejects.toThrow("force-rollback");
    const n = (await fix.$queryRawUnsafe(`SELECT count(*)::int n FROM "IdempotencyKey" WHERE "operation"=$1 AND "key"=$2`, OP, `${RUN}-rollback`)) as Array<{ n: number }>;
    expect(n[0].n).toBe(0);
  });

  it("does not leak transaction-local context across pooled reuse (tenant A → tenant B rollback → tenant A)", async () => {
    const a1 = await post("A", tenantInput(`${RUN}-leak-a1`));
    expect(await txnOwner(a1)).toBe(TA);
    await expect(fix.$transaction(async (tx) => {
      await ownerAuthorizedPostInTx(tx, svc, authFor("B"), tenantInput(`${RUN}-leak-b`, "1", "B"));
      throw new Error("rollback");
    })).rejects.toThrow();
    const a2 = await post("A", tenantInput(`${RUN}-leak-a2`));
    expect(await txnOwner(a2)).toBe(TA); // no leak from the rolled-back tenant-B tx
  });

  it("keeps the runtime identities restricted — neither telvyn_app nor telvyn_finance can read ledger tables directly (42501)", async () => {
    for (const db of [app, finance]) {
      let code = "NONE";
      try {
        await db.$queryRawUnsafe(`SELECT 1 FROM "LedgerTransaction" LIMIT 1`);
      } catch (e: unknown) {
        code = (e as { meta?: { code?: string } }).meta?.code ?? "NO_CODE";
      }
      expect(code).toBe("42501");
    }
  });
});
