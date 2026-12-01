import "./e2e-guard"; // INC-DB-001B: two-stage target guard — must stay the FIRST import
import { fixturePrisma } from "./fixture-db";
/**
 * Phase 13-3C-V — prepaid funding verification and completion.
 *
 * Real PostgreSQL 18 + Redis, the in-process service topology (api → authn → finance
 * over the authenticated internal protocol, each with its own database identity) and
 * the authentication-domain delivery worker running as telvyn_authn with an in-memory
 * capture transport (no SMTP, no provider, no real recipient):
 *   V1  the complete positive posting: confirmations delivered by the worker, two
 *       operators, one ledger transaction, exact integer-micros balances, audit;
 *   V2  confirmation delivery (TXSIG-DELIVERY-001): verified recipient only, no late or
 *       superseded delivery, retention, transport outage / timeout / retry, two workers;
 *   V3  RR-2 / RR-TXSIG-001 substitution resistance of a compromised general API;
 *   V4  concurrency: attempt limit, reciprocal approvals (DL-1), approval vs revocation;
 *   V5  lost response, rollback on injected failure, input and scope refusals;
 *   V6  audit and ledger ownership (RR-2-AUD FA007, X-R06).
 * Funding holders receive billing.funding.manual through owner FIXTURE assignments
 * (E2E-marked database only). Every test uses fresh users, tenants and accounts.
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
import { AuthnPrismaService } from "../src/infra/trust-prisma.service";
import { AuthnMessageDeliveryService, type DeliveryOptions } from "../src/authn/authn-message-delivery.service";
import { grantFixtureAssignments, revokeFixtureAssignments } from "./financial-permission-fixture";
import { bindStepUp } from "./step-up-attestation-fixture";
import { CaptureLogger, CaptureMailTransport } from "./capture-mail-transport";

const fix = fixturePrisma;
const app = new PrismaClient(); // DATABASE_URL → telvyn_app
const authn = new PrismaClient({ datasources: { db: { url: process.env.AUTHN_DATABASE_URL as string } } });
const finance = new PrismaClient({ datasources: { db: { url: process.env.FINANCE_DATABASE_URL as string } } });
const workerDb = new AuthnPrismaService(process.env.AUTHN_DATABASE_URL as string); // the worker's own telvyn_authn client
let nest: NestExpressApplication;
let http: ReturnType<NestExpressApplication["getHttpServer"]>;
let tokens: TokenService;

const RUN = `pfv-${Date.now().toString(36)}`;
let seq = 0;
const uniq = (p: string) => `${RUN}-${p}-${++seq}`;
const idem = () => `${RUN}-k${++seq}-${Math.random().toString(36).slice(2, 10)}`;
const bankRef = () => `V${Date.now().toString(36).toUpperCase()}${(++seq).toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
const TX = { timeout: 20_000, maxWait: 10_000 };
const FUND = "billing.funding.manual";
const URL = "/v1/billing/funding-requests";
const today = () => new Date().toISOString().slice(0, 10);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

// ---------------------------------------------------------------- delivery worker (telvyn_authn)
const OPTS: DeliveryOptions = { batchSize: 200, sendTimeoutMs: 1_500, minRemainingSeconds: 15, intervalMs: 0 };
const mailbox = new CaptureMailTransport();
const workerLog = new CaptureLogger();
const worker = new AuthnMessageDeliveryService(workerDb, mailbox, workerLog, OPTS);
/** Deliver everything currently due (also drains messages left by earlier tests). */
const deliver = () => worker.deliverDue();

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
const fx = {} as { P: string; P2: string };

async function tenant(type: "PLATFORM" | "CUSTOMER" = "CUSTOMER") {
  return (await fix.tenant.create({ data: { slug: uniq("t"), name: `Verified Funding Co ${seq}`, type, status: "ACTIVE" } })).id;
}

async function member(o: { keys?: string[]; tenantId?: string; verified?: boolean } = {}): Promise<Member> {
  const tenantId = o.tenantId ?? fx.P;
  const secret = authenticator.generateSecret();
  const email = `${uniq("u")}@funding-verify.test`;
  const user = await fix.user.create({
    data: {
      email,
      emailVerifiedAt: o.verified === false ? null : new Date(),
      passwordHash: "x",
      status: "ACTIVE",
      mfaEnabled: true,
      mfaSecretEnc: encryptSecret(secret, loadEnv().APP_ENCRYPTION_KEY),
    },
  });
  const m = await fix.membership.create({ data: { userId: user.id, tenantId, status: "ACTIVE" } });
  if (o.keys?.length) await grantFixtureAssignments(fix, m.id, o.keys);
  const session = await fix.session.create({ data: { userId: user.id, tenantId, expiresAt: new Date(Date.now() + 86_400_000) } });
  return { userId: user.id, tenantId, membershipId: m.id, sessionId: session.id, secret, email, token: tokens.signAccess(user.id, session.id, tenantId).accessToken, totp: -1 };
}
const funder = (tenantId?: string) => member({ keys: [FUND], tenantId });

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
  const att = await bindStepUp(fix, prov, "billing_account.provision", g[0].id, { ...details, idempotencyKey: key });
  const res = await request(http)
    .post("/v1/platform/billing-accounts")
    .set("Authorization", `Bearer ${prov.token}`)
    .set("Idempotency-Key", key)
    .send({ ...details, stepUpGrantId: g[0].id, stepUpAttestation: att });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { id: res.body.id as string, tenantId, accountNumber: res.body.accountNumber as string };
}

const requestDetails = (accountId: string, o: { amountMinor?: string; bankReference?: string; currency?: string; valueDate?: string } = {}) => ({
  billingAccountId: accountId,
  currency: o.currency ?? "USD",
  amountMinor: o.amountMinor ?? "250000",
  bankReference: o.bankReference ?? bankRef(),
  valueDate: o.valueDate ?? today(),
  idempotencyKey: idem(),
});

function nextTotp(a: Member): string {
  if (a.totp > 1) throw new Error("at most three TOTP steps per member in one window");
  return authenticator.clone({ epoch: Date.now() + a.totp++ * 30_000 }).generate(a.secret);
}

const beginConfirmation = (a: Member, purpose: string, operation: Record<string, unknown>) =>
  request(http).post("/v1/auth/step-up/confirmations").set("Authorization", `Bearer ${a.token}`).send({ purpose, operation });

const stepUp = (a: Member, body: Record<string, unknown>) => request(http).post("/v1/auth/step-up").set("Authorization", `Bearer ${a.token}`).send(body);

/** Begin → the WORKER delivers → the code is read from the actor's (captured) mailbox → TOTP + code → grant. */
async function deliveredStepUp(a: Member, purpose: string, operation: Record<string, unknown>) {
  const begun = await beginConfirmation(a, purpose, operation);
  expect(begun.status, JSON.stringify(begun.body)).toBe(201);
  expect(JSON.stringify(begun.body)).not.toMatch(/\b\d{8}\b/);
  await deliver();
  const { code, message } = mailbox.latestCode(a.email);
  const res = await stepUp(a, { purpose, operation, code: nextTotp(a), confirmationId: begun.body.confirmationId, confirmationCode: code });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  expect(JSON.stringify(res.body)).not.toContain(code);
  return { grantId: res.body.grantId as string, attestation: res.body.attestation as string, confirmationId: begun.body.confirmationId as string, code, message };
}

// ---------------------------------------------------------------- DB level (restricted identities)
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

function asFinance<T>(grantId: string, call: (tx: Tx) => Promise<T>) {
  return inTx(finance, async (tx) => {
    await tx.$executeRawUnsafe(`UPDATE "StepUpGrant" SET "consumedAt" = now() WHERE "id" = $1::uuid`, grantId);
    return call(tx);
  });
}
const createSql = `SELECT * FROM billing.prepaid_funding_request_create($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::"Currency",$7::bigint,$8,$9::date,$10)`;
const approveSql = `SELECT * FROM billing.prepaid_funding_request_approve($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6)`;

type Details = ReturnType<typeof requestDetails>;
/** Grant bound to `grantFor`, definer called with `d` (they differ only to prove the database's own input checks). */
async function dbCreate(a: Member, d: Details, grantFor: Details = d) {
  const g = await boundGrant(a, "prepaid.funding.request", grantFor);
  return asFinance(g, async (tx) =>
    (await tx.$queryRawUnsafe<CreateRow[]>(createSql, a.userId, a.tenantId, a.sessionId, g, d.billingAccountId, d.currency, d.amountMinor, d.bankReference, d.valueDate, d.idempotencyKey))[0],
  );
}
async function dbApprove(a: Member, requestId: string, hash: string) {
  const g = await boundGrant(a, "prepaid.funding.approve", { requestId, expectedDetailsHash: hash });
  return asFinance(g, async (tx) => (await tx.$queryRawUnsafe<DecisionRow[]>(approveSql, a.userId, a.tenantId, a.sessionId, g, requestId, hash))[0]);
}

const fundingRequest = (id: string) => fix.prepaidFundingRequest.findUniqueOrThrow({ where: { id } });
const postedFor = async (requestId: string) =>
  (
    await fix.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT count(*)::int AS n FROM "LedgerTransaction" WHERE "sourceType" = 'prepaid_funding_request' AND "sourceRef" = $1`,
      requestId,
    )
  )[0].n;
/** Ledger balance (sum of legs, integer micros) of the account with this code. */
const balance = async (code: string) =>
  BigInt(
    (
      await fix.$queryRawUnsafe<Array<{ b: string }>>(
        `SELECT coalesce(sum(l."amountMicros"), 0)::text AS b FROM "LedgerLeg" l JOIN "LedgerAccount" a ON a."id" = l."accountId" WHERE a."code" = $1`,
        code,
      )
    )[0].b,
  );

beforeAll(async () => {
  nest = await createApp();
  await nest.init();
  await nest.listen(0, "127.0.0.1");
  http = nest.getHttpServer();
  tokens = nest.get(TokenService);
  await Promise.all([app.$connect(), authn.$connect(), finance.$connect(), workerDb.$connect()]);
  expect(await fix.permission.findUnique({ where: { key: FUND } }), "billing.funding.manual must be seeded").not.toBeNull();
  fx.P = await tenant("PLATFORM");
  fx.P2 = await tenant("PLATFORM");
}, 60_000);

afterAll(async () => {
  await Promise.all([app.$disconnect(), authn.$disconnect(), finance.$disconnect(), workerDb.$disconnect()]);
  await nest.close();
});

// =================================================================== V1. positive posting
describe("V1 complete funding through the trusted delivery path", () => {
  it("[V1] maker and an independent checker, each confirmed out of band by the worker: ONE posting, exact micros, atomic evidence", async () => {
    const acct = await prepaidAccount();
    const maker = await funder();
    const checker = await funder();
    const fundsCode = `customer_funds:${acct.accountNumber}`;
    const [fundsBefore, clearingBefore] = [await balance(fundsCode), await balance("cash_clearing:USD")];
    expect(fundsBefore).toBe(0n);

    // 1-3. Maker: request confirmation delivered by the worker to the maker's verified address only.
    const d = requestDetails(acct.id, { amountMinor: "250000" });
    const s1 = await deliveredStepUp(maker, "prepaid.funding.request", d);
    expect(mailbox.inbox(maker.email)).toHaveLength(1);
    expect(s1.message.to).toBe(maker.email);
    expect(s1.message.body).toContain(acct.accountNumber);
    expect(s1.message.body).toContain("2,500.00 USD");
    expect(s1.message.body).toContain(d.bankReference);
    expect(s1.message.body).toContain(`Value date: ${d.valueDate}`);
    // Delivered → stamped → the stored body no longer holds the code.
    const out1 = await fix.$queryRawUnsafe<Array<{ body: string; sent: boolean }>>(
      `SELECT "body", "sentAt" IS NOT NULL AS sent FROM "AuthnMessageOutbox" WHERE "confirmationId" = $1::uuid`,
      s1.confirmationId,
    );
    expect(out1).toEqual([{ body: expect.stringContaining("Confirmation code: [redacted]"), sent: true }]);
    expect(out1[0].body).not.toContain(s1.code);

    const created = await request(http).post(URL).set("Authorization", `Bearer ${maker.token}`).send({ ...d, stepUpGrantId: s1.grantId, stepUpAttestation: s1.attestation });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const requestId = created.body.id as string;
    const hash = created.body.detailsHash as string;

    // 4-5. Checker: their OWN confirmation of the exact immutable request, then approval.
    const s2 = await deliveredStepUp(checker, "prepaid.funding.approve", { requestId, expectedDetailsHash: hash });
    expect(s2.message.to).toBe(checker.email);
    expect(s2.code).not.toBe(s1.code);
    expect(s2.message.body).toContain("APPROVE");
    expect(s2.message.body).toContain("2,500.00 USD");
    expect(s2.message.body).toContain(`Request: ${requestId}`);
    expect(mailbox.inbox(maker.email)).toHaveLength(1); // nothing of the checker's reached the maker
    const approved = await request(http)
      .post(`${URL}/${requestId}/approve`)
      .set("Authorization", `Bearer ${checker.token}`)
      .send({ expectedDetailsHash: hash, stepUpGrantId: s2.grantId, stepUpAttestation: s2.attestation });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const txId = approved.body.ledgerTransactionId as string;

    // 6-9. One balanced posting: debit platform cash_clearing, credit the tenant's customer_funds, exact integer micros.
    const legs = await fix.$queryRawUnsafe<Array<{ code: string; tenantId: string | null; micros: string }>>(
      `SELECT a."code", a."tenantId", l."amountMicros"::text AS micros FROM "LedgerLeg" l JOIN "LedgerAccount" a ON a."id" = l."accountId"
        WHERE l."transactionId" = $1::uuid ORDER BY l."amountMicros" DESC`,
      txId,
    );
    expect(legs).toEqual([
      { code: "cash_clearing:USD", tenantId: null, micros: "2500000000" },
      { code: fundsCode, tenantId: acct.tenantId, micros: "-2500000000" },
    ]);
    expect(legs.reduce((s, l) => s + BigInt(l.micros), 0n)).toBe(0n);
    expect(await postedFor(requestId)).toBe(1);
    expect((await balance(fundsCode)) - fundsBefore).toBe(-2_500_000_000n); // credit (liability to the customer)
    expect((await balance("cash_clearing:USD")) - clearingBefore).toBe(2_500_000_000n); // debit (asset)
    const lt = await fix.ledgerTransaction.findUniqueOrThrow({ where: { id: txId } });
    expect(lt.ownerTenantId).toBe(acct.tenantId);
    expect(lt).toMatchObject({ sourceType: "prepaid_funding_request", sourceRef: requestId, operation: "prepaid.funding.manual", currency: "USD" });

    // 10. Audit + ownership evidence, all of the same transaction as the posting.
    const lpa = await fix.$queryRawUnsafe<Array<{ operation: string; actorUserId: string; tenantId: string; stepUpGrantId: string; n: number }>>(
      `SELECT "operation", "actorUserId", "tenantId", "stepUpGrantId", cardinality("ledgerAccountIds")::int AS n
         FROM "LedgerPostingAuthorization" WHERE "stepUpGrantId" = $1::uuid`,
      s2.grantId,
    );
    expect(lpa).toEqual([{ operation: "prepaid.funding.manual", actorUserId: checker.userId, tenantId: acct.tenantId, stepUpGrantId: s2.grantId, n: 2 }]);
    const ev = await fix.financialAuditEvent.findMany({ where: { details: { path: ["fundingRequestId"], equals: requestId } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
    expect(ev.map((e) => [e.operation, e.decision, e.actorUserId, e.stepUpGrantId])).toEqual([
      ["prepaid.funding.request", "ALLOWED", maker.userId, s1.grantId],
      ["prepaid.funding.approve", "ALLOWED", checker.userId, s2.grantId],
    ]);
    expect(ev[1].ledgerTransactionId).toBe(txId);
    const req = await fundingRequest(requestId);
    expect(req).toMatchObject({ status: "APPROVED", requesterUserId: maker.userId, decidedByUserId: checker.userId, ledgerTransactionId: txId, decisionStepUpGrantId: s2.grantId });

    // No code anywhere outside the mailbox: audit, security events, worker logs.
    const security = await fix.securityEvent.findMany({ where: { userId: { in: [maker.userId, checker.userId] } } });
    const evidence = JSON.stringify([ev, security]);
    for (const c of [s1.code, s2.code]) {
      expect(evidence).not.toContain(c);
      expect(workerLog.lines.join("\n")).not.toContain(c);
    }
    expect(workerLog.lines.join("\n")).not.toMatch(/@|\b\d{8}\b/);
  });
});

// =================================================================== V2. delivery
describe("V2 confirmation delivery (TXSIG-DELIVERY-001)", () => {
  it("[V2a] an unverified address never receives a code: the confirmation is refused before anything is queued", async () => {
    const acct = await prepaidAccount();
    const a = await member({ keys: [FUND], verified: false });
    const res = await beginConfirmation(a, "prepaid.funding.request", requestDetails(acct.id));
    expect(res.status).toBe(403);
    const n = await fix.$queryRawUnsafe<Array<{ c: number; o: number }>>(
      `SELECT (SELECT count(*)::int FROM "StepUpConfirmation" WHERE "userId" = $1::uuid) AS c,
              (SELECT count(*)::int FROM "AuthnMessageOutbox" WHERE "userId" = $1::uuid) AS o`,
      a.userId,
    );
    expect(n[0]).toEqual({ c: 0, o: 0 });
  });

  it("[V2b] a superseded confirmation is never delivered and its code is redacted by the sweep; only the newest arrives", async () => {
    await deliver();
    const acct = await prepaidAccount();
    const a = await funder();
    const first = await beginConfirmation(a, "prepaid.funding.request", requestDetails(acct.id));
    const second = await beginConfirmation(a, "prepaid.funding.request", requestDetails(acct.id));
    expect([first.status, second.status]).toEqual([201, 201]);
    await deliver();
    expect(mailbox.inbox(a.email)).toHaveLength(1);
    expect(mailbox.inbox(a.email)[0].messageId).toBe(
      (await fix.authnMessageOutbox.findFirstOrThrow({ where: { confirmationId: second.body.confirmationId } })).id,
    );
    await worker.sweep();
    const old = await fix.authnMessageOutbox.findFirstOrThrow({ where: { confirmationId: first.body.confirmationId } });
    expect(old.sentAt).toBeNull();
    expect(old.body).toContain("Confirmation code: [redacted]");
    expect(old.body).not.toMatch(/Confirmation code: \d{8}/);
  });

  it("[V2c] an email change after the confirmation started stops delivery (and revokes the funding assignment)", async () => {
    await deliver();
    const acct = await prepaidAccount();
    const a = await funder();
    const begun = await beginConfirmation(a, "prepaid.funding.request", requestDetails(acct.id));
    expect(begun.status).toBe(201);
    // A compromised general API changes the address of record (the only redirect it could attempt).
    await app.$executeRawUnsafe(`UPDATE "User" SET "email" = $2 WHERE "id" = $1::uuid`, a.userId, `${uniq("attacker")}@funding-verify.test`);
    await deliver();
    expect(mailbox.delivered.filter((m) => m.to.includes("attacker"))).toHaveLength(0);
    expect(mailbox.inbox(a.email)).toHaveLength(0);
    await worker.sweep();
    const msg = await fix.authnMessageOutbox.findFirstOrThrow({ where: { confirmationId: begun.body.confirmationId } });
    expect(msg.sentAt).toBeNull();
    expect(msg.toAddress).toBe(a.email);
    expect(msg.body).toContain("Confirmation code: [redacted]");
    const asg = await fix.financialPermissionAssignment.findMany({ where: { membershipId: a.membershipId, permissionKey: FUND } });
    expect(asg.map((r) => [r.status, r.revocationKind])).toEqual([["REVOKED", "EMAIL_CHANGED"]]);
  });

  it("[V2d] transport outage: the message stays pending (no new code, no log leak) and is delivered exactly once on retry", async () => {
    await deliver();
    const acct = await prepaidAccount();
    const a = await funder();
    const begun = await beginConfirmation(a, "prepaid.funding.request", requestDetails(acct.id));
    const logFrom = workerLog.lines.length;
    mailbox.failNext = 1;
    expect(await deliver()).toEqual({ sent: 0, failed: 1 });
    expect(mailbox.inbox(a.email)).toHaveLength(0);
    const pending = await fix.authnMessageOutbox.findFirstOrThrow({ where: { confirmationId: begun.body.confirmationId } });
    expect(pending.sentAt).toBeNull();
    expect(pending.body).toMatch(/Confirmation code: \d{8}/);
    const newLines = workerLog.lines.slice(logFrom).join("\n");
    expect(newLines).toContain(pending.id);
    expect(newLines).not.toMatch(/@|\b\d{8}\b/);
    expect(newLines).not.toContain(pending.body.slice(0, 20));

    const run2 = await deliver();
    expect(run2.sent).toBeGreaterThanOrEqual(1);
    expect(mailbox.inbox(a.email)).toHaveLength(1);
    expect(await deliver()).toEqual({ sent: 0, failed: 0 });
    expect(mailbox.inbox(a.email)).toHaveLength(1);
    const confs = await fix.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM "StepUpConfirmation" WHERE "userId" = $1::uuid`, a.userId);
    expect(confs[0].n).toBe(1); // a retry never creates another confirmation or code
  });

  it("[V2e] a stalled transport times out; the message is retried and delivered once", async () => {
    await deliver();
    const acct = await prepaidAccount();
    const a = await funder();
    await beginConfirmation(a, "prepaid.funding.request", requestDetails(acct.id));
    mailbox.delayMs = OPTS.sendTimeoutMs + 1_000;
    try {
      expect(await deliver()).toEqual({ sent: 0, failed: 1 });
    } finally {
      mailbox.delayMs = 0;
    }
    expect(mailbox.inbox(a.email)).toHaveLength(0);
    await deliver();
    expect(mailbox.inbox(a.email)).toHaveLength(1);
  });

  it("[V2f] two workers running at once deliver every message exactly once (FOR UPDATE SKIP LOCKED)", async () => {
    await deliver();
    const acct = await prepaidAccount();
    const people = [await funder(), await funder(), await funder(), await funder()];
    for (const p of people) expect((await beginConfirmation(p, "prepaid.funding.request", requestDetails(acct.id))).status).toBe(201);
    mailbox.delayMs = 150;
    const other = new AuthnMessageDeliveryService(workerDb, mailbox, workerLog, OPTS);
    try {
      await Promise.all([worker.deliverDue(), other.deliverDue()]);
    } finally {
      mailbox.delayMs = 0;
    }
    for (const p of people) expect(mailbox.inbox(p.email)).toHaveLength(1);
  });

  it("[V2g] a message whose confirmation is about to end is never sent late; once expired its code is redacted", async () => {
    await deliver();
    const a = await funder();
    // authn-domain insert of a confirmation that expires in 4 s (less than the 15 s minimum remaining life).
    const c = await authn.$queryRawUnsafe<Array<{ id: string }>>(
      `INSERT INTO "StepUpConfirmation" ("userId","sessionId","tenantId","purpose","operationDigest","codeMac","expiresAt")
       VALUES ($1::uuid,$2::uuid,$3::uuid,'prepaid.funding.request',repeat('a',64),repeat('b',64), now() + interval '4 seconds') RETURNING "id"`,
      a.userId,
      a.sessionId,
      a.tenantId,
    );
    await authn.$executeRawUnsafe(
      `INSERT INTO "AuthnMessageOutbox" ("userId","confirmationId","channel","toAddress","subject","body") VALUES ($1::uuid,$2::uuid,'EMAIL',$3,'Telvyn: confirm a funding action',$4)`,
      a.userId,
      c[0].id,
      a.email,
      "Heading\n\nConfirmation code: 12345678\nValid until: soon",
    );
    await deliver();
    expect(mailbox.inbox(a.email)).toHaveLength(0);
    await sleep(4_500);
    await worker.sweep();
    await deliver();
    expect(mailbox.inbox(a.email)).toHaveLength(0);
    const msg = await fix.authnMessageOutbox.findFirstOrThrow({ where: { confirmationId: c[0].id } });
    expect(msg.sentAt).toBeNull();
    expect(msg.body).toBe("Heading\n\nConfirmation code: [redacted]\nValid until: soon");
  });

  it("[V2h] no identity but the authentication service can queue, read or redirect a message", async () => {
    const a = await funder();
    const ins = `INSERT INTO "AuthnMessageOutbox" ("userId","channel","toAddress","subject","body") VALUES ($1::uuid,'EMAIL','x@attacker.test','s','b')`;
    expect(await probe(app, ins, a.userId)).toBe("42501");
    expect(await probe(finance, ins, a.userId)).toBe("42501");
    expect(await probe(app, `SELECT "body" FROM "AuthnMessageOutbox" LIMIT 1`)).toBe("42501");
    expect(await probe(app, `SELECT "codeMac" FROM "StepUpConfirmation" LIMIT 1`)).toBe("42501");
    // Even telvyn_authn cannot redirect or rewrite a queued message.
    expect(await probe(authn, `UPDATE "AuthnMessageOutbox" SET "toAddress" = 'x@attacker.test' WHERE false`)).toBe("42501");
    expect(await probe(authn, `UPDATE "AuthnMessageOutbox" SET "body" = 'x' WHERE false`)).toBe("42501");
  });
});

// =================================================================== V3. substitution resistance
describe("V3 a compromised general API cannot substitute or reuse an authorization (RR-2, RR-TXSIG-001)", () => {
  it("[V3a] a delivered confirmation authorizes exactly its details: amount, account and bank reference substitutions are refused", async () => {
    await deliver();
    const acct = await prepaidAccount();
    const other = await prepaidAccount();
    const a = await funder();
    const shown = requestDetails(acct.id, { amountMinor: "1000" });
    const begun = await beginConfirmation(a, "prepaid.funding.request", shown);
    expect(begun.status).toBe(201);
    await deliver();
    const { code } = mailbox.latestCode(a.email);
    for (const swapped of [
      { ...shown, amountMinor: "99999999" },
      { ...shown, billingAccountId: other.id },
      { ...shown, bankReference: bankRef() },
    ]) {
      const res = await stepUp(a, { purpose: "prepaid.funding.request", operation: swapped, code: "000000", confirmationId: begun.body.confirmationId, confirmationCode: code });
      expect(res.status).toBe(403);
    }
    // The genuine operation still works with the same code (substitutions never matched the binding).
    const ok = await stepUp(a, { purpose: "prepaid.funding.request", operation: shown, code: nextTotp(a), confirmationId: begun.body.confirmationId, confirmationCode: code });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    // ...exactly once: the confirmation is spent.
    const again = await stepUp(a, { purpose: "prepaid.funding.request", operation: shown, code: nextTotp(a), confirmationId: begun.body.confirmationId, confirmationCode: code });
    expect(again.status).toBe(403);
    // And the database refuses the grant for any other request (digest re-verified, FN003).
    const swappedDb = { ...shown, amountMinor: "2000" };
    const r = await asFinance(ok.body.grantId as string, async (tx) =>
      (await tx.$queryRawUnsafe<CreateRow[]>(createSql, a.userId, a.tenantId, a.sessionId, ok.body.grantId, swappedDb.billingAccountId, swappedDb.currency, swappedDb.amountMinor, swappedDb.bankReference, swappedDb.valueDate, swappedDb.idempotencyKey))[0],
    );
    expect(r.code).toBe("FN003");
  });

  it("[V3b] neither the general nor the financial runtime can manufacture a grant or a confirmation", async () => {
    const a = await funder();
    const g = `INSERT INTO "StepUpGrant" ("userId","sessionId","tenantId","purpose","operationDigest","expiresAt") VALUES ($1::uuid,$2::uuid,$3::uuid,'prepaid.funding.request',repeat('a',64), now() + interval '60 seconds')`;
    const c = `INSERT INTO "StepUpConfirmation" ("userId","sessionId","tenantId","purpose","operationDigest","codeMac","expiresAt") VALUES ($1::uuid,$2::uuid,$3::uuid,'prepaid.funding.request',repeat('a',64),repeat('b',64), now() + interval '60 seconds')`;
    for (const client of [app, finance]) {
      expect(await probe(client, g, a.userId, a.sessionId, a.tenantId)).toBe("42501");
      expect(await probe(client, c, a.userId, a.sessionId, a.tenantId)).toBe("42501");
    }
    // telvyn_authn itself cannot insert a money-moving grant without a same-transaction confirmation (SG005).
    expect(await probe(authn, g, a.userId, a.sessionId, a.tenantId)).toBe("SG005");
  });
});

// =================================================================== V4. concurrency
describe("V4 concurrency", () => {
  it("[V4a] concurrent guesses never exceed the 5-attempt limit; the right code is then refused too", async () => {
    await deliver();
    const acct = await prepaidAccount();
    const a = await funder();
    const op = requestDetails(acct.id);
    const begun = await beginConfirmation(a, "prepaid.funding.request", op);
    await deliver();
    const { code } = mailbox.latestCode(a.email);
    const wrong = code === "00000000" ? "11111111" : "00000000";
    const res = await Promise.all(
      Array.from({ length: 7 }, () => stepUp(a, { purpose: "prepaid.funding.request", operation: op, code: "000000", confirmationId: begun.body.confirmationId, confirmationCode: wrong })),
    );
    expect(res.every((r) => r.status === 403)).toBe(true);
    const row = await fix.$queryRawUnsafe<Array<{ attempts: number; confirmedAt: Date | null }>>(
      `SELECT "attempts", "confirmedAt" FROM "StepUpConfirmation" WHERE "id" = $1::uuid`,
      begun.body.confirmationId,
    );
    expect(row[0]).toEqual({ attempts: 5, confirmedAt: null });
    const late = await stepUp(a, { purpose: "prepaid.funding.request", operation: op, code: nextTotp(a), confirmationId: begun.body.confirmationId, confirmationCode: code });
    expect(late.status).toBe(403);
  });

  it("[V4b] DL-1: operators of two platform tenants approving each other's requests at once both succeed (no deadlock)", async () => {
    for (let round = 0; round < 4; round++) {
      const [acct1, acct2] = [await prepaidAccount(), await prepaidAccount()];
      const a = await funder(fx.P);
      const b = await funder(fx.P2);
      const ra = await dbCreate(a, requestDetails(acct1.id, { amountMinor: "700" }));
      const rb = await dbCreate(b, requestDetails(acct2.id, { amountMinor: "900" }));
      expect([ra.code, rb.code]).toEqual(["OK", "OK"]);
      const out = await Promise.all([dbApprove(a, rb.value!.request_id, rb.value!.details_hash), dbApprove(b, ra.value!.request_id, ra.value!.details_hash)]);
      expect(out.map((o) => o.code), `round ${round}`).toEqual(["OK", "OK"]);
      expect(await postedFor(ra.value!.request_id)).toBe(1);
      expect(await postedFor(rb.value!.request_id)).toBe(1);
    }
  });

  it("[V4c] approval racing the checker's revocation: never an approval that commits after the revocation", async () => {
    for (let round = 0; round < 3; round++) {
      const acct = await prepaidAccount();
      const maker = await funder();
      const checker = await funder();
      const r = await dbCreate(maker, requestDetails(acct.id, { amountMinor: "1200" }));
      const id = r.value!.request_id;
      const [ap, rv] = await Promise.all([
        dbApprove(checker, id, r.value!.details_hash),
        revokeFixtureAssignments(fix, checker.membershipId, maker.userId, [FUND]).then(
          () => "OK",
          (e: unknown) => sqlstate(e),
        ),
      ]);
      expect(rv).toBe("OK");
      const req = await fundingRequest(id);
      const asg = await fix.financialPermissionAssignment.findFirstOrThrow({ where: { membershipId: checker.membershipId, permissionKey: FUND } });
      expect(asg.status).toBe("REVOKED");
      // The approval holds the checker's assignment FOR SHARE until it commits, so the
      // revocation either waits for it (approved, then revoked) or wins first (FN002).
      if (ap.code === "OK") {
        expect(req.status).toBe("APPROVED");
        expect(await postedFor(id)).toBe(1);
      } else {
        expect(["FN002", "55P03", "40P01"]).toContain(ap.code);
        expect(req.status).toBe("PENDING");
        expect(await postedFor(id)).toBe(0);
      }
    }
  });
});

// =================================================================== V5. recovery and refusals
describe("V5 lost responses, rollback and refusals", () => {
  it("[V5a] lost response after commit: no second confirmation or approval is possible, the committed result is readable, one posting", async () => {
    await deliver();
    const acct = await prepaidAccount();
    const maker = await funder();
    const checker = await funder();
    const r = await dbCreate(maker, requestDetails(acct.id, { amountMinor: "3300" }));
    const id = r.value!.request_id;
    const hash = r.value!.details_hash;
    const s2 = await deliveredStepUp(checker, "prepaid.funding.approve", { requestId: id, expectedDetailsHash: hash });
    const first = await request(http).post(`${URL}/${id}/approve`).set("Authorization", `Bearer ${checker.token}`).send({ expectedDetailsHash: hash, stepUpGrantId: s2.grantId, stepUpAttestation: s2.attestation });
    expect(first.status).toBe(200); // the client never "sees" this response
    // Retry path 1: a new confirmation for the decided request is refused (rendered from the DB: no longer PENDING).
    expect((await beginConfirmation(checker, "prepaid.funding.approve", { requestId: id, expectedDetailsHash: hash })).status).toBe(403);
    // Retry path 2: a fresh, valid grant at the database → already decided.
    expect((await dbApprove(checker, id, hash)).code).toBe("FN009");
    // Recovery: read the committed outcome.
    const view = await request(http).get(`${URL}/${id}`).set("Authorization", `Bearer ${checker.token}`);
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ status: "APPROVED", ledgerTransactionId: first.body.ledgerTransactionId });
    expect(await postedFor(id)).toBe(1);
    // A duplicate create retry (same key, same details) replays the original request.
    const d = requestDetails(acct.id, { amountMinor: "4400" });
    const c1 = await dbCreate(maker, d);
    const c2 = await dbCreate(maker, d);
    expect([c1.code, c2.code]).toEqual(["OK", "OK"]);
    expect(c2.value).toMatchObject({ request_id: c1.value!.request_id, replayed: true });
  });

  it("[V5b] an injected failure after the posting rolls back everything: posting, authorization, audit, decision, grant", async () => {
    const acct = await prepaidAccount();
    const maker = await funder();
    const checker = await funder();
    const r = await dbCreate(maker, requestDetails(acct.id, { amountMinor: "5500" }));
    const id = r.value!.request_id;
    const g = await boundGrant(checker, "prepaid.funding.approve", { requestId: id, expectedDetailsHash: r.value!.details_hash });
    let inside: DecisionRow | undefined;
    const res = await asFinance(g, async (tx) => {
      inside = (await tx.$queryRawUnsafe<DecisionRow[]>(approveSql, checker.userId, checker.tenantId, checker.sessionId, g, id, r.value!.details_hash))[0];
      throw new Error("injected failure after the posting");
    });
    expect(inside?.status).toBe("APPROVED");
    expect(res.code).toMatch(/^NO_CODE/);
    expect((await fundingRequest(id)).status).toBe("PENDING");
    expect(await postedFor(id)).toBe(0);
    const left = await fix.$queryRawUnsafe<Array<{ lpa: number; audit: number; consumed: boolean }>>(
      `SELECT (SELECT count(*)::int FROM "LedgerPostingAuthorization" WHERE "stepUpGrantId" = $1::uuid) AS lpa,
              (SELECT count(*)::int FROM "FinancialAuditEvent" WHERE "details" ->> 'fundingRequestId' = $2 AND "operation" = 'prepaid.funding.approve') AS audit,
              (SELECT "consumedAt" IS NOT NULL FROM "StepUpGrant" WHERE "id" = $1::uuid) AS consumed`,
      g,
      id,
    );
    expect(left[0]).toEqual({ lpa: 0, audit: 0, consumed: false });
  });

  it("[V5c] input and scope refusals: currency, amount, receipt evidence, value date, cross-tenant actor, cross-request hash", async () => {
    const acct = await prepaidAccount();
    const a = await funder();
    expect((await dbCreate(a, requestDetails(acct.id, { currency: "EUR" }))).code).toBe("FN006");
    // The API boundary already refuses these (operation-digest schema); the database refuses
    // them again on its own (FN004, checked before anything else), whatever grant is presented.
    const valid = requestDetails(acct.id);
    const future = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    for (const bad of [
      { amountMinor: "0" },
      { amountMinor: "-5" },
      { amountMinor: "100000000001" },
      { bankReference: "" },
      { bankReference: "lower-case-ref" },
      { valueDate: future },
    ]) {
      expect((await dbCreate(a, { ...valid, ...bad }, valid)).code, JSON.stringify(bad)).toBe("FN004");
    }
    // Missing payment evidence at the API boundary: refused before any step-up is looked at.
    const noRef = await request(http).post(URL).set("Authorization", `Bearer ${a.token}`).send({ billingAccountId: acct.id, currency: "USD", amountMinor: "100", valueDate: today(), idempotencyKey: idem(), stepUpGrantId: acct.id, stepUpAttestation: "x" });
    expect(noRef.status).toBe(400);
    // A customer-tenant actor is never a funder.
    const customer = await member({ tenantId: await tenant("CUSTOMER") });
    expect((await dbCreate(customer, requestDetails(acct.id))).code).toBe("FN001");
    // An approval is bound to one request: another request's hash is stale for it.
    const r1 = await dbCreate(a, requestDetails(acct.id, { amountMinor: "100" }));
    const r2 = await dbCreate(a, requestDetails(acct.id, { amountMinor: "200" }));
    const checker = await funder();
    expect((await dbApprove(checker, r1.value!.request_id, r2.value!.details_hash)).code).toBe("FN012");
  });
});

// =================================================================== V6. audit and ownership
describe("V6 audit integrity and ledger ownership", () => {
  it("[V6a] RR-2-AUD: the financial identity cannot commit an ALLOWED provisioning / transition row without its real change (FA007)", async () => {
    const acct = await prepaidAccount();
    const real = await fix.financialAuditEvent.findFirstOrThrow({ where: { billingAccountId: acct.id, operation: "billing_account.provision", decision: "ALLOWED" } });
    // Prisma's COMMIT error carries no SQLSTATE, so the deferred check is made to fire at the
    // end of the statement (SET CONSTRAINTS ... IMMEDIATE cannot skip it, only advance it).
    const forge = (operation: string, idempotencyKey: string | null) =>
      inTx(finance, async (tx) => {
        await tx.$executeRawUnsafe(
          `INSERT INTO "FinancialAuditEvent" ("operation","decision","actorUserId","actorTenantId","tenantId","billingAccountId","permission","reasonCode","idempotencyKey")
           VALUES ($1,'ALLOWED',$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6,$7,$8)`,
          operation,
          real.actorUserId,
          real.actorTenantId,
          real.tenantId,
          acct.id,
          real.permission,
          real.reasonCode,
          idempotencyKey,
        );
        await tx.$executeRawUnsafe(`SET CONSTRAINTS "financial_audit_change_bound" IMMEDIATE`);
      });
    expect((await forge("billing_account.provision", real.idempotencyKey)).code).toBe("FA007");
    expect((await forge("billing_account.transition", idem())).code).toBe("FA007");
    expect(await fix.financialAuditEvent.count({ where: { billingAccountId: acct.id, decision: "ALLOWED" } })).toBe(1);
  });

  it("[V6b] ledger ownership: the runtimes cannot post, decide or rewrite a request outside the definers", async () => {
    const acct = await prepaidAccount();
    const maker = await funder();
    const r = await dbCreate(maker, requestDetails(acct.id));
    for (const client of [app, finance]) {
      expect(await probe(client, `UPDATE "PrepaidFundingRequest" SET "status" = 'APPROVED' WHERE "id" = $1::uuid`, r.value!.request_id)).toBe("42501");
    }
    expect(await probe(app, `SELECT billing.ledger_post('{}'::jsonb)`)).toBe("42501");
    // telvyn_finance may call ledger_post (ADR-0023), but a well-formed funding posting without the
    // same-transaction posting authorization the funding definer creates is refused, and nothing posts.
    const ids = await fix.$queryRawUnsafe<Array<{ clearing: string; funds: string }>>(
      `SELECT (SELECT "id" FROM "LedgerAccount" WHERE "code" = 'cash_clearing:USD') AS clearing,
              (SELECT "id" FROM "LedgerAccount" WHERE "code" = $1) AS funds`,
      `customer_funds:${acct.accountNumber}`,
    );
    const direct = await probe(
      finance,
      `SELECT billing.ledger_post($1::jsonb)`,
      JSON.stringify({
        operation: "prepaid.funding.manual",
        ownerTenantId: acct.tenantId,
        currency: "USD",
        effectiveAt: new Date().toISOString(),
        sourceType: "prepaid_funding_request",
        sourceRef: r.value!.request_id,
        actorId: maker.userId,
        idempotencyKey: `forged:${r.value!.request_id}`,
        requestFingerprint: r.value!.details_hash,
        fingerprintVersion: 1,
        legs: [
          { accountId: ids[0].clearing, amountMicros: 1_000_000 },
          { accountId: ids[0].funds, amountMicros: -1_000_000 },
        ],
      }),
    );
    expect(direct).toMatch(/^LG0\d\d$/);
    expect(await postedFor(r.value!.request_id)).toBe(0);
    expect(await probe(app, `SELECT * FROM billing.prepaid_funding_request_approve(NULL,NULL,NULL,NULL,NULL,NULL)`)).toBe("42501");
  });
});
