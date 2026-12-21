import "./e2e-guard"; // INC-DB-001B: two-stage target guard — must stay the FIRST import
import { fixturePrisma } from "./fixture-db";
/**
 * Phase 13-3A — financial trust-boundary regression (ADR-0023), successor of the
 * Phase 13-2B S9 characterization probes.
 *
 * S9 proved, as the general runtime role telvyn_app:
 *   FIN-TRUST-001  billing.ledger_post executable with self-chosen app.* settings —
 *                  no permission, MFA, step-up, minted context or audit;
 *   FIN-TRUST-002  a manufactured StepUpGrant (INSERT + consumedAt) without TOTP;
 *   FIN-TRUST-003  writable authority tables (role / permission / MFA flag).
 * This suite re-runs those probes against the corrected boundary and extends them
 * to the two new identities (telvyn_authn, telvyn_finance) and to the alternate
 * paths a remediation could leave open (other definer functions, other
 * identities, a posting authorization reused across transactions, legs outside
 * the authorized set, a posting without audit evidence).
 *
 * Every probe that could write runs in a transaction that ALWAYS rolls back
 * (deferred constraints forced first). The only committed rows are synthetic
 * fixtures (tenants, users, accounts, one owner-written fixture authorization in
 * the reserved `e2e_fixture.` namespace) — nothing is deleted (RESTRICT FKs).
 * No accounting treatment or production operation is introduced (TB-R11).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authenticator } from "otplib";
import { Currency, PrismaClient } from "@prisma/client";

process.env.NODE_ENV = "test";
process.env.APP_ENCRYPTION_KEY ??= Buffer.alloc(32, 3).toString("base64");

import { encryptSecret } from "../src/common/crypto.util";
import { loadEnv } from "../src/config/env";
import { buildLedgerPostPayload, createTrustedLedgerContext } from "../src/billing/ledger-contract";
import { microsFromBigInt } from "../src/billing/money";
import { transitionFingerprint } from "../src/billing/billing-account-lifecycle.contract";
import { testAccountNumber, testFingerprint, testProvisioningKey } from "./billing-fixtures";
import { auditAsOwner, authorizeAsOwner, ensureFixtureOperation, type FixtureAuthorization } from "./ledger-authorization-fixture";

const fix = fixturePrisma;
const app = new PrismaClient(); // DATABASE_URL → telvyn_app (general runtime role)
const authn = new PrismaClient({ datasources: { db: { url: process.env.AUTHN_DATABASE_URL as string } } }); // telvyn_authn
const finance = new PrismaClient({ datasources: { db: { url: process.env.FINANCE_DATABASE_URL as string } } }); // telvyn_finance
const RUN = `tb-${Date.now().toString(36)}`;
let seq = 0;
const uniq = (p: string) => `${RUN}-${p}-${++seq}`;
const TX = { timeout: 20_000, maxWait: 10_000 };
const OP = "e2e_fixture.trust_boundary";

type Client = PrismaClient;
type Tx = Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0];

class Rollback extends Error {
  constructor(readonly value: unknown) {
    super("rollback");
  }
}
/** Runs `fn` on `client`, forces deferred constraints, then ALWAYS rolls back. Returns fn's value or the first SQLSTATE. */
async function rolledBack<T>(client: Client, fn: (tx: Tx) => Promise<T>): Promise<T | string> {
  try {
    await client.$transaction(async (tx) => {
      const v = await fn(tx);
      await tx.$executeRawUnsafe("SET CONSTRAINTS ALL IMMEDIATE");
      throw new Rollback(v);
    }, TX);
  } catch (e) {
    if (e instanceof Rollback) return e.value as T;
    return sqlstate(e);
  }
  throw new Error("unreachable");
}
const sqlstate = (e: unknown) => (e as { meta?: { code?: string } }).meta?.code ?? (e as Error).message;
/** SQLSTATE of a single statement (rolled back), or "OK". */
const code = (client: Client, sql: string, ...args: unknown[]) =>
  rolledBack(client, async (tx) => {
    await tx.$executeRawUnsafe(sql, ...args);
    return "OK";
  });

const fx = {} as {
  P: string; A: string; B: string;
  userId: string; membershipId: string; sessionId: string;
  acctA1: string; acctA2: string; lA1: string; lA2: string; lB: string;
  billingPermId: string; plainPermId: string; billingRoleId: string;
};

async function tenant(type: "PLATFORM" | "CUSTOMER") {
  return (await fix.tenant.create({ data: { slug: uniq("t"), name: "trust-boundary", type, status: "ACTIVE" } })).id;
}
async function account(tenantId: string) {
  const r = await fix.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "BillingAccount" ("tenantId","accountNumber","label","currency","mode","isDefault","provisioningKey","provisioningFingerprint","updatedAt")
     VALUES ($1::uuid,$2,$3,'USD','PREPAID',false,$4,$5,now()) RETURNING "id"`,
    tenantId, testAccountNumber(), uniq("label"), testProvisioningKey(uniq("pk")), testFingerprint(uniq("fp")));
  const id = r[0].id;
  let ledgerId = "";
  await fix.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(`SELECT set_config('app.is_platform', 'on', true)`);
    const l = await tx.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT billing.ledger_account_open($1::uuid, $2::uuid, 'USD'::"Currency", 'customer_funds') AS id`, id, tenantId);
    ledgerId = l[0].id;
  }, TX);
  return { id, ledgerId };
}

beforeAll(async () => {
  await Promise.all([app.$connect(), authn.$connect(), finance.$connect()]);
  await ensureFixtureOperation(fix, OP);
  fx.P = await tenant("PLATFORM");
  fx.A = await tenant("CUSTOMER");
  fx.B = await tenant("CUSTOMER");
  // A platform member with NO financial permission and MFA OFF (the S9 subject).
  const user = await fix.user.create({
    data: { email: `${uniq("u")}@trust-boundary.test`, passwordHash: "x", status: "ACTIVE", mfaEnabled: false,
      mfaSecretEnc: encryptSecret(authenticator.generateSecret(), loadEnv().APP_ENCRYPTION_KEY) },
  });
  const m = await fix.membership.create({ data: { userId: user.id, tenantId: fx.P, status: "ACTIVE" } });
  const session = await fix.session.create({ data: { userId: user.id, tenantId: fx.P, expiresAt: new Date(Date.now() + 86_400_000) } });
  Object.assign(fx, { userId: user.id, membershipId: m.id, sessionId: session.id });
  const a1 = await account(fx.A);
  const a2 = await account(fx.A);
  const b = await account(fx.B);
  Object.assign(fx, { acctA1: a1.id, acctA2: a2.id, lA1: a1.ledgerId, lA2: a2.ledgerId, lB: b.ledgerId });
  fx.billingPermId = (await fix.permission.findFirstOrThrow({ where: { key: "billing.account.suspend" } })).id;
  fx.plainPermId = (await fix.permission.findFirstOrThrow({ where: { key: "did.read" } })).id;
  // An owner-created role that already holds a protected key (fixture; never assigned to a real user).
  const role = await fix.role.create({
    data: { tenantId: fx.P, key: uniq("fin_role").replace(/-/g, "_"), name: "trust-boundary fixture", isSystem: false,
      permissions: { create: [{ permissionId: fx.billingPermId }] } },
  });
  fx.billingRoleId = role.id;
}, 60_000);

afterAll(async () => {
  await Promise.all([app.$disconnect(), authn.$disconnect(), finance.$disconnect()]);
});

/** A ledger_post payload; the in-process "context" never reaches the database — only JSON does. */
function payload(owner: string, legs: Array<[string, bigint]>, extra: { actorId?: string | null; authorizationId?: string; operation?: string } = {}) {
  const ctx = createTrustedLedgerContext({
    owner: { kind: "tenant", tenantId: owner },
    actorId: extra.actorId ?? fx.userId,
    operation: extra.operation ?? OP,
    authorizationId: extra.authorizationId ?? "01900000-0000-7000-8000-0000000000f0",
  });
  return JSON.stringify(
    buildLedgerPostPayload(ctx, {
      currency: Currency.USD,
      effectiveAt: new Date(),
      idempotencyKey: uniq("idem"),
      legs: legs.map(([accountId, v]) => ({ accountId, amountMicros: microsFromBigInt(v) })),
    }),
  );
}
async function rawPost(tx: Tx, tenantId: string, json: string, actorId: string = fx.userId) {
  await tx.$queryRawUnsafe(
    `SELECT set_config('app.tenant_id', $1, true), set_config('app.is_platform', 'off', true), set_config('app.actor_id', $2, true)`,
    tenantId, actorId);
  const r = await tx.$queryRawUnsafe<Array<{ id: string }>>(`SELECT billing.ledger_post($1::jsonb) AS id`, json);
  return r[0].id;
}
const authA = (accounts: string[]): FixtureAuthorization => ({
  operation: OP, actorUserId: fx.userId, actorTenantId: fx.P, tenantId: fx.A, billingAccountId: fx.acctA1, currency: "USD", ledgerAccountIds: accounts,
});

describe("identity separation: effective privileges (ADR-0023 TB-R1/R2)", () => {
  const PRIVS = `
    SELECT has_function_privilege('billing.ledger_post(jsonb)', 'EXECUTE') AS ledger_post,
           has_function_privilege('billing.ledger_context_authorize(text,uuid,uuid,uuid,uuid)', 'EXECUTE') AS authorize,
           has_table_privilege('"StepUpGrant"', 'INSERT') AS grant_insert,
           has_column_privilege('"StepUpGrant"', 'consumedAt', 'UPDATE') AS grant_consume,
           has_table_privilege('"FinancialAuditEvent"', 'INSERT') AS audit_insert,
           has_table_privilege('"FinancialOperation"', 'SELECT') AS catalogue_read,
           has_table_privilege('"LedgerPostingAuthorization"', 'INSERT') AS lpa_insert,
           has_table_privilege('"RolePermission"', 'INSERT') AS role_permission_insert,
           has_column_privilege('"User"', 'mfaEnabled', 'UPDATE') AS user_mfa_update,
           has_table_privilege('"LedgerLeg"', 'INSERT') AS leg_insert`;
  it("telvyn_app: no financial execution, no grant, no audit; authority tables writable only under the guards", async () => {
    expect((await app.$queryRawUnsafe<Array<Record<string, boolean>>>(PRIVS))[0]).toEqual({
      ledger_post: false, authorize: false, grant_insert: false, grant_consume: false, audit_insert: false,
      catalogue_read: false, lpa_insert: false, role_permission_insert: true,
      // 20261201090300: no column UPDATE on the MFA state at all (before: granted, refused only by AZ010).
      user_mfa_update: false, leg_insert: false,
    });
  });
  it("telvyn_authn: issues grants and owns MFA state; nothing financial", async () => {
    expect((await authn.$queryRawUnsafe<Array<Record<string, boolean>>>(PRIVS))[0]).toEqual({
      ledger_post: false, authorize: false, grant_insert: true, grant_consume: false, audit_insert: false,
      catalogue_read: false, lpa_insert: false, role_permission_insert: false, user_mfa_update: true, leg_insert: false,
    });
  });
  it("telvyn_finance: executes and audits; cannot issue grants, write authority or MFA, or touch ledger rows", async () => {
    expect((await finance.$queryRawUnsafe<Array<Record<string, boolean>>>(PRIVS))[0]).toEqual({
      ledger_post: true, authorize: true, grant_insert: false, grant_consume: true, audit_insert: true,
      catalogue_read: false, lpa_insert: false, role_permission_insert: false, user_mfa_update: false, leg_insert: false,
    });
  });
  it("alternate paths: the SECURITY DEFINER functions each identity can execute are exactly the intended set", async () => {
    const definers = (c: Client) =>
      c.$queryRawUnsafe<Array<{ f: string }>>(`
        SELECT p.proname::text AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog','information_schema')
           AND has_function_privilege(p.oid, 'EXECUTE') ORDER BY 1`).then((r) => r.map((x) => x.f));
    // Phase 13-3D (ADR-0027 D5): + the five balance / history / statement / entry / platform-balance reads.
    // Phase 13-3E (ADR-0028 R15): + the ten bank-reconciliation reads (migration 47 added the by-id account read).
    // Phase 13-3F (WS-A): + the keyset receiving-account search; EMAIL-VERIFY-001 + the email-verification confirm.
    // Step 14 slice 4: + the read-only tariff resolution for the admission estimate (migration 57).
    expect(await definers(app)).toEqual([
      "bank_recon_account_read", "bank_recon_accounts_read", "bank_recon_accounts_search", "bank_recon_candidates_read", "bank_recon_exceptions_read",
      "bank_recon_fundings_read", "bank_recon_history_read", "bank_recon_imports_read",
      "bank_recon_matches_read", "bank_recon_summary_read", "bank_recon_transactions_read",
      "billing_account_balances_read", "billing_account_ledger_accounts_read",
      "billing_account_ledger_entries_read", "billing_account_ledger_entry_read",
      "billing_account_read", "billing_account_read_list", "billing_account_statement_read",
      "billing_account_transitions_read", "email_verification_confirm", "financial_audit_read", "platform_ledger_balances_read",
      "rating_admission_resolve",
    ]);
    // Phase 13-3C (ADR-0026 F9): the read-only confirmation rendering (empty unless the actor may fund).
    expect(await definers(authn)).toEqual(["funding_confirmation_view"]);
    // Phase 13-3B (ADR-0024 G10): + the six governance entry points (owner telvyn_fin_gov).
    // Phase 13-3C (ADR-0026 F5): + the four prepaid funding workflow functions (owner telvyn_ledger_fn).
    // Phase 13-3E (ADR-0028 R15): + the ten bank-reconciliation writers (owner telvyn_recon_fn since
    // 13-3F RECON-OWNER-001, migration 20261210000000).
    expect(await definers(finance)).toEqual([
      "bank_recon_account_decide", "bank_recon_account_propose", "bank_recon_exception_decide",
      "bank_recon_exception_open", "bank_recon_exception_propose", "bank_recon_import",
      "bank_recon_match_decide", "bank_recon_match_propose", "bank_recon_reopen_decide",
      "bank_recon_reopen_propose",
      "billing_account_provision", "billing_account_transition",
      "fin_gov_assignment_revoke", "fin_gov_expire_due", "fin_gov_request_approve", "fin_gov_request_cancel",
      "fin_gov_request_create", "fin_gov_request_reject",
      "ledger_context_authorize", "ledger_post",
      "prepaid_funding_request_approve", "prepaid_funding_request_cancel", "prepaid_funding_request_create",
      "prepaid_funding_request_reject",
    ]);
  });
  it("no runtime identity is a member of, or can assume, another role", async () => {
    const identities: Array<[Client, string]> = [[app, "telvyn_app"], [authn, "telvyn_authn"], [finance, "telvyn_finance"]];
    for (const [c, self] of identities) {
      expect((await c.$queryRawUnsafe<Array<{ u: string }>>(`SELECT current_user::text AS u`))[0].u).toBe(self);
      const r = await c.$queryRawUnsafe<Array<{ n: number; su: boolean; cr: boolean; br: boolean }>>(`
        SELECT (SELECT count(*)::int FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = current_user) AS n,
               r.rolsuper AS su, r.rolcreaterole AS cr, r.rolbypassrls AS br FROM pg_roles r WHERE r.rolname = current_user`);
      expect(r[0]).toEqual({ n: 0, su: false, cr: false, br: false });
      const others = ["telvyn_migrator", "telvyn_ledger_fn", "telvyn_fin_gov", "telvyn_recon_fn", "telvyn_app", "telvyn_authn", "telvyn_finance"].filter((t) => t !== self);
      for (const target of others) {
        expect(await code(c, `SET LOCAL ROLE ${target}`)).toBe("42501");
      }
    }
  });
});

describe("FIN-TRUST-001 — no posting without catalogue, same-transaction authorization and audit", () => {
  it("S9 probe re-run: telvyn_app can no longer execute ledger_post (42501)", async () => {
    expect(await rolledBack(app, (tx) => rawPost(tx, fx.A, payload(fx.A, [[fx.lA1, 1_000_000n], [fx.lA2, -1_000_000n]])))).toBe("42501");
  });

  it("telvyn_finance with self-chosen app.* settings and a fabricated authorization id is refused (LG040)", async () => {
    expect(await rolledBack(finance, (tx) => rawPost(tx, fx.A, payload(fx.A, [[fx.lA1, 1_000_000n], [fx.lA2, -1_000_000n]])))).toBe("LG040");
  });

  it("telvyn_finance cannot create its own authorization, catalogue row or ledger rows (42501)", async () => {
    expect(await code(finance,
      `INSERT INTO "LedgerPostingAuthorization" ("transactionXid","operation","actorUserId","actorTenantId","tenantId","billingAccountId","currency","ledgerAccountIds")
       VALUES (pg_current_xact_id(), $1, $2::uuid, $3::uuid, $4::uuid, $5::uuid, 'USD', ARRAY[$6::uuid])`,
      OP, fx.userId, fx.P, fx.A, fx.acctA1, fx.lA1)).toBe("42501");
    expect(await code(finance,
      `INSERT INTO "FinancialOperation" ("key","permission","actorScopes","allowedStatuses") VALUES ('e2e_fixture.forged','billing.account.suspend',ARRAY['PLATFORM'],ARRAY['ACTIVE']::"BillingAccountStatus"[])`)).toBe("42501");
    expect(await code(finance, `UPDATE "LedgerLeg" SET "amountMicros" = 0 WHERE false`)).toBe("42501");
    expect(await code(finance, `ALTER TABLE "LedgerTransaction" DISABLE TRIGGER ledger_tx_audit_required`)).toBe("42501");
  });

  it("authorize v2 derives everything from the catalogue: unknown operations do not exist (LC007); the one production operation is DEDICATED (LC008)", async () => {
    const authorize = (op: string) =>
      rolledBack(finance, (tx) =>
        tx.$queryRawUnsafe(`SELECT * FROM billing.ledger_context_authorize($1,$2::uuid,$3::uuid,$4::uuid,$5::uuid)`,
          op, fx.userId, fx.P, "01900000-0000-7000-8000-0000000000f1", fx.acctA1));
    expect(await authorize("prepaid.funding.unknown")).toBe("LC007");
    // 13-3C (ADR-0026 F3): prepaid.funding.manual posts ONLY through its maker-checker definers.
    expect(await authorize("prepaid.funding.manual")).toBe("LC008");
    const prod = await fix.$queryRawUnsafe<Array<{ key: string; path: string }>>(
      `SELECT "key", "authorizationPath" AS path FROM "FinancialOperation" WHERE "key" NOT LIKE 'e2e_fixture.%'`);
    expect(prod).toEqual([{ key: "prepaid.funding.manual", path: "DEDICATED" }]);
  });

  it("an authorization created by ANOTHER transaction is refused (LG040)", async () => {
    // Committed by the owner in its own transaction (an unconsumed fixture row).
    const authId = await fix.$transaction((tx) => authorizeAsOwner(tx, authA([fx.lA1, fx.lA2])), TX);
    const p = payload(fx.A, [[fx.lA1, 1n], [fx.lA2, -1n]], { authorizationId: authId });
    expect(await rolledBack(fix, (tx) => rawPost(tx, fx.A, p))).toBe("LG040");
    expect(await rolledBack(finance, (tx) => rawPost(tx, fx.A, p))).toBe("LG040");
  });

  it("legs outside the authorized set, another operation, another actor, and a second use are refused (LG040)", async () => {
    const probe = (auth: FixtureAuthorization, build: (id: string) => string, twice = false) =>
      rolledBack(fix, async (tx) => {
        const id = await authorizeAsOwner(tx, auth);
        const t = await rawPost(tx, fx.A, build(id));
        if (twice) await rawPost(tx, fx.A, build(id));
        return t ? "POSTED" : "?";
      });
    expect(await probe(authA([fx.lA1]), (id) => payload(fx.A, [[fx.lA1, 1n], [fx.lA2, -1n]], { authorizationId: id }))).toBe("LG040");
    expect(await probe(authA([fx.lA1, fx.lA2]), (id) => payload(fx.A, [[fx.lA1, 1n], [fx.lA2, -1n]], { authorizationId: id, operation: "e2e_fixture.other" }))).toBe("LG040");
    const stranger = (await fix.user.create({ data: { email: `${uniq("s")}@trust-boundary.test`, passwordHash: "x", status: "ACTIVE" } })).id;
    expect(await rolledBack(fix, async (tx) => {
      const id = await authorizeAsOwner(tx, authA([fx.lA1, fx.lA2]));
      return rawPost(tx, fx.A, payload(fx.A, [[fx.lA1, 1n], [fx.lA2, -1n]], { authorizationId: id, actorId: stranger }), stranger);
    })).toBe("LG040");
    expect(await probe(authA([fx.lA1, fx.lA2]), (id) => payload(fx.A, [[fx.lA1, 1n], [fx.lA2, -1n]], { authorizationId: id }), true)).toBe("LG040");
  });

  it("a fully authorized posting cannot commit without an ALLOWED audit event (LG041)", async () => {
    const auth = authA([fx.lA1, fx.lA2]);
    const noAudit = await rolledBack(fix, async (tx) => {
      const id = await authorizeAsOwner(tx, auth);
      return rawPost(tx, fx.A, payload(fx.A, [[fx.lA1, 1n], [fx.lA2, -1n]], { authorizationId: id }));
    });
    expect(noAudit).toBe("LG041");
    // Control: the same posting WITH its audit event satisfies every commit-time invariant.
    const withAudit = await rolledBack(fix, async (tx) => {
      const id = await authorizeAsOwner(tx, auth);
      const t = await rawPost(tx, fx.A, payload(fx.A, [[fx.lA1, 1n], [fx.lA2, -1n]], { authorizationId: id }));
      await auditAsOwner(tx, auth, t);
      return "POSTED";
    });
    expect(withAudit).toBe("POSTED");
  });

  it("what held before still holds: one tenant per transaction and balanced legs, even for an authorized fixture", async () => {
    const cross = await rolledBack(fix, async (tx) => {
      const id = await authorizeAsOwner(tx, authA([fx.lA1, fx.lB]));
      return rawPost(tx, fx.A, payload(fx.A, [[fx.lA1, 1n], [fx.lB, -1n]], { authorizationId: id }));
    });
    expect(cross).not.toBe("POSTED");
    expect(typeof cross === "string" && /^[A-Z0-9]{5}$/.test(cross)).toBe(true);
    const unbalanced = await rolledBack(fix, async (tx) => {
      const id = await authorizeAsOwner(tx, authA([fx.lA1, fx.lA2]));
      return rawPost(tx, fx.A, payload(fx.A, [[fx.lA1, 2n], [fx.lA2, -1n]], { authorizationId: id }));
    });
    expect(typeof unbalanced === "string" && /^[A-Z0-9]{5}$/.test(unbalanced)).toBe(true);
  });
});

describe("FIN-TRUST-002 — step-up grants cannot be manufactured", () => {
  const grantSql = `INSERT INTO "StepUpGrant" ("userId","sessionId","tenantId","purpose","expiresAt")
                    VALUES ($1::uuid,$2::uuid,$3::uuid,'billing_account.transition', now() + interval '300 seconds')`;

  it("S9 probe re-run: telvyn_app cannot insert, read or consume a grant (42501)", async () => {
    expect(await code(app, grantSql, fx.userId, fx.sessionId, fx.P)).toBe("42501");
    expect(await code(app, `UPDATE "StepUpGrant" SET "consumedAt" = now() WHERE false`)).toBe("42501");
    expect(await code(app, `SELECT 1 FROM "StepUpGrant" LIMIT 1`)).toBe("42501");
  });

  it("the financial identity cannot issue a grant; the authentication identity cannot consume one", async () => {
    expect(await code(finance, grantSql, fx.userId, fx.sessionId, fx.P)).toBe("42501");
    const g = await fix.$queryRawUnsafe<Array<{ id: string }>>(`${grantSql} RETURNING "id"`, fx.userId, fx.sessionId, fx.P);
    expect(await code(authn, `UPDATE "StepUpGrant" SET "consumedAt" = now() WHERE "id" = $1::uuid`, g[0].id)).toBe("42501");
  });

  it("the authentication identity cannot execute any financial function (42501)", async () => {
    expect(await rolledBack(authn, (tx) => rawPost(tx, fx.A, payload(fx.A, [[fx.lA1, 1n], [fx.lA2, -1n]])))).toBe("42501");
    expect(await rolledBack(authn, (tx) =>
      tx.$queryRawUnsafe(`SELECT * FROM billing.ledger_context_authorize($1,$2::uuid,$3::uuid,$4::uuid,$5::uuid)`,
        OP, fx.userId, fx.P, "01900000-0000-7000-8000-0000000000f2", fx.acctA1))).toBe("42501");
  });

  it("S9 end-to-end probe re-run: every step of the forged lifecycle transition is refused for telvyn_app", async () => {
    const idem = uniq("idem");
    const fp = transitionFingerprint({ actorUserId: fx.userId, actorTenantId: fx.P, billingAccountId: fx.acctA1, toStatus: "SUSPENDED", reasonCode: "OPERATIONAL_HOLD" });
    // 20261201090300: refused by privilege (42501) before the AZ010 guard is reached.
    expect(await code(app, `UPDATE "User" SET "mfaEnabled" = true WHERE "id" = $1::uuid`, fx.userId)).toBe("42501");
    expect(await code(app, `INSERT INTO "RolePermission" ("roleId","permissionId") SELECT r."id", $2::uuid FROM "Role" r WHERE r."id" = $1::uuid`,
      fx.billingRoleId, fx.billingPermId)).toBe("AZ002");
    expect(await code(app, `INSERT INTO "MembershipRole" ("membershipId","roleId") VALUES ($1::uuid, $2::uuid)`, fx.membershipId, fx.billingRoleId)).toBe("AZ003");
    expect(await code(app, grantSql, fx.userId, fx.sessionId, fx.P)).toBe("42501");
    expect(await rolledBack(app, (tx) =>
      tx.$queryRawUnsafe(`SELECT * FROM billing.billing_account_transition($1::uuid,$2::uuid,$3::uuid,$4::uuid,'SUSPENDED'::"BillingAccountStatus",'OPERATIONAL_HOLD',$5,$6)`,
        fx.userId, fx.P, "01900000-0000-7000-8000-0000000000f3", fx.acctA1, idem, fp))).toBe("42501");
    expect((await fix.billingAccount.findUniqueOrThrow({ where: { id: fx.acctA1 } })).status).toBe("ACTIVE");
    expect((await fix.user.findUniqueOrThrow({ where: { id: fx.userId } })).mfaEnabled).toBe(false);
  });

  it("with an owner-issued grant, the financial identity still cannot pass the database re-check for a user without MFA or the key (BL001/BL002)", async () => {
    const g = await fix.$queryRawUnsafe<Array<{ id: string }>>(`${grantSql} RETURNING "id"`, fx.userId, fx.sessionId, fx.P);
    const idem = uniq("idem");
    const fp = transitionFingerprint({ actorUserId: fx.userId, actorTenantId: fx.P, billingAccountId: fx.acctA1, toStatus: "SUSPENDED", reasonCode: "OPERATIONAL_HOLD" });
    const r = await rolledBack(finance, async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "StepUpGrant" SET "consumedAt" = now() WHERE "id" = $1::uuid`, g[0].id);
      await tx.$queryRawUnsafe(`SELECT set_config('app.is_platform','on',true), set_config('app.tenant_id',$1,true), set_config('app.actor_id',$2,true)`, fx.P, fx.userId);
      return tx.$queryRawUnsafe(`SELECT * FROM billing.billing_account_transition($1::uuid,$2::uuid,$3::uuid,$4::uuid,'SUSPENDED'::"BillingAccountStatus",'OPERATIONAL_HOLD',$5,$6)`,
        fx.userId, fx.P, g[0].id, fx.acctA1, idem, fp);
    });
    expect(["BL001", "BL002"]).toContain(r);
  });
});

describe("FIN-TRUST-003 — protected authority and MFA state cannot be manufactured", () => {
  it("telvyn_app: every protected-authority write is refused by the guard (AZ001..AZ005, AZ010, AZ011)", async () => {
    expect(await code(app, `INSERT INTO "Permission" ("key","resource","action","description") VALUES ('billing.forged.key','billing.forged','key','x')`)).toBe("AZ001");
    expect(await code(app, `UPDATE "Permission" SET "description" = 'x' WHERE "id" = $1::uuid`, fx.billingPermId)).toBe("AZ001");
    expect(await code(app, `DELETE FROM "Permission" WHERE "id" = $1::uuid`, fx.billingPermId)).toBe("AZ001");
    const role = (await fix.role.create({ data: { tenantId: fx.P, key: uniq("plain_role").replace(/-/g, "_"), name: "plain", isSystem: false } })).id;
    expect(await code(app, `INSERT INTO "RolePermission" ("roleId","permissionId") VALUES ($1::uuid, $2::uuid)`, role, fx.billingPermId)).toBe("AZ002");
    expect(await code(app, `INSERT INTO "MembershipRole" ("membershipId","roleId") VALUES ($1::uuid, $2::uuid)`, fx.membershipId, fx.billingRoleId)).toBe("AZ003");
    expect(await code(app, `UPDATE "Role" SET "tenantId" = $2::uuid WHERE "id" = $1::uuid`, fx.billingRoleId, fx.A)).toBe("AZ004");
    expect(await code(app, `UPDATE "Membership" SET "tenantId" = $2::uuid WHERE "id" = $1::uuid`, fx.membershipId, fx.A)).toBe("AZ005");
    // 20261201090300: refused by privilege (42501) before the AZ010 guard is reached.
    expect(await code(app, `UPDATE "User" SET "mfaEnabled" = true WHERE "id" = $1::uuid`, fx.userId)).toBe("42501");
    expect(await code(app, `UPDATE "User" SET "mfaLastTotpStep" = 1 WHERE "id" = $1::uuid`, fx.userId)).toBe("42501");
    expect(await code(app, `INSERT INTO "User" ("email","passwordHash","mfaEnabled","updatedAt") VALUES ($1,'x',true,now())`, `${uniq("x")}@trust-boundary.test`)).toBe("AZ010");
    expect(await code(app, `INSERT INTO "MfaRecoveryCode" ("userId","codeHash") VALUES ($1::uuid,'h')`, fx.userId)).toBe("AZ011");
  });

  it("TB-RR-1 (20261201090200): telvyn_app cannot READ the TOTP material, while the rest of User stays readable", async () => {
    expect(await code(app, `SELECT "mfaSecretEnc" FROM "User" WHERE "id" = $1::uuid`, fx.userId)).toBe("42501");
    expect(await code(app, `SELECT "mfaLastTotpStep" FROM "User" WHERE "id" = $1::uuid`, fx.userId)).toBe("42501");
    expect(await code(app, `SELECT * FROM "User" WHERE "id" = $1::uuid`, fx.userId)).toBe("42501");
    expect(await code(app, `SELECT count(*) FROM "User" WHERE "mfaSecretEnc" IS NOT NULL`)).toBe("42501");
    expect(await code(app, `UPDATE "User" SET "email" = "email" WHERE "id" = $1::uuid RETURNING "mfaSecretEnc"`, fx.userId)).toBe("42501");
    expect(await code(app, `SELECT "id", "email", "passwordHash", "status", "mfaEnabled", "deletedAt" FROM "User" WHERE "id" = $1::uuid`, fx.userId)).toBe("OK");
  });

  it("TB-RR-1 (20261201090300): no UPDATE of the MFA columns — the AZ010 equality oracle is closed (42501 before any row)", async () => {
    // Before: SET "mfaLastTotpStep" = <guess> succeeded on an equal guess and raised AZ010 otherwise.
    for (const set of [`"mfaLastTotpStep" = 0`, `"mfaSecretEnc" = NULL`, `"mfaEnabled" = false`, `"id" = "id"`]) {
      expect(await code(app, `UPDATE "User" SET ${set} WHERE "id" = $1::uuid`, fx.userId)).toBe("42501");
    }
    // Ordinary general-runtime writes stay possible (rolled back).
    expect(await code(app, `UPDATE "User" SET "failedLogins" = "failedLogins", "updatedAt" = now() WHERE "id" = $1::uuid`, fx.userId)).toBe("OK");
  });

  it("the financial and authentication identities hold no authority-table write at all (42501)", async () => {
    for (const c of [finance, authn]) {
      expect(await code(c, `INSERT INTO "RolePermission" ("roleId","permissionId") VALUES ($1::uuid, $2::uuid)`, fx.billingRoleId, fx.plainPermId)).toBe("42501");
      expect(await code(c, `INSERT INTO "MembershipRole" ("membershipId","roleId") VALUES ($1::uuid, $2::uuid)`, fx.membershipId, fx.billingRoleId)).toBe("42501");
      expect(await code(c, `UPDATE "Membership" SET "status" = 'ACTIVE' WHERE false`)).toBe("42501");
    }
    expect(await code(finance, `UPDATE "User" SET "mfaEnabled" = true WHERE "id" = $1::uuid`, fx.userId)).toBe("42501");
    expect(await code(authn, `UPDATE "User" SET "passwordHash" = 'x' WHERE "id" = $1::uuid`, fx.userId)).toBe("42501");
  });

  it("non-financial administration still works for telvyn_app (P1 escalation rules unchanged)", async () => {
    const r = await rolledBack(app, async (tx) => {
      const role = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `INSERT INTO "Role" ("id","tenantId","key","name","isSystem","updatedAt") VALUES (uuidv7(), $1::uuid, $2, 'plain', false, now()) RETURNING "id"`,
        fx.P, uniq("admin_role").replace(/-/g, "_"));
      await tx.$executeRawUnsafe(`INSERT INTO "RolePermission" ("roleId","permissionId") VALUES ($1::uuid, $2::uuid)`, role[0].id, fx.plainPermId);
      await tx.$executeRawUnsafe(`INSERT INTO "MembershipRole" ("membershipId","roleId") VALUES ($1::uuid, $2::uuid)`, fx.membershipId, role[0].id);
      await tx.$executeRawUnsafe(`UPDATE "Role" SET "name" = 'renamed' WHERE "id" = $1::uuid`, role[0].id);
      // Removing protected authority stays possible (only granting is governed).
      await tx.$executeRawUnsafe(`DELETE FROM "RolePermission" WHERE "roleId" = $1::uuid`, fx.billingRoleId);
      return "OK";
    });
    expect(r).toBe("OK");
  });

  it("a billing.* RolePermission inserted by the OWNER confers nothing (ADR-0024 G1): the database re-check refuses (BL002 / RD001)", async () => {
    // An ACTIVE, MFA-enabled platform member holding the owner-created role with billing.account.suspend.
    const user = await fix.user.create({
      data: { email: `${uniq("r")}@trust-boundary.test`, passwordHash: "x", status: "ACTIVE", mfaEnabled: true,
        mfaSecretEnc: encryptSecret(authenticator.generateSecret(), loadEnv().APP_ENCRYPTION_KEY) },
    });
    const m = await fix.membership.create({ data: { userId: user.id, tenantId: fx.P, status: "ACTIVE" } });
    await fix.membershipRole.create({ data: { membershipId: m.id, roleId: fx.billingRoleId } });
    const readRole = await fix.role.create({
      data: { tenantId: fx.P, key: uniq("read_role").replace(/-/g, "_"), name: "owner read role", isSystem: false,
        permissions: { create: [{ permissionId: (await fix.permission.findFirstOrThrow({ where: { key: "billing.account.read" } })).id }] } },
    });
    await fix.membershipRole.create({ data: { membershipId: m.id, roleId: readRole.id } });
    const session = await fix.session.create({ data: { userId: user.id, tenantId: fx.P, expiresAt: new Date(Date.now() + 86_400_000) } });
    const g = await fix.$queryRawUnsafe<Array<{ id: string }>>(
      `INSERT INTO "StepUpGrant" ("userId","sessionId","tenantId","purpose","expiresAt")
       VALUES ($1::uuid,$2::uuid,$3::uuid,'billing_account.transition', now() + interval '300 seconds') RETURNING "id"`, user.id, session.id, fx.P);
    const fp = transitionFingerprint({ actorUserId: user.id, actorTenantId: fx.P, billingAccountId: fx.acctA1, toStatus: "SUSPENDED", reasonCode: "OPERATIONAL_HOLD" });
    const r = await rolledBack(finance, async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "StepUpGrant" SET "consumedAt" = now() WHERE "id" = $1::uuid`, g[0].id);
      await tx.$queryRawUnsafe(`SELECT set_config('app.is_platform','on',true), set_config('app.tenant_id',$1,true), set_config('app.actor_id',$2,true)`, fx.P, user.id);
      return tx.$queryRawUnsafe(`SELECT * FROM billing.billing_account_transition($1::uuid,$2::uuid,$3::uuid,$4::uuid,'SUSPENDED'::"BillingAccountStatus",'OPERATIONAL_HOLD',$5,$6)`,
        user.id, fx.P, g[0].id, fx.acctA1, uniq("idem"), fp);
    });
    expect(r).toBe("BL002");
    expect(await code(app, `SELECT * FROM billing.billing_account_read_list($1::uuid,$2::uuid,'PLATFORM',NULL::uuid,NULL,NULL,NULL,10)`, user.id, fx.P)).toBe("RD001");
    expect((await fix.billingAccount.findUniqueOrThrow({ where: { id: fx.acctA1 } })).status).toBe("ACTIVE");
  });

  it("MFA state is writable by the authentication identity only (positive control, rolled back)", async () => {
    expect(await code(authn, `UPDATE "User" SET "mfaEnabled" = true, "updatedAt" = now() WHERE "id" = $1::uuid`, fx.userId)).toBe("OK");
    expect((await fix.user.findUniqueOrThrow({ where: { id: fx.userId } })).mfaEnabled).toBe(false);
  });
});

describe("TB-RR-1 process isolation: column-level reads (ADR-0025 I4/I8, migration 20261201090000)", () => {
  it("telvyn_app can neither read nor write the step-up operation digest (42501)", async () => {
    expect(await code(app, `SELECT "operationDigest" FROM "StepUpGrant" LIMIT 1`)).toBe("42501");
    expect(await code(app, `UPDATE "StepUpGrant" SET "operationDigest" = repeat('a', 64) WHERE false`)).toBe("42501");
  });
  it("telvyn_authn reads only the MFA / eligibility columns of User — never the password hash", async () => {
    expect(await code(authn, `SELECT "id","email","status","deletedAt","mfaEnabled","mfaSecretEnc","mfaLastTotpStep" FROM "User" WHERE "id" = $1::uuid`, fx.userId)).toBe("OK");
    expect(await code(authn, `SELECT "passwordHash" FROM "User" WHERE "id" = $1::uuid`, fx.userId)).toBe("42501");
    expect(await code(authn, `SELECT * FROM "User" LIMIT 1`)).toBe("42501");
  });
  it("telvyn_finance reads only the actor columns of User and Membership — never a credential", async () => {
    expect(await code(finance, `SELECT "id","status","deletedAt","mfaEnabled" FROM "User" WHERE "id" = $1::uuid`, fx.userId)).toBe("OK");
    for (const col of ["passwordHash", "mfaSecretEnc", "mfaLastTotpStep", "email"]) {
      expect(await code(finance, `SELECT "${col}" FROM "User" LIMIT 1`), col).toBe("42501");
    }
    expect(await code(finance, `SELECT "id","userId","tenantId","status","deletedAt" FROM "Membership" LIMIT 1`)).toBe("OK");
    expect(await code(finance, `SELECT * FROM "Membership" LIMIT 1`)).toBe("42501");
    expect(await code(finance, `SELECT "operationDigest" FROM "StepUpGrant" LIMIT 1`)).toBe("OK");
  });
});
