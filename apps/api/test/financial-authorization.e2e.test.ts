import "./e2e-guard"; // INC-DB-001B: two-stage target guard — must stay the FIRST import
import { fixturePrisma } from "./fixture-db";
/**
 * Phase 13-2B, Slice S7 — trusted ledger-context minting: integration tests.
 *
 * ADR-0022 BA-09 + Amendment 8 (S7-R1..R9). Real PostgreSQL 18 through the
 * RESTRICTED runtime role (telvyn_app): FinancialAuthorizationService runs on the
 * runtime client, billing.ledger_context_authorize re-verifies in the database,
 * and the minted context is checked by LedgerPostingService. Proves:
 *   - minting only after scope, explicit permission (S1 effective set: wildcard
 *     excluded, MFA-only), step-up consumed in the same transaction, account
 *     scope, lifecycle, currency and linked ledger accounts — re-checked in the DB;
 *   - forged client-side claims (permission sets, scope, grants) are refused by
 *     the database itself;
 *   - the account lock is held for the rest of the transaction (BA-07);
 *   - same-transaction ALLOWED audit (rolls back with the caller), DENIED audit;
 *   - bound + single-use contexts: no other transaction, currency or account.
 * No posting matrix entry exists (BA-11), so the test catalog reuses existing
 * wildcard-excluded keys and no ledger transaction is posted. Fixture rows are
 * inserted by the table owner; nothing is deleted (RESTRICT FKs).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authenticator } from "otplib";
import { Currency, PrismaClient } from "@prisma/client";

process.env.NODE_ENV = "test";
process.env.APP_ENCRYPTION_KEY ??= Buffer.alloc(32, 3).toString("base64");

import { encryptSecret } from "../src/common/crypto.util";
import { loadEnv } from "../src/config/env";
import { effectivePermissions, expandGrants } from "../src/authz/authorization";
import type { TenantContext } from "../src/authz/tenant-context";
import { StepUpService } from "../src/auth/step-up.service";
import { FinancialAuditDenialRecorder, FinancialAuditWriter } from "../src/billing/financial-audit.writer";
import type { PrismaService } from "../src/infra/prisma.service";
import { runInTrackedTransaction } from "../src/infra/tracked-transaction";
import { LedgerPostingService } from "../src/billing/ledger-posting.service";
import { microsFromBigInt } from "../src/billing/money";
import {
  type FinancialOperationDescriptor,
  LEDGER_CONTEXT_MINT_OPERATION,
  LedgerContextRefusedError,
} from "../src/billing/financial-authorization.contract";
import { FinancialAuthorizationService, type FinancialCaller, type MintedLedgerContext } from "../src/billing/financial-authorization.service";
import { testAccountNumber, testFingerprint, testProvisioningKey } from "./billing-fixtures";

const fix = fixturePrisma;
const runtime = new PrismaClient(); // DATABASE_URL → telvyn_app (restricted runtime role)
const db = runtime as unknown as PrismaService;

const RUN = `s7-${Date.now().toString(36)}`;
let seq = 0;
const uniq = (p: string) => `${RUN}-${p}-${++seq}`;
const key = () => `${RUN}-idem-${++seq}-${Math.random().toString(36).slice(2, 10)}`;
const TX = { timeout: 20_000, maxWait: 10_000 };
const CLOSE = "billing.account.close";
const READ = "billing.account.read";

// Test-only descriptors: no posting permission or matrix entry exists, so they
// reuse existing explicit, wildcard-excluded keys. Validated like production.
const OP_P = "ledger_test.platform_op";
const OP_T = "ledger_test.tenant_op";
const base = { requiresMfa: true, requiresStepUp: true, idempotency: "required", audit: "same_transaction" } as const;
const CATALOG = new Map<string, FinancialOperationDescriptor>([
  [OP_P, { ...base, operation: OP_P, permission: CLOSE, actorScopes: ["PLATFORM"], allowedStatuses: ["ACTIVE", "SUSPENDED"] }],
  [OP_T, { ...base, operation: OP_T, permission: READ, actorScopes: ["TENANT"], allowedStatuses: ["ACTIVE"] }],
]);

const stepUp = new StepUpService(db, {} as never); // consume() only; issuance is S5-tested
const writer = new FinancialAuditWriter();
const denials = new FinancialAuditDenialRecorder(db);
const svc = new FinancialAuthorizationService(stepUp, writer, denials, CATALOG);
const prodSvc = new FinancialAuthorizationService(stepUp, writer, denials);
const ledger = new LedgerPostingService(db);

type TType = "PLATFORM" | "CUSTOMER" | "RESELLER";
type Status = "ACTIVE" | "SUSPENDED" | "CLOSING" | "CLOSED";

async function tenant(type: TType = "CUSTOMER") {
  return (await fix.tenant.create({ data: { slug: uniq("t"), name: "s7", type, status: "ACTIVE" } })).id;
}

interface Actor {
  caller: FinancialCaller;
  userId: string;
  tenantId: string;
  sessionId: string;
}

/** A member with an ACTIVE membership + live session. ctx.permissions is the REAL S1 derivation of its roles. */
async function actor(o: { tenantId: string; type: TType; mfa?: boolean; perms?: string[]; systemRoles?: string[]; claimed?: string[] }): Promise<Actor> {
  const mfa = o.mfa !== false;
  const user = await fix.user.create({
    data: {
      email: `${uniq("u")}@s7-ledger-context.test`,
      passwordHash: "x",
      status: "ACTIVE",
      mfaEnabled: mfa,
      mfaSecretEnc: encryptSecret(authenticator.generateSecret(), loadEnv().APP_ENCRYPTION_KEY),
    },
  });
  const m = await fix.membership.create({ data: { userId: user.id, tenantId: o.tenantId, status: "ACTIVE" } });
  const granted: string[] = [];
  const perms = o.perms ?? [];
  if (perms.length) {
    const ps = await fix.permission.findMany({ where: { key: { in: perms } } });
    expect(ps).toHaveLength(perms.length);
    const role = await fix.role.create({
      data: { tenantId: o.tenantId, key: `s7_lc_${++seq}`, name: `S7 ${seq}`, isSystem: false, permissions: { create: ps.map((p) => ({ permissionId: p.id })) } },
    });
    await fix.membershipRole.create({ data: { membershipId: m.id, roleId: role.id } });
    granted.push(...perms);
  }
  for (const k of o.systemRoles ?? []) {
    const r = await fix.role.findFirstOrThrow({ where: { tenantId: null, key: k }, include: { permissions: { include: { permission: true } } } });
    await fix.membershipRole.create({ data: { membershipId: m.id, roleId: r.id } });
    granted.push(...r.permissions.map((rp) => rp.permission.key));
  }
  const session = await fix.session.create({ data: { userId: user.id, tenantId: o.tenantId, expiresAt: new Date(Date.now() + 86_400_000) } });
  const ctx: TenantContext = {
    userId: user.id,
    tenantId: o.tenantId,
    tenantType: o.type,
    membershipId: m.id,
    permissions: o.claimed ? new Set(o.claimed) : effectivePermissions(expandGrants(granted), mfa),
  };
  return { caller: { ctx, sessionId: session.id, req: { ipAddress: null, userAgent: null } }, userId: user.id, tenantId: o.tenantId, sessionId: session.id };
}

async function grant(a: Actor, o: { purpose?: string; sessionId?: string } = {}): Promise<string> {
  const r = await fix.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "StepUpGrant" ("userId","sessionId","tenantId","purpose","expiresAt")
     VALUES ($1::uuid,$2::uuid,$3::uuid,$4, now() + interval '300 seconds') RETURNING "id"`,
    a.userId,
    o.sessionId ?? a.sessionId,
    a.tenantId,
    o.purpose ?? OP_P,
  );
  return r[0].id;
}
const consumedAt = async (id: string) =>
  (await fix.$queryRawUnsafe<Array<{ c: Date | null }>>(`SELECT "consumedAt" AS c FROM "StepUpGrant" WHERE "id"=$1::uuid`, id))[0].c;

/** An owner-inserted account (optionally with its customer_funds ledger account), moved to `status` by the owner. */
async function account(tenantId: string, o: { status?: Status; ledger?: boolean } = {}) {
  const r = await fix.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "BillingAccount"
       ("tenantId","accountNumber","label","currency","mode","isDefault","provisioningKey","provisioningFingerprint","updatedAt")
     VALUES ($1::uuid,$2,$3,'USD','PREPAID',false,$4,$5,now()) RETURNING "id"`,
    tenantId,
    testAccountNumber(),
    uniq("label"),
    testProvisioningKey(uniq("pk")),
    testFingerprint(uniq("fp")),
  );
  const id = r[0].id;
  let ledgerId: string | null = null;
  if (o.ledger !== false) {
    await fix.$transaction(async (tx) => {
      await tx.$queryRawUnsafe(`SELECT set_config('app.is_platform', 'on', true)`);
      const l = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT billing.ledger_account_open($1::uuid, $2::uuid, 'USD'::"Currency", 'customer_funds') AS id`, id, tenantId);
      ledgerId = l[0].id;
    }, TX);
  }
  if (o.status && o.status !== "ACTIVE") {
    // Through the lifecycle the owner may take directly (fixture only).
    const path: Record<Status, Status[]> = { ACTIVE: [], SUSPENDED: ["SUSPENDED"], CLOSING: ["CLOSING"], CLOSED: ["CLOSING", "CLOSED"] };
    for (const s of path[o.status]) {
      await fix.$executeRawUnsafe(`UPDATE "BillingAccount" SET "status" = $2::"BillingAccountStatus" WHERE "id" = $1::uuid`, id, s);
    }
  }
  return { id, ledgerId: ledgerId as string | null };
}

const mintEvents = (actorUserId: string, decision: "ALLOWED" | "DENIED") =>
  fix.financialAuditEvent.findMany({ where: { actorUserId, operation: LEDGER_CONTEXT_MINT_OPERATION, decision }, orderBy: { createdAt: "asc" } });

/** Mint inside a tracked runtime transaction; `then` runs in the same transaction. */
async function mint<T = MintedLedgerContext>(
  a: Actor,
  req: { operation?: string; billingAccountId: string; stepUpGrantId: string; idempotencyKey?: string },
  then?: (m: MintedLedgerContext, tx: Parameters<Parameters<typeof runInTrackedTransaction>[1]>[0]) => Promise<T>,
  service = svc,
): Promise<T> {
  return runInTrackedTransaction(
    runtime,
    async (tx) => {
      const m = await service.mintLedgerContext(tx, a.caller, { operation: OP_P, idempotencyKey: key(), ...req });
      return then ? then(m, tx) : (m as unknown as T);
    },
    TX,
  );
}
async function refused(p: Promise<unknown>): Promise<string> {
  const e = await p.then(() => undefined, (err: unknown) => err);
  if (e instanceof LedgerContextRefusedError) return e.reason;
  throw e ?? new Error("expected a refusal, but the context was minted");
}

const fx = {} as { P: string; A: string; B: string; platform: Actor; tenantA: Actor };

beforeAll(async () => {
  await runtime.$connect();
  fx.P = await tenant("PLATFORM");
  fx.A = await tenant("CUSTOMER");
  fx.B = await tenant("RESELLER");
  fx.platform = await actor({ tenantId: fx.P, type: "PLATFORM", perms: [CLOSE] });
  fx.tenantA = await actor({ tenantId: fx.A, type: "CUSTOMER", perms: [READ] });
}, 60_000);

afterAll(async () => {
  await runtime.$disconnect();
});

describe("minting after full authorization (BA-09)", () => {
  it("a platform actor with the explicit key, MFA and a fresh grant gets a bound context for a customer account", async () => {
    const acct = await account(fx.A);
    const g = await grant(fx.platform);
    const m = await mint(fx.platform, { billingAccountId: acct.id, stepUpGrantId: g });
    expect(m.billingAccountId).toBe(acct.id);
    expect(m.tenantId).toBe(fx.A);
    expect(m.currency).toBe("USD");
    expect(m.status).toBe("ACTIVE");
    expect(m.ledgerAccountIds).toEqual([acct.ledgerId]);
    expect(m.context.owner).toEqual({ kind: "tenant", tenantId: fx.A });
    expect(m.context.actorId).toBe(fx.platform.userId);
    expect(await consumedAt(g)).not.toBeNull();
    const ev = (await mintEvents(fx.platform.userId, "ALLOWED")).find((e) => e.id === m.auditEventId);
    expect(ev).toMatchObject({ tenantId: fx.A, billingAccountId: acct.id, permission: CLOSE, stepUpGrantId: g, reasonCode: "LEDGER_CONTEXT_MINTED" });
    expect(ev?.details).toEqual({ operation: OP_P, currency: "USD", accountStatus: "ACTIVE", ledgerAccountCount: 1 });
  });

  it("a tenant actor mints for its OWN account only; another tenant's account and an unknown id are the same 404-class refusal", async () => {
    const own = await account(fx.A);
    const g1 = await grant(fx.tenantA, { purpose: OP_T });
    expect((await mint(fx.tenantA, { operation: OP_T, billingAccountId: own.id, stepUpGrantId: g1 })).tenantId).toBe(fx.A);

    const foreign = await account(fx.B);
    const g2 = await grant(fx.tenantA, { purpose: OP_T });
    expect(await refused(mint(fx.tenantA, { operation: OP_T, billingAccountId: foreign.id, stepUpGrantId: g2 }))).toBe("ACCOUNT_NOT_FOUND");
    const g3 = await grant(fx.tenantA, { purpose: OP_T });
    expect(await refused(mint(fx.tenantA, { operation: OP_T, billingAccountId: "01900000-0000-7000-8000-000000000000", stepUpGrantId: g3 }))).toBe(
      "ACCOUNT_NOT_FOUND",
    );
    // The refusal rolled back the caller transaction, so the grant is NOT spent.
    expect(await consumedAt(g2)).toBeNull();
    const denied = await mintEvents(fx.tenantA.userId, "DENIED");
    expect(denied.map((d) => d.reasonCode)).toEqual(["ACCOUNT_NOT_FOUND", "ACCOUNT_NOT_FOUND"]);
    expect(denied[0].details).toEqual({ operation: OP_T, billingAccountId: foreign.id });
  });

  it("the account row stays locked (FOR UPDATE) until the minting transaction ends", async () => {
    const acct = await account(fx.A);
    const g = await grant(fx.platform);
    const probe = await mint(fx.platform, { billingAccountId: acct.id, stepUpGrantId: g }, async () =>
      fix.$transaction(async (tx) => {
        try {
          await tx.$queryRawUnsafe(`SELECT 1 FROM "BillingAccount" WHERE "id" = $1::uuid FOR UPDATE NOWAIT`, acct.id);
          return "NOT_LOCKED";
        } catch (e) {
          return (e as { meta?: { code?: string } }).meta?.code ?? "?";
        }
      }, TX),
    );
    expect(probe).toBe("55P03");
  });

  it("rolling the caller back rolls back the ALLOWED audit event and the grant consumption", async () => {
    const acct = await account(fx.A);
    const g = await grant(fx.platform);
    let eventId = "";
    await expect(
      mint(fx.platform, { billingAccountId: acct.id, stepUpGrantId: g }, async (m) => {
        eventId = m.auditEventId;
        throw new Error("caller rolls back");
      }),
    ).rejects.toThrow("caller rolls back");
    expect(eventId).not.toBe("");
    expect(await fix.financialAuditEvent.findUnique({ where: { id: eventId } })).toBeNull();
    expect(await consumedAt(g)).toBeNull();
  });
});

describe("authority is server-derived and re-verified in the database", () => {
  it("the production catalog refuses every operation (no approved posting-matrix entry)", async () => {
    const acct = await account(fx.A);
    const g = await grant(fx.platform);
    expect(await refused(mint(fx.platform, { billingAccountId: acct.id, stepUpGrantId: g }, undefined, prodSvc))).toBe("UNKNOWN_OPERATION");
    expect(await consumedAt(g)).toBeNull();
  });

  it("a tenant actor cannot use a platform operation, and a platform actor cannot use a tenant operation", async () => {
    const acct = await account(fx.A);
    expect(await refused(mint(fx.tenantA, { billingAccountId: acct.id, stepUpGrantId: await grant(fx.tenantA) }))).toBe("SCOPE_DENIED");
    expect(await refused(mint(fx.platform, { operation: OP_T, billingAccountId: acct.id, stepUpGrantId: await grant(fx.platform, { purpose: OP_T }) }))).toBe(
      "SCOPE_DENIED",
    );
  });

  it("wildcard roles never confer the key (owner '*' on the platform tenant)", async () => {
    const owner = await actor({ tenantId: fx.P, type: "PLATFORM", systemRoles: ["owner"] });
    expect(owner.caller.ctx.permissions.has(CLOSE)).toBe(false);
    const acct = await account(fx.A);
    expect(await refused(mint(owner, { billingAccountId: acct.id, stepUpGrantId: await grant(owner) }))).toBe("PERMISSION_DENIED");
  });

  it("a forged permission claim is refused by the database itself (LC001)", async () => {
    const forger = await actor({ tenantId: fx.P, type: "PLATFORM", systemRoles: ["owner"], claimed: [CLOSE] });
    const acct = await account(fx.A);
    const g = await grant(forger);
    expect(await refused(mint(forger, { billingAccountId: acct.id, stepUpGrantId: g }))).toBe("PERMISSION_DENIED");
    expect(await consumedAt(g)).toBeNull();
  });

  it("without MFA the explicit key is not effective, and a forged claim is refused in the database", async () => {
    const noMfa = await actor({ tenantId: fx.P, type: "PLATFORM", perms: [CLOSE], mfa: false });
    expect(noMfa.caller.ctx.permissions.has(CLOSE)).toBe(false);
    const forged = await actor({ tenantId: fx.P, type: "PLATFORM", perms: [CLOSE], mfa: false, claimed: [CLOSE] });
    const acct = await account(fx.A);
    // The step-up consume already requires an MFA-enabled user; either layer refuses.
    expect(["PERMISSION_DENIED", "STEP_UP_REQUIRED"]).toContain(await refused(mint(forged, { billingAccountId: acct.id, stepUpGrantId: await grant(forged) })));
    // The database MFA check on its own: even with a grant the runtime marks consumed
    // in this transaction (the runtime can — see the S7 step-up assessment), no MFA → LC001.
    const g = await grant(forged);
    const code = await runtime
      .$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`UPDATE "StepUpGrant" SET "consumedAt" = now() WHERE "id" = $1::uuid`, g);
        return tx.$queryRaw`SELECT * FROM billing.ledger_context_authorize(${forged.userId}::uuid, ${fx.P}::uuid, 'PLATFORM', ${CLOSE}, ${OP_P},
          ${g}::uuid, ${acct.id}::uuid, ARRAY['ACTIVE']::"BillingAccountStatus"[])`;
      }, TX)
      .then(() => "NO_ERROR", (e: { meta?: { code?: string } }) => e.meta?.code);
    expect(code).toBe("LC001");
  });

  it("a customer actor claiming the PLATFORM type is refused by the database scope check", async () => {
    const liar = await actor({ tenantId: fx.A, type: "PLATFORM", perms: [CLOSE] });
    const acct = await account(fx.B);
    expect(await refused(mint(liar, { billingAccountId: acct.id, stepUpGrantId: await grant(liar) }))).toBe("PERMISSION_DENIED");
  });

  it("step-up: a missing, wrong-purpose, foreign-session or already-used grant is refused", async () => {
    const acct = await account(fx.A);
    expect(await refused(mint(fx.platform, { billingAccountId: acct.id, stepUpGrantId: "01900000-0000-7000-8000-0000000000aa" }))).toBe("STEP_UP_REQUIRED");
    expect(await refused(mint(fx.platform, { billingAccountId: acct.id, stepUpGrantId: await grant(fx.platform, { purpose: OP_T }) }))).toBe(
      "STEP_UP_REQUIRED",
    );
    const other = await fix.session.create({ data: { userId: fx.platform.userId, tenantId: fx.P, expiresAt: new Date(Date.now() + 86_400_000) } });
    expect(await refused(mint(fx.platform, { billingAccountId: acct.id, stepUpGrantId: await grant(fx.platform, { sessionId: other.id }) }))).toBe(
      "STEP_UP_REQUIRED",
    );
    const g = await grant(fx.platform);
    await mint(fx.platform, { billingAccountId: acct.id, stepUpGrantId: g });
    expect(await refused(mint(fx.platform, { billingAccountId: acct.id, stepUpGrantId: g }))).toBe("STEP_UP_REQUIRED");
  });

  it("the database refuses a grant that was not consumed in the calling transaction (LC002)", async () => {
    const acct = await account(fx.A);
    const g = await grant(fx.platform);
    const code = await runtime
      .$transaction(async (tx) =>
        tx.$queryRaw`SELECT * FROM billing.ledger_context_authorize(${fx.platform.userId}::uuid, ${fx.P}::uuid, 'PLATFORM', ${CLOSE}, ${OP_P},
          ${g}::uuid, ${acct.id}::uuid, ARRAY['ACTIVE']::"BillingAccountStatus"[])`, TX)
      .then(() => "NO_ERROR", (e: { meta?: { code?: string } }) => e.meta?.code);
    expect(code).toBe("LC002");
  });

  it("the database refuses CLOSED as an allowed status and a non-financial key (LC003)", async () => {
    const run = (perm: string, statuses: string) =>
      runtime
        .$transaction(async (tx) =>
          tx.$queryRawUnsafe(
            `SELECT * FROM billing.ledger_context_authorize($1::uuid,$2::uuid,'PLATFORM',$3,$4,$5::uuid,$6::uuid,$7::"BillingAccountStatus"[])`,
            fx.platform.userId, fx.P, perm, OP_P, "01900000-0000-7000-8000-0000000000ab", "01900000-0000-7000-8000-0000000000ac", statuses), TX)
        .then(() => "NO_ERROR", (e: { meta?: { code?: string } }) => e.meta?.code);
    expect(await run(CLOSE, "{ACTIVE,CLOSED}")).toBe("LC003");
    expect(await run("did.read", "{ACTIVE}")).toBe("LC003");
  });
});

describe("lifecycle, ledger linkage and locking", () => {
  it.each([["CLOSING"], ["CLOSED"]] as const)("a %s account is refused for an ACTIVE/SUSPENDED operation", async (status) => {
    const acct = await account(fx.A, { status });
    expect(await refused(mint(fx.platform, { billingAccountId: acct.id, stepUpGrantId: await grant(fx.platform) }))).toBe("ACCOUNT_STATUS_NOT_ALLOWED");
  });

  it("a SUSPENDED account is allowed when the descriptor allows it", async () => {
    const acct = await account(fx.A, { status: "SUSPENDED" });
    expect((await mint(fx.platform, { billingAccountId: acct.id, stepUpGrantId: await grant(fx.platform) })).status).toBe("SUSPENDED");
  });

  it("a concurrent lifecycle change waits for the minting transaction; the next mint sees the new status (S9)", async () => {
    const acct = await account(fx.A);
    let changed = false;
    let pending: Promise<unknown> | undefined;
    await mint(fx.platform, { billingAccountId: acct.id, stepUpGrantId: await grant(fx.platform) }, async () => {
      pending = fix
        .$executeRawUnsafe(`UPDATE "BillingAccount" SET "status" = 'CLOSING'::"BillingAccountStatus" WHERE "id" = $1::uuid`, acct.id)
        .then(() => (changed = true));
      await new Promise((r) => setTimeout(r, 400));
      expect(changed).toBe(false); // blocked by the account lock held by the minting transaction
      return undefined;
    });
    await pending;
    expect(changed).toBe(true);
    expect(await refused(mint(fx.platform, { billingAccountId: acct.id, stepUpGrantId: await grant(fx.platform) }))).toBe("ACCOUNT_STATUS_NOT_ALLOWED");
  });

  it("an account without a linked ledger account is refused", async () => {
    const acct = await account(fx.A, { ledger: false });
    expect(await refused(mint(fx.platform, { billingAccountId: acct.id, stepUpGrantId: await grant(fx.platform) }))).toBe("LEDGER_ACCOUNT_MISSING");
  });

  it("a held account lock fails closed after the 2 s lock_timeout (ACCOUNT_BUSY)", async () => {
    const acct = await account(fx.A);
    const g = await grant(fx.platform);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const holder = fix.$transaction(async (tx) => {
      await tx.$queryRawUnsafe(`SELECT 1 FROM "BillingAccount" WHERE "id" = $1::uuid FOR UPDATE`, acct.id);
      locked();
      await held;
    }, TX);
    await isLocked;
    try {
      expect(await refused(mint(fx.platform, { billingAccountId: acct.id, stepUpGrantId: g }))).toBe("ACCOUNT_BUSY");
    } finally {
      release();
      await holder;
    }
    expect(await consumedAt(g)).toBeNull();
  }, 30_000);
});

describe("bound, single-use contexts at the ledger adapter", () => {
  const legs = (a: string, b: string) => [
    { accountId: a, amountMicros: microsFromBigInt(1_000_000n) },
    { accountId: b, amountMicros: microsFromBigInt(-1_000_000n) },
  ];
  const input = (accounts: [string, string], currency: Currency = Currency.USD) => ({
    currency,
    effectiveAt: new Date(),
    idempotencyKey: key(),
    legs: legs(...accounts),
  });

  it("refuses another transaction, another currency, another account, and any second use — before ledger_post", async () => {
    const acct = await account(fx.A);
    const other = await account(fx.B);
    const L = acct.ledgerId as string;
    const X = other.ledgerId as string;
    const results = await mint(fx.platform, { billingAccountId: acct.id, stepUpGrantId: await grant(fx.platform) }, async (m) => {
      const out: string[] = [];
      const kind = (p: Promise<unknown>) => p.then(() => "POSTED", (e: { kind?: string }) => e.kind ?? "?");
      // Another (tracked) transaction.
      out.push(await runInTrackedTransaction(runtime, (tx2) => kind(ledger.postInTransaction(tx2, m.context, input([L, L]))), TX));
      return out;
    });
    expect(results).toEqual(["MISSING_AUTHORIZATION_CONTEXT"]);

    for (const [label, build] of [
      ["currency", (L1: string) => input([L1, L1], Currency.EUR)],
      ["account", (L1: string) => input([L1, X])],
    ] as const) {
      const r = await mint(fx.platform, { billingAccountId: acct.id, stepUpGrantId: await grant(fx.platform) }, async (m, tx) => {
        const first = await ledger.postInTransaction(tx, m.context, build(L)).then(() => "POSTED", (e: { kind?: string }) => e.kind ?? "?");
        const second = await ledger.postInTransaction(tx, m.context, build(L)).then(() => "POSTED", (e: { kind?: string }) => e.kind ?? "?");
        return [first, second];
      });
      expect(r, label).toEqual([label === "currency" ? "CURRENCY_MISMATCH" : "OWNERSHIP_MISMATCH", "MISSING_AUTHORIZATION_CONTEXT"]);
    }
    // Nothing reached the ledger.
    const n = await fix.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT count(*)::int AS n FROM "LedgerLeg" WHERE "accountId" = ANY($1::uuid[])`, [L, X]);
    expect(n[0].n).toBe(0);
  });

  it("a context escaping its transaction cannot be used after commit", async () => {
    const acct = await account(fx.A);
    const L = acct.ledgerId as string;
    const m = await mint(fx.platform, { billingAccountId: acct.id, stepUpGrantId: await grant(fx.platform) });
    const kind = await runInTrackedTransaction(runtime, (tx) => ledger.postInTransaction(tx, m.context, input([L, L])), TX).then(
      () => "POSTED",
      (e: { kind?: string }) => e.kind ?? "?",
    );
    expect(kind).toBe("MISSING_AUTHORIZATION_CONTEXT");
  });
});
