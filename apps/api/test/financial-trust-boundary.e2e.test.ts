import "./e2e-guard"; // INC-DB-001B: two-stage target guard — must stay the FIRST import
import { fixturePrisma } from "./fixture-db";
/**
 * Phase 13-2B, Slice S9 — financial trust-boundary characterization.
 *
 * Records, with isolated synthetic fixtures and ALWAYS-rolled-back runtime
 * transactions, what a holder of the RESTRICTED runtime credential (telvyn_app)
 * can do today without the application's authorization path:
 *   FIN-TRUST-001  execute billing.ledger_post directly with self-chosen context
 *                  settings — no permission, MFA, step-up, minted context or audit;
 *   FIN-TRUST-002  manufacture a step-up grant (INSERT + consumedAt) without TOTP
 *                  and complete a financial operation (S6 transition) with it;
 *   FIN-TRUST-003  rewrite the authority tables (role / permission / MFA flag)
 *                  that every SECURITY DEFINER re-verification reads.
 * Plus the constraints that DO hold for that credential (tenant isolation inside
 * one ledger transaction, balanced postings, immutability).
 *
 * These tests document OPEN activation gates (docs/SECURITY.md). They assert the
 * CURRENT behaviour so a remediation must update them deliberately — they are not
 * an endorsement. Nothing commits: each probe forces deferred constraints with
 * SET CONSTRAINTS ALL IMMEDIATE and then rolls back. An ordinary authenticated
 * user has no SQL access; the HTTP paths require TOTP-backed step-up (S5/S6/S7 suites).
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
import { PROVISIONING_FINGERPRINT_VERSION } from "../src/billing/billing-account-provisioning.contract";
import { FinancialAuditWriter } from "../src/billing/financial-audit.writer";
import { runInTrackedTransaction } from "../src/infra/tracked-transaction";
import { testAccountNumber, testFingerprint, testProvisioningKey } from "./billing-fixtures";

const fix = fixturePrisma;
const runtime = new PrismaClient(); // DATABASE_URL → telvyn_app (restricted runtime role)
const RUN = `s9-${Date.now().toString(36)}`;
let seq = 0;
const uniq = (p: string) => `${RUN}-${p}-${++seq}`;
const TX = { timeout: 20_000, maxWait: 10_000 };

class Rollback extends Error {
  constructor(readonly value: unknown) {
    super("rollback");
  }
}
/** Runs `fn` as the runtime role, forces deferred constraints, then ALWAYS rolls back. Returns fn's value. */
async function asRuntimeRolledBack<T>(fn: (tx: Parameters<Parameters<typeof runInTrackedTransaction>[1]>[0]) => Promise<T>, force = true): Promise<T> {
  try {
    await runInTrackedTransaction(
      runtime,
      async (tx) => {
        const v = await fn(tx);
        if (force) await tx.$executeRawUnsafe("SET CONSTRAINTS ALL IMMEDIATE"); // commit-time invariants run now
        throw new Rollback(v);
      },
      TX,
    );
  } catch (e) {
    if (e instanceof Rollback) return e.value as T;
    throw e;
  }
  throw new Error("unreachable");
}
const sqlstate = (e: unknown) => (e as { meta?: { code?: string } }).meta?.code ?? (e as Error).message;

const fx = {} as { P: string; A: string; B: string; userId: string; sessionId: string; acctA1: string; acctA2: string; lA1: string; lA2: string; lB: string };

async function tenant(type: "PLATFORM" | "CUSTOMER") {
  return (await fix.tenant.create({ data: { slug: uniq("t"), name: "s9", type, status: "ACTIVE" } })).id;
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
  await runtime.$connect();
  fx.P = await tenant("PLATFORM");
  fx.A = await tenant("CUSTOMER");
  fx.B = await tenant("CUSTOMER");
  // A platform member with NO financial permission and MFA OFF.
  const user = await fix.user.create({
    data: { email: `${uniq("u")}@s9-trust.test`, passwordHash: "x", status: "ACTIVE", mfaEnabled: false,
      mfaSecretEnc: encryptSecret(authenticator.generateSecret(), loadEnv().APP_ENCRYPTION_KEY) },
  });
  await fix.membership.create({ data: { userId: user.id, tenantId: fx.P, status: "ACTIVE" } });
  const session = await fix.session.create({ data: { userId: user.id, tenantId: fx.P, expiresAt: new Date(Date.now() + 86_400_000) } });
  fx.userId = user.id;
  fx.sessionId = session.id;
  const a1 = await account(fx.A);
  const a2 = await account(fx.A);
  const b = await account(fx.B);
  Object.assign(fx, { acctA1: a1.id, acctA2: a2.id, lA1: a1.ledgerId, lA2: a2.ledgerId, lB: b.ledgerId });
}, 60_000);

afterAll(async () => {
  await runtime.$disconnect();
});

/** A ledger_post payload built from plain values; the "context" object never reaches the database — only JSON does. */
function payload(owner: string, legs: Array<[string, bigint]>) {
  const ctx = createTrustedLedgerContext({ owner: { kind: "tenant", tenantId: owner }, actorId: null, operation: "s9_probe" });
  return JSON.stringify(
    buildLedgerPostPayload(ctx, {
      currency: Currency.USD,
      effectiveAt: new Date(),
      idempotencyKey: uniq("idem"),
      legs: legs.map(([accountId, m]) => ({ accountId, amountMicros: microsFromBigInt(m) })),
    }),
  );
}
async function rawPost(tx: { $queryRawUnsafe: PrismaClient["$queryRawUnsafe"] }, tenantId: string, legs: Array<[string, bigint]>) {
  await tx.$queryRawUnsafe(`SELECT set_config('app.tenant_id', $1, true), set_config('app.is_platform', 'off', true), set_config('app.actor_id', '', true)`, tenantId);
  const r = await tx.$queryRawUnsafe<Array<{ id: string }>>(`SELECT billing.ledger_post($1::jsonb) AS id`, payload(tenantId, legs));
  return r[0].id;
}

describe("runtime credential: effective privileges (recorded)", () => {
  it("telvyn_app executes ledger_post and writes the authority tables; it cannot touch ledger rows directly", async () => {
    const r = await runtime.$queryRawUnsafe<Array<Record<string, boolean>>>(`
      SELECT has_function_privilege('billing.ledger_post(jsonb)', 'EXECUTE') AS ledger_post,
             has_table_privilege('"StepUpGrant"', 'INSERT') AS grant_insert,
             has_column_privilege('"StepUpGrant"', 'consumedAt', 'UPDATE') AS grant_consume,
             has_table_privilege('"RolePermission"', 'INSERT') AS role_permission_insert,
             has_column_privilege('"User"', 'mfaEnabled', 'UPDATE') AS user_mfa_update,
             has_table_privilege('"FinancialAuditEvent"', 'INSERT') AS audit_insert,
             has_table_privilege('"LedgerLeg"', 'INSERT') AS leg_insert,
             has_table_privilege('"LedgerLeg"', 'UPDATE') AS leg_update,
             has_table_privilege('"BillingAccount"', 'UPDATE') AS account_update`);
    expect(r[0]).toEqual({
      ledger_post: true, grant_insert: true, grant_consume: true, role_permission_insert: true, user_mfa_update: true,
      audit_insert: true, leg_insert: false, leg_update: false, account_update: false,
    });
  });
});

describe("FIN-TRUST-001 — direct ledger_post bypasses application authorization (OPEN)", () => {
  it("a balanced posting between two accounts of one tenant succeeds with no permission, MFA, step-up, context or audit", async () => {
    const out = await asRuntimeRolledBack(async (tx) => {
      const id = await rawPost(tx, fx.A, [[fx.lA1, 1_000_000n], [fx.lA2, -1_000_000n]]);
      const audits = await fix.financialAuditEvent.count({ where: { ledgerTransactionId: id } });
      return { id, audits };
    });
    expect(out.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(out.audits).toBe(0);
  });

  it("what still holds for that credential: one tenant per ledger transaction, balance, and no direct row writes", async () => {
    // Each probe forces the commit-time invariants itself and reports the first SQLSTATE (or POSTED).
    const probe = (legs: Array<[string, bigint]>) =>
      asRuntimeRolledBack(
        async (tx) =>
          rawPost(tx, fx.A, legs)
            .then(() => tx.$executeRawUnsafe("SET CONSTRAINTS ALL IMMEDIATE"))
            .then(() => "POSTED", sqlstate),
        false,
      );
    expect(await probe([[fx.lA1, 1n], [fx.lB, -1n]])).not.toBe("POSTED");
    expect(await probe([[fx.lA1, 2n], [fx.lA2, -1n]])).not.toBe("POSTED");
    const direct = await asRuntimeRolledBack(
      async (tx) => tx.$executeRawUnsafe(`UPDATE "LedgerLeg" SET "amountMicros" = 0 WHERE false`).then(() => "UPDATED", sqlstate),
      false,
    );
    expect(direct).toBe("42501");
  });
});

describe("FIN-TRUST-002 / FIN-TRUST-003 — step-up and authority are runtime-writable (OPEN)", () => {
  it("a manufactured grant plus self-assigned authority completes an S6 lifecycle transition without TOTP", async () => {
    const result = await asRuntimeRolledBack(async (tx) => {
      // FIN-TRUST-003: give the platform member MFA + an explicit financial key, all as telvyn_app.
      await tx.$executeRawUnsafe(`UPDATE "User" SET "mfaEnabled" = true WHERE "id" = $1::uuid`, fx.userId);
      const perm = await tx.$queryRawUnsafe<Array<{ id: string }>>(`SELECT "id" FROM "Permission" WHERE "key" = 'billing.account.suspend'`);
      const role = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `INSERT INTO "Role" ("id","tenantId","key","name","isSystem","updatedAt") VALUES (uuidv7(), $1::uuid, $2, 'probe', false, now()) RETURNING "id"`,
        fx.P, uniq("role").replace(/-/g, "_"));
      await tx.$executeRawUnsafe(`INSERT INTO "RolePermission" ("roleId","permissionId") VALUES ($1::uuid, $2::uuid)`, role[0].id, perm[0].id);
      const m = await tx.$queryRawUnsafe<Array<{ id: string }>>(`SELECT "id" FROM "Membership" WHERE "userId" = $1::uuid`, fx.userId);
      await tx.$executeRawUnsafe(`INSERT INTO "MembershipRole" ("membershipId","roleId") VALUES ($1::uuid, $2::uuid)`, m[0].id, role[0].id);
      // FIN-TRUST-002: a grant with no TOTP, marked consumed in this transaction.
      const g = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `INSERT INTO "StepUpGrant" ("userId","sessionId","tenantId","purpose","expiresAt")
         VALUES ($1::uuid,$2::uuid,$3::uuid,'billing_account.transition', now() + interval '300 seconds') RETURNING "id"`,
        fx.userId, fx.sessionId, fx.P);
      await tx.$executeRawUnsafe(`UPDATE "StepUpGrant" SET "consumedAt" = now() WHERE "id" = $1::uuid`, g[0].id);
      const idem = uniq("idem");
      const fp = transitionFingerprint({ actorUserId: fx.userId, actorTenantId: fx.P, billingAccountId: fx.acctA1, toStatus: "SUSPENDED", reasonCode: "OPERATIONAL_HOLD" });
      const rows = await tx.$queryRawUnsafe<Array<{ transition_id: string; account_number: string; to_status: string; replayed: boolean }>>(
        `SELECT * FROM billing.billing_account_transition($1::uuid,$2::uuid,$3::uuid,$4::uuid,'SUSPENDED'::"BillingAccountStatus",'OPERATIONAL_HOLD',$5,$6)`,
        fx.userId, fx.P, g[0].id, fx.acctA1, idem, fp);
      const r = rows[0];
      // The deferred completeness check (BL010) wants the ALLOWED audit event — the runtime writes it too.
      await new FinancialAuditWriter().record(tx, {
        ctx: { userId: fx.userId, tenantId: fx.P, tenantType: "PLATFORM", membershipId: m[0].id, permissions: new Set(["billing.account.suspend"]) },
        req: { ipAddress: null, userAgent: null },
      }, {
        operation: "billing_account.transition", tenantId: fx.A, billingAccountId: fx.acctA1, permission: "billing.account.suspend",
        stepUpGrantId: g[0].id, reasonCode: "OPERATIONAL_HOLD", before: { status: "ACTIVE" },
        after: { status: "SUSPENDED", accountNumber: r.account_number },
        details: { fingerprintVersion: PROVISIONING_FINGERPRINT_VERSION, transitionId: r.transition_id },
        idempotencyKey: idem,
      });
      return { to_status: r.to_status, replayed: r.replayed };
    }).catch((e: unknown) => ({ error: sqlstate(e) }));
    // The function accepted the forged authority and grant, and every commit-time invariant
    // (incl. BL010 audit completeness) passed under SET CONSTRAINTS ALL IMMEDIATE.
    expect(result).toMatchObject({ to_status: "SUSPENDED", replayed: false });
    // Rolled back: nothing persisted.
    expect((await fix.billingAccount.findUniqueOrThrow({ where: { id: fx.acctA1 } })).status).toBe("ACTIVE");
    expect((await fix.user.findUniqueOrThrow({ where: { id: fx.userId } })).mfaEnabled).toBe(false);
  });
});
