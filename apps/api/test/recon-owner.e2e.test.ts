import "./e2e-guard"; // INC-DB-001B: two-stage target guard — must stay the FIRST import
import { fixturePrisma } from "./fixture-db";
/**
 * Phase 13-3F / WS-A — RECON-OWNER-001 (ADR-0028 R1 / R11, migration 20261210000000).
 *
 * The 21 bank-reconciliation SECURITY DEFINER functions moved from telvyn_ledger_fn (which
 * holds ledger / funding write privileges) to the dedicated NOLOGIN owner telvyn_recon_fn.
 * "Reconciliation never writes the ledger" (R1) is now enforced by privileges as well as by
 * the drift check over the function source.
 *
 * Catalogue assertions run on the fixture connection (telvyn_migrator: it may read the
 * catalogue but is outside the migration window, so it cannot assume either owner). Write
 * probes run as the restricted runtime identities inside transactions that always roll back.
 * No row is committed by this suite.
 */
import { afterAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";

const fix = fixturePrisma;
const app = new PrismaClient(); // DATABASE_URL → telvyn_app
const authn = new PrismaClient({ datasources: { db: { url: process.env.AUTHN_DATABASE_URL as string } } });
const finance = new PrismaClient({ datasources: { db: { url: process.env.FINANCE_DATABASE_URL as string } } });

type Client = PrismaClient;
class Rollback extends Error {}
const sqlstate = (e: unknown) => (e as { meta?: { code?: string } }).meta?.code ?? (e as Error).message;
/** SQLSTATE of `sql` executed in a transaction that always rolls back, or "OK". */
async function code(client: Client, sql: string, ...args: unknown[]): Promise<string> {
  try {
    await client.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(sql, ...args);
      await tx.$executeRawUnsafe("SET CONSTRAINTS ALL IMMEDIATE");
      throw new Rollback();
    });
  } catch (e) {
    if (e instanceof Rollback) return "OK";
    return sqlstate(e);
  }
  return "OK";
}
const rows = <T>(sql: string) => fix.$queryRawUnsafe<T[]>(sql);

const RECON_TABLES = ["BankReceivingAccount", "BankStatementImport", "BankTransaction", "ReconciliationMatch", "ReconciliationException"];
const PROTECTED_TABLES = [
  "LedgerTransaction", "LedgerLeg", "LedgerAccount", "LedgerPostingAuthorization", "PrepaidFundingRequest",
  "BillingAccount", "BillingAccountTransition", "IdempotencyKey", "StepUpGrant", "StepUpConfirmation",
  "Session", "User", "Membership", "Tenant", "FinancialPermissionAssignment", "FinancialPermissionPolicy",
  "FinancialOperation",
];

afterAll(async () => {
  await Promise.all([app.$disconnect(), authn.$disconnect(), finance.$disconnect()]);
});

describe("RECON-OWNER-001 — dedicated reconciliation definer owner", () => {
  it("O1 telvyn_recon_fn is NOLOGIN, unelevated, a member of nothing, and no runtime identity can assume it", async () => {
    const r = await rows<{ login: boolean; sup: boolean; cr: boolean; db: boolean; rls: boolean; inh: boolean; n: number }>(`
      SELECT r.rolcanlogin AS login, r.rolsuper AS sup, r.rolcreaterole AS cr, r.rolcreatedb AS db, r.rolbypassrls AS rls,
             r.rolinherit AS inh,
             (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid OR m.roleid = r.oid) AS n
        FROM pg_roles r WHERE r.rolname = 'telvyn_recon_fn'`);
    expect(r).toEqual([{ login: false, sup: false, cr: false, db: false, rls: false, inh: false, n: 0 }]);
    for (const c of [app, authn, finance, fix]) {
      expect(await code(c, "SET LOCAL ROLE telvyn_recon_fn")).toBe("42501");
    }
  });

  it("O2 all 22 reconciliation definers are owned by telvyn_recon_fn; none by telvyn_ledger_fn; EXECUTE unchanged", async () => {
    const owners = await rows<{ owner: string; kind: string; grantees: string; n: number }>(`
      SELECT pg_get_userbyid(p.proowner)::text AS owner,
             CASE p.provolatile WHEN 's' THEN 'reader' ELSE 'writer' END AS kind,
             coalesce((SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee))
                         FROM aclexplode(p.proacl) a WHERE a.grantee <> p.proowner), '')::text AS grantees,
             count(*)::int AS n
        FROM pg_proc p
       WHERE p.pronamespace = 'billing'::regnamespace AND p.proname LIKE 'bank\\_recon\\_%' AND p.prosecdef
       GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`);
    expect(owners).toEqual([
      { owner: "telvyn_fin_gov", kind: "writer", grantees: "telvyn_recon_fn", n: 1 }, // bank_recon_actor_hold
      { owner: "telvyn_recon_fn", kind: "reader", grantees: "telvyn_app", n: 11 }, // + 13-3F account search
      { owner: "telvyn_recon_fn", kind: "writer", grantees: "telvyn_finance", n: 10 },
      { owner: "telvyn_recon_fn", kind: "writer", grantees: "telvyn_migrator", n: 1 }, // RC090 trigger function
    ]);
  });

  it("O3 R1 by privilege: telvyn_recon_fn cannot write the ledger, funding, balances, identity or audit history", async () => {
    for (const t of PROTECTED_TABLES) {
      const [r] = await rows<{ w: boolean }>(`
        SELECT has_table_privilege('telvyn_recon_fn', 'public."${t}"', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            OR has_any_column_privilege('telvyn_recon_fn', 'public."${t}"', 'INSERT,UPDATE,REFERENCES') AS w`);
      expect({ t, w: r.w }).toEqual({ t, w: false });
    }
    const [a] = await rows<{ upd: boolean; ins: boolean; pw: boolean }>(`
      SELECT has_table_privilege('telvyn_recon_fn', 'public."FinancialAuditEvent"', 'UPDATE,DELETE,TRUNCATE')
          OR has_any_column_privilege('telvyn_recon_fn', 'public."FinancialAuditEvent"', 'UPDATE') AS upd,
             has_column_privilege('telvyn_recon_fn', 'public."FinancialAuditEvent"', 'operation', 'INSERT') AS ins,
             has_column_privilege('telvyn_recon_fn', 'public."User"', 'passwordHash', 'SELECT')
          OR has_column_privilege('telvyn_recon_fn', 'public."User"', 'mfaSecretEnc', 'SELECT') AS pw`);
    expect(a).toEqual({ upd: false, ins: true, pw: false });
  });

  it("O4 telvyn_ledger_fn holds nothing on the reconciliation tables and cannot take the reconciliation actor hold", async () => {
    for (const t of RECON_TABLES) {
      const [r] = await rows<{ any: boolean; guard: string }>(`
        SELECT has_table_privilege('telvyn_ledger_fn', 'public."${t}"', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
            OR has_any_column_privilege('telvyn_ledger_fn', 'public."${t}"', 'SELECT,INSERT,UPDATE') AS any,
               (SELECT encode(g.tgargs, 'escape') FROM pg_trigger g
                 WHERE g.tgrelid = 'public."${t}"'::regclass AND g.tgname LIKE '%\\_writer\\_guard')::text AS guard`);
      expect({ t, ...r }).toEqual({ t, any: false, guard: "telvyn_recon_fn\\000" });
    }
    const [h] = await rows<{ ledger: boolean; recon: boolean }>(`
      SELECT has_function_privilege('telvyn_ledger_fn', 'billing.bank_recon_actor_hold(uuid,uuid,text,text)', 'EXECUTE') AS ledger,
             has_function_privilege('telvyn_recon_fn', 'billing.bank_recon_actor_hold(uuid,uuid,text,text)', 'EXECUTE') AS recon`);
    expect(h).toEqual({ ledger: false, recon: true });
  });

  it("O5 FA006 split: the financial identity cannot fabricate ALLOWED bank_recon.* or prepaid.funding.* audit rows", async () => {
    const [src] = await rows<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE oid = 'billing.financial_audit_funding_guard()'::regprocedure`);
    expect(src.s).toContain(`starts_with(NEW."operation", 'bank_recon.') AND current_user <> 'telvyn_recon_fn'`);
    expect(src.s).toContain(`starts_with(NEW."operation", 'prepaid.funding.') AND current_user <> 'telvyn_ledger_fn'`);
    expect(src.s).toContain(`current_user = 'telvyn_recon_fn' AND NOT starts_with(NEW."operation", 'bank_recon.')`);
    const [g] = await rows<{ a: string }>(`
      SELECT encode(tgargs, 'escape')::text AS a FROM pg_trigger
       WHERE tgrelid = 'public."FinancialAuditEvent"'::regclass AND tgname = 'financial_audit_event_writer_guard'`);
    expect(g.a).toBe("telvyn_finance\\000telvyn_ledger_fn\\000telvyn_recon_fn\\000");
    const [ids] = await rows<{ t: string; u: string }>(`
      SELECT t."id"::text AS t, u."id"::text AS u FROM "Tenant" t, "User" u WHERE t."type" = 'PLATFORM' LIMIT 1`);
    for (const op of ["bank_recon.match.confirm", "prepaid.funding.approve"]) {
      expect(await code(finance,
        `INSERT INTO "FinancialAuditEvent" ("tenantId","actorUserId","actorTenantId","operation","permission","decision")
         VALUES ($1::uuid, $2::uuid, $1::uuid, $3, 'billing.recon.approve', 'ALLOWED')`, ids.t, ids.u, op)).toBe("FA006");
    }
  });

  it("O6 the general API and authentication identities still cannot execute any reconciliation writer", async () => {
    for (const c of [app, authn]) {
      expect(await code(c, `SELECT billing.bank_recon_import(gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'x', 'x', '[]'::jsonb, NULL, NULL)`)).toBe("42501");
    }
    expect(await code(finance, `SELECT * FROM billing.bank_recon_summary_read(gen_random_uuid(), gen_random_uuid())`)).toBe("42501");
  });
});
