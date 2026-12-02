import "./e2e-guard"; // INC-DB-001B: two-stage target guard — must stay the FIRST import
import { fixturePrisma } from "./fixture-db";
/**
 * Phase 13-3D — financial balances, transaction history and on-demand statements
 * (ADR-0027). Real PostgreSQL 18 + Redis through the HTTP API, plus direct probes with the
 * restricted runtime identities.
 *
 * Accounting:
 *   - the mandatory USD 2,500.00 example through the REAL maker-checker funding definers;
 *   - pending, rejected and cancelled funding excluded; multiple fundings; exact micros;
 *     zero balance;
 *   - opening + activity = closing; half-open UTC boundaries; identical timestamps;
 *     running balances; keyset pagination consistency;
 *   - currency separation; backdated postings; concurrent posting during statement
 *     generation.
 * Security:
 *   - governed key only (no role, wildcard or system role); MFA; revocation;
 *     suspended membership or user;
 *   - tenant isolation for accounts, transactions, cursors and funding references; no
 *     reseller subtree; platform clearing visibility;
 *   - masked projections; filter / cursor / range manipulation;
 *   - restricted database roles; platform audit; finance-service independence;
 *     capacity 503.
 *
 * Fixture postings use the schema-owner posting fixture (e2e_fixture.* operations, a
 * fixture platform counter account) so effective times can be chosen. Real fundings use
 * the 13-3C definers on the restricted identities. Every test uses fresh tenants and
 * accounts. Nothing is deleted.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { authenticator } from "otplib";
import { Currency, PrismaClient } from "@prisma/client";
import type { NestExpressApplication } from "@nestjs/platform-express";

process.env.NODE_ENV = "test";
process.env.JWT_ACCESS_SECRET ??= "test-secret-test-secret-test-secret-42";
process.env.APP_ENCRYPTION_KEY ??= Buffer.alloc(32, 3).toString("base64");

import { createApp } from "../src/main";
import { TokenService } from "../src/auth/token.service";
import { encryptSecret } from "../src/common/crypto.util";
import { loadEnv } from "../src/config/env";
import { operationDigest } from "../src/common/operation-digest";
import { CONFIRMATION_REQUIRED_PURPOSES } from "../src/billing/prepaid-funding.contract";
import { PrismaService } from "../src/infra/prisma.service";
import type { FinancePrismaService } from "../src/infra/trust-prisma.service";
import { LedgerPostingService } from "../src/billing/ledger-posting.service";
import { FinanceClient } from "../src/billing/finance.client";
import type { Micros } from "../src/billing/money";
import { testAccountNumber, testFingerprint, testProvisioningKey } from "./billing-fixtures";
import { grantFixtureAssignments, grantRoleOnly, revokeFixtureAssignments } from "./financial-permission-fixture";
import { ensureFixtureOperation, fixtureActor, ownerAuthorizedPost, type FixtureAuthorization } from "./ledger-authorization-fixture";

const fix = fixturePrisma;
const runtime = new PrismaClient(); // DATABASE_URL → telvyn_app
const authn = new PrismaClient({ datasources: { db: { url: process.env.AUTHN_DATABASE_URL as string } } });
const finance = new PrismaClient({ datasources: { db: { url: process.env.FINANCE_DATABASE_URL as string } } });
const svc = new LedgerPostingService(fix as unknown as FinancePrismaService);
let nest: NestExpressApplication;
let http: ReturnType<NestExpressApplication["getHttpServer"]>;
let tokens: TokenService;

const RUN = `bal-${Date.now().toString(36)}`;
let seq = 0;
const uniq = (p: string) => `${RUN}-${p}-${++seq}`;
const idem = () => `${RUN}-k${++seq}-${Math.random().toString(36).slice(2, 10)}`;
const bankRef = () => `B${Date.now().toString(36).toUpperCase()}${(++seq).toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
const TX = { timeout: 20_000, maxWait: 10_000 };
const BAL = "billing.balance.read";
const FUND = "billing.funding.manual";
const OP = "e2e_fixture.balance_read";
const NONE = "01960000-0000-7000-8000-00000000dead";
const today = () => new Date().toISOString().slice(0, 10);

const BALANCE_KEYS = [
  "accountNumber", "asOf", "availableToSpend", "balance", "billingAccountId", "currency", "label", "ledgerAccount",
  "mode", "outstandingExposure", "pendingFunding", "reserved", "status", "tenantId",
].sort();
const ENTRY_KEYS = [
  "amountMicros", "bankReference", "category", "currency", "effectiveAt", "fundedEffect", "operation", "recordedAt",
  "runningBalanceMicros", "runningFundedBalance", "side", "transactionId",
].sort();
const FORBIDDEN_FIELDS = /idempotency|actorUserId|actorId|grantId|fingerprint|correlation|detailsHash|requesterUserId|decidedByUserId|stepUp/i;

type Tx = Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0];
type TType = "PLATFORM" | "CUSTOMER" | "RESELLER";

function sqlstate(e: unknown): string {
  const err = e as { code?: string; meta?: { code?: string }; message?: string };
  if (err?.meta?.code) return err.meta.code;
  const m = /\b(RD00\d|FN0\d\d|FA00\d|LG0\d\d|42501|42883|23\d{3}|25006)\b/.exec(err?.message ?? "");
  return m ? m[1] : `NO_CODE(${err?.code ?? "?"}: ${(err?.message ?? "").slice(0, 160)})`;
}
async function code(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return "OK";
  } catch (e) {
    return sqlstate(e);
  }
}

// ---------------------------------------------------------------- actors
interface Actor {
  userId: string;
  tenantId: string;
  membershipId: string;
  sessionId: string;
  token: string;
}

async function tenant(type: TType = "CUSTOMER") {
  return (await fix.tenant.create({ data: { slug: uniq("t"), name: `Balance Co ${seq}`, type, status: "ACTIVE" } })).id;
}

async function actor(o: { tenantId: string; perms?: string[]; rolePerms?: string[]; systemRoles?: string[]; mfa?: boolean }): Promise<Actor> {
  const secret = authenticator.generateSecret();
  const user = await fix.user.create({
    data: {
      email: `${uniq("u")}@balance.test`,
      emailVerifiedAt: new Date(),
      passwordHash: "x",
      status: "ACTIVE",
      mfaEnabled: o.mfa !== false,
      mfaSecretEnc: encryptSecret(secret, loadEnv().APP_ENCRYPTION_KEY),
    },
  });
  const m = await fix.membership.create({ data: { userId: user.id, tenantId: o.tenantId, status: "ACTIVE" } });
  if (o.perms?.length) await grantFixtureAssignments(fix, m.id, o.perms);
  if (o.rolePerms?.length) await grantRoleOnly(fix, m.id, o.tenantId, `bal_role_${++seq}`, o.rolePerms);
  for (const k of o.systemRoles ?? []) {
    const r = await fix.role.findFirstOrThrow({ where: { tenantId: null, key: k } });
    await fix.membershipRole.create({ data: { membershipId: m.id, roleId: r.id } });
  }
  const session = await fix.session.create({ data: { userId: user.id, tenantId: o.tenantId, expiresAt: new Date(Date.now() + 86_400_000) } });
  return { userId: user.id, tenantId: o.tenantId, membershipId: m.id, sessionId: session.id, token: tokens.signAccess(user.id, session.id, o.tenantId).accessToken };
}

const get = (a: Actor, path: string) => request(http).get(path).set("Authorization", `Bearer ${a.token}`);

// ---------------------------------------------------------------- accounts
interface Acct {
  id: string;
  tenantId: string;
  accountNumber: string;
  currency: Currency;
  ledgerId: string;
}

/** A PREPAID account (owner-inserted) with its customer_funds ledger account. */
async function prepaid(tenantId: string, currency: Currency = Currency.USD): Promise<Acct> {
  const accountNumber = testAccountNumber();
  const r = await fix.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "BillingAccount" ("tenantId","accountNumber","label","currency","mode","isDefault","provisioningKey","provisioningFingerprint","updatedAt")
     VALUES ($1::uuid,$2,$3,$4::"Currency",'PREPAID',false,$5,$6,now()) RETURNING "id"`,
    tenantId,
    accountNumber,
    uniq("label").slice(0, 64),
    currency,
    testProvisioningKey(uniq("pk")),
    testFingerprint(uniq("fp")),
  );
  const id = r[0].id;
  const l = await fix.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(`SELECT set_config('app.is_platform', 'on', true)`);
    return tx.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT billing.ledger_account_open($1::uuid, $2::uuid, $3::"Currency", 'customer_funds') AS id`,
      id,
      tenantId,
      currency,
    );
  }, TX);
  return { id, tenantId, accountNumber, currency, ledgerId: l[0].id };
}

async function postpaid(tenantId: string): Promise<string> {
  const r = await fix.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "BillingAccount" ("tenantId","accountNumber","label","currency","mode","isDefault","provisioningKey","provisioningFingerprint","updatedAt")
     VALUES ($1::uuid,$2,$3,'USD','POSTPAID',false,$4,$5,now()) RETURNING "id"`,
    tenantId,
    testAccountNumber(),
    uniq("pp").slice(0, 64),
    testProvisioningKey(uniq("pk")),
    testFingerprint(uniq("fp")),
  );
  return r[0].id;
}

// ---------------------------------------------------------------- fixture postings (chosen effective time)
let ACTOR = "";
const PCASH: Partial<Record<Currency, string>> = {};

async function fixtureCounter(currency: Currency): Promise<string> {
  if (!PCASH[currency]) {
    const r = await fix.ledgerAccount.create({ data: { tenantId: null, currency, code: `${RUN}-PCASH-${currency}`, name: `${RUN} fixture clearing`, type: "ASSET", normalBalance: "DEBIT" } });
    PCASH[currency] = r.id;
  }
  return PCASH[currency] as string;
}

/** Posts `raw` micros to the account's customer_funds leg (counter leg: a fixture platform account). Negative = funds in. */
async function post(acct: Acct, raw: bigint, effectiveAt: Date): Promise<string> {
  const counter = await fixtureCounter(acct.currency);
  const a: FixtureAuthorization = {
    operation: OP,
    actorUserId: ACTOR,
    actorTenantId: acct.tenantId,
    tenantId: acct.tenantId,
    billingAccountId: acct.id,
    currency: acct.currency,
    ledgerAccountIds: [acct.ledgerId, counter],
  };
  return ownerAuthorizedPost(fix, svc, a, {
    currency: acct.currency,
    effectiveAt,
    idempotencyKey: idem(),
    legs: [
      { accountId: acct.ledgerId, amountMicros: raw as Micros },
      { accountId: counter, amountMicros: -raw as Micros },
    ],
  });
}

// ---------------------------------------------------------------- real maker-checker funding (13-3C definers)
async function boundGrant(a: Actor, purpose: string, details: Record<string, unknown>): Promise<string> {
  const od = operationDigest(purpose, details);
  return authn.$transaction(async (tx) => {
    let confirmationId: string | null = null;
    if (CONFIRMATION_REQUIRED_PURPOSES.has(purpose)) {
      const c = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `INSERT INTO "StepUpConfirmation" ("userId","sessionId","tenantId","purpose","operationDigest","codeMac","expiresAt")
         VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5,repeat('0',64), now() + interval '290 seconds') RETURNING "id"`,
        a.userId,
        a.sessionId,
        a.tenantId,
        purpose,
        od,
      );
      confirmationId = c[0].id;
      await tx.$executeRawUnsafe(`UPDATE "StepUpConfirmation" SET "attempts" = 1, "confirmedAt" = now() WHERE "id" = $1::uuid`, confirmationId);
    }
    const g = await tx.$queryRawUnsafe<Array<{ id: string }>>(
      `INSERT INTO "StepUpGrant" ("userId","sessionId","tenantId","purpose","operationDigest","confirmationId","expiresAt")
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5,$6::uuid, now() + interval '300 seconds') RETURNING "id"`,
      a.userId,
      a.sessionId,
      a.tenantId,
      purpose,
      od,
      confirmationId,
    );
    return g[0].id;
  }, TX);
}

function asFinance<T>(grantId: string, call: (tx: Tx) => Promise<T>): Promise<T> {
  return finance.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`UPDATE "StepUpGrant" SET "consumedAt" = now() WHERE "id" = $1::uuid`, grantId);
    return call(tx);
  }, TX);
}

async function fundingCreate(maker: Actor, acct: Acct, amountMinor: string) {
  const d = { billingAccountId: acct.id, currency: acct.currency, amountMinor, bankReference: bankRef(), valueDate: today(), idempotencyKey: idem() };
  const g = await boundGrant(maker, "prepaid.funding.request", d);
  const row = await asFinance(g, async (tx) =>
    (
      await tx.$queryRawUnsafe<Array<{ request_id: string; details_hash: string; status: string }>>(
        `SELECT * FROM billing.prepaid_funding_request_create($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::"Currency",$7::bigint,$8,$9::date,$10)`,
        maker.userId,
        maker.tenantId,
        maker.sessionId,
        g,
        d.billingAccountId,
        d.currency,
        d.amountMinor,
        d.bankReference,
        d.valueDate,
        d.idempotencyKey,
      )
    )[0],
  );
  expect(row.status).toBe("PENDING");
  return { requestId: row.request_id, hash: row.details_hash, bankReference: d.bankReference };
}

async function fundingApprove(checker: Actor, requestId: string, hash: string): Promise<string> {
  const g = await boundGrant(checker, "prepaid.funding.approve", { requestId, expectedDetailsHash: hash });
  const row = await asFinance(g, async (tx) =>
    (
      await tx.$queryRawUnsafe<Array<{ status: string; ledger_transaction_id: string }>>(
        `SELECT * FROM billing.prepaid_funding_request_approve($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6)`,
        checker.userId,
        checker.tenantId,
        checker.sessionId,
        g,
        requestId,
        hash,
      )
    )[0],
  );
  expect(row.status).toBe("APPROVED");
  return row.ledger_transaction_id;
}

async function fundingDecide(a: Actor, requestId: string, kind: "reject" | "cancel") {
  const purpose = `prepaid.funding.${kind}`;
  const details = kind === "reject" ? { requestId, reasonCode: "NO_FUNDS_RECEIVED" } : { requestId };
  const g = await boundGrant(a, purpose, details);
  return asFinance(g, async (tx) =>
    kind === "reject"
      ? tx.$queryRawUnsafe(`SELECT * FROM billing.prepaid_funding_request_reject($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6)`, a.userId, a.tenantId, a.sessionId, g, requestId, "NO_FUNDS_RECEIVED")
      : tx.$queryRawUnsafe(`SELECT * FROM billing.prepaid_funding_request_cancel($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid)`, a.userId, a.tenantId, a.sessionId, g, requestId),
  );
}

// ---------------------------------------------------------------- read helpers
const balanceOf = async (a: Actor, acct: string, platform = false) => {
  const res = await get(a, `${platform ? "/v1/platform" : "/v1"}/billing-accounts/${acct}/balance`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
};
const statementOf = async (a: Actor, acct: string, from: string, to: string, platform = false) => {
  const res = await get(a, `${platform ? "/v1/platform" : "/v1"}/billing-accounts/${acct}/statement?from=${from}&to=${to}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
};
async function allEntries(a: Actor, acct: string, q: string, limit: number): Promise<Array<Record<string, string>>> {
  const out: Array<Record<string, string>> = [];
  let cursor: string | null = null;
  for (let i = 0; i < 50; i++) {
    const res = await get(a, `/v1/billing-accounts/${acct}/ledger-entries?${q}&limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    out.push(...res.body.items);
    cursor = res.body.nextCursor;
    if (!cursor) return out;
  }
  throw new Error("pagination did not terminate");
}
async function platformLedger(a: Actor) {
  const res = await get(a, "/v1/platform/ledger-balances");
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as {
    platformAccounts: Array<{ code: string; rawBalanceMicros: string; currency: string }>;
    customerFundsTotals: Array<{ currency: string; rawBalanceMicros: string; accountCount: number }>;
  };
}
const cashClearing = async (a: Actor, cur: string) => BigInt((await platformLedger(a)).platformAccounts.find((p) => p.code === `cash_clearing:${cur}`)?.rawBalanceMicros ?? "0");
const customerFunds = async (a: Actor, cur: string) => BigInt((await platformLedger(a)).customerFundsTotals.find((c) => c.currency === cur)?.rawBalanceMicros ?? "0");

/** Statement invariants, recomputed independently of the API's own assertion. */
function assertStatement(s: { opening: { rawMicros: string }; debits: { rawMicros: string }; credits: { rawMicros: string }; closing: { rawMicros: string }; lines: Array<{ amountMicros: string; runningBalanceMicros: string }>; entryCount: number; linesTruncated: boolean }) {
  const o = BigInt(s.opening.rawMicros);
  const d = BigInt(s.debits.rawMicros);
  const c = BigInt(s.credits.rawMicros);
  const cl = BigInt(s.closing.rawMicros);
  expect(o + d - c).toBe(cl);
  expect(s.linesTruncated).toBe(false);
  expect(s.lines).toHaveLength(s.entryCount);
  expect(s.lines.reduce((acc, l) => acc + BigInt(l.amountMicros), 0n)).toBe(d - c);
  let run = o;
  for (const l of s.lines) {
    run += BigInt(l.amountMicros);
    expect(BigInt(l.runningBalanceMicros)).toBe(run);
  }
}

// ---------------------------------------------------------------- shared fixture
const fx = {} as { P: string };
let platformReader: Actor;
let maker: Actor;
let checker: Actor;

beforeAll(async () => {
  nest = await createApp();
  await nest.init();
  // Listen ONCE: the concurrency tests fire many requests at once (S8 lesson: ECONNRESET otherwise).
  await nest.listen(0, "127.0.0.1");
  http = nest.getHttpServer();
  tokens = nest.get(TokenService);
  await Promise.all([runtime.$connect(), authn.$connect(), finance.$connect()]);
  expect(await fix.permission.findUnique({ where: { key: BAL } }), "billing.balance.read must be seeded").not.toBeNull();
  await ensureFixtureOperation(fix, OP);
  ACTOR = await fixtureActor(fix, RUN);
  for (const c of [Currency.USD, Currency.EUR, Currency.JPY]) await fixtureCounter(c); // before any concurrent post
  fx.P = await tenant("PLATFORM");
  platformReader = await actor({ tenantId: fx.P, perms: [BAL] });
  maker = await actor({ tenantId: fx.P, perms: [FUND] });
  checker = await actor({ tenantId: fx.P, perms: [FUND] });
}, 120_000);

afterAll(async () => {
  await Promise.all([runtime.$disconnect(), authn.$disconnect(), finance.$disconnect()]);
  await nest.close();
});

// =================================================================== A. accounting
describe("A. accounting — ledger-derived, exact, sign-preserving", () => {
  it("A1 mandatory example: a real USD 2,500.00 funding → cash_clearing +2,500,000,000, customer_funds −2,500,000,000, funded +2,500.00", async () => {
    const T = await tenant();
    const acct = await prepaid(T);
    const reader = await actor({ tenantId: T, perms: [BAL] });
    const clearingBefore = await cashClearing(platformReader, "USD");
    const fundsBefore = await customerFunds(platformReader, "USD");

    const zero = await balanceOf(reader, acct.id);
    expect(Object.keys(zero).sort()).toEqual(BALANCE_KEYS);
    expect(zero.balance).toEqual({
      state: "reported",
      rawBalanceMicros: "0",
      normalBalanceMicros: "0",
      fundedBalance: { micros: "0", display: "0.00", exact: true },
      entryCount: 0,
      lastEffectiveAt: null,
    });

    const { requestId, hash, bankReference } = await fundingCreate(maker, acct, "250000");
    // PENDING: never in the balance; visible as pending on the platform path only.
    expect((await balanceOf(reader, acct.id)).balance.rawBalanceMicros).toBe("0");
    expect((await balanceOf(reader, acct.id)).pendingFunding).toEqual({ state: "not_available", reason: expect.any(String) });
    expect((await balanceOf(platformReader, acct.id, true)).pendingFunding).toEqual({
      state: "reported",
      count: 1,
      amount: { micros: "2500000000", display: "2500.00", exact: true },
      includedInBalance: false,
    });

    const txId = await fundingApprove(checker, requestId, hash);
    const after = await balanceOf(reader, acct.id);
    expect(after.ledgerAccount).toEqual({ id: acct.ledgerId, code: `customer_funds:${acct.accountNumber}`, normalBalance: "CREDIT" });
    expect(after.balance).toMatchObject({
      state: "reported",
      rawBalanceMicros: "-2500000000",
      normalBalanceMicros: "2500000000",
      fundedBalance: { micros: "2500000000", display: "2500.00", exact: true },
      entryCount: 1,
    });
    for (const k of ["availableToSpend", "reserved", "outstandingExposure"]) expect(after[k]).toEqual({ state: "not_supported", reason: expect.any(String) });
    expect((await balanceOf(platformReader, acct.id, true)).pendingFunding).toMatchObject({ state: "reported", count: 0, amount: { micros: "0" } });

    // Platform side of the same transaction, per currency (deltas: the E2E database is shared).
    expect((await cashClearing(platformReader, "USD")) - clearingBefore).toBe(2_500_000_000n);
    expect((await customerFunds(platformReader, "USD")) - fundsBefore).toBe(-2_500_000_000n);

    // History: tenant path masks the funding request id; platform path shows it.
    const h = await get(reader, `/v1/billing-accounts/${acct.id}/ledger-entries?from=${today()}&to=${today()}`);
    expect(h.status).toBe(200);
    expect(h.body.items).toHaveLength(1);
    expect(Object.keys(h.body.items[0]).sort()).toEqual(ENTRY_KEYS);
    expect(h.body.items[0]).toMatchObject({
      transactionId: txId,
      category: "FUNDING",
      operation: "prepaid.funding.manual",
      side: "CREDIT",
      amountMicros: "-2500000000",
      fundedEffect: { display: "2500.00" },
      runningBalanceMicros: "-2500000000",
      bankReference,
    });
    const ph = await get(platformReader, `/v1/platform/billing-accounts/${acct.id}/ledger-entries?from=${today()}&to=${today()}`);
    expect(ph.body.items[0].fundingRequestId).toBe(requestId);

    // Detail: the tenant sees only its own leg; the platform also sees cash_clearing.
    const d = await get(reader, `/v1/billing-accounts/${acct.id}/ledger-entries/${txId}`);
    expect(d.status).toBe(200);
    expect(d.body.legs).toEqual([{ ledgerAccountCode: `customer_funds:${acct.accountNumber}`, ledgerAccountType: "LIABILITY", amountMicros: "-2500000000", side: "CREDIT", isSubjectAccount: true }]);
    expect(d.body).not.toHaveProperty("fundingRequestId");
    expect(JSON.stringify(d.body)).not.toContain("cash_clearing");
    const pd = await get(platformReader, `/v1/platform/billing-accounts/${acct.id}/ledger-entries/${txId}`);
    expect(pd.body.legs.map((l: { ledgerAccountCode: string; amountMicros: string }) => [l.ledgerAccountCode, l.amountMicros])).toEqual([
      [`customer_funds:${acct.accountNumber}`, "-2500000000"],
      ["cash_clearing:USD", "2500000000"],
    ]);
    expect(pd.body.fundingRequestId).toBe(requestId);

    // Statement of today: 0 + 0 − 2,500,000,000 credit... closing −2,500,000,000 raw = 2,500.00 funded.
    const s = await statementOf(reader, acct.id, today(), today());
    expect(s).toMatchObject({ kind: "ON_DEMAND", currency: "USD", entryCount: 1, period: { timezone: "UTC" } });
    expect(s.opening.rawMicros).toBe("0");
    expect(s.credits).toEqual({ rawMicros: "2500000000", funded: { micros: "2500000000", display: "2500.00", exact: true } });
    expect(s.debits.rawMicros).toBe("0");
    expect(s.closing).toEqual({ rawMicros: "-2500000000", funded: { micros: "2500000000", display: "2500.00", exact: true } });
    assertStatement(s);
    expect(JSON.stringify([after, h.body, d.body, s])).not.toMatch(FORBIDDEN_FIELDS);
  });

  it("A2 rejected and cancelled funding never change a balance; multiple fundings add exactly (0.01 + 1,234.56)", async () => {
    const T = await tenant();
    const acct = await prepaid(T);
    const reader = await actor({ tenantId: T, perms: [BAL] });
    const r1 = await fundingCreate(maker, acct, "999999");
    await fundingDecide(checker, r1.requestId, "reject");
    const r2 = await fundingCreate(maker, acct, "888888");
    await fundingDecide(maker, r2.requestId, "cancel");
    expect((await balanceOf(reader, acct.id)).balance).toMatchObject({ rawBalanceMicros: "0", entryCount: 0 });
    expect((await balanceOf(platformReader, acct.id, true)).pendingFunding).toMatchObject({ count: 0 });

    const a = await fundingCreate(maker, acct, "1");
    await fundingApprove(checker, a.requestId, a.hash);
    const b = await fundingCreate(maker, acct, "123456");
    await fundingApprove(checker, b.requestId, b.hash);
    const bal = await balanceOf(reader, acct.id);
    expect(bal.balance).toMatchObject({ rawBalanceMicros: "-1234570000", normalBalanceMicros: "1234570000", fundedBalance: { display: "1234.57", exact: true }, entryCount: 2 });
    const s = await statementOf(reader, acct.id, today(), today());
    expect(s.credits.rawMicros).toBe("1234570000");
    assertStatement(s);
  });

  it("A3 a zero-balance account reports a real zero; a POSTPAID account reports not_supported (never an invented zero)", async () => {
    const T = await tenant();
    const acct = await prepaid(T);
    const pp = await postpaid(T);
    const reader = await actor({ tenantId: T, perms: [BAL] });
    const list = await get(reader, "/v1/billing-balances");
    expect(list.status).toBe(200);
    const byId = Object.fromEntries(list.body.items.map((i: { billingAccountId: string }) => [i.billingAccountId, i]));
    expect(byId[acct.id].balance).toMatchObject({ state: "reported", rawBalanceMicros: "0", entryCount: 0 });
    expect(byId[pp].balance).toEqual({ state: "not_supported", reason: expect.any(String) });
    expect(byId[pp].ledgerAccount).toBeNull();
    expect(JSON.stringify(byId[pp])).not.toMatch(/"micros":"0"|rawBalanceMicros/);
    expect((await get(reader, `/v1/billing-accounts/${acct.id}/ledger-entries?from=${today()}&to=${today()}`)).body).toEqual({ items: [], nextCursor: null });
    const s = await statementOf(reader, acct.id, today(), today());
    expect([s.opening.rawMicros, s.debits.rawMicros, s.credits.rawMicros, s.closing.rawMicros, s.entryCount]).toEqual(["0", "0", "0", "0", 0]);
    const ps = await get(reader, `/v1/billing-accounts/${pp}/statement?from=${today()}&to=${today()}`);
    expect(ps.status).toBe(404);
    expect((await get(reader, `/v1/billing-accounts/${pp}/ledger-entries?from=${today()}&to=${today()}`)).body).toEqual({ items: [], nextCursor: null });
  });

  describe("A4 statement periods, boundaries, ties, running balances, pagination", () => {
    let acct: Acct;
    let reader: Actor;
    const ids: Record<string, string> = {};
    beforeAll(async () => {
      const T = await tenant();
      acct = await prepaid(T);
      reader = await actor({ tenantId: T, perms: [BAL] });
      ids.before = await post(acct, -100_000_000n, new Date("2025-02-28T23:59:59.999Z")); // opening
      ids.start = await post(acct, -50_000_001n, new Date("2025-03-01T00:00:00.000Z")); // first instant: inside
      ids.tieA = await post(acct, 20_000_000n, new Date("2025-03-15T12:00:00.000Z")); // identical timestamps
      ids.tieB = await post(acct, -1n, new Date("2025-03-15T12:00:00.000Z"));
      ids.last = await post(acct, 30_000_000n, new Date("2025-03-31T23:59:59.999Z")); // last instant: inside
      ids.after = await post(acct, -999_000_000n, new Date("2025-04-01T00:00:00.000Z")); // endsBefore: outside
    }, 60_000);

    it("opening + debits − credits = closing, half-open UTC period, exact micros", async () => {
      const s = await statementOf(reader, acct.id, "2025-03-01", "2025-03-31");
      expect(s.period).toEqual({ from: "2025-03-01", to: "2025-03-31", timezone: "UTC", startsAt: "2025-03-01T00:00:00.000Z", endsBefore: "2025-04-01T00:00:00.000Z" });
      expect(s.opening).toEqual({ rawMicros: "-100000000", funded: { micros: "100000000", display: "100.00", exact: true } });
      expect(s.debits.rawMicros).toBe("50000000");
      expect(s.credits.rawMicros).toBe("50000002");
      expect(s.closing).toEqual({ rawMicros: "-100000002", funded: { micros: "100000002", display: "100.00", exact: false } });
      expect(s.entryCount).toBe(4);
      assertStatement(s);
      const tie = [ids.tieA, ids.tieB].sort();
      expect(s.lines.map((l: { transactionId: string }) => l.transactionId)).toEqual([ids.start, ...tie, ids.last]);
      // Consecutive periods chain: the next period opens where this one closed.
      const next = await statementOf(reader, acct.id, "2025-04-01", "2025-04-30");
      expect(next.opening.rawMicros).toBe(s.closing.rawMicros);
      expect(next.closing.rawMicros).toBe("-1099000002");
      // A single-day period at the boundary contains only that day's entries.
      const firstDay = await statementOf(reader, acct.id, "2025-03-01", "2025-03-01");
      expect(firstDay.lines.map((l: { transactionId: string }) => l.transactionId)).toEqual([ids.start]);
    });

    it("history: running balance over the whole history, deterministic tie order, ASC/DESC keyset pages are consistent", async () => {
      const q = "from=2025-03-01&to=2025-03-31";
      const full = (await get(reader, `/v1/billing-accounts/${acct.id}/ledger-entries?${q}&order=asc&limit=100`)).body.items as Array<Record<string, string>>;
      expect(full.map((e) => e.runningBalanceMicros)).toEqual(
        // Ties sort by transaction id; compute the expected running balance in that order.
        (() => {
          const amt: Record<string, bigint> = { [ids.start]: -50_000_001n, [ids.tieA]: 20_000_000n, [ids.tieB]: -1n, [ids.last]: 30_000_000n };
          let r = -100_000_000n;
          return full.map((e) => (r += amt[e.transactionId]).toString());
        })(),
      );
      for (const limit of [1, 2, 3]) {
        const asc = await allEntries(reader, acct.id, `${q}&order=asc`, limit);
        expect(asc.map((e) => e.transactionId)).toEqual(full.map((e) => e.transactionId));
        const desc = await allEntries(reader, acct.id, `${q}&order=desc`, limit);
        expect(desc.map((e) => e.transactionId)).toEqual([...full].reverse().map((e) => e.transactionId));
      }
      // Category filter narrows the rows, never the running balance.
      const other = (await get(reader, `/v1/billing-accounts/${acct.id}/ledger-entries?${q}&category=OTHER&order=asc`)).body.items;
      expect(other.map((e: Record<string, string>) => e.runningBalanceMicros)).toEqual(full.map((e) => e.runningBalanceMicros));
      expect((await get(reader, `/v1/billing-accounts/${acct.id}/ledger-entries?${q}&category=FUNDING`)).body.items).toEqual([]);
      // Default page size is 25 and the maximum is 100.
      expect((await get(reader, `/v1/billing-accounts/${acct.id}/ledger-entries?${q}&limit=101`)).status).toBe(400);
    });

    it("a backdated posting changes a regenerated statement; its recorded time shows it came later", async () => {
      const T = await tenant();
      const b = await prepaid(T);
      const r = await actor({ tenantId: T, perms: [BAL] });
      await post(b, -10_000_000n, new Date("2025-06-10T00:00:00.000Z"));
      const first = await statementOf(r, b.id, "2025-06-01", "2025-06-30");
      expect(first.closing.rawMicros).toBe("-10000000");
      const late = await post(b, -5_000_000n, new Date("2025-06-20T08:00:00.000Z"));
      const second = await statementOf(r, b.id, "2025-06-01", "2025-06-30");
      expect(second.closing.rawMicros).toBe("-15000000");
      expect(second.entryCount).toBe(2);
      const line = second.lines.find((l: { transactionId: string }) => l.transactionId === late);
      expect(Date.parse(line.recordedAt)).toBeGreaterThan(Date.parse(second.period.endsBefore));
      assertStatement(second);
      // The following period's opening moved with it.
      expect((await statementOf(r, b.id, "2025-07-01", "2025-07-31")).opening.rawMicros).toBe("-15000000");
    });
  });

  it("A5 currencies are never aggregated; multiple accounts stay separate", async () => {
    const T = await tenant();
    const usd = await prepaid(T, Currency.USD);
    const eur = await prepaid(T, Currency.EUR);
    const jpy = await prepaid(T, Currency.JPY);
    const usd2 = await prepaid(T, Currency.USD);
    const reader = await actor({ tenantId: T, perms: [BAL] });
    const eurFundsBefore = await customerFunds(platformReader, "EUR");
    await post(usd, -1_000_000n, new Date("2025-05-01T00:00:00Z"));
    await post(eur, -2_000_000n, new Date("2025-05-01T00:00:00Z"));
    await post(jpy, -1_500_500_000n, new Date("2025-05-01T00:00:00Z"));
    const e = await fundingCreate(maker, eur, "4200");
    await fundingApprove(checker, e.requestId, e.hash);
    const list = await get(reader, "/v1/billing-balances");
    const by = Object.fromEntries(list.body.items.map((i: { billingAccountId: string }) => [i.billingAccountId, i]));
    expect(list.body.items).toHaveLength(4);
    expect(by[usd.id].balance.fundedBalance).toEqual({ micros: "1000000", display: "1.00", exact: true });
    expect(by[eur.id].balance.fundedBalance).toEqual({ micros: "44000000", display: "44.00", exact: true });
    expect(by[jpy.id].balance.fundedBalance).toEqual({ micros: "1500500000", display: "1500", exact: false });
    expect(by[usd2.id].balance.rawBalanceMicros).toBe("0");
    const eurOnly = await get(reader, "/v1/billing-balances?currency=EUR");
    expect(eurOnly.body.items.map((i: { billingAccountId: string }) => i.billingAccountId)).toEqual([eur.id]);
    // Platform totals are one row per currency; EUR moved only by the EUR funding (fixture postings use fixture counters).
    const totals = (await platformLedger(platformReader)).customerFundsTotals.map((c) => c.currency);
    expect(new Set(totals).size).toBe(totals.length);
    expect((await customerFunds(platformReader, "EUR")) - eurFundsBefore).toBe(-44_000_000n);
  });

  it("A6 concurrent postings during statement generation: every statement is one consistent snapshot", async () => {
    const T = await tenant();
    const acct = await prepaid(T);
    const reader = await actor({ tenantId: T, perms: [BAL] });
    await post(acct, -7_000_000n, new Date());
    const results = await Promise.all([
      ...Array.from({ length: 8 }, (_, i) => post(acct, i % 2 === 0 ? -1_000_001n : 333_333n, new Date())),
      ...Array.from({ length: 8 }, () => get(reader, `/v1/billing-accounts/${acct.id}/statement?from=${today()}&to=${today()}`)),
    ]);
    const statements = results.slice(8) as request.Response[];
    for (const s of statements) {
      expect(s.status, JSON.stringify(s.body)).toBe(200);
      assertStatement(s.body);
    }
    const final = await statementOf(reader, acct.id, today(), today());
    expect(final.entryCount).toBe(9);
    expect(final.closing.rawMicros).toBe((-7_000_000n + 4n * -1_000_001n + 4n * 333_333n).toString());
    const bal = await balanceOf(reader, acct.id);
    expect(bal.balance.rawBalanceMicros).toBe(final.closing.rawMicros);
  });
});

// =================================================================== S. security
describe("S. security — governed authority, isolation, masking, restricted roles", () => {
  let A: string, B: string, R: string, C: string;
  let a1: Acct, b1: Acct, r1: Acct, c1: Acct;
  let readerA: Actor, readerB: Actor, readerR: Actor;
  let txA = "";
  let txB = "";
  beforeAll(async () => {
    [A, B, R, C] = await Promise.all([tenant(), tenant(), tenant("RESELLER"), tenant()]);
    a1 = await prepaid(A);
    b1 = await prepaid(B);
    r1 = await prepaid(R);
    c1 = await prepaid(C);
    txA = await post(a1, -11_000_000n, new Date("2025-08-01T00:00:00Z"));
    txB = await post(b1, -22_000_000n, new Date("2025-08-01T00:00:00Z"));
    await post(c1, -33_000_000n, new Date("2025-08-01T00:00:00Z"));
    readerA = await actor({ tenantId: A, perms: [BAL] });
    readerB = await actor({ tenantId: B, perms: [BAL] });
    readerR = await actor({ tenantId: R, perms: [BAL] });
  }, 60_000);
  const Q = "from=2025-08-01&to=2025-08-31";
  const tenantPaths = (id: string, tx = NONE) => [
    "/v1/billing-balances",
    `/v1/billing-accounts/${id}/balance`,
    `/v1/billing-accounts/${id}/ledger-entries?${Q}`,
    `/v1/billing-accounts/${id}/ledger-entries/${tx}`,
    `/v1/billing-accounts/${id}/statement?${Q}`,
  ];

  it("S1 the governed key is required: no key, S8 read keys, legacy wallet.read, custom roles, wildcards and system roles confer nothing", async () => {
    const holders = [
      await actor({ tenantId: A }),
      await actor({ tenantId: A, perms: ["billing.account.read", "billing.lifecycle.read"] }),
      await actor({ tenantId: A, rolePerms: [BAL, "wallet.read"] }),
      await actor({ tenantId: A, systemRoles: ["owner"] }), // `*`
      await actor({ tenantId: A, systemRoles: ["admin"] }),
      await actor({ tenantId: A, perms: [BAL], mfa: false }),
    ];
    for (const h of holders) for (const p of tenantPaths(a1.id, txA)) expect((await get(h, p)).status, p).toBe(403);
    const pOwner = await actor({ tenantId: fx.P, systemRoles: ["owner"] });
    expect((await get(pOwner, "/v1/platform/ledger-balances")).status).toBe(403);
    expect((await get(pOwner, "/v1/platform/billing-balances")).status).toBe(403);
    // The database re-check ignores the role grant too.
    expect(await code(() => runtime.$queryRawUnsafe(`SELECT * FROM billing.billing_account_balances_read($1::uuid,$2::uuid,'TENANT',NULL,NULL,NULL,NULL,26)`, holders[2].userId, A))).toBe("RD001");
  });

  it("S2 revocation, suspended membership and suspended user take effect immediately", async () => {
    const a = await actor({ tenantId: A, perms: [BAL] });
    expect((await get(a, `/v1/billing-accounts/${a1.id}/balance`)).status).toBe(200);
    await revokeFixtureAssignments(fix, a.membershipId, ACTOR, [BAL]);
    expect((await get(a, `/v1/billing-accounts/${a1.id}/balance`)).status).toBe(403);
    expect(await code(() => runtime.$queryRawUnsafe(`SELECT * FROM billing.billing_account_balances_read($1::uuid,$2::uuid,'TENANT',NULL,NULL,NULL,NULL,26)`, a.userId, A))).toBe("RD001");
    const m = await actor({ tenantId: A, perms: [BAL] });
    await fix.membership.update({ where: { id: m.membershipId }, data: { status: "SUSPENDED" } });
    expect([401, 403]).toContain((await get(m, `/v1/billing-accounts/${a1.id}/balance`)).status);
    const u = await actor({ tenantId: A, perms: [BAL] });
    await fix.user.update({ where: { id: u.userId }, data: { status: "DISABLED" } });
    expect([401, 403]).toContain((await get(u, `/v1/billing-accounts/${a1.id}/balance`)).status);
  });

  it("S3 cross-tenant: foreign accounts, foreign transactions and foreign cursors are indistinguishable from unknown ones", async () => {
    for (const p of [`/v1/billing-accounts/${b1.id}/balance`, `/v1/billing-accounts/${b1.id}/ledger-entries?${Q}`, `/v1/billing-accounts/${b1.id}/statement?${Q}`, `/v1/billing-accounts/${b1.id}/ledger-entries/${txB}`]) {
      const foreign = await get(readerA, p);
      const unknown = await get(readerA, p.replace(b1.id, NONE));
      expect(foreign.status, p).toBe(404);
      expect(unknown.status, p).toBe(404);
      expect(foreign.body.title).toBe(unknown.body.title);
      expect(JSON.stringify(foreign.body)).not.toContain(b1.id.slice(0, 8));
    }
    // Positive control: the "foreign" account and transaction exist and are readable by their own tenant.
    expect((await get(readerB, `/v1/billing-accounts/${b1.id}/balance`)).status).toBe(200);
    expect((await get(readerB, `/v1/billing-accounts/${a1.id}/balance`)).status).toBe(404);
    expect((await get(readerB, `/v1/billing-accounts/${b1.id}/ledger-entries/${txB}`)).status).toBe(200);
    // Another tenant's transaction id on the caller's own account: 404, nothing leaked.
    expect((await get(readerA, `/v1/billing-accounts/${a1.id}/ledger-entries/${txB}`)).status).toBe(404);
    // A foreign transaction id as a cursor yields an empty page, never foreign rows.
    const cur = await get(readerA, `/v1/billing-accounts/${a1.id}/ledger-entries?${Q}&cursor=${txB}`);
    expect(cur.status).toBe(200);
    expect(cur.body.items).toEqual([]);
    // Lists contain only the caller's own accounts.
    const list = await get(readerA, "/v1/billing-balances?limit=100");
    expect(list.body.items.map((i: { billingAccountId: string }) => i.billingAccountId)).toEqual([a1.id]);
    // A tenant filter is refused on the tenant path (and at the database: RD002).
    expect((await get(readerA, `/v1/billing-balances?tenantId=${B}`)).status).toBe(400);
    expect(await code(() => runtime.$queryRawUnsafe(`SELECT * FROM billing.billing_account_balances_read($1::uuid,$2::uuid,'TENANT',$3::uuid,NULL,NULL,NULL,26)`, readerA.userId, A, B))).toBe("RD002");
  });

  it("S4 no reseller subtree visibility: a reseller sees only its own accounts", async () => {
    const list = await get(readerR, "/v1/billing-balances?limit=100");
    expect(list.status).toBe(200);
    expect(list.body.items.map((i: { billingAccountId: string }) => i.billingAccountId)).toEqual([r1.id]);
    expect((await get(readerR, `/v1/billing-accounts/${c1.id}/balance`)).status).toBe(404);
    expect((await get(readerR, `/v1/billing-accounts/${a1.id}/statement?${Q}`)).status).toBe(404);
  });

  it("S5 platform clearing visibility and pending funding are platform-only", async () => {
    for (const a of [readerA, readerR]) {
      expect((await get(a, "/v1/platform/ledger-balances")).status).toBe(403);
      expect((await get(a, "/v1/platform/billing-balances")).status).toBe(403);
      expect((await get(a, `/v1/platform/billing-accounts/${a1.id}/balance`)).status).toBe(403);
      expect((await get(a, `/v1/platform/billing-accounts/${a1.id}/ledger-entries?${Q}`)).status).toBe(403);
    }
    expect(await code(() => runtime.$queryRawUnsafe(`SELECT * FROM billing.platform_ledger_balances_read($1::uuid,$2::uuid)`, readerA.userId, A))).toBe("RD001");
    expect(await code(() => runtime.$queryRawUnsafe(`SELECT * FROM billing.billing_account_balances_read($1::uuid,$2::uuid,'PLATFORM',NULL,NULL,NULL,NULL,26)`, readerA.userId, A))).toBe("RD001");
    const tenantView = await get(readerA, `/v1/billing-accounts/${a1.id}/balance`);
    expect(tenantView.body.pendingFunding.state).toBe("not_available");
    const detail = await get(readerA, `/v1/billing-accounts/${a1.id}/ledger-entries/${txA}`);
    expect(detail.body.legs).toHaveLength(1);
    expect(JSON.stringify(detail.body)).not.toContain(`${RUN}-PCASH`);
    // A platform member without the key is refused; with it, cross-tenant reads work and filter by tenant.
    expect((await get(await actor({ tenantId: fx.P }), "/v1/platform/ledger-balances")).status).toBe(403);
    const filtered = await get(platformReader, `/v1/platform/billing-balances?tenantId=${B}`);
    expect(filtered.body.items.map((i: { billingAccountId: string }) => i.billingAccountId)).toEqual([b1.id]);
    const pdetail = await get(platformReader, `/v1/platform/billing-accounts/${a1.id}/ledger-entries/${txA}`);
    expect(pdetail.body.legs).toHaveLength(2);
  });

  it("S6 input manipulation is refused before any read: ranges, dates, categories, cursors, limits, unknown keys", async () => {
    const base = `/v1/billing-accounts/${a1.id}`;
    for (const q of [
      "from=2024-01-01&to=2025-01-02", // 368 days
      "from=2025-01-02&to=2025-01-01", // reversed
      "from=2999-01-01&to=2999-01-02", // future
      "from=2025-02-30&to=2025-03-01", // not a date
      `from=${encodeURIComponent("2025-01-01T00:00:00Z")}&to=2025-01-02`,
      "to=2025-01-02",
      `${Q}&category=REFUND`,
      `${Q}&order=amount`,
      `${Q}&cursor=not-a-uuid`,
      `${Q}&cursor=${encodeURIComponent("1' OR '1'='1")}`,
      `${Q}&limit=0`,
      `${Q}&limit=101`,
      `${Q}&sort=amountMicros`,
      `${Q}&tenantId=${B}`,
    ]) {
      expect((await get(readerA, `${base}/ledger-entries?${q}`)).status, q).toBe(400);
    }
    expect((await get(readerA, `${base}/statement?from=2024-01-01&to=2025-01-02`)).status).toBe(400);
    expect((await get(readerA, `${base}/statement?${Q}&limit=5`)).status).toBe(400);
    expect((await get(readerA, "/v1/billing-accounts/not-a-uuid/balance")).status).toBe(400);
    expect((await get(readerA, `${base}/ledger-entries/not-a-uuid`)).status).toBe(400);
    // The database refuses an excessive range by itself (RD003) for any caller.
    expect(
      await code(() =>
        runtime.$queryRawUnsafe(
          `SELECT * FROM billing.billing_account_ledger_entries_read($1::uuid,$2::uuid,'TENANT',$3::uuid,'2024-01-01Z'::timestamptz,'2025-01-03Z'::timestamptz,NULL,'ASC',NULL,26)`,
          readerA.userId,
          A,
          a1.id,
        ),
      ),
    ).toBe("RD003");
    expect(await code(() => runtime.$queryRawUnsafe(`SELECT * FROM billing.billing_account_balances_read($1::uuid,$2::uuid,'TENANT',NULL,NULL,NULL,NULL,102)`, readerA.userId, A))).toBe("RD003");
  });

  it("S7 restricted database roles: no direct ledger or funding reads; only telvyn_app executes the read functions", async () => {
    for (const t of ['"LedgerLeg"', '"LedgerTransaction"', '"LedgerAccount"', '"PrepaidFundingRequest"']) {
      expect(await code(() => runtime.$queryRawUnsafe(`SELECT 1 FROM ${t} LIMIT 1`)), t).toBe("42501");
    }
    for (const c of [authn, finance]) {
      expect(await code(() => c.$queryRawUnsafe(`SELECT * FROM billing.platform_ledger_balances_read($1::uuid,$2::uuid)`, platformReader.userId, fx.P))).toBe("42501");
      expect(await code(() => c.$queryRawUnsafe(`SELECT * FROM billing.billing_account_balances_read($1::uuid,$2::uuid,'TENANT',NULL,NULL,NULL,NULL,26)`, readerA.userId, A))).toBe("42501");
    }
    // The read functions are READ-ONLY: inside a READ ONLY transaction they still work (no write).
    const rows = await runtime.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
      return tx.$queryRawUnsafe<unknown[]>(`SELECT * FROM billing.billing_account_balances_read($1::uuid,$2::uuid,'TENANT',NULL,NULL,NULL,NULL,26)`, readerA.userId, A);
    }, TX);
    expect(rows).toHaveLength(1);
  });

  it("S8 platform reads are audited; tenant reads are not; nothing is written to the ledger", async () => {
    const pr = await actor({ tenantId: fx.P, perms: [BAL] });
    const legsBefore = await fix.ledgerLeg.count();
    await get(pr, "/v1/platform/billing-balances");
    await get(pr, `/v1/platform/billing-accounts/${a1.id}/balance`);
    await get(pr, `/v1/platform/billing-accounts/${a1.id}/ledger-entries?${Q}`);
    await get(pr, `/v1/platform/billing-accounts/${a1.id}/ledger-entries/${txA}`);
    await get(pr, `/v1/platform/billing-accounts/${a1.id}/statement?${Q}`);
    await get(pr, "/v1/platform/ledger-balances");
    await get(pr, `/v1/platform/billing-accounts/${NONE}/balance`);
    const rows = await fix.auditLog.findMany({ where: { actorId: pr.userId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { action: true, resourceId: true, metadata: true } });
    expect(rows.map((r) => r.action)).toEqual([
      "billing_balance.list_read",
      "billing_balance.read",
      "billing_balance.entries_read",
      "billing_balance.entry_read",
      "billing_balance.statement_read",
      "platform_ledger_balance.read",
      "billing_balance.read",
    ]);
    expect(rows[6].metadata).toMatchObject({ found: false });
    const t = await actor({ tenantId: A, perms: [BAL] });
    await get(t, `/v1/billing-accounts/${a1.id}/statement?${Q}`);
    expect(await fix.auditLog.count({ where: { actorId: t.userId } })).toBe(0);
    expect(await fix.ledgerLeg.count()).toBeGreaterThanOrEqual(legsBefore); // reads never write (other suites may post concurrently)
  });

  it("S9 reads do not depend on the financial service", async () => {
    const fc = nest.get(FinanceClient);
    const spies = Object.getOwnPropertyNames(Object.getPrototypeOf(fc))
      .filter((n) => n !== "constructor" && typeof (fc as unknown as Record<string, unknown>)[n] === "function")
      .map((n) => vi.spyOn(fc as unknown as Record<string, () => unknown>, n).mockRejectedValue(new Error("finance service down")));
    try {
      for (const p of tenantPaths(a1.id, txA)) expect((await get(readerA, p)).status, p).toBe(200);
      expect((await get(platformReader, "/v1/platform/ledger-balances")).status).toBe(200);
      for (const s of spies) expect(s).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  describe("S10 capacity exhaustion → 503", () => {
    afterEach(() => vi.restoreAllMocks());
    it("a real P2028 / 57014 on any balance read is a 503 without internals; nothing is audited", async () => {
      let captured: unknown;
      try {
        await runtime.$transaction(async (tx) => {
          await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
          await tx.$executeRawUnsafe("SET LOCAL statement_timeout = 50");
          await tx.$executeRawUnsafe("SELECT pg_sleep(1)");
        }, TX);
      } catch (e) {
        captured = e;
      }
      expect(captured).toMatchObject({ code: "P2010", meta: { code: "57014" } });
      const prisma = nest.get(PrismaService);
      vi.spyOn(prisma, "$transaction").mockRejectedValue(captured);
      for (const p of tenantPaths(a1.id, txA)) {
        const res = await get(readerA, p);
        expect(res.status, p).toBe(503);
        expect(JSON.stringify(res.body)).not.toMatch(/P20\d\d|57014|prisma|statement_timeout|pg_sleep/i);
      }
      const pr = await actor({ tenantId: fx.P, perms: [BAL] });
      expect((await get(pr, "/v1/platform/ledger-balances")).status).toBe(503);
      expect(await fix.auditLog.count({ where: { actorId: pr.userId } })).toBe(0);
    });
  });
});
