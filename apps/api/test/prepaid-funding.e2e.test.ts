import "./e2e-guard"; // INC-DB-001B: two-stage target guard — must stay the FIRST import
import { fixturePrisma } from "./fixture-db";
/**
 * Phase 13-3C — prepaid manual funding (ADR-0026): integration tests.
 *
 * Real PostgreSQL 18 + Redis, through the HTTP API (api → authn → finance) and
 * directly through the restricted runtime identities:
 *   - the full HTTP path: out-of-band confirmation (the code is read from the
 *     authentication service's outbox — the schema owner stands in for the user's
 *     mailbox), TOTP + confirmation step-up, maker request, checker approval, ONE
 *     ledger transaction (debit platform cash_clearing, credit customer_funds);
 *   - telvyn_authn issues confirmed grants for the database-level refusal tests
 *     (no TOTP; the TOTP layer is exercised over HTTP);
 *   - telvyn_finance executes billing.prepaid_funding_* exactly as the service does
 *     (consume the grant, then call the definer, one transaction);
 *   - telvyn_app proves it can see none of it, and that an email change revokes
 *     financial authority (EMAIL_CHANGED).
 * Funding holders receive billing.funding.manual through owner FIXTURE assignments
 * (E2E-marked database only). Every test uses fresh users, tenants and accounts;
 * funding rows are never deleted (FN092).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { authenticator } from "otplib";
import { PrismaClient } from "@prisma/client";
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
import { grantFixtureAssignments, grantRoleOnly, revokeFixtureAssignments } from "./financial-permission-fixture";
import { bindStepUp } from "./step-up-attestation-fixture";

const fix = fixturePrisma;
const app = new PrismaClient(); // DATABASE_URL → telvyn_app
const authn = new PrismaClient({ datasources: { db: { url: process.env.AUTHN_DATABASE_URL as string } } });
const finance = new PrismaClient({ datasources: { db: { url: process.env.FINANCE_DATABASE_URL as string } } });
let nest: NestExpressApplication;
let http: ReturnType<NestExpressApplication["getHttpServer"]>;
let tokens: TokenService;

const RUN = `pf-${Date.now().toString(36)}`;
let seq = 0;
const uniq = (p: string) => `${RUN}-${p}-${++seq}`;
const idem = () => `${RUN}-k${++seq}-${Math.random().toString(36).slice(2, 10)}`;
const bankRef = () => `E2E${Date.now().toString(36).toUpperCase()}${(++seq).toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
const TX = { timeout: 20_000, maxWait: 10_000 };
const FUND = "billing.funding.manual";
const URL = "/v1/billing/funding-requests";
const today = () => new Date().toISOString().slice(0, 10);

type Client = PrismaClient;
type Tx = Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0];

function sqlstate(e: unknown): string {
  const err = e as { code?: string; meta?: { code?: string }; message?: string };
  if (err?.meta?.code) return err.meta.code;
  const m = /\b(FN0\d\d|FA00\d|SG00\d|SC00\d|BL0\d\d|BP0\d\d|LG0\d\d|LC0\d\d|42501|23\d{3}|40001|40P01|55P03)\b/.exec(err?.message ?? "");
  return m ? m[1] : `NO_CODE(${err?.code ?? "?"}: ${(err?.message ?? "").slice(0, 160)})`;
}
async function inTx<T>(client: Client, fn: (tx: Tx) => Promise<T>): Promise<{ code: string; value?: T }> {
  try {
    return { code: "OK", value: await client.$transaction(fn, TX) };
  } catch (e) {
    return { code: sqlstate(e) };
  }
}
const probe = async (client: Client, sql: string, ...args: unknown[]) =>
  (
    await inTx(client, async (tx) => {
      await tx.$executeRawUnsafe(sql, ...args);
      throw Object.assign(new Error("rollback"), { meta: { code: "OK" } });
    })
  ).code;

// ---------------------------------------------------------------- fixtures
interface Member {
  userId: string;
  tenantId: string;
  membershipId: string;
  sessionId: string;
  secret: string;
  token: string;
  email: string;
  totp: number;
}
const fx = {} as { P: string };

async function tenant(type: "PLATFORM" | "CUSTOMER" = "CUSTOMER") {
  return (await fix.tenant.create({ data: { slug: uniq("t"), name: `Funding Co ${seq}`, type, status: "ACTIVE" } })).id;
}

async function member(o: { keys?: string[]; rolePerms?: string[]; mfa?: boolean } = {}): Promise<Member> {
  const secret = authenticator.generateSecret();
  const email = `${uniq("u")}@funding.test`;
  const user = await fix.user.create({
    // 13-3C-V: confirmations go to a VERIFIED address only.
    data: { email, emailVerifiedAt: new Date(), passwordHash: "x", status: "ACTIVE", mfaEnabled: o.mfa !== false, mfaSecretEnc: encryptSecret(secret, loadEnv().APP_ENCRYPTION_KEY) },
  });
  const m = await fix.membership.create({ data: { userId: user.id, tenantId: fx.P, status: "ACTIVE" } });
  if (o.keys?.length) await grantFixtureAssignments(fix, m.id, o.keys);
  if (o.rolePerms?.length) await grantRoleOnly(fix, m.id, fx.P, `pf_role_${++seq}`, o.rolePerms);
  const session = await fix.session.create({ data: { userId: user.id, tenantId: fx.P, expiresAt: new Date(Date.now() + 86_400_000) } });
  return {
    userId: user.id,
    tenantId: fx.P,
    membershipId: m.id,
    sessionId: session.id,
    secret,
    email,
    token: tokens.signAccess(user.id, session.id, fx.P).accessToken,
    totp: -1,
  };
}
const funder = () => member({ keys: [FUND] });

/** A PREPAID account (+ its customer_funds ledger account) provisioned through the real API. */
async function prepaidAccount(currency = "USD"): Promise<{ id: string; tenantId: string; accountNumber: string }> {
  const prov = await member({ keys: ["billing.account.provision"] });
  const tenantId = await tenant();
  const key = idem();
  const g = await fix.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "StepUpGrant" ("userId","sessionId","tenantId","purpose","expiresAt") VALUES ($1::uuid,$2::uuid,$3::uuid,'billing_account.provision', now() + interval '300 seconds') RETURNING "id"`,
    prov.userId,
    prov.sessionId,
    prov.tenantId,
  );
  const details = { targetTenantId: tenantId, currency, label: "Prepaid", isDefault: false };
  const body = { ...details, stepUpGrantId: g[0].id };
  const att = await bindStepUp(fix, prov, "billing_account.provision", g[0].id, { ...details, idempotencyKey: key });
  const res = await request(http)
    .post("/v1/platform/billing-accounts")
    .set("Authorization", `Bearer ${prov.token}`)
    .set("Idempotency-Key", key)
    .send({ ...body, stepUpAttestation: att });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { id: res.body.id as string, tenantId, accountNumber: res.body.accountNumber as string };
}

const requestDetails = (accountId: string, o: { amountMinor?: string; bankReference?: string; currency?: string; key?: string } = {}) => ({
  billingAccountId: accountId,
  currency: o.currency ?? "USD",
  amountMinor: o.amountMinor ?? "250000",
  bankReference: o.bankReference ?? bankRef(),
  valueDate: today(),
  idempotencyKey: o.key ?? idem(),
});

// ---------------------------------------------------------------- HTTP step-up with confirmation
async function confirmationCode(confirmationId: string): Promise<{ code: string; body: string; to: string }> {
  const rows = await fix.$queryRawUnsafe<Array<{ body: string; toAddress: string }>>(
    `SELECT "body", "toAddress" FROM "AuthnMessageOutbox" WHERE "confirmationId" = $1::uuid`,
    confirmationId,
  );
  expect(rows).toHaveLength(1);
  const m = /Confirmation code: (\d{8})/.exec(rows[0].body);
  if (!m) throw new Error("no code in the message");
  return { code: m[1], body: rows[0].body, to: rows[0].toAddress };
}

async function beginConfirmation(a: Member, purpose: string, operation: Record<string, unknown>) {
  return request(http).post("/v1/auth/step-up/confirmations").set("Authorization", `Bearer ${a.token}`).send({ purpose, operation });
}

function nextTotp(a: Member): string {
  if (a.totp > 1) throw new Error("at most three TOTP steps per member in one window");
  return authenticator.clone({ epoch: Date.now() + a.totp++ * 30_000 }).generate(a.secret);
}

/** Confirmation (read from the outbox) + TOTP → grant + attestation for exactly `operation`. */
async function confirmedStepUp(a: Member, purpose: string, operation: Record<string, unknown>) {
  const begun = await beginConfirmation(a, purpose, operation);
  expect(begun.status, JSON.stringify(begun.body)).toBe(201);
  expect(JSON.stringify(begun.body)).not.toMatch(/\b\d{8}\b/); // never the code
  const { code, body, to } = await confirmationCode(begun.body.confirmationId);
  const res = await request(http)
    .post("/v1/auth/step-up")
    .set("Authorization", `Bearer ${a.token}`)
    .send({ purpose, operation, code: nextTotp(a), confirmationId: begun.body.confirmationId, confirmationCode: code });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { grantId: res.body.grantId as string, attestation: res.body.attestation as string, message: body, to, confirmationId: begun.body.confirmationId as string };
}

// ---------------------------------------------------------------- DB-level (restricted identities)
/** A grant issued by telvyn_authn for exactly `details` — confirmed out of band in the same transaction when required. */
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

type CreateRow = { request_id: string; status: string; details_hash: string; replayed: boolean };
type DecisionRow = { request_id: string; status: string; ledger_transaction_id?: string | null };

/** As telvyn_finance: consume `grantId` then call the definer — the service's exact transaction shape. */
function asFinance<T>(grantId: string, call: (tx: Tx) => Promise<T>) {
  return inTx(finance, async (tx) => {
    await tx.$executeRawUnsafe(`UPDATE "StepUpGrant" SET "consumedAt" = now() WHERE "id" = $1::uuid`, grantId);
    return call(tx);
  });
}

async function dbCreate(a: Member, d: ReturnType<typeof requestDetails>, grantDetails: Record<string, unknown> = d) {
  const g = await boundGrant(a, "prepaid.funding.request", grantDetails);
  return asFinance(g, async (tx) =>
    (
      await tx.$queryRawUnsafe<CreateRow[]>(
        `SELECT * FROM billing.prepaid_funding_request_create($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::"Currency",$7::bigint,$8,$9::date,$10)`,
        a.userId,
        a.tenantId,
        a.sessionId,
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
}

async function dbApprove(a: Member, requestId: string, hash: string) {
  const g = await boundGrant(a, "prepaid.funding.approve", { requestId, expectedDetailsHash: hash });
  return asFinance(g, async (tx) =>
    (
      await tx.$queryRawUnsafe<DecisionRow[]>(
        `SELECT * FROM billing.prepaid_funding_request_approve($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6)`,
        a.userId,
        a.tenantId,
        a.sessionId,
        g,
        requestId,
        hash,
      )
    )[0],
  );
}

async function dbReject(a: Member, requestId: string, reason = "NO_FUNDS_RECEIVED") {
  const g = await boundGrant(a, "prepaid.funding.reject", { requestId, reasonCode: reason });
  return asFinance(g, async (tx) =>
    (await tx.$queryRawUnsafe<DecisionRow[]>(`SELECT * FROM billing.prepaid_funding_request_reject($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6)`, a.userId, a.tenantId, a.sessionId, g, requestId, reason))[0],
  );
}

async function dbCancel(a: Member, requestId: string) {
  const g = await boundGrant(a, "prepaid.funding.cancel", { requestId });
  return asFinance(g, async (tx) =>
    (await tx.$queryRawUnsafe<DecisionRow[]>(`SELECT * FROM billing.prepaid_funding_request_cancel($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid)`, a.userId, a.tenantId, a.sessionId, g, requestId))[0],
  );
}

const fundingRequest = (id: string) => fix.prepaidFundingRequest.findUniqueOrThrow({ where: { id } });
const audits = (requestId: string) =>
  fix.$queryRawUnsafe<Array<{ operation: string; decision: string; reasonCode: string; ledgerTransactionId: string | null; permission: string }>>(
    `SELECT "operation", "decision"::text AS decision, "reasonCode", "ledgerTransactionId", "permission" FROM "FinancialAuditEvent"
      WHERE "details" ->> 'fundingRequestId' = $1 ORDER BY "createdAt", "id"`,
    requestId,
  );
const legs = (txId: string) =>
  fix.$queryRawUnsafe<Array<{ code: string; tenantId: string | null; micros: string }>>(
    `SELECT a."code", a."tenantId", l."amountMicros"::text AS micros FROM "LedgerLeg" l JOIN "LedgerAccount" a ON a."id" = l."accountId"
      WHERE l."transactionId" = $1::uuid ORDER BY l."amountMicros" DESC`,
    txId,
  );

beforeAll(async () => {
  nest = await createApp();
  await nest.init();
  http = nest.getHttpServer();
  tokens = nest.get(TokenService);
  await Promise.all([app.$connect(), authn.$connect(), finance.$connect()]);
  const p = await fix.permission.findUnique({ where: { key: FUND } });
  expect(p, "billing.funding.manual must be seeded").not.toBeNull();
  fx.P = await tenant("PLATFORM");
}, 60_000);

afterAll(async () => {
  await Promise.all([app.$disconnect(), authn.$disconnect(), finance.$disconnect()]);
  await nest.close();
});

// =================================================================== 1. end to end
describe("maker-checker funding over HTTP (ADR-0026 F4/F9)", () => {
  it("[1] maker records a verified transfer, a different checker approves: ONE ledger transaction (debit cash_clearing, credit customer_funds), audited", async () => {
    const acct = await prepaidAccount();
    const maker = await funder();
    const checker = await funder();
    const d = requestDetails(acct.id, { amountMinor: "250000" });

    const s1 = await confirmedStepUp(maker, "prepaid.funding.request", d);
    // The confirmation shows the REAL details, from the database, to the maker's email of record.
    expect(s1.to).toBe(maker.email);
    expect(s1.message).toContain(acct.accountNumber);
    expect(s1.message).toContain("2,500.00 USD");
    expect(s1.message).toContain(d.bankReference);
    const created = await request(http).post(URL).set("Authorization", `Bearer ${maker.token}`).send({ ...d, stepUpGrantId: s1.grantId, stepUpAttestation: s1.attestation });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({ status: "PENDING", replayed: false });
    const requestId = created.body.id as string;
    const hash = created.body.detailsHash as string;
    expect(hash).toMatch(/^v1:[0-9a-f]{64}$/);

    // The checker reviews it (read API) and approves exactly that version.
    const view = await request(http).get(`${URL}/${requestId}`).set("Authorization", `Bearer ${checker.token}`);
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ amountMinor: "250000", currency: "USD", bankReference: d.bankReference, status: "PENDING", detailsHash: hash });
    expect(view.body).not.toHaveProperty("idempotencyKey");

    const s2 = await confirmedStepUp(checker, "prepaid.funding.approve", { requestId, expectedDetailsHash: hash });
    expect(s2.message).toContain("APPROVE");
    expect(s2.message).toContain("2,500.00 USD");
    const approved = await request(http)
      .post(`${URL}/${requestId}/approve`)
      .set("Authorization", `Bearer ${checker.token}`)
      .send({ expectedDetailsHash: hash, stepUpGrantId: s2.grantId, stepUpAttestation: s2.attestation });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.status).toBe("APPROVED");
    const txId = approved.body.ledgerTransactionId as string;

    // Accounting (owner-approved treatment, LG004 validated): platform clearing debited, tenant funds credited.
    expect(await legs(txId)).toEqual([
      { code: "cash_clearing:USD", tenantId: null, micros: "2500000000" },
      { code: `customer_funds:${acct.accountNumber}`, tenantId: acct.tenantId, micros: "-2500000000" },
    ]);
    const lt = await fix.ledgerTransaction.findUniqueOrThrow({ where: { id: txId } });
    expect(lt.ownerTenantId).toBe(acct.tenantId);
    const r = await fundingRequest(requestId);
    expect(r).toMatchObject({ status: "APPROVED", decidedByUserId: checker.userId, ledgerTransactionId: txId });

    // Same-transaction ALLOWED evidence written by the definers only (FN090 / FA006), the approval carrying the ledger id.
    const ev = await audits(requestId);
    expect(ev.map((e) => [e.operation, e.decision, e.reasonCode])).toEqual([
      ["prepaid.funding.request", "ALLOWED", "FUNDING_REQUESTED"],
      ["prepaid.funding.approve", "ALLOWED", "FUNDING_APPROVED"],
    ]);
    expect(ev[1].ledgerTransactionId).toBe(txId);
    expect(ev.every((e) => e.permission === FUND)).toBe(true);

    // The confirmation stores no code: only its HMAC, and it is confirmed + bound to the grant.
    const c = await fix.$queryRawUnsafe<Array<{ codeMac: string; confirmedAt: Date | null; attempts: number }>>(
      `SELECT "codeMac", "confirmedAt", "attempts" FROM "StepUpConfirmation" WHERE "id" = $1::uuid`,
      s2.confirmationId,
    );
    expect(c[0].codeMac).toMatch(/^[0-9a-f]{64}$/);
    expect(c[0].confirmedAt).not.toBeNull();
    expect(c[0].attempts).toBe(1);
  });

  it("[2] the maker cannot approve their own request (403 separation_of_duties, DENIED audit, no posting)", async () => {
    const acct = await prepaidAccount();
    const maker = await funder();
    const d = requestDetails(acct.id);
    const s1 = await confirmedStepUp(maker, "prepaid.funding.request", d);
    const created = await request(http).post(URL).set("Authorization", `Bearer ${maker.token}`).send({ ...d, stepUpGrantId: s1.grantId, stepUpAttestation: s1.attestation });
    expect(created.status).toBe(201);
    const op = { requestId: created.body.id, expectedDetailsHash: created.body.detailsHash };
    const s2 = await confirmedStepUp(maker, "prepaid.funding.approve", op);
    const res = await request(http)
      .post(`${URL}/${created.body.id}/approve`)
      .set("Authorization", `Bearer ${maker.token}`)
      .send({ expectedDetailsHash: op.expectedDetailsHash, stepUpGrantId: s2.grantId, stepUpAttestation: s2.attestation });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("separation_of_duties");
    expect((await fundingRequest(created.body.id)).status).toBe("PENDING");
    const denied = await fix.financialAuditEvent.findMany({ where: { actorUserId: maker.userId, decision: "DENIED", operation: "prepaid.funding.approve" } });
    expect(denied.map((e) => e.reasonCode)).toEqual(["SEPARATION_OF_DUTIES"]);
  });
});

// =================================================================== 2. RR-TXSIG-001
describe("out-of-band transaction confirmation (RR-TXSIG-001, ADR-0026 F9)", () => {
  it("[3] a TOTP alone is not enough for a money-moving purpose (403); other purposes take no confirmation", async () => {
    const acct = await prepaidAccount();
    const maker = await funder();
    const d = requestDetails(acct.id);
    const res = await request(http).post("/v1/auth/step-up").set("Authorization", `Bearer ${maker.token}`).send({ purpose: "prepaid.funding.request", operation: d, code: nextTotp(maker) });
    expect(res.status).toBe(403);
    const ev = await fix.securityEvent.findMany({ where: { userId: maker.userId, type: "step_up.failed" } });
    expect(JSON.stringify(ev.map((e) => e.metadata))).toContain("confirmation_required");
    // A confirmation cannot be started for a purpose that does not move money.
    const rej = await beginConfirmation(maker, "prepaid.funding.reject", { requestId: acct.id, reasonCode: "NO_FUNDS_RECEIVED" });
    expect(rej.status).toBe(400);
  });

  it("[4] the confirmation is bound to the details it showed: it cannot authorize a different amount; a wrong code burns an attempt", async () => {
    const acct = await prepaidAccount();
    const maker = await funder();
    const shown = requestDetails(acct.id, { amountMinor: "1000" });
    const begun = await beginConfirmation(maker, "prepaid.funding.request", shown);
    expect(begun.status).toBe(201);
    expect(begun.body.destinationHint).toMatch(/^.\*\*\*@funding\.test$/);
    const { code } = await confirmationCode(begun.body.confirmationId);
    // A substituted operation (same confirmation, different amount) is refused before the TOTP is checked.
    const swapped = { ...shown, amountMinor: "99999999" };
    const res1 = await request(http)
      .post("/v1/auth/step-up")
      .set("Authorization", `Bearer ${maker.token}`)
      .send({ purpose: "prepaid.funding.request", operation: swapped, code: "000000", confirmationId: begun.body.confirmationId, confirmationCode: code });
    expect(res1.status).toBe(403);
    // A wrong code for the right operation consumes an attempt.
    const wrong = code === "00000000" ? "00000001" : "00000000";
    const res2 = await request(http)
      .post("/v1/auth/step-up")
      .set("Authorization", `Bearer ${maker.token}`)
      .send({ purpose: "prepaid.funding.request", operation: shown, code: "000000", confirmationId: begun.body.confirmationId, confirmationCode: wrong });
    expect(res2.status).toBe(403);
    const row = await fix.$queryRawUnsafe<Array<{ attempts: number; confirmedAt: Date | null }>>(
      `SELECT "attempts", "confirmedAt" FROM "StepUpConfirmation" WHERE "id" = $1::uuid`,
      begun.body.confirmationId,
    );
    expect(row[0]).toEqual({ attempts: 1, confirmedAt: null });
  });

  it("[5] a newer confirmation supersedes the older one for the same purpose", async () => {
    const acct = await prepaidAccount();
    const maker = await funder();
    const d = requestDetails(acct.id);
    const first = await beginConfirmation(maker, "prepaid.funding.request", d);
    const second = await beginConfirmation(maker, "prepaid.funding.request", d);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    const { code } = await confirmationCode(first.body.confirmationId);
    const res = await request(http)
      .post("/v1/auth/step-up")
      .set("Authorization", `Bearer ${maker.token}`)
      .send({ purpose: "prepaid.funding.request", operation: d, code: nextTotp(maker), confirmationId: first.body.confirmationId, confirmationCode: code });
    expect(res.status).toBe(403);
    const r = await fix.$queryRawUnsafe<Array<{ superseded: boolean }>>(`SELECT "supersededAt" IS NOT NULL AS superseded FROM "StepUpConfirmation" WHERE "id" = $1::uuid`, first.body.confirmationId);
    expect(r[0].superseded).toBe(true);
  });

  it("[6] the database refuses a money-moving grant without a confirmation confirmed in the same transaction (SG005), and any confirmation on other purposes", async () => {
    const a = await funder();
    const od = operationDigest("prepaid.funding.request", requestDetails(a.membershipId));
    const insert = `INSERT INTO "StepUpGrant" ("userId","sessionId","tenantId","purpose","operationDigest","expiresAt") VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5, now() + interval '300 seconds')`;
    expect(await probe(authn, insert, a.userId, a.sessionId, a.tenantId, "prepaid.funding.request", od)).toBe("SG005");
    expect(await probe(authn, insert, a.userId, a.sessionId, a.tenantId, "prepaid.funding.approve", od)).toBe("SG005");
    // A confirmation confirmed in an EARLIER transaction does not back a new grant.
    const c = await authn.$queryRawUnsafe<Array<{ id: string }>>(
      `INSERT INTO "StepUpConfirmation" ("userId","sessionId","tenantId","purpose","operationDigest","codeMac","expiresAt") VALUES ($1::uuid,$2::uuid,$3::uuid,'prepaid.funding.request',$4,repeat('0',64), now() + interval '290 seconds') RETURNING "id"`,
      a.userId,
      a.sessionId,
      a.tenantId,
      od,
    );
    await authn.$executeRawUnsafe(`UPDATE "StepUpConfirmation" SET "attempts" = 1, "confirmedAt" = now() WHERE "id" = $1::uuid`, c[0].id);
    expect(
      await probe(
        authn,
        `INSERT INTO "StepUpGrant" ("userId","sessionId","tenantId","purpose","operationDigest","confirmationId","expiresAt") VALUES ($1::uuid,$2::uuid,$3::uuid,'prepaid.funding.request',$4,$5::uuid, now() + interval '300 seconds')`,
        a.userId,
        a.sessionId,
        a.tenantId,
        od,
        c[0].id,
      ),
    ).toBe("SG005");
    // A confirmation is final once confirmed (SC002) and never deleted (SC004).
    expect(await probe(authn, `UPDATE "StepUpConfirmation" SET "attempts" = 2 WHERE "id" = $1::uuid`, c[0].id)).toBe("SC002");
    expect(await probe(fix, `DELETE FROM "StepUpConfirmation" WHERE "id" = $1::uuid`, c[0].id)).toBe("SC004");
  });

  it("[7] the general and financial runtimes can neither read nor write confirmations or their messages (42501)", async () => {
    for (const c of [app, finance]) {
      expect(await probe(c, `SELECT 1 FROM "StepUpConfirmation" LIMIT 1`)).toBe("42501");
      expect(await probe(c, `SELECT 1 FROM "AuthnMessageOutbox" LIMIT 1`)).toBe("42501");
    }
    expect(await probe(app, `SELECT 1 FROM "PrepaidFundingRequest" LIMIT 1`)).toBe("42501");
    expect(await probe(app, `SELECT * FROM billing.funding_confirmation_view(NULL, NULL, NULL, NULL)`)).toBe("42501");
    expect(await probe(finance, `SELECT * FROM billing.funding_confirmation_view(NULL, NULL, NULL, NULL)`)).toBe("42501");
    for (const c of [app, finance, authn]) {
      expect(await probe(c, `SELECT billing.funding_actor_eligible(NULL, NULL)`)).toBe("42501");
    }
  });

  it("[7a] only an eligible funder can start a confirmation: no account detail reaches anyone else (review F1)", async () => {
    const acct = await prepaidAccount();
    const outsider = await member(); // MFA platform member WITHOUT billing.funding.manual
    const res = await beginConfirmation(outsider, "prepaid.funding.request", requestDetails(acct.id));
    expect(res.status).toBe(403);
    const queued = await fix.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT count(*)::int AS n FROM "AuthnMessageOutbox" WHERE "userId" = $1::uuid`,
      outsider.userId,
    );
    expect(queued[0].n).toBe(0);
    // The view itself returns nothing for an ineligible actor, even to the authentication identity.
    const rows = await authn.$queryRawUnsafe<unknown[]>(
      `SELECT * FROM billing.funding_confirmation_view($1::uuid, $2::uuid, $3::uuid, NULL)`,
      outsider.userId,
      outsider.tenantId,
      acct.id,
    );
    expect(rows).toHaveLength(0);
  });

  it("[7b] the one-time code is redacted from the outbox when the message is delivered (review F3)", async () => {
    const acct = await prepaidAccount();
    const maker = await funder();
    const begun = await beginConfirmation(maker, "prepaid.funding.request", requestDetails(acct.id));
    expect(begun.status).toBe(201);
    const { code } = await confirmationCode(begun.body.confirmationId);
    await authn.$executeRawUnsafe(`UPDATE "AuthnMessageOutbox" SET "sentAt" = now() WHERE "confirmationId" = $1::uuid`, begun.body.confirmationId);
    const after = await fix.$queryRawUnsafe<Array<{ body: string; sent: boolean }>>(
      `SELECT "body", "sentAt" IS NOT NULL AS sent FROM "AuthnMessageOutbox" WHERE "confirmationId" = $1::uuid`,
      begun.body.confirmationId,
    );
    expect(after[0].sent).toBe(true);
    expect(after[0].body).not.toContain(code);
    expect(after[0].body).toContain("Confirmation code: [redacted]");
    // A delivered message is final; its body cannot be rewritten.
    expect(
      await probe(authn, `UPDATE "AuthnMessageOutbox" SET "sentAt" = now() + interval '1 second' WHERE "confirmationId" = $1::uuid`, begun.body.confirmationId),
    ).toBe("SC005");
  });

  it("[8] changing a user's email revokes every financial assignment of that user (EMAIL_CHANGED)", async () => {
    const a = await funder();
    await app.$executeRawUnsafe(`UPDATE "User" SET "email" = $2 WHERE "id" = $1::uuid`, a.userId, `${uniq("moved")}@funding.test`);
    const rows = await fix.financialPermissionAssignment.findMany({ where: { membershipId: a.membershipId, permissionKey: FUND } });
    expect(rows.map((r) => [r.status, r.revocationKind])).toEqual([["REVOKED", "EMAIL_CHANGED"]]);
  });
});

// =================================================================== 3. database refusals (restricted identities)
describe("funding definers re-verify everything (ADR-0026 F5/F8/F10)", () => {
  it("[9] RR-2: a confirmed grant for other details is refused by the database (FN003)", async () => {
    const acct = await prepaidAccount();
    const a = await funder();
    const d = requestDetails(acct.id);
    expect((await dbCreate(a, d, { ...d, amountMinor: "1" })).code).toBe("FN003");
  });

  it("[10] actor and authority: no assignment (FN002), a role grant confers nothing (FN002), no MFA (FN001)", async () => {
    const acct = await prepaidAccount();
    expect((await dbCreate(await member(), requestDetails(acct.id))).code).toBe("FN002");
    expect((await dbCreate(await member({ rolePerms: [FUND] }), requestDetails(acct.id))).code).toBe("FN002");
    // MFA disabled after the assignment: the database refuses the actor (FN001), or the MFA_DISABLED
    // auto-revocation already removed the authority (FN002) — never a request.
    const noMfa = await funder();
    await authn.$executeRawUnsafe(`UPDATE "User" SET "mfaEnabled" = false WHERE "id" = $1::uuid`, noMfa.userId);
    expect(["FN001", "FN002"]).toContain((await dbCreate(noMfa, requestDetails(acct.id))).code);
  });

  it("[11] account checks: unknown account (FN005), currency mismatch (FN006)", async () => {
    const acct = await prepaidAccount();
    const a = await funder();
    expect((await dbCreate(a, requestDetails("01960000-0000-7000-8000-00000000dead"))).code).toBe("FN005");
    expect((await dbCreate(a, requestDetails(acct.id, { currency: "EUR" }))).code).toBe("FN006");
  });

  it("[12] idempotency: an identical replay returns the original (no second request); a different payload under the key is FN010", async () => {
    const acct = await prepaidAccount();
    const a = await funder();
    const d = requestDetails(acct.id);
    const r1 = await dbCreate(a, d);
    expect(r1.code).toBe("OK");
    const r2 = await dbCreate(a, d);
    expect(r2.value).toMatchObject({ request_id: r1.value?.request_id, replayed: true });
    expect((await dbCreate(a, { ...d, amountMinor: "999" })).code).toBe("FN010");
  });

  it("[13] a bank reference is recorded at most once while live (FN011)", async () => {
    const acct = await prepaidAccount();
    const ref = bankRef();
    expect((await dbCreate(await funder(), requestDetails(acct.id, { bankReference: ref }))).code).toBe("OK");
    expect((await dbCreate(await funder(), requestDetails(acct.id, { bankReference: ref }))).code).toBe("FN011");
    // The same transfer typed with separators is the same reference (review F4).
    const spaced = `${ref.slice(0, 4)}-${ref.slice(4, 8)}/${ref.slice(8)}`;
    expect((await dbCreate(await funder(), requestDetails(acct.id, { bankReference: spaced }))).code).toBe("FN011");
  });

  it("[14] checker refusals: stale hash (FN012), self-approval (FN020), reject by the maker (FN020), cancel by another (FN022); decided requests are final (FN009)", async () => {
    const acct = await prepaidAccount();
    const maker = await funder();
    const checker = await funder();
    const r = await dbCreate(maker, requestDetails(acct.id));
    const id = r.value!.request_id;
    const hash = r.value!.details_hash;
    expect((await dbApprove(checker, id, `v1:${"0".repeat(64)}`)).code).toBe("FN012");
    expect((await dbApprove(maker, id, hash)).code).toBe("FN020");
    expect((await dbReject(maker, id)).code).toBe("FN020");
    expect((await dbCancel(checker, id)).code).toBe("FN022");
    const rej = await dbReject(checker, id);
    expect(rej.value?.status).toBe("REJECTED");
    expect((await dbApprove(checker, id, hash)).code).toBe("FN009");
    expect((await dbCancel(maker, id)).code).toBe("FN009");
    const ev = await audits(id);
    expect(ev.map((e) => e.reasonCode)).toEqual(["FUNDING_REQUESTED", "NO_FUNDS_RECEIVED"]);
  });

  it("[15] the maker may cancel their own pending request", async () => {
    const acct = await prepaidAccount();
    const maker = await funder();
    const r = await dbCreate(maker, requestDetails(acct.id));
    expect((await dbCancel(maker, r.value!.request_id)).value?.status).toBe("CANCELLED");
  });

  it("[16] a maker whose authority was revoked before approval invalidates the request (FN021)", async () => {
    const acct = await prepaidAccount();
    const maker = await funder();
    const checker = await funder();
    const r = await dbCreate(maker, requestDetails(acct.id));
    await revokeFixtureAssignments(fix, maker.membershipId, checker.userId, [FUND]);
    expect((await dbApprove(checker, r.value!.request_id, r.value!.details_hash)).code).toBe("FN021");
  });

  it("[17] two checkers approving concurrently post exactly ONE ledger transaction", async () => {
    const acct = await prepaidAccount();
    const maker = await funder();
    const [c1, c2] = [await funder(), await funder()];
    const r = await dbCreate(maker, requestDetails(acct.id));
    const id = r.value!.request_id;
    const out = await Promise.all([dbApprove(c1, id, r.value!.details_hash), dbApprove(c2, id, r.value!.details_hash)]);
    const ok = out.filter((o) => o.code === "OK");
    expect(ok).toHaveLength(1);
    expect(["FN009", "55P03", "40001", "40P01"]).toContain(out.find((o) => o.code !== "OK")?.code);
    const posted = await fix.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT count(*)::int AS n FROM "LedgerTransaction" WHERE "sourceType" = 'prepaid_funding_request' AND "sourceRef" = $1`,
      id,
    );
    expect(posted[0].n).toBe(1);
  });

  it("[18] FA006: ALLOWED funding audit rows come only from the definers; the financial identity cannot forge one", async () => {
    const acct = await prepaidAccount();
    const a = await funder();
    expect(
      await probe(
        finance,
        `INSERT INTO "FinancialAuditEvent" ("operation","decision","actorUserId","actorTenantId","tenantId","billingAccountId","permission","reasonCode")
         VALUES ('prepaid.funding.approve','ALLOWED',$1::uuid,$2::uuid,$3::uuid,$4::uuid,'billing.funding.manual','FUNDING_APPROVED')`,
        a.userId,
        a.tenantId,
        acct.tenantId,
        acct.id,
      ),
    ).toBe("FA006");
  });

  it("[19] refund-not-forfeit: a funded account cannot complete closure while it holds funds (BL008)", async () => {
    const acct = await prepaidAccount();
    const maker = await funder();
    const checker = await funder();
    const r = await dbCreate(maker, requestDetails(acct.id, { amountMinor: "500" }));
    expect((await dbApprove(checker, r.value!.request_id, r.value!.details_hash)).code).toBe("OK");
    const closer = await member({ keys: ["billing.account.close"] });
    // Through the real lifecycle API (it writes the mandatory ALLOWED audit event, BL010).
    const step = async (to: "CLOSING" | "CLOSED") => {
      const key = idem();
      const g = await fix.$queryRawUnsafe<Array<{ id: string }>>(
        `INSERT INTO "StepUpGrant" ("userId","sessionId","tenantId","purpose","expiresAt") VALUES ($1::uuid,$2::uuid,$3::uuid,'billing_account.transition', now() + interval '300 seconds') RETURNING "id"`,
        closer.userId,
        closer.sessionId,
        closer.tenantId,
      );
      const att = await bindStepUp(fix, closer, "billing_account.transition", g[0].id, {
        billingAccountId: acct.id,
        toStatus: to,
        reasonCode: "CUSTOMER_REQUEST",
        idempotencyKey: key,
      });
      return request(http)
        .post(`/v1/platform/billing-accounts/${acct.id}/transitions`)
        .set("Authorization", `Bearer ${closer.token}`)
        .set("Idempotency-Key", key)
        .send({ toStatus: to, reasonCode: "CUSTOMER_REQUEST", stepUpGrantId: g[0].id, stepUpAttestation: att });
    };
    const closing = await step("CLOSING");
    expect(closing.status, JSON.stringify(closing.body)).toBe(201);
    // BL008: CLOSING -> CLOSED is refused while customer_funds holds the funded balance (409).
    expect((await step("CLOSED")).status).toBe(409);
    expect((await fix.billingAccount.findUniqueOrThrow({ where: { id: acct.id } })).status).toBe("CLOSING");
  });
});
