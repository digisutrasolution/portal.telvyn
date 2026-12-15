import "./e2e-guard"; // INC-DB-001B: two-stage target guard — must stay the FIRST import
import { fixturePrisma } from "./fixture-db";
/**
 * Step 13 / WS-A — funding reversal and refund NON-POSTING prerequisites (migration
 * 20261216000000; ADR-0029 D1 / D7, ADR-0028 amendment N2, N3, N5, N6). Real PostgreSQL 18.
 *
 *   N2  at most one reversal per original ledger transaction (unique partial index);
 *   N3  structural eligibility of an original for a reversal (real maker-checker fundings
 *       through the 13-3C definers on the restricted identities);
 *   N5  separation-of-duty checks (reversal, refund, settlement s1/s2, destination s3);
 *   N6  the four reversal / refund purposes need an out-of-band confirmation in the
 *       database, and the TypeScript core digest equals the database digest.
 *   Inertness: no runtime identity can execute the helpers, nothing calls them, no catalogue
 *   operation or permission exists for reversal or refund, and no posting path changed.
 *
 * Reversal rows are synthetic owner-fixture postings (e2e_fixture.* operation) that only
 * populate "reversalOfId"; they imply no accounting treatment. Every test uses fresh tenants
 * and accounts. Nothing is deleted.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authenticator } from "otplib";
import { Currency, PrismaClient } from "@prisma/client";

process.env.NODE_ENV = "test";
process.env.APP_ENCRYPTION_KEY ??= Buffer.alloc(32, 3).toString("base64");

import { encryptSecret } from "../src/common/crypto.util";
import { operationDigest } from "../src/common/operation-digest";
import { CONFIRMATION_REQUIRED_PURPOSES } from "../src/billing/prepaid-funding.contract";
import {
  CORRECTION_CONFIRMATION_PURPOSES,
  correctionCoreDigest,
  FUNDING_REVERSAL_APPROVE_PURPOSE,
  FUNDING_REVERSAL_REQUEST_PURPOSE,
  REFUND_APPROVE_PURPOSE,
  REFUND_REQUEST_PURPOSE,
} from "../src/billing/funding-correction.contract";
import type { FinancePrismaService } from "../src/infra/trust-prisma.service";
import { LedgerPostingService } from "../src/billing/ledger-posting.service";
import { LedgerError } from "../src/billing/ledger-errors";
import type { Micros } from "../src/billing/money";
import { testAccountNumber, testFingerprint, testProvisioningKey } from "./billing-fixtures";
import { grantFixtureAssignments } from "./financial-permission-fixture";
import { ensureFixtureOperation, fixtureActor, ownerAuthorizedPost, type FixtureAuthorization } from "./ledger-authorization-fixture";

const fix = fixturePrisma;
const app = new PrismaClient(); // DATABASE_URL → telvyn_app
const authn = new PrismaClient({ datasources: { db: { url: process.env.AUTHN_DATABASE_URL as string } } });
const finance = new PrismaClient({ datasources: { db: { url: process.env.FINANCE_DATABASE_URL as string } } });
const svc = new LedgerPostingService(fix as unknown as FinancePrismaService);

const RUN = `fcp-${Date.now().toString(36)}`;
let seq = 0;
const uniq = (p: string) => `${RUN}-${p}-${++seq}`;
const idem = () => `${RUN}-k${++seq}-${Math.random().toString(36).slice(2, 10)}`;
const bankRef = () => `C${Date.now().toString(36).toUpperCase()}${(++seq).toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
const TX = { timeout: 20_000, maxWait: 10_000 };
const FUND = "billing.funding.manual";
const OP = "e2e_fixture.correction_probe";
const NONE = "01960000-0000-7000-8000-00000000dead";
const U = (n: number) => `01960000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
const today = () => new Date().toISOString().slice(0, 10);

const HELPERS = [
  'billing.funding_reversal_original_check(uuid,uuid,uuid,"Currency")',
  "billing.funding_reversal_sod_check(uuid,uuid,uuid)",
  "billing.refund_sod_check(uuid,uuid,uuid[])",
  "billing.refund_settlement_sod_check(uuid,uuid,uuid,uuid)",
  "billing.refund_destination_sod_check(uuid,uuid,uuid,uuid)",
];

type Tx = Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0];
type Db = Pick<PrismaClient, "$executeRawUnsafe">;

function sqlstate(e: unknown): string {
  const err = e as { code?: string; meta?: { code?: string }; message?: string; sqlstate?: string };
  if (e instanceof LedgerError && err.sqlstate) return err.sqlstate;
  if (err?.meta?.code) return err.meta.code;
  const m = /\b(FV0\d\d|RF0\d\d|SG00\d|LG0\d\d|42501|42883|23505)\b/.exec(err?.message ?? "");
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
/** SQLSTATE of `sql` in a transaction that always rolls back, or "OK". */
async function probe(client: PrismaClient, sql: string, ...args: unknown[]): Promise<string> {
  class Rollback extends Error {}
  try {
    await client.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(sql, ...args);
      throw new Rollback();
    }, TX);
  } catch (e) {
    if (e instanceof Rollback) return "OK";
    return sqlstate(e);
  }
  return "OK";
}
const run = (db: Db, sql: string, ...args: unknown[]) => code(() => db.$executeRawUnsafe(sql, ...args));

// ---------------------------------------------------------------- the helpers
const originalCheck = (txn: string | null, tenant: string | null, acct: string | null, cur: Currency | null, db: Db = fix) =>
  run(db, `SELECT billing.funding_reversal_original_check($1::uuid, $2::uuid, $3::uuid, $4::"Currency")`, txn, tenant, acct, cur);
const reversalSod = (txn: string | null, maker: string | null, checker: string | null) =>
  run(fix, `SELECT billing.funding_reversal_sod_check($1::uuid, $2::uuid, $3::uuid)`, txn, maker, checker);
const refundSod = (maker: string | null, checker: string | null, changers: string[] | null, db: Db = fix) =>
  run(db, `SELECT billing.refund_sod_check($1::uuid, $2::uuid, $3::uuid[])`, maker, checker, changers);
const settlementSod = (importer: string | null, maker: string | null, checker: string | null, refundChecker: string | null) =>
  run(fix, `SELECT billing.refund_settlement_sod_check($1::uuid, $2::uuid, $3::uuid, $4::uuid)`, importer, maker, checker, refundChecker);
const destinationSod = (dMaker: string | null, dChecker: string | null, rMaker: string | null, rChecker: string | null) =>
  run(fix, `SELECT billing.refund_destination_sod_check($1::uuid, $2::uuid, $3::uuid, $4::uuid)`, dMaker, dChecker, rMaker, rChecker);

// ---------------------------------------------------------------- actors and accounts
interface Actor {
  userId: string;
  tenantId: string;
  membershipId: string;
  sessionId: string;
}

async function tenant(type: "PLATFORM" | "CUSTOMER" = "CUSTOMER") {
  return (await fix.tenant.create({ data: { slug: uniq("t"), name: `Correction Co ${seq}`, type, status: "ACTIVE" } })).id;
}

async function actor(tenantId: string, perms: string[]): Promise<Actor> {
  const user = await fix.user.create({
    data: {
      email: `${uniq("u")}@correction.test`,
      emailVerifiedAt: new Date(),
      passwordHash: "x",
      status: "ACTIVE",
      mfaEnabled: true,
      mfaSecretEnc: encryptSecret(authenticator.generateSecret(), process.env.APP_ENCRYPTION_KEY as string),
    },
  });
  const m = await fix.membership.create({ data: { userId: user.id, tenantId, status: "ACTIVE" } });
  if (perms.length) await grantFixtureAssignments(fix, m.id, perms);
  const session = await fix.session.create({ data: { userId: user.id, tenantId, expiresAt: new Date(Date.now() + 86_400_000) } });
  return { userId: user.id, tenantId, membershipId: m.id, sessionId: session.id };
}

interface Acct {
  id: string;
  tenantId: string;
  currency: Currency;
  ledgerId: string;
}

/** A PREPAID account (owner-inserted) with its customer_funds ledger account. */
async function prepaid(tenantId: string, currency: Currency = Currency.USD): Promise<Acct> {
  const r = await fix.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "BillingAccount" ("tenantId","accountNumber","label","currency","mode","isDefault","provisioningKey","provisioningFingerprint","updatedAt")
     VALUES ($1::uuid,$2,$3,$4::"Currency",'PREPAID',false,$5,$6,now()) RETURNING "id"`,
    tenantId,
    testAccountNumber(),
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
  return { id, tenantId, currency, ledgerId: l[0].id };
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

/** Creates (maker) and approves (checker) one funding; returns its ledger transaction id. */
async function postedFunding(acct: Acct, amountMinor = "250000"): Promise<string> {
  const d = { billingAccountId: acct.id, currency: acct.currency, amountMinor, bankReference: bankRef(), valueDate: today(), idempotencyKey: idem() };
  const g1 = await boundGrant(maker, "prepaid.funding.request", d);
  const created = await asFinance(g1, async (tx) =>
    (
      await tx.$queryRawUnsafe<Array<{ request_id: string; details_hash: string; status: string }>>(
        `SELECT * FROM billing.prepaid_funding_request_create($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::"Currency",$7::bigint,$8,$9::date,$10)`,
        maker.userId,
        maker.tenantId,
        maker.sessionId,
        g1,
        d.billingAccountId,
        d.currency,
        d.amountMinor,
        d.bankReference,
        d.valueDate,
        d.idempotencyKey,
      )
    )[0],
  );
  expect(created.status).toBe("PENDING");
  const g2 = await boundGrant(checker, "prepaid.funding.approve", { requestId: created.request_id, expectedDetailsHash: created.details_hash });
  const approved = await asFinance(g2, async (tx) =>
    (
      await tx.$queryRawUnsafe<Array<{ status: string; ledger_transaction_id: string }>>(
        `SELECT * FROM billing.prepaid_funding_request_approve($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6)`,
        checker.userId,
        checker.tenantId,
        checker.sessionId,
        g2,
        created.request_id,
        created.details_hash,
      )
    )[0],
  );
  expect(approved.status).toBe("APPROVED");
  return approved.ledger_transaction_id;
}

// ---------------------------------------------------------------- synthetic owner postings
let ACTOR = "";
const PCASH: Partial<Record<Currency, string>> = {};
async function fixtureCounter(currency: Currency): Promise<string> {
  if (!PCASH[currency]) {
    const r = await fix.ledgerAccount.create({
      data: { tenantId: null, currency, code: `${RUN}-PCASH-${currency}`, name: `${RUN} fixture clearing`, type: "ASSET", normalBalance: "DEBIT" },
    });
    PCASH[currency] = r.id;
  }
  return PCASH[currency] as string;
}

/** A synthetic (e2e_fixture.*) posting on the account; `reversalOfId` links it as a reversal. */
async function fixturePost(acct: Acct, raw: bigint, reversalOfId: string | null = null): Promise<string> {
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
    effectiveAt: new Date(),
    idempotencyKey: idem(),
    reversalOfId,
    legs: [
      { accountId: acct.ledgerId, amountMicros: raw as Micros },
      { accountId: counter, amountMicros: -raw as Micros },
    ],
  });
}

const reversalsOf = async (txn: string) =>
  (await fix.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM "LedgerTransaction" WHERE "reversalOfId" = $1::uuid`, txn))[0].n;

// ---------------------------------------------------------------- shared fixtures
const fx = {} as { P: string; C: string; C2: string };
let maker: Actor;
let checker: Actor;
let acct: Acct;
let acct2: Acct;

beforeAll(async () => {
  await Promise.all([app.$connect(), authn.$connect(), finance.$connect()]);
  await ensureFixtureOperation(fix, OP);
  ACTOR = await fixtureActor(fix, RUN);
  for (const c of [Currency.USD, Currency.EUR]) await fixtureCounter(c);
  fx.P = await tenant("PLATFORM");
  fx.C = await tenant();
  fx.C2 = await tenant();
  maker = await actor(fx.P, [FUND]);
  checker = await actor(fx.P, [FUND]);
  acct = await prepaid(fx.C);
  acct2 = await prepaid(fx.C);
}, 120_000);

afterAll(async () => {
  await Promise.all([app.$disconnect(), authn.$disconnect(), finance.$disconnect()]);
});

// =============================================================================
describe("N2 — at most one reversal per original ledger transaction (ADR-0029 D1)", () => {
  it("[1] the unique partial index exists on reversalOfId only, valid, WHERE reversalOfId IS NOT NULL", async () => {
    const r = await fix.$queryRawUnsafe<Array<{ uniq: boolean; valid: boolean; cols: string; pred: string }>>(`
      SELECT ix.indisunique AS uniq, (ix.indisvalid AND ix.indisready) AS valid,
             (SELECT string_agg(a.attname, ',') FROM pg_attribute a WHERE a.attrelid = ix.indrelid AND a.attnum = ANY (ix.indkey)) AS cols,
             pg_get_expr(ix.indpred, ix.indrelid) AS pred
        FROM pg_index ix WHERE ix.indexrelid = 'public."LedgerTransaction_reversalOfId_one_reversal_key"'::regclass
         AND ix.indrelid = 'public."LedgerTransaction"'::regclass`);
    expect(r).toEqual([{ uniq: true, valid: true, cols: "reversalOfId", pred: '("reversalOfId" IS NOT NULL)' }]);
    const dup = await fix.$queryRawUnsafe<Array<{ n: number }>>(`
      SELECT count(*)::int AS n FROM (SELECT "reversalOfId" FROM "LedgerTransaction" WHERE "reversalOfId" IS NOT NULL
                                       GROUP BY 1 HAVING count(*) > 1) d`);
    expect(dup[0].n).toBe(0);
  });

  it("[2] a second reversal of the same original is rejected by the database (23505); the first stands", async () => {
    const a = await prepaid(fx.C);
    const original = await postedFunding(a);
    await fixturePost(a, 2_500_000_000n, original);
    expect(await reversalsOf(original)).toBe(1);
    expect(await code(() => fixturePost(a, 2_500_000_000n, original))).toBe("23505");
    expect(await code(() => fixturePost(a, 1_000_000n, original))).toBe("23505");
    expect(await reversalsOf(original)).toBe(1);
  });

  it("[3] transactions without a reversal link are unaffected (NULL is not unique-constrained)", async () => {
    const a = await prepaid(fx.C);
    await fixturePost(a, -1_000_000n);
    await fixturePost(a, -1_000_000n);
    expect(await code(() => fixturePost(a, -1_000_000n))).toBe("OK");
  });
});

// =============================================================================
describe("N3 — structural eligibility of an original for a reversal (inert helper)", () => {
  it("[4] an approved manual funding of this tenant, account and currency is structurally eligible", async () => {
    const original = await postedFunding(acct);
    expect(await originalCheck(original, fx.C, acct.id, Currency.USD)).toBe("OK");
    // The check never writes: still no reversal, no new transaction on the account.
    expect(await reversalsOf(original)).toBe(0);
  });

  it("[5] refuses missing arguments (FV001) and an unknown original (FV002)", async () => {
    const original = await postedFunding(acct);
    expect(await originalCheck(null, fx.C, acct.id, Currency.USD)).toBe("FV001");
    expect(await originalCheck(original, null, acct.id, Currency.USD)).toBe("FV001");
    expect(await originalCheck(original, fx.C, null, Currency.USD)).toBe("FV001");
    expect(await originalCheck(original, fx.C, acct.id, null)).toBe("FV001");
    expect(await originalCheck(NONE, fx.C, acct.id, Currency.USD)).toBe("FV002");
  });

  it("[6] refuses a reversal (FV003), a non-funding posting (FV004) and an already reversed funding (FV005)", async () => {
    const a = await prepaid(fx.C);
    const original = await postedFunding(a);
    const reversal = await fixturePost(a, 2_500_000_000n, original);
    expect(await originalCheck(reversal, fx.C, a.id, Currency.USD)).toBe("FV003");
    const other = await fixturePost(a, -1_000_000n);
    expect(await originalCheck(other, fx.C, a.id, Currency.USD)).toBe("FV004");
    expect(await originalCheck(original, fx.C, a.id, Currency.USD)).toBe("FV005");
  });

  it("[7] another tenant's original is indistinguishable from an absent one (FV002, no cross-tenant oracle); refuses another currency (FV006) and another billing account (FV009)", async () => {
    const original = await postedFunding(acct);
    expect(await originalCheck(original, fx.C, acct.id, Currency.EUR)).toBe("FV006");
    expect(await originalCheck(original, fx.C2, acct.id, Currency.USD)).toBe("FV002");
    expect(await originalCheck(original, fx.C2, acct.id, Currency.EUR)).toBe("FV002"); // tenant checked before anything else
    const foreignAcct = await prepaid(fx.C2);
    const foreignOriginal = await postedFunding(foreignAcct);
    const reversedElsewhere = await fixturePost(foreignAcct, 2_500_000_000n, foreignOriginal);
    expect(await originalCheck(foreignOriginal, fx.C, acct.id, Currency.USD)).toBe("FV002"); // not FV005 / FV009
    expect(await originalCheck(reversedElsewhere, fx.C, acct.id, Currency.USD)).toBe("FV002"); // not FV003
    expect(await originalCheck(original, fx.C, acct2.id, Currency.USD)).toBe("FV009");
    const foreign = await prepaid(fx.C2);
    expect(await originalCheck(original, fx.C, foreign.id, Currency.USD)).toBe("FV009");
    expect(await originalCheck(original, fx.C, NONE, Currency.USD)).toBe("FV009");
  });
});

// =============================================================================
describe("N5 — separation of duties (ADR-0029 D7; inert helpers)", () => {
  it("[8] reversal: the funding's requester and approver may not approve its reversal; no self-approval", async () => {
    const original = await postedFunding(acct);
    const third = U(1);
    const fourth = U(2);
    expect(await reversalSod(original, third, third)).toBe("FV020");
    expect(await reversalSod(original, third, maker.userId)).toBe("FV021"); // funding requester
    expect(await reversalSod(original, third, checker.userId)).toBe("FV021"); // funding approver
    expect(await reversalSod(original, third, fourth)).toBe("OK");
    // D7 restricts the reversal APPROVER only; the funding's requester may propose it.
    expect(await reversalSod(original, maker.userId, fourth)).toBe("OK");
    expect(await reversalSod(NONE, third, fourth)).toBe("FV008");
    expect(await reversalSod(null, third, fourth)).toBe("FV001");
    expect(await reversalSod(original, null, fourth)).toBe("FV001");
    expect(await reversalSod(original, third, null)).toBe("FV001");
  });

  it("[9] refund: no self-approval; a user who changed the payout destination may not approve", async () => {
    expect(await refundSod(U(10), U(10), [])).toBe("RF020");
    expect(await refundSod(U(10), U(11), [U(11)])).toBe("RF021");
    expect(await refundSod(U(10), U(11), [U(12), U(11)])).toBe("RF021");
    expect(await refundSod(U(10), U(11), [U(10), U(12)])).toBe("OK"); // only the checker is restricted
    expect(await refundSod(U(10), U(11), [])).toBe("OK");
    expect(await refundSod(null, U(11), [])).toBe("RF001");
    expect(await refundSod(U(10), null, [])).toBe("RF001");
    expect(await refundSod(U(10), U(11), null)).toBe("RF001");
    expect(await refundSod(U(10), U(11), [U(12), null as unknown as string])).toBe("RF001");
  });

  it("[10] settlement (s1, s2): the statement importer neither proposes nor decides; the refund approver is not the settlement checker", async () => {
    const [imp, sMaker, sChecker, rChecker] = [U(20), U(21), U(22), U(23)];
    expect(await settlementSod(imp, sMaker, sChecker, rChecker)).toBe("OK");
    expect(await settlementSod(imp, sMaker, sMaker, rChecker)).toBe("RF020");
    expect(await settlementSod(imp, imp, sChecker, rChecker)).toBe("RF022"); // (s1) importer proposes
    expect(await settlementSod(imp, sMaker, imp, rChecker)).toBe("RF022"); // (s1) importer decides
    expect(await settlementSod(imp, sMaker, rChecker, rChecker)).toBe("RF023"); // (s2)
    expect(await settlementSod(imp, rChecker, sChecker, rChecker)).toBe("OK"); // (s2) restricts the checker only
    expect(await settlementSod(null, sMaker, sChecker, rChecker)).toBe("RF001");
    expect(await settlementSod(imp, sMaker, sChecker, null)).toBe("RF001");
  });

  it("[11] destination approval (s3): its maker and checker are neither the refund maker nor the refund checker", async () => {
    const [dMaker, dChecker, rMaker, rChecker] = [U(30), U(31), U(32), U(33)];
    expect(await destinationSod(dMaker, dChecker, rMaker, rChecker)).toBe("OK");
    expect(await destinationSod(dMaker, dMaker, rMaker, rChecker)).toBe("RF020");
    for (const [a, b] of [
      [rMaker, dChecker],
      [rChecker, dChecker],
      [dMaker, rMaker],
      [dMaker, rChecker],
    ]) {
      expect(await destinationSod(a, b, rMaker, rChecker), `${a}/${b}`).toBe("RF024");
    }
    expect(await destinationSod(dMaker, dChecker, null, rChecker)).toBe("RF001");
  });
});

// =============================================================================
describe("N6 — reversal / refund step-up purposes need an out-of-band confirmation", () => {
  it("[12] the database confirmation set is exactly the two funding purposes plus the four new ones", async () => {
    const probeSet = [
      "prepaid.funding.request", "prepaid.funding.approve", "prepaid.funding.reject", "prepaid.funding.cancel",
      FUNDING_REVERSAL_REQUEST_PURPOSE, FUNDING_REVERSAL_APPROVE_PURPOSE, REFUND_REQUEST_PURPOSE, REFUND_APPROVE_PURPOSE,
      "prepaid.refund.settle", "prepaid.refund.destination", "bank_recon.match.decide", "billing_account.provision",
    ];
    const r = await fix.$queryRawUnsafe<Array<{ p: string }>>(
      `SELECT p FROM unnest($1::text[]) p WHERE billing.step_up_requires_confirmation(p) ORDER BY p COLLATE "C"`,
      probeSet,
    );
    expect(r.map((x) => x.p)).toEqual(
      [...CONFIRMATION_REQUIRED_PURPOSES, ...CORRECTION_CONFIRMATION_PURPOSES].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });

  it("[13] telvyn_authn cannot insert a grant for a reversal / refund purpose without a same-transaction confirmation (SG005)", async () => {
    const a = await actor(fx.P, []);
    const insert = `INSERT INTO "StepUpGrant" ("userId","sessionId","tenantId","purpose","operationDigest","expiresAt")
                    VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5, now() + interval '300 seconds')`;
    for (const p of CORRECTION_CONFIRMATION_PURPOSES) {
      expect(await probe(authn, insert, a.userId, a.sessionId, a.tenantId, p, "0".repeat(64)), p).toBe("SG005");
    }
  });

  it("[14] the TypeScript core digest equals the database digest for every purpose (ADR-0025 I4 parity)", async () => {
    const cases: Array<[string, Record<string, string>]> = [
      [FUNDING_REVERSAL_REQUEST_PURPOSE, { billingAccountId: acct.id, currency: "USD", amountMinor: "250000", originalTransactionId: NONE, idempotencyKey: idem() }],
      [FUNDING_REVERSAL_APPROVE_PURPOSE, { requestId: NONE, expectedDetailsHash: `v1:${"cd".repeat(32)}` }],
      [REFUND_REQUEST_PURPOSE, { billingAccountId: acct.id, currency: "JPY", amountMinor: "1500", destinationFingerprint: `v1:${"ab".repeat(32)}`, idempotencyKey: idem() }],
      [REFUND_APPROVE_PURPOSE, { requestId: NONE, expectedDetailsHash: `v1:${"ef".repeat(32)}` }],
    ];
    for (const [purpose, details] of cases) {
      const r = await fix.$queryRawUnsafe<Array<{ od: string }>>(`SELECT billing.operation_digest($1::text, $2::jsonb) AS od`, purpose, JSON.stringify(details));
      expect(r[0].od, purpose).toBe(correctionCoreDigest(purpose, details));
    }
  });
});

// =============================================================================
describe("Inertness — nothing can post, reverse or refund", () => {
  it("[15] each helper is a SECURITY INVOKER function of telvyn_ledger_fn, executable only by its owner and the fixture role", async () => {
    for (const sig of HELPERS) {
      const r = await fix.$queryRawUnsafe<Array<{ owner: string; secdef: boolean; grantees: string }>>(
        `SELECT pg_get_userbyid(p.proowner)::text AS owner, p.prosecdef AS secdef,
                (SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',' ORDER BY pg_get_userbyid(a.grantee))
                   FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE')::text AS grantees
           FROM pg_proc p WHERE p.oid = to_regprocedure($1::text)`,
        sig,
      );
      expect(r, sig).toEqual([{ owner: "telvyn_ledger_fn", secdef: false, grantees: "telvyn_ledger_fn,telvyn_migrator" }]);
      for (const role of ["telvyn_app", "telvyn_authn", "telvyn_finance", "telvyn_recon_fn", "telvyn_fin_gov", "public"]) {
        const [h] = await fix.$queryRawUnsafe<Array<{ x: boolean }>>(`SELECT has_function_privilege($1::name, to_regprocedure($2::text), 'EXECUTE') AS x`, role, sig);
        expect(h.x, `${role} ${sig}`).toBe(false);
      }
    }
  });

  it("[16] the runtime identities are refused (42501) when they call a helper", async () => {
    const original = await postedFunding(acct);
    for (const c of [app, finance]) {
      expect(await originalCheck(original, fx.C, acct.id, Currency.USD, c)).toBe("42501");
      expect(await refundSod(U(40), U(41), [], c)).toBe("42501");
    }
  });

  it("[17] no function calls a helper, and no reversal / refund operation or permission exists (N4 not implemented)", async () => {
    const callers = await fix.$queryRawUnsafe<Array<{ sig: string }>>(
      `SELECT p.oid::regprocedure::text AS sig FROM pg_proc p
        WHERE p.prosrc ~ '(funding_reversal_original_check|funding_reversal_sod_check|refund_sod_check|refund_settlement_sod_check|refund_destination_sod_check)'
          AND NOT (p.oid::regprocedure::text = ANY ($1::text[]))`,
      HELPERS,
    );
    expect(callers).toEqual([]);
    const ops = await fix.$queryRawUnsafe<Array<{ key: string }>>(
      `SELECT "key" FROM "FinancialOperation" WHERE "key" LIKE 'prepaid.funding.reverse%' OR "key" LIKE 'prepaid.refund%'`,
    );
    expect(ops).toEqual([]);
    const perms = await fix.$queryRawUnsafe<Array<{ key: string }>>(
      `SELECT "key" FROM "Permission" WHERE "key" IN ('billing.funding.reverse', 'billing.refund.manual', 'billing.refund.settle', 'billing.refund.destination')`,
    );
    expect(perms).toEqual([]);
  });

  it("[18] the funding posting path is unchanged: a funding still posts exactly two legs and its balance effect", async () => {
    const a = await prepaid(fx.C);
    const txn = await postedFunding(a, "1234");
    const legs = await fix.$queryRawUnsafe<Array<{ code: string; micros: string }>>(
      `SELECT a."code", l."amountMicros"::text AS micros FROM "LedgerLeg" l JOIN "LedgerAccount" a ON a."id" = l."accountId"
        WHERE l."transactionId" = $1::uuid ORDER BY l."amountMicros"`,
      txn,
    );
    expect(legs.map((l) => l.micros)).toEqual(["-12340000", "12340000"]);
    expect(legs[1].code).toBe("cash_clearing:USD");
    expect(legs[0].code.startsWith("customer_funds:")).toBe(true);
  });
});
