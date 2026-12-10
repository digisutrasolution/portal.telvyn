import "./e2e-guard"; // INC-DB-001B: two-stage target guard — must stay the FIRST import
import { fixturePrisma } from "./fixture-db";
/**
 * Phase 13-3E — bank reconciliation and financial exception management (ADR-0028).
 * Real PostgreSQL 18 + Redis through the HTTP API (api → authn → finance), plus direct
 * probes with the restricted runtime identities.
 *
 *   A. the mandatory example: a REAL USD 2,500.00 maker-checker funding (13-3C definers),
 *      an independently imported USD 2,500.00 bank receipt, a maker-checker match with
 *      real TOTP step-up — and proof that no ledger posting or balance changed;
 *   B. registry and import refusals (format, duplicates, conflicts, account binding);
 *   C. matching refusals (permissions, separation of duties, stale evidence, ledger
 *      verification, invariants, reference review, one-to-one, proposer eligibility;
 *      C9: segregation of duties at the database boundary — direct definer calls,
 *      concurrent attempts and revoked authority);
 *   D. reopen and exceptions (maker-checker, explained receipts);
 *   E. audit (ALLOWED by the definers, DENIED by the service) and restricted identities;
 *   F. concurrency (double proposal, double import, confirm vs reject);
 *   G. capacity (a 2,000-row statement, the maximum, within the import budget).
 *   H. atomicity (missing mandatory audit, injected rollback, lost response and safe retry).
 *
 * Holders receive the governed billing.recon.* keys through owner FIXTURE assignments
 * (E2E-marked database only). Every test uses fresh members, accounts and references.
 * Nothing is deleted. Value dates are randomized inside the funding window so unrelated
 * suites' USD 2,500.00 fundings never make a candidate AMBIGUOUS.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
import { testAccountNumber, testFingerprint, testProvisioningKey } from "./billing-fixtures";
import { grantFixtureAssignments, revokeFixtureAssignments } from "./financial-permission-fixture";
import { bindStepUp } from "./step-up-attestation-fixture";

const fix = fixturePrisma;
const app = new PrismaClient(); // DATABASE_URL → telvyn_app
const authn = new PrismaClient({ datasources: { db: { url: process.env.AUTHN_DATABASE_URL as string } } });
const finance = new PrismaClient({ datasources: { db: { url: process.env.FINANCE_DATABASE_URL as string } } });
let nest: NestExpressApplication;
let http: ReturnType<NestExpressApplication["getHttpServer"]>;
let tokens: TokenService;

const RUN = `br-${Date.now().toString(36)}`;
let seq = 0;
const uniq = (p: string) => `${RUN}-${p}-${++seq}`;
const idem = () => `${RUN}-k${++seq}-${Math.random().toString(36).slice(2, 10)}`;
const bankRef = () => `BR${Date.now().toString(36).toUpperCase()}${(++seq).toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
const TX = { timeout: 20_000, maxWait: 10_000 };
const BASE = "/v1/platform/bank-reconciliation";
const READ = "billing.recon.read";
const IMPORT = "billing.recon.import";
const PROPOSE = "billing.recon.propose";
const APPROVE = "billing.recon.approve";
const FUND = "billing.funding.manual";

const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const daysAgo = (n: number) => isoDay(new Date(Date.now() - n * 86_400_000));
/** A random value date 10–80 days back (inside the 90-day funding window). */
const randomValueDate = () => daysAgo(10 + Math.floor(Math.random() * 70));
/** A random amount in minor units that no other suite uses (1,000.01 … 99,999.99). */
const randomMinor = () => String(100_001 + Math.floor(Math.random() * 9_899_998));
const minorToDecimal = (minor: string) => `${minor.slice(0, -2) || "0"}.${minor.slice(-2).padStart(2, "0")}`;
/** A synthetic 22-character account identifier that never collides across runs. */
const identifier = () => `GB${String(Date.now()).slice(-10)}${String(++seq).padStart(4, "0")}${Math.floor(Math.random() * 1e6).toString().padStart(6, "0")}`;

type Tx = Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0];

function sqlstate(e: unknown): string {
  const err = e as { code?: string; meta?: { code?: string }; message?: string };
  if (err?.meta?.code) return err.meta.code;
  const m = /\b(RC0\d\d|RD00\d|FN0\d\d|FA00\d|42501|42883|23\d{3}|25006)\b/.exec(err?.message ?? "");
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

// ---------------------------------------------------------------- members
interface Member {
  userId: string;
  tenantId: string;
  membershipId: string;
  sessionId: string;
  secret: string;
  token: string;
  totp: number;
}
const fx = {} as { P: string };

async function tenant(type: "PLATFORM" | "CUSTOMER" = "CUSTOMER") {
  return (await fix.tenant.create({ data: { slug: uniq("t"), name: `Recon Co ${seq}`, type, status: "ACTIVE" } })).id;
}

async function member(keys: string[] = [], o: { tenantId?: string; mfa?: boolean } = {}): Promise<Member> {
  const tenantId = o.tenantId ?? fx.P;
  const secret = authenticator.generateSecret();
  const user = await fix.user.create({
    data: {
      email: `${uniq("u")}@recon.test`,
      emailVerifiedAt: new Date(),
      passwordHash: "x",
      status: "ACTIVE",
      mfaEnabled: o.mfa !== false,
      mfaSecretEnc: encryptSecret(secret, loadEnv().APP_ENCRYPTION_KEY),
    },
  });
  const m = await fix.membership.create({ data: { userId: user.id, tenantId, status: "ACTIVE" } });
  if (keys.length) await grantFixtureAssignments(fix, m.id, keys);
  const session = await fix.session.create({ data: { userId: user.id, tenantId, expiresAt: new Date(Date.now() + 86_400_000) } });
  return { userId: user.id, tenantId, membershipId: m.id, sessionId: session.id, secret, token: tokens.signAccess(user.id, session.id, tenantId).accessToken, totp: -1 };
}

const get = (a: Member, path: string) => request(http).get(`${BASE}${path}`).set("Authorization", `Bearer ${a.token}`);
const post = (a: Member, path: string, body: Record<string, unknown>) => request(http).post(`${BASE}${path}`).set("Authorization", `Bearer ${a.token}`).send(body);

// ---------------------------------------------------------------- step-up
type StepUp = { stepUpGrantId: string; stepUpAttestation: string };

/** Owner-inserted unused grant re-bound to exactly `details` + an in-process attestation (fixture path). */
async function grant(a: Member, purpose: string, details: Record<string, string>): Promise<StepUp> {
  const g = await fix.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "StepUpGrant" ("userId","sessionId","tenantId","purpose","expiresAt") VALUES ($1::uuid,$2::uuid,$3::uuid,$4, now() + interval '300 seconds') RETURNING "id"`,
    a.userId,
    a.sessionId,
    a.tenantId,
    purpose,
  );
  const att = await bindStepUp(fix, a, purpose, g[0].id, details);
  return { stepUpGrantId: g[0].id, stepUpAttestation: att as string };
}

function nextTotp(a: Member): string {
  if (a.totp > 1) throw new Error("at most three TOTP steps per member in one window");
  return authenticator.clone({ epoch: Date.now() + a.totp++ * 30_000 }).generate(a.secret);
}

/** The REAL issuance path: POST /v1/auth/step-up with a TOTP code (no out-of-band confirmation for bank purposes). */
async function totpStepUp(a: Member, purpose: string, operation: Record<string, string>): Promise<StepUp> {
  // nextTotp uses the previous / current / next 30 s step; the server accepts ±1 step. A code made in
  // the last moments of a step can reach the server after the boundary (then two steps old), so wait
  // for the new step instead of racing it.
  const intoStep = Date.now() % 30_000;
  if (intoStep > 27_000) await new Promise((r) => setTimeout(r, 30_100 - intoStep));
  const res = await request(http).post("/v1/auth/step-up").set("Authorization", `Bearer ${a.token}`).send({ purpose, operation, code: nextTotp(a) });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { stepUpGrantId: res.body.grantId as string, stepUpAttestation: res.body.attestation as string };
}

// ---------------------------------------------------------------- receiving accounts
interface Recv {
  id: string;
  identifier: string;
  currency: string;
  window: number;
}

async function proposeAccount(maker: Member, o: { currency?: string; identifier?: string; window?: number; label?: string; totp?: boolean } = {}) {
  const d = {
    currency: o.currency ?? "USD",
    label: o.label ?? `Operating ${seq}`,
    accountIdentifier: o.identifier ?? identifier(),
    valueDateWindowDays: String(o.window ?? 3),
  };
  const s = o.totp ? await totpStepUp(maker, "bank_recon.account.propose", d) : await grant(maker, "bank_recon.account.propose", d);
  const res = await post(maker, "/receiving-accounts", { ...d, valueDateWindowDays: Number(d.valueDateWindowDays), ...s });
  return { res, d };
}

async function decideAccount(checker: Member, id: string, hash: string, decision: "APPROVE" | "REJECT" = "APPROVE", o: { totp?: boolean } = {}) {
  const reasonCode = decision === "APPROVE" ? "ACCOUNT_VERIFIED" : "ACCOUNT_NOT_VERIFIED";
  const d = { receivingAccountId: id, decision, reasonCode, expectedDetailsHash: hash };
  const s = o.totp ? await totpStepUp(checker, "bank_recon.account.decide", d) : await grant(checker, "bank_recon.account.decide", d);
  return post(checker, `/receiving-accounts/${id}/decision`, { decision, reasonCode, expectedDetailsHash: hash, ...s });
}

/** An ACTIVE receiving account (maker proposes, a different checker approves). */
async function activeAccount(o: { currency?: string; window?: number } = {}): Promise<Recv> {
  const { res, d } = await proposeAccount(roles.maker, o);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const dec = await decideAccount(roles.checker, res.body.id, res.body.detailsHash);
  expect(dec.status, JSON.stringify(dec.body)).toBe(200);
  return { id: res.body.id, identifier: d.accountIdentifier, currency: d.currency, window: o.window ?? 3 };
}

// ---------------------------------------------------------------- statements
interface Row {
  id?: string;
  ref: string;
  value: string;
  amount: string;
  direction?: "CREDIT" | "DEBIT";
  currency?: string;
  account?: string;
  description?: string;
}
const HEADER = "bank_transaction_id,receiving_account,bank_reference,booking_date,value_date,currency,direction,amount,description";
function csv(acct: Recv, rows: Row[]): string {
  const lines = rows.map((r) =>
    [r.id ?? "", r.account ?? acct.identifier, r.ref, r.value, r.value, r.currency ?? acct.currency, r.direction ?? "CREDIT", r.amount, r.description ?? "Incoming transfer"].join(","),
  );
  return `${[HEADER, ...lines].join("\n")}\n`;
}
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

function importBody(acct: Recv, content: string, extra: Record<string, unknown> = {}) {
  return { receivingAccountId: acct.id, fileName: `${uniq("stmt")}.csv`, contentBase64: b64(content), ...extra };
}
async function importFile(a: Member, acct: Recv, content: string, extra: Record<string, unknown> = {}) {
  return post(a, "/imports", importBody(acct, content, extra));
}

async function bankTx(acct: Recv, ref: string) {
  const res = await get(roles.reader, `/transactions?receivingAccountId=${acct.id}&limit=100`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const tx = (res.body.items as Array<Record<string, unknown>>).find((t) => t.bankReference === ref);
  if (!tx) throw new Error(`no bank transaction ${ref}`);
  return tx as { id: string; state: string; amount: { micros: string }; [k: string]: unknown };
}

// ---------------------------------------------------------------- funding (13-3C definers, restricted identities)
interface Acct {
  id: string;
  tenantId: string;
  accountNumber: string;
  currency: Currency;
}
async function prepaid(currency: Currency = Currency.USD): Promise<Acct> {
  const tenantId = await tenant();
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
  await fix.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(`SELECT set_config('app.is_platform', 'on', true)`);
    await tx.$queryRawUnsafe(`SELECT billing.ledger_account_open($1::uuid, $2::uuid, $3::"Currency", 'customer_funds')`, r[0].id, tenantId, currency);
  }, TX);
  return { id: r[0].id, tenantId, accountNumber, currency };
}

async function boundGrant(a: Member, purpose: string, details: Record<string, unknown>): Promise<string> {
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

interface Funding {
  id: string;
  hash: string;
  bankReference: string;
  valueDate: string;
  amountMinor: string;
  acct: Acct;
  ledgerTransactionId?: string;
}
async function fundingCreate(o: { amountMinor?: string; valueDate?: string; acct?: Acct; bankReference?: string } = {}): Promise<Funding> {
  const acct = o.acct ?? (await prepaid());
  const d = {
    billingAccountId: acct.id,
    currency: acct.currency,
    amountMinor: o.amountMinor ?? randomMinor(),
    bankReference: o.bankReference ?? bankRef(),
    valueDate: o.valueDate ?? randomValueDate(),
    idempotencyKey: idem(),
  };
  const g = await boundGrant(roles.funder, "prepaid.funding.request", d);
  const row = await asFinance(g, async (tx) =>
    (
      await tx.$queryRawUnsafe<Array<{ request_id: string; details_hash: string; status: string }>>(
        `SELECT * FROM billing.prepaid_funding_request_create($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::"Currency",$7::bigint,$8,$9::date,$10)`,
        roles.funder.userId,
        roles.funder.tenantId,
        roles.funder.sessionId,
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
  return { id: row.request_id, hash: row.details_hash, bankReference: d.bankReference, valueDate: d.valueDate, amountMinor: d.amountMinor, acct };
}
async function fundingApprove(f: Funding, approver: Member = roles.fundChecker): Promise<Funding> {
  const g = await boundGrant(approver, "prepaid.funding.approve", { requestId: f.id, expectedDetailsHash: f.hash });
  const row = await asFinance(g, async (tx) =>
    (
      await tx.$queryRawUnsafe<Array<{ status: string; ledger_transaction_id: string }>>(
        `SELECT * FROM billing.prepaid_funding_request_approve($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6)`,
        approver.userId,
        approver.tenantId,
        approver.sessionId,
        g,
        f.id,
        f.hash,
      )
    )[0],
  );
  expect(row.status).toBe("APPROVED");
  return { ...f, ledgerTransactionId: row.ledger_transaction_id };
}
const postedFunding = async (o: Parameters<typeof fundingCreate>[0] = {}) => fundingApprove(await fundingCreate(o));

/** A random funding-window value date at least 10 days from every APPROVED, unmatched USD funding of this amount. */
async function clearValueDate(amountMinor: string): Promise<string> {
  for (let i = 0; i < 50; i++) {
    const d = randomValueDate();
    const near = await fix.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT count(*)::int AS n FROM "PrepaidFundingRequest" f
        WHERE f."status" = 'APPROVED' AND f."currency" = 'USD' AND f."amountMinor" = $1::bigint
          AND abs(f."valueDate" - $2::date) <= 10
          AND NOT EXISTS (SELECT 1 FROM "ReconciliationMatch" m WHERE m."fundingRequestId" = f."id"
                            AND m."status" IN ('PROPOSED', 'CONFIRMED', 'REOPEN_PROPOSED'))`,
      amountMinor,
      d,
    );
    if (near[0].n === 0) return d;
  }
  throw new Error(`no clear value date for ${amountMinor}: too many unmatched fundings of that amount`);
}

// ---------------------------------------------------------------- matching helpers
async function proposeMatch(maker: Member, bankTransactionId: string, fundingRequestId: string, reasonCode = "EXACT_MATCH", o: { totp?: boolean; stepUp?: StepUp } = {}) {
  const d = { bankTransactionId, fundingRequestId, reasonCode };
  const s = o.stepUp ?? (o.totp ? await totpStepUp(maker, "bank_recon.match.propose", d) : await grant(maker, "bank_recon.match.propose", d));
  return post(maker, "/matches", { ...d, ...s });
}
async function decideMatch(checker: Member, matchId: string, hash: string, decision: "CONFIRM" | "REJECT" = "CONFIRM", o: { totp?: boolean } = {}) {
  const reasonCode = decision === "CONFIRM" ? "BANK_RECEIPT_VERIFIED" : "NOT_THE_SAME_PAYMENT";
  const d = { matchId, decision, reasonCode, expectedDetailsHash: hash };
  const s = o.totp ? await totpStepUp(checker, "bank_recon.match.decide", d) : await grant(checker, "bank_recon.match.decide", d);
  return post(checker, `/matches/${matchId}/decision`, { decision, reasonCode, expectedDetailsHash: hash, ...s });
}

/** A posted funding + an ACTIVE account + an imported credit that matches it exactly. */
async function exactPair(o: { amountMinor?: string; bankRef?: (f: Funding) => string; bankAmount?: string; bankValue?: (f: Funding) => string; acct?: Recv } = {}) {
  const f = await postedFunding({ amountMinor: o.amountMinor });
  const acct = o.acct ?? (await activeAccount());
  const ref = o.bankRef ? o.bankRef(f) : f.bankReference;
  const res = await importFile(roles.importer, acct, csv(acct, [{ id: uniq("bt"), ref, value: o.bankValue ? o.bankValue(f) : f.valueDate, amount: o.bankAmount ?? minorToDecimal(f.amountMinor) }]));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const tx = await bankTx(acct, ref);
  return { f, acct, tx };
}

// ---------------------------------------------------------------- counts (schema owner, raw SQL)
async function count(table: string, where = "true", ...args: unknown[]): Promise<number> {
  const r = await fix.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM "${table}" WHERE ${where}`, ...args);
  return r[0].n;
}

// ---------------------------------------------------------------- ledger probes
async function ledgerSnapshot(fundingAcct: Acct) {
  const r = await fix.$queryRawUnsafe<Array<{ txns: number; legs: number; clearing: string; customer: string }>>(
    `SELECT (SELECT count(*)::int FROM "LedgerTransaction") AS txns,
            (SELECT count(*)::int FROM "LedgerLeg") AS legs,
            (SELECT coalesce(sum(g."amountMicros"), 0)::text FROM "LedgerLeg" g JOIN "LedgerAccount" l ON l."id" = g."accountId"
              WHERE l."code" = 'cash_clearing:' || $1 AND l."tenantId" IS NULL) AS clearing,
            (SELECT coalesce(sum(g."amountMicros"), 0)::text FROM "LedgerLeg" g JOIN "LedgerAccount" l ON l."id" = g."accountId"
              WHERE l."billingAccountId" = $2::uuid) AS customer`,
    fundingAcct.currency,
    fundingAcct.id,
  );
  return r[0];
}
async function auditOf(entityId: string) {
  return fix.$queryRawUnsafe<Array<{ operation: string; decision: string; actorUserId: string; reasonCode: string; ledgerTransactionId: string | null }>>(
    `SELECT "operation", "decision", "actorUserId"::text AS "actorUserId", "reasonCode", "ledgerTransactionId"::text AS "ledgerTransactionId"
       FROM "FinancialAuditEvent" WHERE "details" ->> 'entityId' = $1 OR "details" ->> 'matchId' = $1 ORDER BY "createdAt", "id"`,
    entityId,
  );
}
async function deniedSince(operation: string, actorUserId: string) {
  return fix.$queryRawUnsafe<Array<{ reasonCode: string }>>(
    `SELECT "reasonCode" FROM "FinancialAuditEvent" WHERE "operation" = $1 AND "decision" = 'DENIED' AND "actorUserId" = $2::uuid ORDER BY "createdAt"`,
    operation,
    actorUserId,
  );
}

// ---------------------------------------------------------------- shared fixture
const roles = {} as Record<"reader" | "importer" | "maker" | "maker2" | "checker" | "checker2" | "funder" | "fundChecker", Member>;

beforeAll(async () => {
  nest = await createApp();
  await nest.init();
  await nest.listen(0, "127.0.0.1"); // listen once: the concurrency tests fire parallel requests
  http = nest.getHttpServer();
  tokens = nest.get(TokenService);
  await Promise.all([app.$connect(), authn.$connect(), finance.$connect()]);
  for (const k of [READ, IMPORT, PROPOSE, APPROVE]) {
    expect(await fix.permission.findUnique({ where: { key: k } }), `${k} must be seeded`).not.toBeNull();
  }
  fx.P = await tenant("PLATFORM");
  roles.reader = await member([READ]);
  roles.importer = await member([READ, IMPORT]);
  roles.maker = await member([READ, PROPOSE]);
  roles.maker2 = await member([READ, PROPOSE]);
  roles.checker = await member([READ, APPROVE]);
  roles.checker2 = await member([READ, APPROVE]);
  roles.funder = await member([FUND]);
  roles.fundChecker = await member([FUND]);
  // cash_clearing:<cur> exists once a funding in that currency has posted (13-3C).
  await postedFunding();
}, 120_000);

afterAll(async () => {
  await Promise.all([app.$disconnect(), authn.$disconnect(), finance.$disconnect()]);
  await nest.close();
});

// =================================================================== A. mandatory example
describe("A. USD 2,500.00 — real funding, independent bank receipt, maker-checker match, no ledger effect", () => {
  it("A1 end to end with real TOTP step-up; the ledger and the balances are byte-for-byte unchanged", async () => {
    const maker = await member([READ, PROPOSE]);
    const checker = await member([READ, APPROVE]);
    // 1. The funding: maker-checker through the 13-3C definers → ONE ledger transaction. Other
    //    suites leave unmatched USD 2,500.00 fundings behind; the value date keeps a clear gap from
    //    them so this receipt is EXACT, never AMBIGUOUS (the classification itself is under test in C6).
    const f = await postedFunding({ amountMinor: "250000", valueDate: await clearValueDate("250000") });
    expect(f.ledgerTransactionId).toMatch(/^[0-9a-f-]{36}$/);

    // 2. The receiving account: registered by one person, approved by another (TOTP).
    const ident = identifier();
    const { res: proposed } = await proposeAccount(maker, { identifier: ident.replace(/(.{4})/g, "$1 ").trim(), totp: true });
    expect(proposed.status, JSON.stringify(proposed.body)).toBe(201);
    expect(proposed.body).toMatchObject({ status: "PENDING", accountHint: ident.slice(-4) });
    expect(JSON.stringify(proposed.body)).not.toContain(ident); // the identifier is never returned
    const approved = await decideAccount(checker, proposed.body.id, proposed.body.detailsHash, "APPROVE", { totp: true });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.status).toBe("ACTIVE");
    const acct: Recv = { id: proposed.body.id, identifier: ident, currency: "USD", window: 3 };
    const stored = await fix.$queryRawUnsafe<Array<{ fp: string; hint: string }>>(`SELECT "accountFingerprint" AS fp, "accountHint" AS hint FROM "BankReceivingAccount" WHERE "id" = $1::uuid`, acct.id);
    expect(stored[0].hint).toBe(ident.slice(-4));
    expect(stored[0].fp).not.toContain(ident);

    const before = await ledgerSnapshot(f.acct);

    // 3. The bank statement: an independent USD 2,500.00 receipt (+ one debit kept as evidence).
    const feeRef = `FEE${RUN.replace(/[^A-Za-z0-9]/g, "")}${++seq}`;
    const content = csv(acct, [
      { id: uniq("bt"), ref: f.bankReference, value: f.valueDate, amount: "2500.00", description: "Customer wire" },
      { id: uniq("bt"), ref: feeRef, value: f.valueDate, amount: "12.50", direction: "DEBIT", description: "Bank fee" },
    ]);
    const importsBefore = await count("BankStatementImport");
    const preview = await post(roles.importer, "/imports/preview", importBody(acct, content));
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body).toMatchObject({ importId: null, preview: true, rowCount: 2, newCount: 2, debitCount: 1, duplicateCount: 0, conflictCount: 0 });
    expect(await count("BankStatementImport")).toBe(importsBefore); // a preview stores nothing
    const imported = await importFile(roles.importer, acct, content, { bankOpeningBalance: "0.00", bankClosingBalance: "2487.50" });
    expect(imported.status, JSON.stringify(imported.body)).toBe(201);
    expect(imported.body).toMatchObject({ preview: false, rowCount: 2, newCount: 2, debitCount: 1, contentSha256: preview.body.contentSha256 });

    const credit = await bankTx(acct, f.bankReference);
    expect(credit.state).toBe("UNMATCHED");
    expect(credit.amount.micros).toBe("2500000000");
    expect((await bankTx(acct, feeRef)).state).toBe("EXCLUDED_DEBIT");

    // 4. Deterministic candidates: exactly this funding, EXACT, verified posting.
    const cands = await get(maker, `/transactions/${credit.id}/candidates`);
    expect(cands.status, JSON.stringify(cands.body)).toBe(200);
    const mine = (cands.body.items as Array<Record<string, unknown>>).filter((c) => c.fundingRequestId === f.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ candidateClass: "EXACT", matchable: true, postingVerified: true, ledgerTransactionId: f.ledgerTransactionId, valueDateDifferenceDays: 0 });

    // 5. Maker proposes (TOTP), a different checker confirms (TOTP).
    const p = await proposeMatch(maker, credit.id, f.id, "EXACT_MATCH", { totp: true });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    expect(p.body).toMatchObject({ status: "PROPOSED", candidateClass: "EXACT", requiresReview: false });
    expect((await bankTx(acct, f.bankReference)).state).toBe("MATCH_PROPOSED");
    const c = await decideMatch(checker, p.body.id, p.body.detailsHash, "CONFIRM", { totp: true });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(c.body).toMatchObject({ id: p.body.id, status: "CONFIRMED", ledgerTransactionId: f.ledgerTransactionId });

    // 6. Reconciled on both sides …
    expect((await bankTx(acct, f.bankReference)).state).toBe("RECONCILED");
    const fundings = await get(roles.reader, `/fundings?currency=USD&state=RECONCILED&limit=100`);
    expect((fundings.body.items as Array<{ id: string }>).some((x) => x.id === f.id)).toBe(true);
    // … and NOTHING posted: same transaction and leg counts, same cash_clearing and customer balances.
    expect(await ledgerSnapshot(f.acct)).toEqual(before);
    expect(await count("LedgerTransaction", `"id" = $1::uuid`, f.ledgerTransactionId)).toBe(1);

    // 7. Atomic ALLOWED audit for every change, bound to the actors.
    const acctAudit = await auditOf(acct.id);
    expect(acctAudit.map((x) => [x.operation, x.decision, x.actorUserId])).toEqual([
      ["bank_recon.account.propose", "ALLOWED", maker.userId],
      ["bank_recon.account.approve", "ALLOWED", checker.userId],
    ]);
    const matchAudit = await auditOf(p.body.id);
    expect(matchAudit.map((x) => [x.operation, x.decision, x.actorUserId, x.ledgerTransactionId])).toEqual([
      ["bank_recon.match.propose", "ALLOWED", maker.userId, f.ledgerTransactionId],
      ["bank_recon.match.confirm", "ALLOWED", checker.userId, f.ledgerTransactionId],
    ]);
    const hist = await get(roles.reader, `/history?entityId=${p.body.id}`);
    expect(hist.status, JSON.stringify(hist.body)).toBe(200);
    expect((hist.body.items as Array<{ operation: string }>).map((h) => h.operation)).toEqual(expect.arrayContaining(["bank_recon.match.propose", "bank_recon.match.confirm"]));

    // 8. The summary is per currency and never equates the bank with cash_clearing.
    const sum = await get(roles.reader, "/summary");
    expect(sum.status, JSON.stringify(sum.body)).toBe(200);
    const usd = (sum.body.currencies as Array<Record<string, { count: number }> & { currency: string }>).find((x) => x.currency === "USD");
    expect(usd?.reconciledReceipts.count).toBeGreaterThanOrEqual(1);
    expect(usd).toHaveProperty("cashClearingLedgerBalance");
    const listed = await get(roles.reader, `/receiving-accounts/${acct.id}`);
    expect(listed.body.latestBankReportedClosingBalance).toMatchObject({ micros: "2487500000" });
  });
});

// =================================================================== B. registry and import
describe("B. receiving accounts and statement import", () => {
  it("B1 a holder of both keys cannot approve their own registration; a stale hash is refused", async () => {
    const both = await member([READ, PROPOSE, APPROVE]);
    const { res } = await proposeAccount(both);
    expect(res.status).toBe(201);
    const self = await decideAccount(both, res.body.id, res.body.detailsHash);
    expect(self.status).toBe(403);
    expect(self.body.code).toBe("separation_of_duties");
    const stale = await decideAccount(roles.checker, res.body.id, `v1:${"0".repeat(64)}`);
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("stale_approval");
    expect(await deniedSince("bank_recon.account.decide", both.userId)).toEqual([{ reasonCode: "SEPARATION_OF_DUTIES" }]);
  });

  it("B2 duplicate registration of the same bank account is refused; a rejected one can be proposed again", async () => {
    const ident = identifier();
    const first = await proposeAccount(roles.maker, { identifier: ident });
    expect(first.res.status).toBe(201);
    const dup = await proposeAccount(roles.maker2, { identifier: ident.toLowerCase() });
    expect(dup.res.status).toBe(409);
    expect(dup.res.body.code).toBe("account_already_registered");
    expect((await decideAccount(roles.checker, first.res.body.id, first.res.body.detailsHash, "REJECT")).body.status).toBe("REJECTED");
    expect((await proposeAccount(roles.maker2, { identifier: ident })).res.status).toBe(201);
  });

  it("B3 permissions and tenancy: read-only, wrong key, customer tenant, no MFA", async () => {
    const r = await proposeAccount(roles.reader);
    expect(r.res.status).toBe(403);
    expect(r.res.body.code).toBe("permission_denied");
    const customerTenant = await tenant();
    const customer = await member([], { tenantId: customerTenant });
    expect((await get(customer, "/summary")).status).toBe(403);
    expect((await post(customer, "/exceptions", { kind: "OTHER", bankTransactionId: "01960000-0000-7000-8000-000000000001", reasonCode: "INVESTIGATION_REQUIRED" })).status).toBe(403);
    const noKey = await member([]);
    expect((await get(noKey, "/summary")).status).toBe(403);
    const noMfa = await member([READ, PROPOSE], { mfa: false });
    const m = await proposeAccount(noMfa);
    expect(m.res.status).toBe(403);
    // The approve key alone cannot propose; the propose key alone cannot import.
    expect((await proposeAccount(roles.checker)).res.status).toBe(403);
    const acct = await activeAccount();
    expect((await importFile(roles.maker, acct, csv(acct, [{ ref: bankRef(), value: daysAgo(1), amount: "1.00" }]))).status).toBe(403);
  });

  it("B4 step-up: missing, bound to other details, and replayed grants are refused", async () => {
    const d = { currency: "USD", label: "Ops", accountIdentifier: identifier(), valueDateWindowDays: "3" };
    const none = await post(roles.maker, "/receiving-accounts", { ...d, valueDateWindowDays: 3 });
    expect(none.status).toBeGreaterThanOrEqual(400);
    const other = await grant(roles.maker, "bank_recon.account.propose", { ...d, label: "Other" });
    const wrong = await post(roles.maker, "/receiving-accounts", { ...d, valueDateWindowDays: 3, ...other });
    expect(wrong.status).toBe(403);
    const s = await grant(roles.maker, "bank_recon.account.propose", d);
    expect((await post(roles.maker, "/receiving-accounts", { ...d, valueDateWindowDays: 3, ...s })).status).toBe(201);
    const replay = await post(roles.maker, "/receiving-accounts", { ...d, accountIdentifier: identifier(), valueDateWindowDays: 3, ...s });
    expect(replay.status).toBe(403);
  });

  it("B5 import needs an ACTIVE account; invalid files are refused whole with the line and column", async () => {
    const pending = await proposeAccount(roles.maker);
    const pAcct: Recv = { id: pending.res.body.id, identifier: pending.d.accountIdentifier, currency: "USD", window: 3 };
    const p = await importFile(roles.importer, pAcct, csv(pAcct, [{ ref: bankRef(), value: daysAgo(1), amount: "10.00" }]));
    expect(p.status).toBe(409);
    expect(p.body.code).toBe("account_not_available");

    const acct = await activeAccount();
    const before = await count("BankTransaction", `"receivingAccountId" = $1::uuid`, acct.id);
    const cases: Array<[string, RegExp]> = [
      [csv(acct, [{ ref: bankRef(), value: daysAgo(1), amount: "10.00" }, { ref: "=CMD()", value: daysAgo(1), amount: "1.00" }]), /line 3 \(bank_reference\)/],
      [csv(acct, [{ ref: bankRef(), value: daysAgo(1), amount: "-10.00" }]), /line 2 \(amount\)/],
      [csv(acct, [{ ref: bankRef(), value: daysAgo(-2), amount: "10.00" }]), /line 2 \((booking|value)_date\)/],
      [csv(acct, [{ ref: bankRef(), value: daysAgo(1), amount: "10.001" }]), /line 2 \(amount\)/],
      ["amount,currency\n1,USD\n", /line 1/],
    ];
    for (const [content, where] of cases) {
      const res = await importFile(roles.importer, acct, content);
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.code).toBe("invalid_file");
      expect(res.body.title).toMatch(where); // the refusal names the first problem (line, column)
    }
    // Another account's identifier or another currency inside the file.
    const foreign = await importFile(roles.importer, acct, csv(acct, [{ ref: bankRef(), value: daysAgo(1), amount: "10.00", account: identifier() }]));
    expect(foreign.status).toBe(422);
    expect(foreign.body.code).toBe("file_account_mismatch");
    const eur = await importFile(roles.importer, acct, csv(acct, [{ ref: bankRef(), value: daysAgo(1), amount: "10.00", currency: "EUR" }]));
    expect(eur.status).toBe(422);
    expect(eur.body.code).toBe("file_account_mismatch");
    // Non-canonical base64 never reaches the parser as different bytes.
    const bad = await post(roles.importer, "/imports", { receivingAccountId: acct.id, fileName: "x.csv", contentBase64: "YSxiCg=x" });
    expect([400, 422]).toContain(bad.status);
    expect(await count("BankTransaction", `"receivingAccountId" = $1::uuid`, acct.id)).toBe(before); // nothing stored
  });

  it("B6 file-level and transaction-level deduplication; a changed row with the same bank id is a conflict", async () => {
    const acct = await activeAccount();
    const id1 = uniq("bt");
    const r1 = { id: id1, ref: bankRef(), value: daysAgo(3), amount: "100.00" };
    const r2 = { id: uniq("bt"), ref: bankRef(), value: daysAgo(3), amount: "200.00" };
    const file1 = csv(acct, [r1, r2]);
    expect((await importFile(roles.importer, acct, file1)).status).toBe(201);
    const again = await importFile(roles.importer, acct, file1);
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("file_already_imported");
    // An overlapping statement: r1 and r2 again (skipped), one new row.
    const r3 = { id: uniq("bt"), ref: bankRef(), value: daysAgo(2), amount: "300.00" };
    const overlap = await importFile(roles.importer, acct, csv(acct, [r1, r2, r3]), { bankClosingBalance: "600.00" });
    expect(overlap.status, JSON.stringify(overlap.body)).toBe(201);
    expect(overlap.body).toMatchObject({ rowCount: 3, newCount: 1, duplicateCount: 2, conflictCount: 0 });
    // Same bank transaction id, different amount → kept as evidence + IDENTITY_CONFLICT on both rows.
    const conflict = await importFile(roles.importer, acct, csv(acct, [{ ...r1, amount: "101.00" }]));
    expect(conflict.status, JSON.stringify(conflict.body)).toBe(201);
    expect(conflict.body).toMatchObject({ conflictCount: 1, exceptionCount: 2 });
    const ex = await get(roles.reader, `/exceptions?kind=IDENTITY_CONFLICT&status=OPEN&limit=100`);
    const original = await bankTx(acct, r1.ref);
    expect((ex.body.items as Array<{ bankTransactionId: string }>).some((e) => e.bankTransactionId === original.id)).toBe(true);
    expect(original.state).toBe("EXCEPTION");
  });
});

// =================================================================== C. matching refusals
describe("B7. receiving-account search (13-3F, keyset)", () => {
  it("B7 search by label or hint, filters, keyset paging without gaps or repeats, literal wildcards, strict input, PLATFORM only", async () => {
    const token = `Srch${Date.now().toString(36)}${++seq}`;
    const idents = [identifier(), identifier(), identifier()];
    const proposed: Array<{ id: string; hash: string }> = [];
    for (const [i, ident] of idents.entries()) {
      const { res } = await proposeAccount(roles.maker, { identifier: ident, label: `${token} account ${i}` });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      proposed.push({ id: res.body.id, hash: res.body.detailsHash });
    }
    for (const p of proposed.slice(0, 2)) expect((await decideAccount(roles.checker, p.id, p.hash)).status).toBe(200);
    const ids = proposed.map((p) => p.id);
    const newestFirst = [...ids].sort().reverse();

    // Case-insensitive label substring; newest first; compact fields only (no identifier, fingerprint or aggregates).
    const all = await get(roles.reader, `/receiving-accounts/search?q=${token.toLowerCase()}&limit=100`);
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.items.map((x: { id: string }) => x.id)).toEqual(newestFirst);
    expect(all.body.nextCursor).toBeNull();
    expect(Object.keys(all.body.items[0]).sort()).toEqual(
      ["accountHint", "createdAt", "currency", "id", "label", "ledgerAccountCode", "status", "valueDateWindowDays"].sort(),
    );
    expect(JSON.stringify(all.body)).not.toContain(idents[0]);

    // Status and currency filters.
    const active = await get(roles.reader, `/receiving-accounts/search?q=${token}&status=ACTIVE&currency=USD`);
    expect(active.body.items.map((x: { id: string }) => x.id).sort()).toEqual(ids.slice(0, 2).sort());
    expect((await get(roles.reader, `/receiving-accounts/search?q=${token}&currency=EUR`)).body.items).toEqual([]);

    // Hint search: the last four characters of the identifier.
    const hint = idents[2].slice(-4);
    const byHint = await get(roles.reader, `/receiving-accounts/search?q=${hint}&limit=100`);
    expect(byHint.body.items.map((x: { id: string }) => x.id)).toContain(ids[2]);

    // Keyset paging with limit 1 visits each account exactly once, in order.
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 5; i++) {
      const page: request.Response = await get(roles.reader, `/receiving-accounts/search?q=${token}&limit=1${cursor ? `&cursor=${cursor}` : ""}`);
      expect(page.status).toBe(200);
      seen.push(...page.body.items.map((x: { id: string }) => x.id));
      cursor = page.body.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(newestFirst);

    // % and _ are ordinary characters, not patterns.
    expect((await get(roles.reader, `/receiving-accounts/search?q=${encodeURIComponent("%")}`)).body.items).toEqual([]);
    expect((await get(roles.reader, `/receiving-accounts/search?q=${encodeURIComponent(token + "_")}`)).body.items).toEqual([]);

    // Strict input: formula prefix, surrounding space, over-long, unknown parameter, bad status.
    for (const qs of [`q=${encodeURIComponent("=cmd")}`, `q=${encodeURIComponent(" x")}`, `q=${"a".repeat(65)}`, "foo=1", "status=CLOSED", "limit=101"]) {
      expect((await get(roles.reader, `/receiving-accounts/search?${qs}`)).status, qs).toBe(400);
    }

    // PLATFORM + billing.recon.read only; the database re-checks the actor.
    expect((await get(await member([]), "/receiving-accounts/search")).status).toBe(403);
    expect((await get(await member([], { tenantId: await tenant() }), "/receiving-accounts/search")).status).toBe(403);
    expect(
      await code(() =>
        fix.$queryRawUnsafe(`SELECT * FROM billing.bank_recon_accounts_search($1::uuid, $2::uuid, NULL, NULL, NULL, NULL, 2)`, roles.maker.userId, fx.P),
      ),
    ).toBe("42501"); // the fixture owner identity has no EXECUTE: only telvyn_app does
    // The by-id route still resolves ids (the search route is not captured by :id and vice versa).
    expect((await get(roles.reader, `/receiving-accounts/${ids[0]}`)).body.id).toBe(ids[0]);
  });
});

describe("C. matching — deterministic, one-to-one, maker-checker, ledger-verified", () => {
  it("C1 a PENDING (unposted) funding is never reconcilable", async () => {
    const f = await fundingCreate();
    const acct = await activeAccount();
    expect((await importFile(roles.importer, acct, csv(acct, [{ id: uniq("bt"), ref: f.bankReference, value: f.valueDate, amount: minorToDecimal(f.amountMinor) }]))).status).toBe(201);
    const tx = await bankTx(acct, f.bankReference);
    const cands = await get(roles.maker, `/transactions/${tx.id}/candidates`);
    expect((cands.body.items as Array<{ fundingRequestId: string }>).some((c) => c.fundingRequestId === f.id)).toBe(false);
    const res = await proposeMatch(roles.maker, tx.id, f.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("funding_not_reconcilable");
  });

  it("C2 amount, currency and date mismatches are shown but never matchable", async () => {
    const f = await postedFunding();
    // Same reference, amount off by one cent.
    const acct = await activeAccount();
    const ref = f.bankReference;
    const one = await importFile(roles.importer, acct, csv(acct, [{ id: uniq("bt"), ref, value: f.valueDate, amount: minorToDecimal(String(BigInt(f.amountMinor) + 1n)) }]));
    expect(one.status).toBe(201);
    const off = (await get(roles.reader, `/transactions?receivingAccountId=${acct.id}`)).body.items[0] as { id: string };
    const c = await get(roles.maker, `/transactions/${off.id}/candidates`);
    const mine = (c.body.items as Array<{ fundingRequestId: string; candidateClass: string; matchable: boolean }>).find((x) => x.fundingRequestId === f.id);
    expect(mine).toMatchObject({ candidateClass: "AMOUNT_MISMATCH", matchable: false });
    const res = await proposeMatch(roles.maker, off.id, f.id, "REFERENCE_VERIFIED");
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("match_invariant_failed");
    // Outside the value-date window (3 days): DATE_DISCREPANCY, refused.
    const acct2 = await activeAccount();
    const late = isoDay(new Date(Date.parse(`${f.valueDate}T00:00:00Z`) + 5 * 86_400_000));
    expect((await importFile(roles.importer, acct2, csv(acct2, [{ id: uniq("bt"), ref, value: late, amount: minorToDecimal(f.amountMinor) }]))).status).toBe(201);
    const lateTx = (await get(roles.reader, `/transactions?receivingAccountId=${acct2.id}`)).body.items[0] as { id: string };
    const lc = await get(roles.maker, `/transactions/${lateTx.id}/candidates`);
    expect((lc.body.items as Array<{ fundingRequestId: string; candidateClass: string }>).find((x) => x.fundingRequestId === f.id)?.candidateClass).toBe("DATE_DISCREPANCY");
    expect((await proposeMatch(roles.maker, lateTx.id, f.id, "REFERENCE_VERIFIED")).body.code).toBe("match_invariant_failed");
  });

  it("C3 a reference variant needs REFERENCE_VERIFIED and is flagged for review", async () => {
    const { f, tx } = await exactPair({ bankRef: (x) => `${x.bankReference.slice(0, 4)}-${x.bankReference.slice(4)}`.toLowerCase() });
    const c = await get(roles.maker, `/transactions/${tx.id}/candidates`);
    expect((c.body.items as Array<{ fundingRequestId: string; candidateClass: string }>).find((x) => x.fundingRequestId === f.id)?.candidateClass).toBe("REFERENCE_VARIANT");
    const exact = await proposeMatch(roles.maker, tx.id, f.id, "EXACT_MATCH");
    expect(exact.status).toBe(409);
    expect(exact.body.code).toBe("reference_review_required");
    const ok = await proposeMatch(roles.maker, tx.id, f.id, "REFERENCE_VERIFIED");
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body).toMatchObject({ candidateClass: "REFERENCE_VARIANT", requiresReview: true });
  });

  it("C4 one-to-one: neither side can enter a second live match; debits never match", async () => {
    const { f, tx, acct } = await exactPair();
    expect((await proposeMatch(roles.maker, tx.id, f.id)).status).toBe(201);
    const again = await proposeMatch(roles.maker2, tx.id, f.id);
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("already_reconciled");
    // A second identical receipt cannot take the same funding either.
    const dupRef = `${f.bankReference}`;
    const res = await importFile(roles.importer, acct, csv(acct, [{ id: uniq("bt"), ref: dupRef, value: f.valueDate, amount: minorToDecimal(f.amountMinor) }]));
    expect(res.status).toBe(201);
    const txs = (await get(roles.reader, `/transactions?receivingAccountId=${acct.id}&state=UNMATCHED`)).body.items as Array<{ id: string }>;
    expect((await proposeMatch(roles.maker, txs[0].id, f.id, "REFERENCE_VERIFIED")).body.code).toBe("already_reconciled");
    // A debit row.
    const acct2 = await activeAccount();
    const debitRef = bankRef();
    await importFile(roles.importer, acct2, csv(acct2, [{ id: uniq("bt"), ref: debitRef, value: f.valueDate, amount: minorToDecimal(f.amountMinor), direction: "DEBIT" }]));
    const debit = await bankTx(acct2, debitRef);
    const f2 = await postedFunding({ amountMinor: f.amountMinor, valueDate: f.valueDate });
    const d = await proposeMatch(roles.maker, debit.id, f2.id, "REFERENCE_VERIFIED");
    expect(d.status).toBe(409);
    expect(d.body.code).toBe("bank_transaction_not_reconcilable");
    expect(await deniedSince("bank_recon.match.propose", roles.maker2.userId)).toEqual(expect.arrayContaining([{ reasonCode: "ALREADY_RECONCILED" }]));
  });

  it("C5 separation of duties, stale evidence, already decided, and the proposer losing the key", async () => {
    const both = await member([READ, PROPOSE, APPROVE]);
    const { f, tx, acct } = await exactPair();
    const p = await proposeMatch(both, tx.id, f.id);
    expect(p.status).toBe(201);
    const self = await decideMatch(both, p.body.id, p.body.detailsHash);
    expect(self.status).toBe(403);
    expect(self.body.code).toBe("separation_of_duties");
    const stale = await decideMatch(roles.checker, p.body.id, `v1:${"1".repeat(64)}`);
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("stale_approval");
    // The maker's authority is re-checked at confirmation.
    await revokeFixtureAssignments(fix, both.membershipId, roles.checker2.userId, [PROPOSE]);
    const lost = await decideMatch(roles.checker, p.body.id, p.body.detailsHash);
    expect(lost.status).toBe(409);
    expect(lost.body.code).toBe("proposer_ineligible");
    // Rejection does not need the maker's authority; then it is decided.
    expect((await decideMatch(roles.checker, p.body.id, p.body.detailsHash, "REJECT")).body.status).toBe("REJECTED");
    const twice = await decideMatch(roles.checker2, p.body.id, p.body.detailsHash);
    expect(twice.status).toBe(409);
    expect(twice.body.code).toBe("already_decided");
    // A rejected match frees both sides.
    expect((await bankTx(acct, tx.bankReference as string)).state).toBe("UNMATCHED");
    expect((await proposeMatch(roles.maker, tx.id, f.id)).status).toBe(201);
  });

  it("C6 a candidate that became AMBIGUOUS after the proposal cannot be confirmed on stale evidence", async () => {
    const { f, tx } = await exactPair();
    const p = await proposeMatch(roles.maker, tx.id, f.id);
    expect(p.body.candidateClass).toBe("EXACT");
    // Another posted funding with the same amount and date now could explain the receipt.
    await postedFunding({ amountMinor: f.amountMinor, valueDate: f.valueDate });
    const c = await decideMatch(roles.checker, p.body.id, p.body.detailsHash);
    expect(c.status).toBe(409);
    expect(c.body.code).toBe("stale_approval");
  });

  it("C7 unknown and foreign ids are refused without detail", async () => {
    const NONE = "01960000-0000-7000-8000-00000000dead";
    const { f } = await exactPair();
    const res = await proposeMatch(roles.maker, NONE, f.id);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("not_found");
    expect((await get(roles.reader, `/matches/${NONE}`)).status).toBe(404);
    expect((await get(roles.reader, `/transactions/not-a-uuid`)).status).toBe(400);
  });

  it("C8 the producers of the evidence cannot reconcile it: the importer and the funding approver are refused (RC020)", async () => {
    // The importer of the bank transaction may neither propose nor confirm its match.
    const producer = await member([READ, IMPORT, PROPOSE, APPROVE]);
    const f = await postedFunding();
    const acct = await activeAccount();
    const row = { id: uniq("bt"), ref: f.bankReference, value: f.valueDate, amount: minorToDecimal(f.amountMinor) };
    expect((await importFile(producer, acct, csv(acct, [row]))).status).toBe(201);
    const tx = await bankTx(acct, f.bankReference);
    const own = await proposeMatch(producer, tx.id, f.id);
    expect(own.status).toBe(403);
    expect(own.body.code).toBe("separation_of_duties");
    const p = await proposeMatch(roles.maker, tx.id, f.id);
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    const byImporter = await decideMatch(producer, p.body.id, p.body.detailsHash);
    expect(byImporter.status).toBe(403);
    expect(byImporter.body.code).toBe("separation_of_duties");
    expect(await deniedSince("bank_recon.match.propose", producer.userId)).toEqual([{ reasonCode: "SEPARATION_OF_DUTIES" }]);
    expect(await deniedSince("bank_recon.match.decide", producer.userId)).toEqual([{ reasonCode: "SEPARATION_OF_DUTIES" }]);
    expect((await decideMatch(roles.checker, p.body.id, p.body.detailsHash)).body.status).toBe("CONFIRMED");

    // The approver of the funding may not confirm its match; another checker may.
    const fundApprover = await member([FUND, READ, APPROVE]);
    const f3 = await fundingApprove(await fundingCreate(), fundApprover);
    const acct3 = await activeAccount();
    const row3 = { id: uniq("bt"), ref: f3.bankReference, value: f3.valueDate, amount: minorToDecimal(f3.amountMinor) };
    expect((await importFile(roles.importer, acct3, csv(acct3, [row3]))).status).toBe(201);
    const tx3 = await bankTx(acct3, f3.bankReference);
    const p3 = await proposeMatch(roles.maker, tx3.id, f3.id);
    expect(p3.status, JSON.stringify(p3.body)).toBe(201);
    const byApprover = await decideMatch(fundApprover, p3.body.id, p3.body.detailsHash);
    expect(byApprover.status).toBe(403);
    expect(byApprover.body.code).toBe("separation_of_duties");
    expect((await decideMatch(roles.checker, p3.body.id, p3.body.detailsHash)).body.status).toBe("CONFIRMED");
  });

  it("C9 separation of duties holds at the database boundary: direct definer calls, concurrent attempts, revoked authority", async () => {
    const producer = await member([READ, IMPORT, PROPOSE, APPROVE]);
    const importedPair = async () => {
      const f = await postedFunding();
      const acct = await activeAccount();
      const row = { id: uniq("bt"), ref: f.bankReference, value: f.valueDate, amount: minorToDecimal(f.amountMinor) };
      expect((await importFile(producer, acct, csv(acct, [row]))).status).toBe(201);
      return { f, tx: await bankTx(acct, f.bankReference) };
    };
    // Direct calls through the finance identity with a valid, bound and consumed step-up: no
    // API check is involved, so any refusal comes from the definer itself.
    const directPropose = (a: Member, txId: string, fundingId: string) => async () => {
      const g = await boundGrant(a, "bank_recon.match.propose", { bankTransactionId: txId, fundingRequestId: fundingId, reasonCode: "EXACT_MATCH" });
      return asFinance(g, (t) =>
        t.$queryRawUnsafe(
          `SELECT * FROM billing.bank_recon_match_propose($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,$7)`,
          a.userId, a.tenantId, a.sessionId, g, txId, fundingId, "EXACT_MATCH",
        ),
      );
    };
    const directDecide = (a: Member, matchId: string, hash: string) => async () => {
      const g = await boundGrant(a, "bank_recon.match.decide", { matchId, decision: "CONFIRM", reasonCode: "BANK_RECEIPT_VERIFIED", expectedDetailsHash: hash });
      return asFinance(g, (t) =>
        t.$queryRawUnsafe(
          `SELECT * FROM billing.bank_recon_match_decide($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6,$7,$8)`,
          a.userId, a.tenantId, a.sessionId, g, matchId, "CONFIRM", "BANK_RECEIPT_VERIFIED", hash,
        ),
      );
    };
    const matchStatus = async (id: string) =>
      (await fix.$queryRawUnsafe<Array<{ status: string }>>(`SELECT "status"::text AS "status" FROM "ReconciliationMatch" WHERE "id" = $1::uuid`, id))[0]?.status;

    // (a) The importer bypassing the API can neither propose nor confirm (RC020); nothing is written.
    const a1 = await importedPair();
    expect(await code(directPropose(producer, a1.tx.id, a1.f.id))).toBe("RC020");
    expect(await count("ReconciliationMatch", `"bankTransactionId" = $1::uuid`, a1.tx.id)).toBe(0);
    const p = await proposeMatch(roles.maker, a1.tx.id, a1.f.id);
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    expect(await code(directDecide(producer, p.body.id, p.body.detailsHash))).toBe("RC020");
    expect(await matchStatus(p.body.id)).toBe("PROPOSED");

    // (b) Revoked authority is re-checked by the definer: a checker whose approve key was revoked
    //     is refused directly (RC002) and through the API (403); the match stays PROPOSED.
    const revoked = await member([READ, APPROVE]);
    await revokeFixtureAssignments(fix, revoked.membershipId, roles.checker2.userId, [APPROVE]);
    expect(await code(directDecide(revoked, p.body.id, p.body.detailsHash))).toBe("RC002");
    expect((await decideMatch(revoked, p.body.id, p.body.detailsHash)).status).toBe(403);
    expect(await matchStatus(p.body.id)).toBe("PROPOSED");
    // An eligible, independent checker confirms directly at the same boundary.
    expect(await code(directDecide(roles.checker, p.body.id, p.body.detailsHash))).toBe("OK");
    expect(await matchStatus(p.body.id)).toBe("CONFIRMED");

    // (c) Concurrent attempts: the producer and an eligible maker propose at once; then the producer
    //     and an eligible checker decide at once. The producer is always refused; one live match.
    const c1 = await importedPair();
    const [byProducer, byMaker] = await Promise.all([proposeMatch(producer, c1.tx.id, c1.f.id), proposeMatch(roles.maker2, c1.tx.id, c1.f.id)]);
    // Migration 44 checks segregation after the one-live-match invariant, so when the eligible maker
    // commits first the producer is refused as already reconciled (409, RC045). Never ALLOWED.
    expect([403, 409]).toContain(byProducer.status);
    expect(["separation_of_duties", "already_reconciled"]).toContain(byProducer.body.code);
    expect(byMaker.status, JSON.stringify(byMaker.body)).toBe(201);
    const [decProducer, decChecker] = await Promise.all([
      decideMatch(producer, byMaker.body.id, byMaker.body.detailsHash),
      decideMatch(roles.checker, byMaker.body.id, byMaker.body.detailsHash),
    ]);
    // Whichever runs first, the producer is refused: by segregation of duties (403), or — when the
    // eligible checker already decided — as already decided (409). Never ALLOWED.
    expect([403, 409]).toContain(decProducer.status);
    expect(["separation_of_duties", "already_decided"]).toContain(decProducer.body.code);
    expect(decChecker.status, JSON.stringify(decChecker.body)).toBe(200);
    expect(await matchStatus(byMaker.body.id)).toBe("CONFIRMED");
    expect(await count("ReconciliationMatch", `"bankTransactionId" = $1::uuid AND "status" IN ('PROPOSED', 'CONFIRMED', 'REOPEN_PROPOSED')`, c1.tx.id)).toBe(1);

    // The producer never obtained an ALLOWED match decision of any kind.
    expect(
      await count("FinancialAuditEvent", `"actorUserId" = $1::uuid AND "operation" LIKE 'bank_recon.match.%' AND "decision" = 'ALLOWED'`, producer.userId),
    ).toBe(0);
  });
});

// =================================================================== D. reopen and exceptions
describe("D. reopen and exception resolution (maker-checker, no ledger effect)", () => {
  it("D1 a confirmed match is reopened only by two people; the receipt can then be matched again", async () => {
    const { f, tx, acct } = await exactPair();
    const before = await ledgerSnapshot(f.acct);
    const p = await proposeMatch(roles.maker, tx.id, f.id);
    expect((await decideMatch(roles.checker, p.body.id, p.body.detailsHash)).body.status).toBe("CONFIRMED");
    const rd = { matchId: p.body.id, reasonCode: "MATCHED_IN_ERROR" };
    const rp = await post(roles.maker, `/matches/${p.body.id}/reopen`, { reasonCode: rd.reasonCode, ...(await grant(roles.maker, "bank_recon.reopen.propose", rd)) });
    expect(rp.status, JSON.stringify(rp.body)).toBe(200);
    expect(rp.body.status).toBe("REOPEN_PROPOSED");
    const decide = async (who: Member, decision: "APPROVE" | "REJECT", hash = rp.body.detailsHash as string) => {
      const reasonCode = decision === "APPROVE" ? "REOPEN_VERIFIED" : "MATCH_CORRECT";
      const d = { matchId: p.body.id, decision, reasonCode, expectedDetailsHash: hash };
      return post(who, `/matches/${p.body.id}/reopen-decision`, { decision, reasonCode, expectedDetailsHash: hash, ...(await grant(who, "bank_recon.reopen.decide", d)) });
    };
    expect((await decide(roles.checker, "APPROVE", `v1:${"2".repeat(64)}`)).body.code).toBe("stale_approval");
    const ok = await decide(roles.checker, "APPROVE");
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.status).toBe("REOPENED");
    expect((await bankTx(acct, tx.bankReference as string)).state).toBe("UNMATCHED");
    expect((await proposeMatch(roles.maker2, tx.id, f.id)).status).toBe(201);
    expect(await ledgerSnapshot(f.acct)).toEqual(before);
  });

  it("D2 the reopen proposer cannot approve their own reopening", async () => {
    const both = await member([READ, PROPOSE, APPROVE]);
    const { f, tx } = await exactPair();
    const p = await proposeMatch(roles.maker, tx.id, f.id);
    await decideMatch(roles.checker, p.body.id, p.body.detailsHash);
    const rd = { matchId: p.body.id, reasonCode: "BANK_CORRECTION" };
    const rp = await post(both, `/matches/${p.body.id}/reopen`, { reasonCode: rd.reasonCode, ...(await grant(both, "bank_recon.reopen.propose", rd)) });
    expect(rp.status).toBe(200);
    const d = { matchId: p.body.id, decision: "APPROVE", reasonCode: "REOPEN_VERIFIED", expectedDetailsHash: rp.body.detailsHash };
    const self = await post(both, `/matches/${p.body.id}/reopen-decision`, {
      decision: d.decision,
      reasonCode: d.reasonCode,
      expectedDetailsHash: d.expectedDetailsHash,
      ...(await grant(both, "bank_recon.reopen.decide", d)),
    });
    expect(self.status).toBe(403);
    expect(self.body.code).toBe("separation_of_duties");
  });

  it("D3 an exception explains a receipt only after a second person approves the resolution", async () => {
    const acct = await activeAccount();
    const ref = bankRef();
    await importFile(roles.importer, acct, csv(acct, [{ id: uniq("bt"), ref, value: daysAgo(5), amount: minorToDecimal(randomMinor()) }]));
    const tx = await bankTx(acct, ref);
    const opened = await post(roles.maker, "/exceptions", { kind: "UNMATCHED_RECEIPT", bankTransactionId: tx.id, reasonCode: "INVESTIGATION_REQUIRED" });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    const dup = await post(roles.maker2, "/exceptions", { kind: "UNMATCHED_RECEIPT", bankTransactionId: tx.id, reasonCode: "INVESTIGATION_REQUIRED" });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe("exception_already_open");
    expect((await bankTx(acct, ref)).state).toBe("EXCEPTION");

    const pd = { exceptionId: opened.body.id, resolutionCode: "NOT_CUSTOMER_FUNDING" };
    const prop = await post(roles.maker, `/exceptions/${opened.body.id}/resolution`, { resolutionCode: pd.resolutionCode, ...(await grant(roles.maker, "bank_recon.exception.propose", pd)) });
    expect(prop.status, JSON.stringify(prop.body)).toBe(200);
    expect(prop.body.status).toBe("RESOLUTION_PROPOSED");
    const dd = { exceptionId: opened.body.id, decision: "APPROVE", reasonCode: "RESOLUTION_VERIFIED", expectedDetailsHash: prop.body.detailsHash };
    const selfD = await post(roles.maker, `/exceptions/${opened.body.id}/decision`, { decision: dd.decision, reasonCode: dd.reasonCode, expectedDetailsHash: dd.expectedDetailsHash, ...(await grant(roles.maker, "bank_recon.exception.decide", dd)) });
    expect(selfD.status).toBe(403); // the maker holds no approve key
    const ok = await post(roles.checker, `/exceptions/${opened.body.id}/decision`, { decision: dd.decision, reasonCode: dd.reasonCode, expectedDetailsHash: dd.expectedDetailsHash, ...(await grant(roles.checker, "bank_recon.exception.decide", dd)) });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.status).toBe("RESOLVED");
    expect((await bankTx(acct, ref)).state).toBe("EXPLAINED");
    // An explained receipt is out of matching.
    const f = await postedFunding();
    const m = await proposeMatch(roles.maker, tx.id, f.id, "REFERENCE_VERIFIED");
    expect(m.status).toBe(409);
    expect(m.body.code).toBe("bank_transaction_not_reconcilable");
    expect((await auditOf(opened.body.id)).map((a) => a.operation)).toEqual(["bank_recon.exception.open", "bank_recon.exception.propose", "bank_recon.exception.resolve"]);
  });
});

// =================================================================== E. audit and identities
describe("E. audit and restricted identities", () => {
  it("E1 refusals are audited as DENIED by the service; no DENIED row carries an ALLOWED-only field", async () => {
    const outsider = await member([READ]);
    await proposeMatch(outsider, "01960000-0000-7000-8000-000000000001", "01960000-0000-7000-8000-000000000002");
    const rows = await fix.$queryRawUnsafe<Array<{ reasonCode: string; ledgerTransactionId: string | null; permission: string | null }>>(
      `SELECT "reasonCode", "ledgerTransactionId"::text AS "ledgerTransactionId", "permission" FROM "FinancialAuditEvent"
        WHERE "operation" = 'bank_recon.match.propose' AND "actorUserId" = $1::uuid`,
      outsider.userId,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ reasonCode: "PERMISSION_DENIED", ledgerTransactionId: null });
  });

  it("E2 the general API identity cannot execute writers or touch evidence; the finance identity cannot read", async () => {
    const NONE = "01960000-0000-7000-8000-000000000001";
    expect(await code(() => app.$queryRawUnsafe(`SELECT * FROM billing.bank_recon_match_decide($1::uuid,$1::uuid,$1::uuid,$1::uuid,$1::uuid,'CONFIRM','X_Y_Z','v1:${"0".repeat(64)}')`, NONE))).toBe("42501");
    expect(await code(() => app.$queryRawUnsafe(`SELECT * FROM billing.bank_recon_import($1::uuid,$1::uuid,$1::uuid,$2,'x.csv','[]'::jsonb,NULL,NULL)`, NONE, "0".repeat(64)))).toBe("42501");
    expect(await code(() => app.$executeRawUnsafe(`UPDATE "BankTransaction" SET "description" = 'x' WHERE false`))).toBe("42501");
    expect(await code(() => app.$queryRawUnsafe(`SELECT 1 FROM "ReconciliationMatch" LIMIT 1`))).toBe("42501");
    expect(await code(() => finance.$queryRawUnsafe(`SELECT * FROM billing.bank_recon_summary_read($1::uuid,$1::uuid)`, NONE))).toBe("42501");
    expect(await code(() => finance.$executeRawUnsafe(`INSERT INTO "ReconciliationMatch" ("id") VALUES (gen_random_uuid())`))).toBe("42501");
    // Even the schema owner cannot rewrite imported evidence.
    expect(await code(() => fix.$executeRawUnsafe(`UPDATE "BankTransaction" SET "amountMicros" = "amountMicros" + 1 WHERE "id" = (SELECT "id" FROM "BankTransaction" LIMIT 1)`))).not.toBe("OK");
    expect(await code(() => fix.$executeRawUnsafe(`DELETE FROM "BankStatementImport" WHERE "id" = (SELECT "id" FROM "BankStatementImport" LIMIT 1)`))).not.toBe("OK");
  });

  it("E3 a reconciliation read with an invalid filter is refused, and platform reads are audited", async () => {
    const r = await member([READ]);
    expect((await get(r, "/transactions?state=NOPE")).status).toBe(400);
    expect((await get(r, "/transactions?limit=101")).status).toBe(400);
    expect((await get(r, "/summary")).status).toBe(200);
    expect((await get(r, "/receiving-accounts")).status).toBe(200);
    expect((await get(r, "/matches?status=CONFIRMED")).status).toBe(200);
    const rows = await fix.$queryRawUnsafe<Array<{ action: string }>>(
      `SELECT "action" FROM "AuditLog" WHERE "actorId" = $1::uuid ORDER BY "createdAt", "id"`,
      r.userId,
    );
    expect(rows.map((x) => x.action)).toEqual(["bank_recon.summary_read", "bank_recon.accounts_read", "bank_recon.matches_read"]);
  });
});

// =================================================================== F. concurrency
describe("F. concurrency", () => {
  it("F1 two makers propose the same receipt at once: exactly one live match", async () => {
    const { f, tx } = await exactPair();
    const [g1, g2] = await Promise.all([
      grant(roles.maker, "bank_recon.match.propose", { bankTransactionId: tx.id, fundingRequestId: f.id, reasonCode: "EXACT_MATCH" }),
      grant(roles.maker2, "bank_recon.match.propose", { bankTransactionId: tx.id, fundingRequestId: f.id, reasonCode: "EXACT_MATCH" }),
    ]);
    const out = await Promise.all([proposeMatch(roles.maker, tx.id, f.id, "EXACT_MATCH", { stepUp: g1 }), proposeMatch(roles.maker2, tx.id, f.id, "EXACT_MATCH", { stepUp: g2 })]);
    const statuses = out.map((r) => r.status).sort();
    expect(statuses[0]).toBe(201);
    expect([409, 503]).toContain(statuses[1]);
    const live = await count("ReconciliationMatch", `"bankTransactionId" = $1::uuid AND "status" IN ('PROPOSED', 'CONFIRMED', 'REOPEN_PROPOSED')`, tx.id);
    expect(live).toBe(1);
  });

  it("F2 the same statement imported twice at once: stored once", async () => {
    const acct = await activeAccount();
    const content = csv(acct, [{ id: uniq("bt"), ref: bankRef(), value: daysAgo(4), amount: "42.00" }]);
    const out = await Promise.all([importFile(roles.importer, acct, content), importFile(roles.importer, acct, content)]);
    const statuses = out.map((r) => r.status).sort();
    expect(statuses[0]).toBe(201);
    expect([409, 503]).toContain(statuses[1]);
    expect(await count("BankStatementImport", `"receivingAccountId" = $1::uuid`, acct.id)).toBe(1);
  });

  it("F3 confirm and reject race: one decision wins, the other is refused", async () => {
    const { f, tx } = await exactPair();
    const p = await proposeMatch(roles.maker, tx.id, f.id);
    const out = await Promise.all([decideMatch(roles.checker, p.body.id, p.body.detailsHash, "CONFIRM"), decideMatch(roles.checker2, p.body.id, p.body.detailsHash, "REJECT")]);
    const ok = out.filter((r) => r.status === 200);
    expect(ok).toHaveLength(1);
    const other = out.find((r) => r.status !== 200);
    expect([409, 503]).toContain(other?.status);
    const audits = (await auditOf(p.body.id)).filter((a) => a.decision === "ALLOWED");
    expect(audits).toHaveLength(2); // propose + exactly one decision
  });

  it("F4 RECON-LOCK-001: an import takes the item lock of a stored bank transaction it opens a conflict on", async () => {
    const acct = await activeAccount();
    const r1 = { id: uniq("bt"), ref: bankRef(), value: daysAgo(3), amount: "100.00" };
    expect((await importFile(roles.importer, acct, csv(acct, [r1]))).status).toBe(201);
    const original = await bankTx(acct, r1.ref);
    const conflictFile = csv(acct, [{ ...r1, amount: "101.00" }]);
    // Another writer (e.g. a match decision) holds 'bank:<original>': the import waits for it
    // and fails closed after its 2 s lock_timeout (503 busy); nothing is stored.
    let release!: () => void;
    let locked!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const isLocked = new Promise<void>((r) => (locked = r));
    const holder = fix.$transaction(
      async (tx) => {
        await tx.$queryRawUnsafe(`SELECT 1 AS ok FROM (SELECT pg_advisory_xact_lock(hashtextextended($1, 0))) AS s`, `telvyn.recon.item:bank:${original.id}`);
        locked();
        await held;
      },
      { timeout: 30_000 },
    );
    await isLocked;
    const imports = await count("BankStatementImport", `"receivingAccountId" = $1::uuid`, acct.id);
    const busy = await importFile(roles.importer, acct, conflictFile);
    release();
    await holder;
    expect(busy.status, JSON.stringify(busy.body)).toBe(503);
    expect(await count("BankStatementImport", `"receivingAccountId" = $1::uuid`, acct.id)).toBe(imports);
    // Once the lock is released the same file imports and opens both exceptions.
    const ok = await importFile(roles.importer, acct, conflictFile);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body).toMatchObject({ conflictCount: 1, exceptionCount: 2 });
  });
});

// =================================================================== H. atomicity
describe("H. atomicity: mandatory audit, injected rollback, safe retry", () => {
  it("H1 a change without its ALLOWED audit cannot commit (RC090); an injected rollback leaves nothing; the retry succeeds once", async () => {
    const { tx } = await exactPair();
    const exceptionsOf = () => count("ReconciliationException", `"bankTransactionId" = $1::uuid`, tx.id);
    // (a) Even the schema owner (the fixture identity, which the writer guard admits) cannot
    //     commit a reconciliation row without its same-transaction ALLOWED audit event.
    await expect(
      fix.$transaction(async (t) => {
        await t.$executeRawUnsafe(
          `INSERT INTO "ReconciliationException" ("kind", "currency", "bankTransactionId", "receivingAccountId", "openReasonCode", "openedByUserId", "updatedAt")
           SELECT 'UNMATCHED_RECEIPT', b."currency", b."id", b."receivingAccountId", 'INJECTED_NO_AUDIT', $2::uuid, now()
             FROM "BankTransaction" b WHERE b."id" = $1::uuid`,
          tx.id,
          roles.maker.userId,
        );
      }, TX),
    ).rejects.toThrow(/RC090|requires its ALLOWED financial audit event/);
    expect(await exceptionsOf()).toBe(0);
    // (b) The finance identity runs the definer successfully, then the caller fails: nothing persists.
    const auditBefore = await count("FinancialAuditEvent", `"operation" LIKE 'bank_recon.exception%' AND "details" ->> 'bankTransactionId' = $1`, tx.id);
    await expect(
      finance.$transaction(async (t) => {
        const r = await t.$queryRawUnsafe<Array<{ exception_id: string }>>(
          `SELECT * FROM billing.bank_recon_exception_open($1::uuid, $2::uuid, 'UNMATCHED_RECEIPT', $3::uuid, NULL, 'INVESTIGATION_REQUIRED')`,
          roles.maker.userId,
          roles.maker.tenantId,
          tx.id,
        );
        expect(r).toHaveLength(1);
        throw new Error("injected failure after the definer");
      }, TX),
    ).rejects.toThrow(/injected failure/);
    expect(await exceptionsOf()).toBe(0);
    expect(await count("FinancialAuditEvent", `"operation" LIKE 'bank_recon.exception%' AND "details" ->> 'bankTransactionId' = $1`, tx.id)).toBe(auditBefore);
    // (c) Lost response: the client retries the same request; it is applied exactly once.
    const body = { kind: "UNMATCHED_RECEIPT", bankTransactionId: tx.id, reasonCode: "INVESTIGATION_REQUIRED" };
    expect((await post(roles.maker, "/exceptions", body)).status).toBe(201);
    const retry = await post(roles.maker, "/exceptions", body);
    expect(retry.status).toBe(409);
    expect(retry.body.code).toBe("exception_already_open");
    expect(await exceptionsOf()).toBe(1);
  });
});

// =================================================================== G. capacity
describe("G. capacity", () => {
  it("G1 a 2,000-row statement (the maximum) imports within the import budget; a preview stores nothing", async () => {
    const acct = await activeAccount();
    const rows: Row[] = Array.from({ length: 2000 }, (_, i) => ({ id: `${RUN}-cap-${i}`, ref: `CAP${seq}X${i}`, value: daysAgo(1 + (i % 60)), amount: `${1 + (i % 997)}.${String(i % 100).padStart(2, "0")}` }));
    const content = csv(acct, rows);
    expect(Buffer.byteLength(content)).toBeLessThan(1024 * 1024);
    const t0 = Date.now();
    const pv = await post(roles.importer, "/imports/preview", importBody(acct, content));
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    expect(await count("BankTransaction", `"receivingAccountId" = $1::uuid`, acct.id)).toBe(0);
    const res = await importFile(roles.importer, acct, content);
    const ms = Date.now() - t0;
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ rowCount: 2000, newCount: 2000 });
    expect(await count("BankTransaction", `"receivingAccountId" = $1::uuid`, acct.id)).toBe(2000);
    console.info(`[13-3E capacity] 2,000-row preview + import: ${ms} ms`);
    expect(ms).toBeLessThan(25_000);
  }, 60_000);
});
