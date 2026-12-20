import "./e2e-guard"; // INC-DB-001B: two-stage target guard — must stay the FIRST import
import { fixturePrisma } from "./fixture-db";
/**
 * Step 14 slice 3 — customer sell tariff foundation schema (migration
 * 20261216000100_customer_tariff_foundation; ADR-0033 §4, owner decisions Q13 / Q14;
 * docs/telecom/CUSTOMER-SELL-TARIFF-FOUNDATION.md §3-§5). Real PostgreSQL 18.
 *
 *   - value-free: no row in any tariff table after migrate (no seed, no default tariff),
 *     no column default that implies a commercial value, no currency default;
 *   - inert: no runtime identity (telvyn_app / telvyn_authn / telvyn_finance) can read or
 *     write a tariff table (42501);
 *   - shape: integer micros >= 0 tagged with the version currency (composite FKs), E.164
 *     digit prefixes, positive increments, identifier-shaped mode names;
 *   - lifecycle: DRAFT -> PUBLISHED -> RETIRED, maker-checker (approver is neither author, nor
 *     last editor, nor creator / soft-deleter of any rate of the version - TR018; rates are
 *     replaced, never edited; the publishing UPDATE changes nothing else), publish refused while a
 *     RatingPolicy parameter is NULL, with an unpublished policy, in the past or without a
 *     live rate; immutable once PUBLISHED; only a version that never took effect is retired;
 *   - assignments: tenant-consistent, non-overlapping per billing account (TR009), never in
 *     the past (TR014), never created on or extended for a CLOSED account (TR017);
 *   - every guarded write (publish / retire / edit / rate / tariff retire or delete / assignment)
 *     is refused under REPEATABLE READ (TR010, AGENT-12 N1); TRUNCATE is refused (TR019, N3);
 *   - concurrency (AGENT-12 M1): real two-connection races — a dependent write and a parent
 *     change (publish / soft delete / retire / account close) serialize; the loser sees the
 *     winner's committed state.
 *
 * Every write in the lifecycle tests runs inside a transaction that is ALWAYS rolled back.
 * The concurrency tests must commit; their rows are created only by this run's users and are
 * removed in afterAll by TRUNCATE of the five tariff tables, which runs only after proving that
 * every row in them belongs to this run (otherwise the cleanup refuses and the test fails). The
 * TRUNCATE guard admits it only on a database with the admin-set E2E marker AND with the
 * transaction-local opt-in `telvyn.tariff_e2e_cleanup`; no trigger is ever disabled.
 * The tariff tables are therefore empty after this file (the drift check pins "no rows").
 * The numbers used below are SYNTHETIC test inputs only; none is a price, increment or
 * rounding decision.
 */
import { afterAll, describe, expect, it } from "vitest";
import { Prisma, PrismaClient } from "@prisma/client";
import { testAccountNumber, testFingerprint, testProvisioningKey } from "./billing-fixtures";

const fix = fixturePrisma;
const app = new PrismaClient(); // DATABASE_URL → telvyn_app
const authn = new PrismaClient({ datasources: { db: { url: process.env.AUTHN_DATABASE_URL as string } } });
const finance = new PrismaClient({ datasources: { db: { url: process.env.FINANCE_DATABASE_URL as string } } });
// A second, independent fixture connection pool for the concurrency races.
const fixB = new PrismaClient({ datasources: { db: { url: process.env.E2E_FIXTURE_DATABASE_URL as string } } });

const RUN = `tariff-${Date.now().toString(36)}`;
let seq = 0;
const uniq = (p: string) => `${RUN}-${p}-${++seq}`;
const TX = { timeout: 30_000, maxWait: 10_000 };
const DAY = 86_400_000;
const future = (days = 1) => new Date(Date.now() + days * DAY);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TABLES = ["RatingPolicy", "Tariff", "TariffVersion", "TariffRate", "TariffAssignment"] as const;

type Tx = Prisma.TransactionClient;
type Db = Tx | PrismaClient;

function sqlstate(e: unknown): string {
  const err = e as { code?: string; meta?: { code?: string }; message?: string };
  if (err?.meta?.code) return err.meta.code;
  const m = /\b(TR0\d\d|23502|23503|23505|23514|22P02|42501|55P03)\b/.exec(err?.message ?? "");
  return m ? m[1] : `NO_CODE(${err?.code ?? "?"}: ${(err?.message ?? "").slice(0, 200)})`;
}
async function code(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return "OK";
  } catch (e) {
    return sqlstate(e);
  }
}

class Rollback extends Error {}
/** Runs `fn` in a fixture transaction that is always rolled back. */
async function rolledBack(fn: (tx: Tx) => Promise<void>, isolationLevel?: Prisma.TransactionIsolationLevel): Promise<void> {
  try {
    await fix.$transaction(
      async (tx) => {
        await fn(tx);
        throw new Rollback();
      },
      { ...TX, ...(isolationLevel ? { isolationLevel } : {}) },
    );
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
}
/** SQLSTATE of one statement inside `tx` (savepoint-isolated, so the transaction continues), or "OK". */
async function attempt(tx: Tx, sql: string, ...args: unknown[]): Promise<string> {
  await tx.$executeRawUnsafe("SAVEPOINT tariff_probe");
  try {
    await tx.$executeRawUnsafe(sql, ...args);
    await tx.$executeRawUnsafe("RELEASE SAVEPOINT tariff_probe");
    return "OK";
  } catch (e) {
    await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT tariff_probe");
    return sqlstate(e);
  }
}

// ---------------------------------------------------------------- fixtures
const runUsers: string[] = [];
async function user(db: Db): Promise<string> {
  const id = (await db.user.create({ data: { email: `${uniq("u")}@tariff.test`, passwordHash: "x", status: "ACTIVE" } })).id;
  runUsers.push(id);
  return id;
}
async function customer(db: Db): Promise<string> {
  return (await db.tenant.create({ data: { slug: uniq("t"), name: `Tariff Co ${seq}`, type: "CUSTOMER", status: "ACTIVE" } })).id;
}
async function billingAccount(db: Db, tenantId: string): Promise<string> {
  const r = await db.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "BillingAccount" ("tenantId","accountNumber","label","currency","mode","isDefault","provisioningKey","provisioningFingerprint","updatedAt")
     VALUES ($1::uuid,$2,$3,'USD','PREPAID',false,$4,$5,now()) RETURNING "id"`,
    tenantId,
    testAccountNumber(),
    uniq("label").slice(0, 64),
    testProvisioningKey(uniq("pk")),
    testFingerprint(uniq("fp")),
  );
  return r[0].id;
}
/** A complete DRAFT policy (SYNTHETIC parameters) — publishable by a user who is neither author nor last editor. */
async function draftPolicy(db: Db, authorUserId: string): Promise<string> {
  return (
    await db.ratingPolicy.create({
      data: {
        versionNo: 1_000_000 + ++seq,
        authorUserId,
        lastEditorUserId: authorUserId,
        minimumBilledSeconds: 0,
        initialIncrementSeconds: 1,
        subsequentIncrementSeconds: 1,
        subSecondMode: "SYNTHETIC_MODE",
        residualMicrosMode: "SYNTHETIC_MODE",
        chargeUnanswered: false,
        chargeFailedAfterAnswer: false,
        ratingTimeBasis: "ANSWERED_AT",
      },
    })
  ).id;
}
async function publishedPolicy(db: Db, author: string, approver: string): Promise<string> {
  const id = await draftPolicy(db, author);
  await db.ratingPolicy.update({ where: { id }, data: { status: "PUBLISHED", approverUserId: approver } });
  return id;
}
async function tariff(db: Db, authorUserId: string): Promise<string> {
  return (await db.tariff.create({ data: { name: uniq("Plan"), currency: "USD", authorUserId } })).id;
}
async function draftVersion(db: Db, tariffId: string, authorUserId: string, effectiveFrom = future(), ratingPolicyId?: string) {
  return (
    await db.tariffVersion.create({
      data: { tariffId, currency: "USD", versionNo: ++seq, effectiveFrom, authorUserId, lastEditorUserId: authorUserId, ratingPolicyId },
    })
  ).id;
}
async function rate(db: Db, versionId: string, editorUserId: string, matchPrefix = String(100 + ++seq)) {
  return (
    await db.tariffRate.create({
      data: { versionId, currency: "USD", direction: "OUTBOUND", matchPrefix, ratePerMinuteMicros: 1n, editorUserId },
    })
  ).id;
}
const PUBLISH = `UPDATE "TariffVersion" SET "status" = 'PUBLISHED', "approverUserId" = $2::uuid WHERE "id" = $1::uuid`;
const ASSIGN = `INSERT INTO "TariffAssignment" ("tenantId","billingAccountId","tariffId","effectiveFrom","effectiveTo","createdByUserId")
                VALUES ($1::uuid,$2::uuid,$3::uuid,$4::timestamptz,$5::timestamptz,$6::uuid)`;
/** The database clock plus `seconds` (avoids client / server clock skew in time-boundary tests). */
async function dbClockPlus(db: Db, seconds: number): Promise<Date> {
  const r = await db.$queryRawUnsafe<Array<{ t: Date }>>(`SELECT clock_timestamp() + make_interval(secs => $1::float8) AS t`, seconds);
  return r[0].t;
}

afterAll(async () => {
  await Promise.all([app.$disconnect(), authn.$disconnect(), finance.$disconnect(), fixB.$disconnect()]);
});

describe("migration state: value-free and inert", () => {
  it("is applied, and every tariff table is empty (no seed, no default tariff — Q14)", async () => {
    const m = await fix.$queryRawUnsafe<Array<{ ok: boolean }>>(
      `SELECT (finished_at IS NOT NULL AND rolled_back_at IS NULL) AS ok FROM "_prisma_migrations"
        WHERE migration_name = '20261216000100_customer_tariff_foundation'`,
    );
    expect(m).toEqual([{ ok: true }]);
    for (const t of TABLES) {
      const r = await fix.$queryRawUnsafe<Array<{ n: bigint }>>(`SELECT count(*) AS n FROM "${t}"`);
      expect(Number(r[0].n), t).toBe(0);
    }
  });

  it("no column default implies a commercial value (only id / status / createdAt / updatedAt have one)", async () => {
    const r = await fix.$queryRawUnsafe<Array<{ tbl: string; col: string }>>(
      `SELECT c.relname AS tbl, a.attname AS col
         FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
         JOIN pg_class c ON c.oid = a.attrelid
        WHERE c.relname = ANY ($1::text[]) AND c.relnamespace = 'public'::regnamespace AND NOT a.attisdropped
          AND a.attname NOT IN ('id', 'status', 'createdAt', 'updatedAt')`,
      [...TABLES],
    );
    expect(r).toEqual([]);
  });

  it("no tariff permission or financial operation exists", async () => {
    expect(await fix.permission.count({ where: { key: { startsWith: "tariff." } } })).toBe(0);
    expect(await fix.financialOperation.count({ where: { key: { startsWith: "tariff" } } })).toBe(0);
  });

  it.each([
    ["telvyn_app", () => app],
    ["telvyn_authn", () => authn],
    ["telvyn_finance", () => finance],
  ] as const)("%s can neither read nor write any tariff table (42501)", async (_who, client) => {
    for (const t of TABLES) {
      expect(await code(() => client().$queryRawUnsafe(`SELECT count(*) FROM "${t}"`)), `${t} SELECT`).toBe("42501");
      expect(await code(() => client().$executeRawUnsafe(`UPDATE "${t}" SET "updatedAt" = now() WHERE false`)), `${t} UPDATE`).toBe("42501");
      expect(await code(() => client().$executeRawUnsafe(`DELETE FROM "${t}" WHERE false`)), `${t} DELETE`).toBe("42501");
    }
    expect(
      await code(() =>
        client().$executeRawUnsafe(`INSERT INTO "Tariff" ("name","currency","authorUserId") VALUES ('x','USD',uuidv7())`),
      ),
    ).toBe("42501");
    expect(
      await code(() =>
        client().$executeRawUnsafe(
          `INSERT INTO "TariffAssignment" ("tenantId","billingAccountId","tariffId","effectiveFrom","createdByUserId")
           VALUES (uuidv7(),uuidv7(),uuidv7(),now(),uuidv7())`,
        ),
      ),
    ).toBe("42501");
  });
});

describe("RatingPolicy: nullable parameters, publish completeness, maker-checker, immutability", () => {
  it("enforces the lifecycle", async () => {
    await rolledBack(async (tx) => {
      const author = await user(tx);
      const approver = await user(tx);
      const editor = await user(tx);
      const RP = `INSERT INTO "RatingPolicy" ("versionNo","authorUserId","lastEditorUserId"`;
      // A DRAFT may hold no parameter at all.
      const empty = await tx.ratingPolicy.create({ data: { versionNo: 2_000_000 + ++seq, authorUserId: author, lastEditorUserId: author } });
      expect(empty.status).toBe("DRAFT");
      expect(empty.minimumBilledSeconds).toBeNull();
      // Publishing with a NULL parameter is refused.
      expect(
        await attempt(tx, `UPDATE "RatingPolicy" SET "status" = 'PUBLISHED', "approverUserId" = $2::uuid WHERE "id" = $1::uuid`, empty.id, approver),
      ).toBe("23514");
      // Created only as a live DRAFT whose last editor is its author; versionNo unique and positive.
      expect(await attempt(tx, `${RP},"status") VALUES ($1, $2::uuid, $2::uuid, 'PUBLISHED')`, 3_000_000 + ++seq, author)).toBe("TR001");
      expect(await attempt(tx, `${RP}) VALUES ($1, $2::uuid, $3::uuid)`, 3_000_000 + ++seq, author, editor)).toBe("TR001");
      expect(await attempt(tx, `${RP}) VALUES ($1, $2::uuid, $2::uuid)`, empty.versionNo, author)).toBe("23505");
      expect(await attempt(tx, `${RP}) VALUES (0, $1::uuid, $1::uuid)`, author)).toBe("23514");
      // Shape: increments positive, mode names identifier-shaped.
      expect(await attempt(tx, `UPDATE "RatingPolicy" SET "initialIncrementSeconds" = 0 WHERE "id" = $1::uuid`, empty.id)).toBe("23514");
      expect(await attempt(tx, `UPDATE "RatingPolicy" SET "minimumBilledSeconds" = -1 WHERE "id" = $1::uuid`, empty.id)).toBe("23514");
      expect(await attempt(tx, `UPDATE "RatingPolicy" SET "subSecondMode" = 'round up' WHERE "id" = $1::uuid`, empty.id)).toBe("23514");

      const id = await draftPolicy(tx, author);
      // Maker-checker: approver required (CHECK), never the author, never the last editor (TR018).
      expect(await attempt(tx, `UPDATE "RatingPolicy" SET "status" = 'PUBLISHED' WHERE "id" = $1::uuid`, id)).toBe("23514");
      expect(
        await attempt(tx, `UPDATE "RatingPolicy" SET "status" = 'PUBLISHED', "approverUserId" = "authorUserId" WHERE "id" = $1::uuid`, id),
      ).toBe("TR018");
      await tx.ratingPolicy.update({ where: { id }, data: { lastEditorUserId: approver, subsequentIncrementSeconds: 2 } });
      expect(
        await attempt(tx, `UPDATE "RatingPolicy" SET "status" = 'PUBLISHED', "approverUserId" = $2::uuid WHERE "id" = $1::uuid`, id, approver),
      ).toBe("TR018");
      await tx.ratingPolicy.update({ where: { id }, data: { lastEditorUserId: editor } });
      // The approver cannot edit while approving (TR013).
      expect(
        await attempt(tx, `UPDATE "RatingPolicy" SET "status" = 'PUBLISHED', "approverUserId" = $2::uuid, "minimumBilledSeconds" = 9 WHERE "id" = $1::uuid`, id, approver),
      ).toBe("TR013");
      expect(
        await attempt(tx, `UPDATE "RatingPolicy" SET "status" = 'PUBLISHED', "approverUserId" = $2::uuid, "lastEditorUserId" = $3::uuid WHERE "id" = $1::uuid`, id, approver, author),
      ).toBe("TR013");
      expect(await attempt(tx, `UPDATE "RatingPolicy" SET "status" = 'RETIRED' WHERE "id" = $1::uuid`, id)).toBe("TR004");
      const pub = await tx.ratingPolicy.update({ where: { id }, data: { status: "PUBLISHED", approverUserId: approver } });
      expect(pub.publishedAt).toBeInstanceOf(Date);
      expect(pub.subsequentIncrementSeconds).toBe(2);
      // Immutable once PUBLISHED; never back to DRAFT; never soft- or hard-deleted.
      expect(await attempt(tx, `UPDATE "RatingPolicy" SET "subsequentIncrementSeconds" = 3 WHERE "id" = $1::uuid`, id)).toBe("TR003");
      expect(await attempt(tx, `UPDATE "RatingPolicy" SET "status" = 'DRAFT', "approverUserId" = NULL, "publishedAt" = NULL WHERE "id" = $1::uuid`, id)).toBe("TR004");
      expect(await attempt(tx, `UPDATE "RatingPolicy" SET "deletedAt" = now() WHERE "id" = $1::uuid`, id)).toBe("TR003");
      expect(await attempt(tx, `UPDATE "RatingPolicy" SET "versionNo" = "versionNo" + 1 WHERE "id" = $1::uuid`, id)).toBe("TR002");
      expect(await attempt(tx, `DELETE FROM "RatingPolicy" WHERE "id" = $1::uuid`, id)).toBe("TR008");
      // PUBLISHED -> RETIRED is the only change; content stays.
      expect(
        await attempt(tx, `UPDATE "RatingPolicy" SET "status" = 'RETIRED', "minimumBilledSeconds" = 5 WHERE "id" = $1::uuid`, id),
      ).toBe("TR003");
      const ret = await tx.ratingPolicy.update({ where: { id }, data: { status: "RETIRED" } });
      expect(ret.retiredAt).toBeInstanceOf(Date);
      expect(await attempt(tx, `UPDATE "RatingPolicy" SET "status" = 'PUBLISHED' WHERE "id" = $1::uuid`, id)).toBe("TR004");
      // A DRAFT may be soft-deleted; then it is frozen.
      await tx.ratingPolicy.update({ where: { id: empty.id }, data: { deletedAt: new Date() } });
      expect(await attempt(tx, `UPDATE "RatingPolicy" SET "minimumBilledSeconds" = 1 WHERE "id" = $1::uuid`, empty.id)).toBe("TR003");
    });
  });
});

describe("Tariff and TariffVersion: one currency, effective-dated, maker-checker, immutable once PUBLISHED", () => {
  it("has no currency default and keeps live names unique ignoring case", async () => {
    await rolledBack(async (tx) => {
      const author = await user(tx);
      expect(await attempt(tx, `INSERT INTO "Tariff" ("name","authorUserId") VALUES ($1, $2::uuid)`, uniq("NoCur"), author)).toBe("23502");
      const name = uniq("Plan");
      await tx.tariff.create({ data: { name, currency: "USD", authorUserId: author } });
      expect(await attempt(tx, `INSERT INTO "Tariff" ("name","currency","authorUserId") VALUES ($1,'EUR',$2::uuid)`, name.toUpperCase(), author)).toBe("23505");
      expect(await attempt(tx, `INSERT INTO "Tariff" ("name","currency","authorUserId") VALUES (' padded ','USD',$1::uuid)`, author)).toBe("23514");
      expect(
        await attempt(tx, `INSERT INTO "Tariff" ("name","currency","authorUserId","status","retiredAt") VALUES ($1,'USD',$2::uuid,'RETIRED',now())`, uniq("R"), author),
      ).toBe("TR001");
    });
  });

  it("enforces the version lifecycle", async () => {
    await rolledBack(async (tx) => {
      const author = await user(tx);
      const approver = await user(tx);
      const editor = await user(tx);
      const t = await tariff(tx, author);
      const draftPol = await draftPolicy(tx, author);
      const pol = await publishedPolicy(tx, author, approver);
      const TV = `INSERT INTO "TariffVersion" ("tariffId","currency","versionNo","effectiveFrom","authorUserId","lastEditorUserId"`;

      // The version carries the tariff currency (composite FK) and starts as a live DRAFT.
      expect(await attempt(tx, `${TV}) VALUES ($1::uuid,'EUR',1,now() + interval '1 day',$2::uuid,$2::uuid)`, t, author)).toBe("23503");
      expect(
        await attempt(tx, `${TV},"status") VALUES ($1::uuid,'USD',1,now() + interval '1 day',$2::uuid,$2::uuid,'PUBLISHED')`, t, author),
      ).toBe("TR001");

      const v1 = await draftVersion(tx, t, author);
      expect(await attempt(tx, PUBLISH, v1, approver)).toBe("TR016"); // no live rate
      await rate(tx, v1, editor); // the rate editor becomes the last editor
      expect((await tx.tariffVersion.findUniqueOrThrow({ where: { id: v1 } })).lastEditorUserId).toBe(editor);
      expect(await attempt(tx, PUBLISH, v1, approver)).toBe("23514"); // no rating policy (CHECK)
      await tx.tariffVersion.update({ where: { id: v1 }, data: { ratingPolicyId: draftPol } });
      expect(await attempt(tx, PUBLISH, v1, approver)).toBe("TR005"); // policy not PUBLISHED
      await tx.tariffVersion.update({ where: { id: v1 }, data: { ratingPolicyId: pol, effectiveFrom: new Date(Date.now() - DAY) } });
      expect(await attempt(tx, PUBLISH, v1, approver)).toBe("TR006"); // effectiveFrom in the past
      const from = future(2);
      await tx.tariffVersion.update({ where: { id: v1 }, data: { effectiveFrom: from } });
      expect(await attempt(tx, PUBLISH, v1, author)).toBe("TR018"); // approver = author
      expect(await attempt(tx, PUBLISH, v1, editor)).toBe("TR018"); // approver = last editor (rate)
      // The approver cannot change content while approving (TR013).
      expect(
        await attempt(tx, `UPDATE "TariffVersion" SET "status" = 'PUBLISHED', "approverUserId" = $2::uuid, "effectiveFrom" = "effectiveFrom" + interval '1 hour' WHERE "id" = $1::uuid`, v1, approver),
      ).toBe("TR013");
      expect(await attempt(tx, PUBLISH, v1, approver)).toBe("OK");

      // Immutable once PUBLISHED.
      expect(await attempt(tx, `UPDATE "TariffVersion" SET "effectiveFrom" = "effectiveFrom" + interval '1 hour' WHERE "id" = $1::uuid`, v1)).toBe("TR003");
      expect(await attempt(tx, `UPDATE "TariffVersion" SET "deletedAt" = now() WHERE "id" = $1::uuid`, v1)).toBe("TR003");
      expect(await attempt(tx, `UPDATE "TariffVersion" SET "versionNo" = 99 WHERE "id" = $1::uuid`, v1)).toBe("TR002");
      expect(await attempt(tx, `DELETE FROM "TariffVersion" WHERE "id" = $1::uuid`, v1)).toBe("TR008");

      // No two published versions of a tariff share an effectiveFrom; drafts may.
      const v2 = await draftVersion(tx, t, author, from, pol);
      await rate(tx, v2, editor);
      expect(await attempt(tx, PUBLISH, v2, approver)).toBe("23505");
      // A DRAFT can be soft-deleted, and is frozen afterwards.
      await tx.tariffVersion.update({ where: { id: v2 }, data: { deletedAt: new Date() } });
      expect(await attempt(tx, PUBLISH, v2, approver)).toBe("TR003");

      // A version that has not taken effect can be retired; the tariff then keeps its history.
      expect(await attempt(tx, `UPDATE "TariffVersion" SET "status" = 'RETIRED' WHERE "id" = $1::uuid`, v1)).toBe("OK");
      expect(await attempt(tx, `UPDATE "Tariff" SET "deletedAt" = now() WHERE "id" = $1::uuid`, t)).toBe("TR012");
      expect(await attempt(tx, `UPDATE "Tariff" SET "currency" = 'EUR' WHERE "id" = $1::uuid`, t)).toBe("TR002");
      expect(await attempt(tx, `DELETE FROM "Tariff" WHERE "id" = $1::uuid`, t)).toBe("TR008");
      // A RETIRED tariff accepts no new version and cannot be re-activated.
      await tx.tariff.update({ where: { id: t }, data: { status: "RETIRED" } });
      expect(await attempt(tx, `${TV}) VALUES ($1::uuid,'USD',77,now() + interval '1 day',$2::uuid,$2::uuid)`, t, author)).toBe("TR011");
      expect(await attempt(tx, `UPDATE "Tariff" SET "status" = 'ACTIVE', "retiredAt" = NULL WHERE "id" = $1::uuid`, t)).toBe("TR004");
    });
  });

  it("never retires a version that has taken effect (TR015: superseded, not withdrawn)", async () => {
    await rolledBack(async (tx) => {
      const author = await user(tx);
      const approver = await user(tx);
      const t = await tariff(tx, author);
      const pol = await publishedPolicy(tx, author, approver);
      const v = await draftVersion(tx, t, author, await dbClockPlus(tx, 1.5), pol);
      await rate(tx, v, author);
      expect(await attempt(tx, PUBLISH, v, approver)).toBe("OK");
      await tx.$executeRawUnsafe(`SELECT pg_sleep(2.5)`);
      expect(await attempt(tx, `UPDATE "TariffVersion" SET "status" = 'RETIRED' WHERE "id" = $1::uuid`, v)).toBe("TR015");
    });
  });
});

describe("TariffRate: currency-tagged integer micros, frozen with the version", () => {
  it("enforces shape, uniqueness and the DRAFT-only write rule", async () => {
    await rolledBack(async (tx) => {
      const author = await user(tx);
      const approver = await user(tx);
      const t = await tariff(tx, author);
      const pol = await publishedPolicy(tx, author, approver);
      const v = await draftVersion(tx, t, author, future(3), pol);
      const ins = `INSERT INTO "TariffRate" ("versionId","currency","direction","matchPrefix","ratePerMinuteMicros","connectFeeMicros","editorUserId")
                   VALUES ($1::uuid,$2::"Currency",$3::"TariffDirection",$4,$5::bigint,$6::bigint,$7::uuid)`;
      const r = (cur: string, dir: string, prefix: string, amount: string, fee: string | null) =>
        attempt(tx, ins, v, cur, dir, prefix, amount, fee, author);

      const created = await tx.tariffRate.create({
        data: { versionId: v, currency: "USD", direction: "OUTBOUND", matchPrefix: "44", ratePerMinuteMicros: 1n, editorUserId: author },
      });
      expect(created.ratePerMinuteMicros).toBe(1n);
      expect(created.connectFeeMicros).toBeNull(); // NULL = not set; never read as 0
      // The amount is tagged with the version currency (composite FK), integer-only, never negative.
      expect(await r("EUR", "OUTBOUND", "45", "1", null)).toBe("23503");
      expect(await r("USD", "OUTBOUND", "46", "1.5", null)).toBe("22P02");
      expect(await r("USD", "OUTBOUND", "47", "-1", null)).toBe("23514");
      expect(await r("USD", "OUTBOUND", "48", "1", "-1")).toBe("23514");
      // E.164 digits only, at most 15.
      expect(await r("USD", "OUTBOUND", "+44", "1", null)).toBe("23514");
      expect(await r("USD", "OUTBOUND", "1234567890123456", "1", null)).toBe("23514");
      expect(await r("USD", "OUTBOUND", "", "1", null)).toBe("23514");
      // One live rate per (version, direction, prefix); the other direction is independent.
      expect(await r("USD", "OUTBOUND", "44", "2", null)).toBe("23505");
      expect(await r("USD", "INBOUND", "44", "2", null)).toBe("OK");
      // Rates are replaced, never edited (N2): content edits, an editor change, and a soft delete
      // without its user are refused; the soft delete records who made it.
      expect(await attempt(tx, `UPDATE "TariffRate" SET "ratePerMinuteMicros" = 3 WHERE "id" = $1::uuid`, created.id)).toBe("TR003");
      expect(await attempt(tx, `UPDATE "TariffRate" SET "editorUserId" = $2::uuid WHERE "id" = $1::uuid`, created.id, approver)).toBe("TR002");
      expect(await attempt(tx, `UPDATE "TariffRate" SET "deletedAt" = now() WHERE "id" = $1::uuid`, created.id)).toBe("TR003");
      expect(
        await attempt(tx, `UPDATE "TariffRate" SET "deletedAt" = now(), "deletedByUserId" = $2::uuid, "connectFeeMicros" = 1 WHERE "id" = $1::uuid`, created.id, author),
      ).toBe("TR003");
      expect(await attempt(tx, `INSERT INTO "TariffRate" ("versionId","currency","direction","matchPrefix","ratePerMinuteMicros","editorUserId","deletedAt","deletedByUserId")
                                 VALUES ($1::uuid,'USD','OUTBOUND','50',1,$2::uuid,now(),$2::uuid)`, v, author)).toBe("TR001");
      const deleted = await tx.tariffRate.update({ where: { id: created.id }, data: { deletedAt: new Date(), deletedByUserId: author } });
      expect(deleted.deletedByUserId).toBe(author);
      expect(await r("USD", "OUTBOUND", "44", "2", null)).toBe("OK");
      expect(await attempt(tx, `UPDATE "TariffRate" SET "ratePerMinuteMicros" = 3 WHERE "id" = $1::uuid`, created.id)).toBe("TR003");
      expect(await attempt(tx, `DELETE FROM "TariffRate" WHERE "versionId" = $1::uuid`, v)).toBe("TR008");

      // Published: rates are frozen.
      expect(await attempt(tx, PUBLISH, v, approver)).toBe("OK");
      expect(await r("USD", "OUTBOUND", "49", "1", null)).toBe("TR007");
      expect(await attempt(tx, `UPDATE "TariffRate" SET "connectFeeMicros" = 1 WHERE "versionId" = $1::uuid AND "deletedAt" IS NULL`, v)).toBe("TR007");
      expect(
        await attempt(tx, `UPDATE "TariffRate" SET "deletedAt" = now(), "deletedByUserId" = $2::uuid WHERE "versionId" = $1::uuid AND "deletedAt" IS NULL`, v, author),
      ).toBe("TR007");
    });
  });

  it("maker-checker covers every rate edit: A edits, B edits, A cannot approve (TR018, AGENT-12 N2)", async () => {
    await rolledBack(async (tx) => {
      const author = await user(tx);
      const a = await user(tx);
      const b = await user(tx);
      const c = await user(tx);
      const approver = await user(tx);
      const t = await tariff(tx, author);
      const pol = await publishedPolicy(tx, author, approver);
      // A creates a rate, B creates a rate (B is now the last editor): A still cannot approve.
      const v1 = await draftVersion(tx, t, author, future(3), pol);
      await rate(tx, v1, a);
      await rate(tx, v1, b);
      expect((await tx.tariffVersion.findUniqueOrThrow({ where: { id: v1 } })).lastEditorUserId).toBe(b);
      expect(await attempt(tx, PUBLISH, v1, a)).toBe("TR018");
      // A rate that A created and C later replaced (soft delete) still disqualifies A; and C.
      const v2 = await draftVersion(tx, t, author, future(4), pol);
      const ra = await rate(tx, v2, a, "4410");
      await tx.tariffRate.update({ where: { id: ra }, data: { deletedAt: new Date(), deletedByUserId: c } });
      await rate(tx, v2, b, "4410");
      expect(await attempt(tx, PUBLISH, v2, a)).toBe("TR018");
      expect(await attempt(tx, PUBLISH, v2, c)).toBe("TR018");
      expect(await attempt(tx, PUBLISH, v2, b)).toBe("TR018");
      // Someone who touched nothing can approve.
      expect(await attempt(tx, PUBLISH, v1, approver)).toBe("OK");
      expect(await attempt(tx, PUBLISH, v2, approver)).toBe("OK");
    });
  });
});

describe("TariffAssignment: tenant-owned, effective-dated, non-overlapping, never in the past", () => {
  it("enforces tenant consistency, ranges, history and non-overlap", async () => {
    await rolledBack(async (tx) => {
      const actor = await user(tx);
      const tenant = await customer(tx);
      const other = await customer(tx);
      const ba = await billingAccount(tx, tenant);
      const t = await tariff(tx, actor);
      const t0 = future(1);
      const t1 = future(10);

      const a1 = await tx.tariffAssignment.create({
        data: { tenantId: tenant, billingAccountId: ba, tariffId: t, effectiveFrom: t0, effectiveTo: t1, createdByUserId: actor },
      });
      // The billing account must belong to the row's tenant (composite FK).
      expect(await attempt(tx, ASSIGN, other, ba, t, future(20), null, actor)).toBe("23503");
      // [from, to) with to > from; never starting in the past.
      expect(await attempt(tx, ASSIGN, tenant, ba, t, t1, t1, actor)).toBe("23514");
      expect(await attempt(tx, ASSIGN, tenant, ba, t, new Date(Date.now() - 60_000), future(0.5), actor)).toBe("TR014");
      // Overlap refused; the half-open boundary is not an overlap.
      expect(await attempt(tx, ASSIGN, tenant, ba, t, future(5), null, actor)).toBe("TR009");
      expect(await attempt(tx, ASSIGN, tenant, ba, t, future(0.5), future(2), actor)).toBe("TR009");
      expect(await attempt(tx, ASSIGN, tenant, ba, t, t1, null, actor)).toBe("OK");
      // Extending the first range into the second is refused; the start and owner are immutable;
      // an end is never set into the past.
      expect(await attempt(tx, `UPDATE "TariffAssignment" SET "effectiveTo" = $2::timestamptz WHERE "id" = $1::uuid`, a1.id, future(11))).toBe("TR009");
      expect(await attempt(tx, `UPDATE "TariffAssignment" SET "effectiveTo" = NULL WHERE "id" = $1::uuid`, a1.id)).toBe("TR009");
      expect(await attempt(tx, `UPDATE "TariffAssignment" SET "effectiveTo" = now() - interval '1 minute' WHERE "id" = $1::uuid`, a1.id)).toBe("TR014");
      expect(await attempt(tx, `UPDATE "TariffAssignment" SET "effectiveFrom" = "effectiveFrom" + interval '1 hour' WHERE "id" = $1::uuid`, a1.id)).toBe("TR002");
      expect(await attempt(tx, `UPDATE "TariffAssignment" SET "tenantId" = $2::uuid WHERE "id" = $1::uuid`, a1.id, other)).toBe("TR002");
      expect(await attempt(tx, `DELETE FROM "TariffAssignment" WHERE "id" = $1::uuid`, a1.id)).toBe("TR008");
      // A future assignment can be soft-deleted; it no longer blocks its period, and is frozen.
      await tx.tariffAssignment.update({ where: { id: a1.id }, data: { deletedAt: new Date() } });
      expect(await attempt(tx, ASSIGN, tenant, ba, t, t0, t1, actor)).toBe("OK");
      expect(await attempt(tx, `UPDATE "TariffAssignment" SET "deletedAt" = NULL WHERE "id" = $1::uuid`, a1.id)).toBe("TR003");
      // A tariff with a live assignment cannot be deleted; a retired tariff cannot be assigned.
      expect(await attempt(tx, `UPDATE "Tariff" SET "deletedAt" = now() WHERE "id" = $1::uuid`, t)).toBe("TR012");
      const ba2 = await billingAccount(tx, tenant);
      await tx.tariff.update({ where: { id: t }, data: { status: "RETIRED" } });
      expect(await attempt(tx, ASSIGN, tenant, ba2, t, t0, null, actor)).toBe("TR011");
    });
  });

  it("an assignment in effect is ended, never deleted, and its past end never moves (TR014)", async () => {
    await rolledBack(async (tx) => {
      const actor = await user(tx);
      const tenant = await customer(tx);
      const ba = await billingAccount(tx, tenant);
      const t = await tariff(tx, actor);
      const a = await tx.tariffAssignment.create({
        data: { tenantId: tenant, billingAccountId: ba, tariffId: t, effectiveFrom: await dbClockPlus(tx, 1), createdByUserId: actor },
      });
      await tx.$executeRawUnsafe(`SELECT pg_sleep(1.5)`);
      expect(await attempt(tx, `UPDATE "TariffAssignment" SET "deletedAt" = now() WHERE "id" = $1::uuid`, a.id)).toBe("TR014");
      expect(await attempt(tx, `UPDATE "TariffAssignment" SET "effectiveTo" = clock_timestamp() - interval '1 second' WHERE "id" = $1::uuid`, a.id)).toBe("TR014");
      // Ending it now-or-later is the supported path; once that end has passed it cannot move.
      expect(await attempt(tx, `UPDATE "TariffAssignment" SET "effectiveTo" = clock_timestamp() + interval '1 second' WHERE "id" = $1::uuid`, a.id)).toBe("OK");
      await tx.$executeRawUnsafe(`SELECT pg_sleep(1.5)`);
      expect(await attempt(tx, `UPDATE "TariffAssignment" SET "effectiveTo" = NULL WHERE "id" = $1::uuid`, a.id)).toBe("TR014");
    });
  });

  it("refuses a CLOSED billing account; CLOSING stays assignable (owner question)", async () => {
    await rolledBack(async (tx) => {
      const actor = await user(tx);
      const tenant = await customer(tx);
      const closing = await billingAccount(tx, tenant);
      const closed = await billingAccount(tx, tenant);
      const t = await tariff(tx, actor);
      await tx.$executeRawUnsafe(`UPDATE "BillingAccount" SET "status" = 'CLOSING' WHERE "id" = $1::uuid`, closing);
      await tx.$executeRawUnsafe(`UPDATE "BillingAccount" SET "status" = 'CLOSED' WHERE "id" = $1::uuid`, closed);
      expect(await attempt(tx, ASSIGN, tenant, closed, t, future(1), null, actor)).toBe("TR017");
      expect(await attempt(tx, ASSIGN, tenant, closing, t, future(1), null, actor)).toBe("OK");
    });
  });

  it("refuses extending an assignment of a CLOSED account; ending it earlier stays possible (TR017)", async () => {
    await rolledBack(async (tx) => {
      const actor = await user(tx);
      const tenant = await customer(tx);
      const ba = await billingAccount(tx, tenant);
      const t = await tariff(tx, actor);
      const a = await tx.tariffAssignment.create({
        data: { tenantId: tenant, billingAccountId: ba, tariffId: t, effectiveFrom: future(1), effectiveTo: future(10), createdByUserId: actor },
      });
      await tx.$executeRawUnsafe(`UPDATE "BillingAccount" SET "status" = 'CLOSED' WHERE "id" = $1::uuid`, ba);
      const SET_TO = `UPDATE "TariffAssignment" SET "effectiveTo" = $2::timestamptz WHERE "id" = $1::uuid`;
      expect(await attempt(tx, SET_TO, a.id, future(20))).toBe("TR017");
      expect(await attempt(tx, `UPDATE "TariffAssignment" SET "effectiveTo" = NULL WHERE "id" = $1::uuid`, a.id)).toBe("TR017");
      expect(await attempt(tx, SET_TO, a.id, future(5))).toBe("OK");
    });
  });

  it("serializes writers per billing account (advisory lock held until commit)", async () => {
    await rolledBack(async (tx) => {
      const actor = await user(tx);
      const tenant = await customer(tx);
      const ba = await billingAccount(tx, tenant);
      const t = await tariff(tx, actor);
      await tx.tariffAssignment.create({
        data: { tenantId: tenant, billingAccountId: ba, tariffId: t, effectiveFrom: future(1), createdByUserId: actor },
      });
      // A concurrent writer for the same account must wait for this transaction (55P03 under a short lock_timeout).
      const blocked = await code(() =>
        fixB.$transaction(async (t2) => {
          await t2.$executeRawUnsafe(`SET LOCAL lock_timeout = '300ms'`);
          await t2.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtextextended('telvyn.tariff_assignment:' || $1, 0))`, ba);
        }, TX),
      );
      expect(blocked).toBe("55P03");
    });
  });

  it("refuses assignment writes under REPEATABLE READ (TR010)", async () => {
    await rolledBack(async (tx) => {
      const actor = await user(tx);
      const tenant = await customer(tx);
      const ba = await billingAccount(tx, tenant);
      const t = await tariff(tx, actor);
      expect(
        await attempt(
          tx,
          `INSERT INTO "TariffAssignment" ("tenantId","billingAccountId","tariffId","effectiveFrom","createdByUserId")
           VALUES ($1::uuid,$2::uuid,$3::uuid,now() + interval '1 day',$4::uuid)`,
          tenant,
          ba,
          t,
          actor,
        ),
      ).toBe("TR010");
    }, Prisma.TransactionIsolationLevel.RepeatableRead);
  });
});

// ---------------------------------------------------------------- concurrency (committed fixtures)
/**
 * Holds a transaction open after `fn`, until `release(commit)`. `done` resolves to "OK",
 * "ROLLED_BACK" or the SQLSTATE of a failure.
 */
function holdTx(client: PrismaClient, fn: (tx: Tx) => Promise<void>) {
  let release!: (commit: boolean) => void;
  const gate = new Promise<boolean>((r) => (release = r));
  let ready!: () => void;
  let fail!: (e: unknown) => void;
  const readyP = new Promise<void>((r, j) => {
    ready = r;
    fail = j;
  });
  const done = client
    .$transaction(async (tx) => {
      try {
        await fn(tx);
      } catch (e) {
        fail(e);
        throw e;
      }
      ready();
      if (!(await gate)) throw new Rollback();
    }, TX)
    .then(
      () => "OK",
      (e) => (e instanceof Rollback ? "ROLLED_BACK" : sqlstate(e)),
    );
  return { ready: readyP, release, done };
}
/** The contender's statement in its own transaction (second pool); resolves to "OK" or its SQLSTATE. */
function contend(sql: string, ...args: unknown[]): Promise<string> {
  return code(() => fixB.$transaction(async (tx) => tx.$executeRawUnsafe(sql, ...args), TX));
}
/** Number of sessions of this database currently waiting on a heavyweight lock with `needle` in their query. */
async function waitingOn(needle: string): Promise<number> {
  const r = await fix.$queryRawUnsafe<Array<{ n: bigint }>>(
    `SELECT count(*) AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND position($1 IN query) > 0`,
    needle,
  );
  return Number(r[0].n);
}
/** Runs a two-connection race: `holder` first (kept open), then `contender` must block until the holder commits. */
async function race(holder: (tx: Tx) => Promise<void>, contenderSql: string, needle: string, ...args: unknown[]) {
  const h = holdTx(fix, holder);
  await h.ready;
  const c = contend(contenderSql, ...args);
  let waited = 0;
  for (let i = 0; i < 40 && waited === 0; i++) {
    await sleep(100);
    waited = await waitingOn(needle);
  }
  h.release(true);
  return { holder: await h.done, contender: await c, waited: waited > 0 };
}

describe("concurrency: dependent writes and parent changes serialize (AGENT-12 M1)", () => {
  afterAll(async () => {
    // Verified cleanup: TRUNCATE only when every row of the five tables belongs to this run.
    const r = await fix.$queryRawUnsafe<Array<{ n: bigint }>>(
      `SELECT ((SELECT count(*) FROM "RatingPolicy" WHERE NOT ("authorUserId" = ANY ($1::uuid[])))
             + (SELECT count(*) FROM "Tariff" WHERE NOT ("authorUserId" = ANY ($1::uuid[])))
             + (SELECT count(*) FROM "TariffVersion" WHERE NOT ("authorUserId" = ANY ($1::uuid[])))
             + (SELECT count(*) FROM "TariffRate" WHERE NOT ("editorUserId" = ANY ($1::uuid[])))
             + (SELECT count(*) FROM "TariffAssignment" WHERE NOT ("createdByUserId" = ANY ($1::uuid[])))) AS n`,
      runUsers,
    );
    if (Number(r[0].n) !== 0) {
      throw new Error(`refusing tariff cleanup: ${r[0].n} row(s) not created by this run`);
    }
    // The TRUNCATE guard (TR019) admits this only on a database carrying the admin-set E2E
    // marker, and only with the transaction-local opt-in below (see the guard test).
    await fix.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL telvyn.tariff_e2e_cleanup = 'on'`);
      await tx.$executeRawUnsafe(`TRUNCATE "TariffAssignment", "TariffRate", "TariffVersion", "Tariff", "RatingPolicy"`);
    }, TX);
  });

  it("refuses every guarded tariff write under REPEATABLE READ (TR010, AGENT-12 N1)", async () => {
    const author = await user(fix);
    const approver = await user(fix);
    const t = await tariff(fix, author);
    const t2 = await tariff(fix, author);
    const pol = await publishedPolicy(fix, author, approver);
    const draft = await draftVersion(fix, t, author, future(7), pol);
    const r1 = await rate(fix, draft, author);
    const pub = await draftVersion(fix, t, author, future(8), pol);
    await rate(fix, pub, author);
    await fix.$executeRawUnsafe(PUBLISH, pub, approver);
    // Ordered so that every write is valid under READ COMMITTED (the positive control below).
    const writes: Array<[string, string, ...unknown[]]> = [
      ["version edit", `UPDATE "TariffVersion" SET "effectiveFrom" = "effectiveFrom" + interval '1 hour' WHERE "id" = $1::uuid`, draft],
      [
        "version insert",
        `INSERT INTO "TariffVersion" ("tariffId","currency","versionNo","effectiveFrom","authorUserId","lastEditorUserId")
         VALUES ($1::uuid,'USD',$3,now() + interval '9 days',$2::uuid,$2::uuid)`,
        t,
        author,
        ++seq,
      ],
      [
        "rate insert",
        `INSERT INTO "TariffRate" ("versionId","currency","direction","matchPrefix","ratePerMinuteMicros","editorUserId")
         VALUES ($1::uuid,'USD','INBOUND','98',1,$2::uuid)`,
        draft,
        author,
      ],
      ["rate soft delete", `UPDATE "TariffRate" SET "deletedAt" = now(), "deletedByUserId" = $2::uuid WHERE "id" = $1::uuid`, r1, author],
      ["version publish", PUBLISH, draft, approver],
      ["version retire", `UPDATE "TariffVersion" SET "status" = 'RETIRED' WHERE "id" = $1::uuid`, pub],
      ["tariff retire", `UPDATE "Tariff" SET "status" = 'RETIRED' WHERE "id" = $1::uuid`, t2],
      ["tariff soft delete", `UPDATE "Tariff" SET "deletedAt" = now() WHERE "id" = $1::uuid`, t2],
    ];
    const under = async (level: Prisma.TransactionIsolationLevel) => {
      const out: Record<string, string> = {};
      await rolledBack(async (tx) => {
        for (const [name, sql, ...args] of writes) out[name] = await attempt(tx, sql, ...args);
      }, level);
      return out;
    };
    const expectAll = (codeFor: string) => Object.fromEntries(writes.map(([name]) => [name, codeFor]));
    expect(await under(Prisma.TransactionIsolationLevel.RepeatableRead)).toEqual(expectAll("TR010"));
    // Positive control: the same writes pass under READ COMMITTED and SERIALIZABLE (rolled back).
    expect(await under(Prisma.TransactionIsolationLevel.ReadCommitted)).toEqual(expectAll("OK"));
    expect(await under(Prisma.TransactionIsolationLevel.Serializable)).toEqual(expectAll("OK"));
  });

  it("refuses TRUNCATE of every tariff table (TR019, AGENT-12 N3); the marker is read from the database, never the session", async () => {
    const out: Record<string, string> = {};
    await rolledBack(async (tx) => {
      for (const t of TABLES) out[t] = await attempt(tx, `TRUNCATE "${t}" CASCADE`);
      // The opt-in alone is not the gate: the admin-set DATABASE marker is read from the catalogue,
      // so clearing the SESSION value changes nothing (this disposable E2E database carries the
      // marker; production never does). Rolled back.
      await tx.$executeRawUnsafe(`SET LOCAL telvyn.e2e_instance = ''`);
      await tx.$executeRawUnsafe(`SET LOCAL telvyn.tariff_e2e_cleanup = 'on'`);
      out.optInWithClearedSessionMarker = await attempt(tx, `TRUNCATE "TariffRate"`);
    });
    expect(out).toEqual({ ...Object.fromEntries(TABLES.map((t) => [t, "TR019"])), optInWithClearedSessionMarker: "OK" });
    const def = await fix.$queryRawUnsafe<Array<{ d: string }>>(`SELECT pg_get_functiondef('billing.tariff_truncate_guard()'::regprocedure) AS d`);
    expect(def[0].d).toMatch(/pg_db_role_setting/);
    expect(def[0].d).toMatch(/telvyn\.e2e_instance=_%/);
    expect(def[0].d).not.toMatch(/current_setting\('telvyn\.e2e_instance'/);
    expect(def[0].d).toMatch(/current_setting\('telvyn\.tariff_e2e_cleanup', true\)/);
  });

  it("publish vs tariff soft delete: the delete waits, then sees the published history (TR012)", async () => {
    const author = await user(fix);
    const approver = await user(fix);
    const t = await tariff(fix, author);
    const pol = await publishedPolicy(fix, author, approver);
    const v = await draftVersion(fix, t, author, future(5), pol);
    await rate(fix, v, author);
    const out = await race(
      async (tx) => {
        await tx.$executeRawUnsafe(PUBLISH, v, approver);
      },
      `UPDATE "Tariff" SET "deletedAt" = now() WHERE "id" = $1::uuid`,
      `UPDATE "Tariff" SET "deletedAt"`,
      t,
    );
    expect(out).toEqual({ holder: "OK", contender: "TR012", waited: true });
  });

  it("tariff retire vs assignment: the assignment waits (FOR SHARE), then sees RETIRED (TR011)", async () => {
    const actor = await user(fix);
    const tenant = await customer(fix);
    const ba = await billingAccount(fix, tenant);
    const t = await tariff(fix, actor);
    const out = await race(
      async (tx) => {
        await tx.$executeRawUnsafe(`UPDATE "Tariff" SET "status" = 'RETIRED' WHERE "id" = $1::uuid`, t);
      },
      ASSIGN,
      `INSERT INTO "TariffAssignment"`,
      tenant,
      ba,
      t,
      future(1),
      null,
      actor,
    );
    expect(out).toEqual({ holder: "OK", contender: "TR011", waited: true });
  });

  it("assignment vs tariff soft delete: the delete waits, then sees the live assignment (TR012)", async () => {
    const actor = await user(fix);
    const tenant = await customer(fix);
    const ba = await billingAccount(fix, tenant);
    const t = await tariff(fix, actor);
    const out = await race(
      async (tx) => {
        await tx.$executeRawUnsafe(ASSIGN, tenant, ba, t, future(1), null, actor);
      },
      `UPDATE "Tariff" SET "deletedAt" = now() WHERE "id" = $1::uuid`,
      `UPDATE "Tariff" SET "deletedAt"`,
      t,
    );
    expect(out).toEqual({ holder: "OK", contender: "TR012", waited: true });
  });

  it("publish vs rate insert: the rate waits, then sees PUBLISHED (TR007)", async () => {
    const author = await user(fix);
    const approver = await user(fix);
    const t = await tariff(fix, author);
    const pol = await publishedPolicy(fix, author, approver);
    const v = await draftVersion(fix, t, author, future(6), pol);
    await rate(fix, v, author);
    const out = await race(
      async (tx) => {
        await tx.$executeRawUnsafe(PUBLISH, v, approver);
      },
      `INSERT INTO "TariffRate" ("versionId","currency","direction","matchPrefix","ratePerMinuteMicros","editorUserId")
       VALUES ($1::uuid,'USD','INBOUND','99',1,$2::uuid)`,
      `INSERT INTO "TariffRate"`,
      v,
      author,
    );
    expect(out).toEqual({ holder: "OK", contender: "TR007", waited: true });
  });

  it("account close vs assignment: the assignment waits (FOR SHARE), then sees CLOSED (TR017)", async () => {
    const actor = await user(fix);
    const tenant = await customer(fix);
    const ba = await billingAccount(fix, tenant);
    const t = await tariff(fix, actor);
    const out = await race(
      async (tx) => {
        await tx.$executeRawUnsafe(`UPDATE "BillingAccount" SET "status" = 'CLOSED' WHERE "id" = $1::uuid`, ba);
      },
      ASSIGN,
      `INSERT INTO "TariffAssignment"`,
      tenant,
      ba,
      t,
      future(1),
      null,
      actor,
    );
    expect(out).toEqual({ holder: "OK", contender: "TR017", waited: true });
  });
});

describe("cleanup", () => {
  it("leaves every tariff table empty afterwards", async () => {
    for (const t of TABLES) {
      const r = await fix.$queryRawUnsafe<Array<{ n: bigint }>>(`SELECT count(*) AS n FROM "${t}"`);
      expect(Number(r[0].n), t).toBe(0);
    }
  });
});
