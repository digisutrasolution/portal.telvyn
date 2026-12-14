import "./e2e-guard"; // INC-DB-001B: two-stage target guard — must stay the FIRST import
import { fixturePrisma } from "./fixture-db";
/**
 * Phase 13-3F / WS-A — RR-2-AUD-META (migrations 20261210000200 / 20261210000300).
 *
 * FA008: the financial identity (telvyn_finance) may write ALLOWED financial audit rows
 *        only for billing_account.provision, billing_account.transition and
 *        ledger_context.mint (plus the reserved test_only. namespace, residual
 *        RR-2-AUD-TESTOP). DENIED rows are unaffected.
 * FA009: every ALLOWED row of those three operations must describe its same-transaction
 *        change exactly (deferred constraint trigger, SECURITY DEFINER, owner
 *        telvyn_ledger_fn).
 *
 * The positive paths are the existing provisioning / lifecycle / authorization suites,
 * which run unchanged through the real definers. Probes here run as telvyn_finance in
 * transactions that always roll back; no row is committed by this suite.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";

const fix = fixturePrisma;
const finance = new PrismaClient({ datasources: { db: { url: process.env.FINANCE_DATABASE_URL as string } } });

class Rollback extends Error {}
const sqlstate = (e: unknown) => (e as { meta?: { code?: string } }).meta?.code ?? (e as Error).message;
/** SQLSTATE of `sql` run as the financial identity, deferred triggers forced, always rolled back; or "OK". */
async function code(sql: string, ...args: unknown[]): Promise<string> {
  try {
    await finance.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(sql, ...args);
      await tx.$executeRawUnsafe(`SET CONSTRAINTS "financial_audit_content_bound" IMMEDIATE`);
      throw new Rollback();
    });
  } catch (e) {
    if (e instanceof Rollback) return "OK";
    return sqlstate(e);
  }
  return "OK";
}
const rows = <T>(sql: string, ...args: unknown[]) => fix.$queryRawUnsafe<T[]>(sql, ...args);

let ids: { actor: string; platform: string; tenant: string; account: string };
const INSERT = `INSERT INTO "FinancialAuditEvent"
  ("operation","decision","actorUserId","actorTenantId","tenantId","billingAccountId","permission","reasonCode","details","ledgerTransactionId")
  VALUES ($1, $2::"FinancialAuditDecision", $3::uuid, $4::uuid, $5::uuid, $6::uuid, $7, $8, $9::jsonb, $10::uuid)`;
const probe = (over: Partial<{ op: string; decision: string; permission: string; reason: string; details: string | null; ltx: string | null }>) =>
  code(
    INSERT,
    over.op ?? "billing_account.transition",
    over.decision ?? "ALLOWED",
    ids.actor,
    ids.platform,
    ids.tenant,
    ids.account,
    over.permission ?? "billing.account.suspend",
    over.reason ?? "TEST_PROBE",
    over.details ?? null,
    over.ltx ?? null,
  );

beforeAll(async () => {
  const [r] = await rows<{ actor: string; platform: string; tenant: string; account: string }>(`
    SELECT m."userId"::text AS actor, m."tenantId"::text AS platform, b."tenantId"::text AS tenant, b."id"::text AS account
      FROM "Membership" m JOIN "Tenant" p ON p."id" = m."tenantId" AND p."type" = 'PLATFORM',
           "BillingAccount" b
     WHERE m."status" = 'ACTIVE'
     ORDER BY b."createdAt" DESC LIMIT 1`);
  expect(r).toBeDefined();
  ids = r;
});

afterAll(async () => {
  await finance.$disconnect();
});

describe("RR-2-AUD-META — FA008 operation allow-list", () => {
  it("A1 the financial identity cannot record ALLOWED rows for any operation outside its catalogue", async () => {
    for (const op of ["billing_account.close", "ledger.post", "refund.issue", "prepaid.balance.adjust"]) {
      expect({ op, c: await probe({ op }) }).toEqual({ op, c: "FA008" });
    }
  });

  it("A2 DENIED rows are not restricted by FA008", async () => {
    expect(await probe({ op: "billing_account.close", decision: "DENIED" })).not.toBe("FA008");
  });

  it("A3 FA006 still decides forged funding / reconciliation rows first (trigger order)", async () => {
    expect(await probe({ op: "prepaid.funding.approve" })).toBe("FA006");
    expect(await probe({ op: "bank_recon.match.confirm" })).toBe("FA006");
  });
});

describe("RR-2-AUD-META — FA009 content binding", () => {
  it("B1 a transition row with no same-transaction transition is refused", async () => {
    expect(await probe({ op: "billing_account.transition" })).toBe("FA009");
  });

  it("B2 a provision row with no step-up grant consumed for it is refused", async () => {
    expect(await probe({ op: "billing_account.provision", permission: "billing.account.provision", reason: "ACCOUNT_PROVISIONED" })).toBe("FA009");
  });

  it("B3 a mint row with malformed details, or naming no same-transaction authorization, is refused", async () => {
    const op = "ledger_context.mint";
    expect(await probe({ op, details: `{"operation":"x"}` })).toBe("FA009");
    const details = JSON.stringify({
      operation: "billing.funding.manual",
      currency: "USD",
      accountStatus: "ACTIVE",
      ledgerAccountCount: 2,
      authorizationId: "00000000-0000-7000-8000-000000000000",
    });
    expect(await probe({ op, details })).toBe("FA009");
  });

  it("B4 the trigger functions are hardened and not executable by any runtime identity", async () => {
    const fns = await rows<{ f: string; owner: string; secdef: boolean; app: boolean; authn: boolean; fin: boolean }>(`
      SELECT p.proname::text AS f, pg_get_userbyid(p.proowner)::text AS owner, p.prosecdef AS secdef,
             has_function_privilege('telvyn_app', p.oid, 'EXECUTE') AS app,
             has_function_privilege('telvyn_authn', p.oid, 'EXECUTE') AS authn,
             has_function_privilege('telvyn_finance', p.oid, 'EXECUTE') AS fin
        FROM pg_proc p
       WHERE p.pronamespace = 'billing'::regnamespace
         AND p.proname IN ('financial_audit_operation_allowlist', 'financial_audit_content_bound', 'financial_audit_finance_allowlist')
       ORDER BY 1`);
    expect(fns).toEqual([
      { f: "financial_audit_content_bound", owner: "telvyn_ledger_fn", secdef: true, app: false, authn: false, fin: false },
      { f: "financial_audit_operation_allowlist", owner: "telvyn_migrator", secdef: false, app: false, authn: false, fin: false },
    ]);
    const trg = await rows<{ t: string; deferred: boolean }>(`
      SELECT tgname::text AS t, tginitdeferred AS deferred FROM pg_trigger
       WHERE tgrelid = 'public."FinancialAuditEvent"'::regclass AND NOT tgisinternal
         AND tgname IN ('financial_audit_operation_allowlist', 'financial_audit_content_bound') ORDER BY 1`);
    expect(trg).toEqual([
      { t: "financial_audit_content_bound", deferred: true },
      { t: "financial_audit_operation_allowlist", deferred: false },
    ]);
  });
});
