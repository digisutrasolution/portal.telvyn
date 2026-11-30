/**
 * Phase 13-1B+C — Atomic financial ledger foundation: database integration tests.
 *
 * Exercises the real PostgreSQL 18 ledger against these identities:
 *   - the general runtime role (telvyn_app) — since Phase 13-3A it holds NO
 *     EXECUTE on billing.ledger_post (ADR-0023 TB-R2): negative probes only;
 *   - the financial identity (telvyn_finance, FINANCE_DATABASE_URL) — it may call
 *     ledger_post, whose structural/context validation (LG001..LG033) runs BEFORE
 *     the posting-authorization step, so those SQLSTATE contracts are asserted as
 *     telvyn_finance; without a same-transaction authorization it can never post
 *     (LG040);
 *   - the privileged fixture role (telvyn_migrator, via fixturePrisma) — creates
 *     accounts/tenants, drives the structural/immutability triggers by direct DML
 *     (the triggers fire for the table owner too) and, for every POSITIVE posting,
 *     creates the same-transaction LedgerPostingAuthorization and the ALLOWED audit
 *     row itself (TB-R11 owner fixtures, test/ledger-authorization-fixture.ts).
 *     Postings are tenant-owned: a platform-owned posting cannot be authorized.
 *
 * Ledger history is immutable, so tests use RUN-UNIQUE namespaces (idempotency
 * keys, account codes, tenant slugs) and never delete posted rows (§28). The
 * disposable telvyn_ledger_e2e database accumulates test rows by design.
 *
 * SQLSTATE contracts: ledger_post and the triggers raise precise codes
 * (LG0xx custom; 23xxx/42501 standard). Prisma surfaces a failed raw query as
 * PrismaClientKnownRequestError P2010 with meta.code = the PostgreSQL SQLSTATE.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { fixturePrisma } from "./fixture-db";
import {
  type FixtureAuthorization,
  auditAsOwner,
  authorizeAsOwner,
  ensureFixtureOperation,
  fixtureActor,
  fixtureBillingAccount,
} from "./ledger-authorization-fixture";

// Privileged connection (telvyn_migrator): fixtures, direct-DML trigger tests and
// owner-fixture authorization of positive postings.
const fix = fixturePrisma;
// General runtime connection (telvyn_app): negative probes only.
const app = new PrismaClient();
// Financial identity (telvyn_finance): ledger_post validation contracts + negatives.
const finance = new PrismaClient({ datasources: { db: { url: process.env.FINANCE_DATABASE_URL as string } } });
const OP = "e2e_fixture.ledger_foundation";
let ACTOR = "";
let BA_A = "";
let BA_B = "";

const RUN = `131bc-${Date.now().toString(36)}`;
const PLAT = (code: string) => `${RUN}-P-${code}`;

// ---- error assertion helpers ---------------------------------------------
// Immediate raw-query failures surface as Prisma P2010 with meta.code = the
// PostgreSQL SQLSTATE. Deferred (COMMIT-time) constraint-trigger failures surface
// as PrismaClientUnknownRequestError with no meta.code — asserted by message.
async function pgCode(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (e: unknown) {
    const err = e as { code?: string; meta?: { code?: string; message?: string }; message?: string };
    if (err.meta?.code) return err.meta.code;
    return `NO_META_CODE(${err.code ?? "?"})`;
  }
  return "NO_ERROR";
}
async function pgMsg(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (e: unknown) {
    const err = e as { meta?: { message?: string }; message?: string };
    return err.meta?.message ?? err.message ?? "";
  }
  return "NO_ERROR";
}

// ---- ledger_post caller (sets trusted session context, then posts) --------
type Ctx = { platform?: boolean; tenantId?: string; actorId?: string };
/**
 * Calls ledger_post in one transaction on `client`. With `auth` (schema owner only),
 * the same transaction first creates the posting authorization (its id goes into the
 * payload) and, after the post, the ALLOWED audit row the deferred LG041 check needs.
 */
async function post(client: PrismaClient, ctx: Ctx, payload: Record<string, unknown>, auth?: FixtureAuthorization): Promise<string> {
  return client.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(`SELECT set_config('app.is_platform', $1, true)`, ctx.platform ? "on" : "off");
    await tx.$queryRawUnsafe(`SELECT set_config('app.tenant_id', $1, true)`, ctx.tenantId ?? "");
    await tx.$queryRawUnsafe(`SELECT set_config('app.actor_id', $1, true)`, ctx.actorId ?? "");
    const body = auth ? { ...payload, authorizationId: await authorizeAsOwner(tx, auth) } : payload;
    const rows = (await tx.$queryRawUnsafe(
      `SELECT billing.ledger_post($1::jsonb) AS id`,
      JSON.stringify(body),
    )) as Array<{ id: string }>;
    if (auth) await auditAsOwner(tx, auth, rows[0].id);
    return rows[0].id;
  }, { timeout: 20_000, maxWait: 10_000 });
}
const authA = (): FixtureAuthorization => ({ operation: OP, actorUserId: ACTOR, actorTenantId: TA, tenantId: TA, billingAccountId: BA_A, currency: "USD", ledgerAccountIds: [ACC.taAsset, ACC.taLiab] });
const authB = (): FixtureAuthorization => ({ operation: OP, actorUserId: ACTOR, actorTenantId: TB, tenantId: TB, billingAccountId: BA_B, currency: "USD", ledgerAccountIds: [ACC.tbAsset, ACC.tbLiab] });
/** Owner-authorized tenant-A posting (the positive path; see header). */
const postA = (payload: Record<string, unknown>) => post(fix, { tenantId: TA, actorId: ACTOR }, payload, authA());

const EFFECTIVE = "2026-11-25T00:00:00Z";
let TA = "";
let TB = "";
const ACC: Record<string, string> = {};

async function makeAccount(opts: {
  key: string;
  tenantId: string | null;
  currency?: "USD" | "EUR";
  code: string;
  type: "ASSET" | "LIABILITY" | "REVENUE" | "EXPENSE" | "EQUITY";
  normalBalance: "DEBIT" | "CREDIT";
}) {
  const row = await fix.ledgerAccount.create({
    data: {
      tenantId: opts.tenantId,
      currency: (opts.currency ?? "USD") as "USD" | "EUR",
      code: opts.code,
      name: opts.code,
      type: opts.type,
      normalBalance: opts.normalBalance,
    },
  });
  ACC[opts.key] = row.id;
  return row.id;
}

beforeAll(async () => {
  const ta = await fix.tenant.create({ data: { slug: `${RUN}-ta`, name: `${RUN}-ta`, type: "CUSTOMER" } });
  const tb = await fix.tenant.create({ data: { slug: `${RUN}-tb`, name: `${RUN}-tb`, type: "CUSTOMER" } });
  TA = ta.id;
  TB = tb.id;
  // Platform accounts (USD + one EUR), and per-tenant liability/asset accounts.
  await makeAccount({ key: "platCashUsd", tenantId: null, code: PLAT("CASH-USD"), type: "ASSET", normalBalance: "DEBIT" });
  await makeAccount({ key: "platRevUsd", tenantId: null, code: PLAT("REV-USD"), type: "REVENUE", normalBalance: "CREDIT" });
  await makeAccount({ key: "platEur", tenantId: null, code: PLAT("CASH-EUR"), currency: "EUR", type: "ASSET", normalBalance: "DEBIT" });
  await makeAccount({ key: "taLiab", tenantId: TA, code: `${RUN}-TA-LIAB`, type: "LIABILITY", normalBalance: "CREDIT" });
  await makeAccount({ key: "taAsset", tenantId: TA, code: `${RUN}-TA-ASSET`, type: "ASSET", normalBalance: "DEBIT" });
  await makeAccount({ key: "tbLiab", tenantId: TB, code: `${RUN}-TB-LIAB`, type: "LIABILITY", normalBalance: "CREDIT" });
  await makeAccount({ key: "tbAsset", tenantId: TB, code: `${RUN}-TB-ASSET`, type: "ASSET", normalBalance: "DEBIT" });
  await ensureFixtureOperation(fix, OP);
  ACTOR = await fixtureActor(fix, RUN);
  BA_A = await fixtureBillingAccount(fix, TA, RUN);
  BA_B = await fixtureBillingAccount(fix, TB, RUN);
}, 60_000);

afterAll(async () => {
  await Promise.all([app.$disconnect(), finance.$disconnect()]);
  // Ledger rows (and the tenants/accounts they reference) are immutable / FK-RESTRICT
  // protected and are intentionally NOT deleted — telvyn_ledger_e2e is disposable.
});

// Balanced two-leg PLATFORM payload builder (validation negatives only — a
// platform-owned posting can never be authorized, see header).
function balanced(key: string, a = 1_000_000) {
  return {
    operation: OP,
    currency: "USD",
    effectiveAt: EFFECTIVE,
    idempotencyKey: key,
    // fingerprint depends on the payload (amount) so identical requests replay
    // and a changed payload under the same key is a conflict.
    requestFingerprint: `fp-${key}-${a}`,
    fingerprintVersion: 1,
    legs: [
      { accountId: ACC.platCashUsd, amountMicros: a },
      { accountId: ACC.platRevUsd, amountMicros: -a },
    ],
  };
}

// Balanced two-leg TENANT-A payload (the authorized positive path).
function tenantA(key: string, a = 1_000_000) {
  return {
    operation: OP, currency: "USD", effectiveAt: EFFECTIVE, ownerTenantId: TA, actorId: ACTOR,
    idempotencyKey: key, requestFingerprint: `fp-${key}-${a}`, fingerprintVersion: 1,
    legs: [{ accountId: ACC.taAsset, amountMicros: a }, { accountId: ACC.taLiab, amountMicros: -a }],
  };
}

// =========================================================================
describe("13-1 ledger — positive posting (owner-fixture authorization)", () => {
  it("posts a balanced tenant transaction (debit + / credit −, Σ=0)", async () => {
    const id = await postA(tenantA(`${RUN}-pos-1`));
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const legs = (await fix.$queryRawUnsafe(
      `SELECT count(*)::int n, coalesce(sum("amountMicros"::numeric),0)::text s FROM "LedgerLeg" WHERE "transactionId"=$1::uuid`,
      id,
    )) as Array<{ n: number; s: string }>;
    expect(legs[0].n).toBe(2);
    expect(legs[0].s).toBe("0");
  });

  it("posts a tenant transaction with matching session context, owned by that tenant", async () => {
    const id = await postA(tenantA(`${RUN}-pos-tenant`, 500_000));
    const r = (await fix.$queryRawUnsafe(`SELECT "ownerTenantId"::text o, "actorId"::text a FROM "LedgerTransaction" WHERE "id"=$1::uuid`, id)) as Array<{ o: string; a: string }>;
    expect(r[0]).toEqual({ o: TA, a: ACTOR });
  });

  it("accepts a balanced 4-leg transaction with large (±1e15) amounts (NUMERIC-safe)", async () => {
    const id = await postA({
      ...tenantA(`${RUN}-pos-4leg`),
      requestFingerprint: "fp-4",
      legs: [
        { accountId: ACC.taAsset, amountMicros: 1_000_000_000_000_000 },
        { accountId: ACC.taAsset, amountMicros: 1_000_000_000_000_000 },
        { accountId: ACC.taLiab, amountMicros: -1_000_000_000_000_000 },
        { accountId: ACC.taLiab, amountMicros: -1_000_000_000_000_000 },
      ],
    });
    const bal = (await fix.$queryRawUnsafe(
      `SELECT coalesce(sum("amountMicros"::numeric),0)::text s FROM "LedgerLeg" WHERE "transactionId"=$1::uuid`, id,
    )) as Array<{ s: string }>;
    expect(bal[0].s).toBe("0");
  });

  it("replays an identical idempotent request to the SAME transaction", async () => {
    const k = `${RUN}-idem-replay`;
    const a = await postA(tenantA(k));
    const b = await postA(tenantA(k));
    expect(b).toBe(a);
    const cnt = (await fix.$queryRawUnsafe(
      `SELECT count(*)::int n FROM "IdempotencyKey" WHERE "operation"=$1 AND "key"=$2`, OP, k,
    )) as Array<{ n: number }>;
    expect(cnt[0].n).toBe(1);
  });

  it("isolates idempotency per tenant namespace (same key, two tenants → two txns)", async () => {
    const k = `${RUN}-ns`;
    const ta = await postA({ ...tenantA(k, 10), requestFingerprint: "fp" });
    const tb = await post(fix, { tenantId: TB, actorId: ACTOR }, {
      operation: OP, currency: "USD", effectiveAt: EFFECTIVE, ownerTenantId: TB, actorId: ACTOR,
      idempotencyKey: k, requestFingerprint: "fp", fingerprintVersion: 1,
      legs: [{ accountId: ACC.tbAsset, amountMicros: 10 }, { accountId: ACC.tbLiab, amountMicros: -10 }],
    }, authB());
    expect(ta).not.toBe(tb);
  });
});

describe("13-1 ledger — posting validation (SQLSTATE contracts, as telvyn_finance)", () => {
  it("rejects zero legs (LG001)", async () =>
    expect(await pgCode(() => post(finance, { platform: true }, {
      operation: OP, currency: "USD", effectiveAt: EFFECTIVE, idempotencyKey: `${RUN}-z0`, requestFingerprint: "f", fingerprintVersion: 1, legs: [],
    }))).toBe("LG001"));

  it("rejects a single leg (LG001)", async () =>
    expect(await pgCode(() => post(finance, { platform: true }, {
      operation: OP, currency: "USD", effectiveAt: EFFECTIVE, idempotencyKey: `${RUN}-z1`, requestFingerprint: "f", fingerprintVersion: 1,
      legs: [{ accountId: ACC.platCashUsd, amountMicros: 10 }],
    }))).toBe("LG001"));

  it("rejects a zero-value leg (LG032)", async () =>
    expect(await pgCode(() => post(finance, { platform: true }, {
      operation: OP, currency: "USD", effectiveAt: EFFECTIVE, idempotencyKey: `${RUN}-zv`, requestFingerprint: "f", fingerprintVersion: 1,
      legs: [{ accountId: ACC.platCashUsd, amountMicros: 0 }, { accountId: ACC.platRevUsd, amountMicros: 0 }],
    }))).toBe("LG032"));

  it("rejects unbalanced legs (LG002)", async () =>
    expect(await pgCode(() => post(finance, { platform: true }, {
      operation: OP, currency: "USD", effectiveAt: EFFECTIVE, idempotencyKey: `${RUN}-ub`, requestFingerprint: "f", fingerprintVersion: 1,
      legs: [{ accountId: ACC.platCashUsd, amountMicros: 10 }, { accountId: ACC.platRevUsd, amountMicros: -9 }],
    }))).toBe("LG002"));

  it("rejects an amount above +1e15 (LG032)", async () =>
    expect(await pgCode(() => post(finance, { platform: true }, {
      operation: OP, currency: "USD", effectiveAt: EFFECTIVE, idempotencyKey: `${RUN}-ob`, requestFingerprint: "f", fingerprintVersion: 1,
      legs: [{ accountId: ACC.platCashUsd, amountMicros: 1_000_000_000_000_001 }, { accountId: ACC.platRevUsd, amountMicros: -1_000_000_000_000_001 }],
    }))).toBe("LG032"));

  it("rejects MIN-BIGINT (−2^63) (LG032)", async () => {
    const payload = `{"operation":"${OP}","currency":"USD","effectiveAt":"${EFFECTIVE}","idempotencyKey":"${RUN}-min","requestFingerprint":"f","fingerprintVersion":1,"legs":[{"accountId":"${ACC.platCashUsd}","amountMicros":-9223372036854775808},{"accountId":"${ACC.platRevUsd}","amountMicros":9223372036854775808}]}`;
    const code = await pgCode(() => finance.$transaction(async (tx) => {
      await tx.$queryRawUnsafe(`SELECT set_config('app.is_platform','on',true)`);
      await tx.$queryRawUnsafe(`SELECT billing.ledger_post($1::jsonb)`, payload);
    }));
    expect(code).toBe("LG032");
  });

  it("rejects an unknown account reference (LG033)", async () =>
    expect(await pgCode(() => post(finance, { platform: true }, {
      operation: OP, currency: "USD", effectiveAt: EFFECTIVE, idempotencyKey: `${RUN}-noacc`, requestFingerprint: "f", fingerprintVersion: 1,
      legs: [{ accountId: "00000000-0000-7000-8000-00000000dead", amountMicros: 10 }, { accountId: ACC.platRevUsd, amountMicros: -10 }],
    }))).toBe("LG033"));

  it("rejects a currency mismatch between leg account and transaction (LG003)", async () =>
    expect(await pgCode(() => post(finance, { platform: true }, {
      operation: OP, currency: "USD", effectiveAt: EFFECTIVE, idempotencyKey: `${RUN}-cur`, requestFingerprint: "f", fingerprintVersion: 1,
      legs: [{ accountId: ACC.platEur, amountMicros: 10 }, { accountId: ACC.platRevUsd, amountMicros: -10 }],
    }))).toBe("LG003"));

  it("rejects cross-tenant posting (another tenant's account) (LG004)", async () =>
    expect(await pgCode(() => post(finance, { tenantId: TA }, {
      operation: OP, currency: "USD", effectiveAt: EFFECTIVE, ownerTenantId: TA, idempotencyKey: `${RUN}-xt`, requestFingerprint: "f", fingerprintVersion: 1,
      legs: [{ accountId: ACC.taAsset, amountMicros: 10 }, { accountId: ACC.tbLiab, amountMicros: -10 }],
    }))).toBe("LG004"));

  it("rejects an empty operation (LG031)", async () =>
    expect(await pgCode(() => post(finance, { platform: true }, {
      operation: "", currency: "USD", effectiveAt: EFFECTIVE, idempotencyKey: `${RUN}-op`, requestFingerprint: "f", fingerprintVersion: 1,
      legs: [{ accountId: ACC.platCashUsd, amountMicros: 10 }, { accountId: ACC.platRevUsd, amountMicros: -10 }],
    }))).toBe("LG031"));
});

describe("13-1 ledger — authorization (trusted context, not payload)", () => {
  it("rejects a tenant posting when the session context does not match the owner (LG030)", async () =>
    expect(await pgCode(() => post(finance, { tenantId: TB }, {
      operation: OP, currency: "USD", effectiveAt: EFFECTIVE, ownerTenantId: TA, idempotencyKey: `${RUN}-imp`, requestFingerprint: "f", fingerprintVersion: 1,
      legs: [{ accountId: ACC.taAsset, amountMicros: 10 }, { accountId: ACC.taLiab, amountMicros: -10 }],
    }))).toBe("LG030"));

  it("rejects a platform posting without platform authority in the context (LG030)", async () =>
    expect(await pgCode(() => post(finance, { tenantId: TA }, balanced(`${RUN}-noplat`)))).toBe("LG030"));

  it("rejects an idempotency conflict — same key, different payload (LG020)", async () => {
    const k = `${RUN}-conflict`;
    await postA(tenantA(k, 10));
    expect(await pgCode(() => postA(tenantA(k, 20)))).toBe("LG020");
  });

  it("a structurally valid tenant posting by telvyn_finance alone is refused (LG040 — no authorization)", async () =>
    expect(await pgCode(() => post(finance, { tenantId: TA, actorId: ACTOR }, tenantA(`${RUN}-fin-noauth`)))).toBe("LG040"));
});

describe("13-1 ledger — immutability (direct DML as the table owner still fires triggers)", () => {
  let txn = "";
  let legId = "";
  beforeAll(async () => {
    txn = await postA(tenantA(`${RUN}-immutable`));
    const legs = (await fix.$queryRawUnsafe(`SELECT "id"::text FROM "LedgerLeg" WHERE "transactionId"=$1::uuid LIMIT 1`, txn)) as Array<{ id: string }>;
    legId = legs[0].id;
  });

  it("rejects UPDATE of a posted transaction (LG010)", async () =>
    expect(await pgCode(() => fix.$executeRawUnsafe(`UPDATE "LedgerTransaction" SET "operation"='x' WHERE "id"=$1::uuid`, txn))).toBe("LG010"));
  it("rejects DELETE of a posted transaction (LG010)", async () =>
    expect(await pgCode(() => fix.$executeRawUnsafe(`DELETE FROM "LedgerTransaction" WHERE "id"=$1::uuid`, txn))).toBe("LG010"));
  it("rejects UPDATE of a posted leg (LG010)", async () =>
    expect(await pgCode(() => fix.$executeRawUnsafe(`UPDATE "LedgerLeg" SET "amountMicros"=1 WHERE "id"=$1::uuid`, legId))).toBe("LG010"));
  it("rejects DELETE of a posted leg (LG010)", async () =>
    expect(await pgCode(() => fix.$executeRawUnsafe(`DELETE FROM "LedgerLeg" WHERE "id"=$1::uuid`, legId))).toBe("LG010"));
  it("rejects a late leg inserted into an existing transaction (LG010)", async () =>
    expect(await pgCode(() => fix.$executeRawUnsafe(
      `INSERT INTO "LedgerLeg"("id","transactionId","accountId","currency","amountMicros") VALUES (uuidv7(),$1::uuid,$2::uuid,'USD',5)`, txn, ACC.taAsset,
    ))).toBe("LG010"));

  it("rejects mutation of immutable account identity — currency (LG011)", async () =>
    expect(await pgCode(() => fix.$executeRawUnsafe(`UPDATE "LedgerAccount" SET "currency"='EUR' WHERE "id"=$1::uuid`, ACC.platCashUsd))).toBe("LG011"));
  it("rejects mutation of immutable account identity — type (LG011)", async () =>
    expect(await pgCode(() => fix.$executeRawUnsafe(`UPDATE "LedgerAccount" SET "type"='LIABILITY' WHERE "id"=$1::uuid`, ACC.platCashUsd))).toBe("LG011"));
  it("allows a descriptive-name update on an account", async () => {
    await fix.$executeRawUnsafe(`UPDATE "LedgerAccount" SET "name"='renamed' WHERE "id"=$1::uuid`, ACC.platRevUsd);
    const r = (await fix.$queryRawUnsafe(`SELECT "name" FROM "LedgerAccount" WHERE "id"=$1::uuid`, ACC.platRevUsd)) as Array<{ name: string }>;
    expect(r[0].name).toBe("renamed");
  });

  it("rejects UPDATE of a completed idempotency key (LG012)", async () =>
    expect(await pgCode(() => fix.$executeRawUnsafe(
      `UPDATE "IdempotencyKey" SET "requestFingerprint"='x' WHERE "operation"=$1 AND "key"=$2`, OP, `${RUN}-immutable`,
    ))).toBe("LG012"));
  it("rejects DELETE of a completed idempotency key (LG012)", async () =>
    expect(await pgCode(() => fix.$executeRawUnsafe(
      `DELETE FROM "IdempotencyKey" WHERE "operation"=$1 AND "key"=$2`, OP, `${RUN}-immutable`,
    ))).toBe("LG012"));
});

describe("13-1 ledger — deferred integrity on direct DML (COMMIT-time)", () => {
  it("rejects an incomplete idempotency claim at COMMIT (LG005 — completed without result)", async () =>
    expect(await pgMsg(() => fix.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        `INSERT INTO "IdempotencyKey"("id","tenantId","operation","key","requestFingerprint","fingerprintVersion","resultTransactionId") VALUES (uuidv7(),NULL,'fund',$1,'f',1,NULL)`,
        `${RUN}-incomplete`,
      );
      // no finalize → deferred completeness trigger must reject at COMMIT
    }))).toContain("committed without a result transaction"));

  it("rejects a header with zero legs at COMMIT (fewer than two legs); leaves no transaction", async () => {
    const before = (await fix.$queryRawUnsafe(`SELECT count(*)::int n FROM "LedgerTransaction"`)) as Array<{ n: number }>;
    const msg = await pgMsg(() => fix.$transaction(async (tx) => {
      const rows = (await tx.$queryRawUnsafe(
        `INSERT INTO "LedgerTransaction"("id","operation","ownerTenantId","currency","effectiveAt") VALUES (uuidv7(),'fund',NULL,'USD',now()) RETURNING "id"`,
      )) as Array<{ id: string }>;
      await auditAsOwner(tx, authA(), rows[0].id); // satisfy LG041 so the leg invariant is what fails
    }));
    expect(msg).toContain("fewer than two non-zero legs");
    const after = (await fix.$queryRawUnsafe(`SELECT count(*)::int n FROM "LedgerTransaction"`)) as Array<{ n: number }>;
    expect(after[0].n).toBe(before[0].n); // atomic rollback — no header escaped
  });

  it("rejects an unbalanced transaction inserted directly, at COMMIT (unbalanced)", async () =>
    expect(await pgMsg(() => fix.$transaction(async (tx) => {
      const rows = (await tx.$queryRawUnsafe(
        `INSERT INTO "LedgerTransaction"("id","operation","ownerTenantId","currency","effectiveAt") VALUES (uuidv7(),'fund',NULL,'USD',now()) RETURNING "id"`,
      )) as Array<{ id: string }>;
      const t = rows[0].id;
      await auditAsOwner(tx, authA(), t); // satisfy LG041 so the balance invariant is what fails
      await tx.$executeRawUnsafe(`INSERT INTO "LedgerLeg"("id","transactionId","accountId","currency","amountMicros") VALUES (uuidv7(),$1::uuid,$2::uuid,'USD',10)`, t, ACC.platCashUsd);
      await tx.$executeRawUnsafe(`INSERT INTO "LedgerLeg"("id","transactionId","accountId","currency","amountMicros") VALUES (uuidv7(),$1::uuid,$2::uuid,'USD',-9)`, t, ACC.platRevUsd);
    }))).toContain("unbalanced"));

  it("rejects a balanced transaction inserted directly WITHOUT audit evidence, at COMMIT (LG041, TB-R10)", async () => {
    const before = (await fix.$queryRawUnsafe(`SELECT count(*)::int n FROM "LedgerTransaction"`)) as Array<{ n: number }>;
    const msg = await pgMsg(() => fix.$transaction(async (tx) => {
      const rows = (await tx.$queryRawUnsafe(
        `INSERT INTO "LedgerTransaction"("id","operation","ownerTenantId","currency","effectiveAt") VALUES (uuidv7(),'fund',NULL,'USD',now()) RETURNING "id"`,
      )) as Array<{ id: string }>;
      const t = rows[0].id;
      await tx.$executeRawUnsafe(`INSERT INTO "LedgerLeg"("id","transactionId","accountId","currency","amountMicros") VALUES (uuidv7(),$1::uuid,$2::uuid,'USD',10)`, t, ACC.platCashUsd);
      await tx.$executeRawUnsafe(`INSERT INTO "LedgerLeg"("id","transactionId","accountId","currency","amountMicros") VALUES (uuidv7(),$1::uuid,$2::uuid,'USD',-10)`, t, ACC.platRevUsd);
    }));
    expect(msg).toContain("requires an ALLOWED financial audit event");
    const after = (await fix.$queryRawUnsafe(`SELECT count(*)::int n FROM "LedgerTransaction"`)) as Array<{ n: number }>;
    expect(after[0].n).toBe(before[0].n);
  });

  it("a DENIED audit row is not evidence: still refused at COMMIT (LG041)", async () =>
    expect(await pgMsg(() => fix.$transaction(async (tx) => {
      const rows = (await tx.$queryRawUnsafe(
        `INSERT INTO "LedgerTransaction"("id","operation","ownerTenantId","currency","effectiveAt") VALUES (uuidv7(),'fund',NULL,'USD',now()) RETURNING "id"`,
      )) as Array<{ id: string }>;
      const t = rows[0].id;
      await tx.$executeRawUnsafe(`INSERT INTO "LedgerLeg"("id","transactionId","accountId","currency","amountMicros") VALUES (uuidv7(),$1::uuid,$2::uuid,'USD',10)`, t, ACC.platCashUsd);
      await tx.$executeRawUnsafe(`INSERT INTO "LedgerLeg"("id","transactionId","accountId","currency","amountMicros") VALUES (uuidv7(),$1::uuid,$2::uuid,'USD',-10)`, t, ACC.platRevUsd);
      const a = authA();
      await tx.$executeRawUnsafe(
        `INSERT INTO "FinancialAuditEvent" ("operation","decision","actorUserId","actorTenantId","tenantId","reasonCode","ledgerTransactionId")
         VALUES ($1,'DENIED',$2::uuid,$3::uuid,$4::uuid,'E2E_FIXTURE_DENIED',$5::uuid)`, a.operation, a.actorUserId, a.actorTenantId, a.tenantId, t);
    }))).toContain("requires an ALLOWED financial audit event"));
});

describe("13-1 ledger — runtime privilege negatives (telvyn_app; 13-3A: also telvyn_finance)", () => {
  it("telvyn_app cannot execute ledger_post at all (42501, ADR-0023 TB-R2)", async () =>
    expect(await pgCode(() => post(app, { tenantId: TA, actorId: ACTOR }, tenantA(`${RUN}-app-post`)))).toBe("42501"));
  it("telvyn_finance cannot read, write, alter or replace ledger objects directly (42501)", async () => {
    for (const sql of [
      `SELECT 1 FROM "LedgerTransaction" LIMIT 1`,
      `INSERT INTO "LedgerLeg"("id","transactionId","accountId","currency","amountMicros") VALUES (uuidv7(),uuidv7(),uuidv7(),'USD',1)`,
      `DELETE FROM "LedgerTransaction"`,
      `ALTER TABLE "LedgerTransaction" DISABLE TRIGGER ALL`,
      `CREATE OR REPLACE FUNCTION billing.ledger_post(jsonb) RETURNS uuid LANGUAGE sql AS $$ SELECT uuidv7() $$`,
      `SET ROLE telvyn_ledger_fn`,
      `SET ROLE telvyn_migrator`,
    ]) {
      expect(await pgCode(() => finance.$executeRawUnsafe(sql))).toBe("42501");
    }
  });
  it("cannot SELECT a ledger base table directly (42501)", async () =>
    expect(await pgCode(() => app.$queryRawUnsafe(`SELECT 1 FROM "LedgerTransaction" LIMIT 1`))).toBe("42501"));
  it("cannot INSERT a ledger row directly (42501)", async () =>
    expect(await pgCode(() => app.$executeRawUnsafe(`INSERT INTO "LedgerLeg"("id","transactionId","accountId","currency","amountMicros") VALUES (uuidv7(),uuidv7(),uuidv7(),'USD',1)`))).toBe("42501"));
  it("cannot UPDATE a ledger row directly (42501)", async () =>
    expect(await pgCode(() => app.$executeRawUnsafe(`UPDATE "LedgerLeg" SET "amountMicros"=1`))).toBe("42501"));
  it("cannot DELETE a ledger row directly (42501)", async () =>
    expect(await pgCode(() => app.$executeRawUnsafe(`DELETE FROM "LedgerTransaction"`))).toBe("42501"));
  it("cannot TRUNCATE a ledger table (42501)", async () =>
    expect(await pgCode(() => app.$executeRawUnsafe(`TRUNCATE "LedgerLeg"`))).toBe("42501"));
  it("cannot ALTER a ledger table / disable its triggers (42501)", async () =>
    expect(await pgCode(() => app.$executeRawUnsafe(`ALTER TABLE "LedgerTransaction" DISABLE TRIGGER ALL`))).toBe("42501"));
  it("cannot replace the posting function (42501)", async () =>
    expect(await pgCode(() => app.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION billing.ledger_post(jsonb) RETURNS uuid LANGUAGE sql AS $$ SELECT uuidv7() $$`))).toBe("42501"));
  it("cannot SET ROLE to the migrator (42501)", async () =>
    expect(await pgCode(() => app.$executeRawUnsafe(`SET ROLE telvyn_migrator`))).toBe("42501"));
  it("cannot SET ROLE to the function owner (42501)", async () =>
    expect(await pgCode(() => app.$executeRawUnsafe(`SET ROLE telvyn_ledger_fn`))).toBe("42501"));
});

describe("13-1 ledger — concurrency & atomicity", () => {
  it("concurrent identical posts produce exactly one transaction", async () => {
    const k = `${RUN}-cc-same`;
    const [a, b] = await Promise.all([
      postA(tenantA(k, 7)),
      postA(tenantA(k, 7)),
    ]);
    expect(a).toBe(b);
    const cnt = (await fix.$queryRawUnsafe(`SELECT count(*)::int n FROM "IdempotencyKey" WHERE "operation"=$1 AND "key"=$2`, OP, k)) as Array<{ n: number }>;
    expect(cnt[0].n).toBe(1);
  });

  it("concurrent same-key different-payload: one commits, the other conflicts (LG020)", async () => {
    const k = `${RUN}-cc-diff`;
    const results = await Promise.allSettled([
      postA(tenantA(k, 11)),
      postA(tenantA(k, 22)),
    ]);
    const ok = results.filter((r) => r.status === "fulfilled").length;
    const rej = results.filter((r) => r.status === "rejected");
    expect(ok).toBe(1);
    expect(rej.length).toBe(1);
  });

  it("after a rolled-back claim, the same key can still be posted (new transaction)", async () => {
    const k = `${RUN}-cc-rollback`;
    // First attempt claims then forces a rollback.
    await expect(fix.$transaction(async (tx) => {
      await tx.$queryRawUnsafe(`SELECT set_config('app.tenant_id',$1,true), set_config('app.actor_id',$2,true)`, TA, ACTOR);
      const authorizationId = await authorizeAsOwner(tx, authA());
      await tx.$queryRawUnsafe(`SELECT billing.ledger_post($1::jsonb)`, JSON.stringify({ ...tenantA(k, 5), authorizationId }));
      throw new Error("force-rollback");
    })).rejects.toThrow("force-rollback");
    // Second attempt succeeds (the claim did not persist).
    const id = await postA(tenantA(k, 5));
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });
});
