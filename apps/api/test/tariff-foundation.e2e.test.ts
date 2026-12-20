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
 *   - lifecycle: DRAFT -> PUBLISHED -> RETIRED, maker-checker, publish refused while a
 *     RatingPolicy parameter is NULL, with an unpublished policy or in the past, immutable
 *     once PUBLISHED, rates frozen with their version, soft delete only;
 *   - assignments: tenant-consistent, non-overlapping per billing account (TR009),
 *     serialized per account by an advisory lock, refused under REPEATABLE READ (TR010).
 *
 * EVERY write in this file runs inside a transaction that is ALWAYS rolled back, so the
 * tariff tables stay empty (the drift check pins "no rows"). The numbers used below are
 * SYNTHETIC test inputs only; none is a price, increment or rounding decision.
 */
import { afterAll, describe, expect, it } from "vitest";
import { Prisma, PrismaClient } from "@prisma/client";
import { testAccountNumber, testFingerprint, testProvisioningKey } from "./billing-fixtures";

const fix = fixturePrisma;
const app = new PrismaClient(); // DATABASE_URL → telvyn_app
const authn = new PrismaClient({ datasources: { db: { url: process.env.AUTHN_DATABASE_URL as string } } });
const finance = new PrismaClient({ datasources: { db: { url: process.env.FINANCE_DATABASE_URL as string } } });

const RUN = `tariff-${Date.now().toString(36)}`;
let seq = 0;
const uniq = (p: string) => `${RUN}-${p}-${++seq}`;
const TX = { timeout: 30_000, maxWait: 10_000 };
const DAY = 86_400_000;
const future = (days = 1) => new Date(Date.now() + days * DAY);
const TABLES = ["RatingPolicy", "Tariff", "TariffVersion", "TariffRate", "TariffAssignment"] as const;

type Tx = Prisma.TransactionClient;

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

// ---------------------------------------------------------------- fixtures (inside the rolled-back tx)
async function user(tx: Tx): Promise<string> {
  return (await tx.user.create({ data: { email: `${uniq("u")}@tariff.test`, passwordHash: "x", status: "ACTIVE" } })).id;
}
async function customer(tx: Tx): Promise<string> {
  return (await tx.tenant.create({ data: { slug: uniq("t"), name: `Tariff Co ${seq}`, type: "CUSTOMER", status: "ACTIVE" } })).id;
}
async function billingAccount(tx: Tx, tenantId: string): Promise<string> {
  const r = await tx.$queryRawUnsafe<Array<{ id: string }>>(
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
/** A complete DRAFT policy (SYNTHETIC parameters) — publishable by a second user. */
async function draftPolicy(tx: Tx, authorUserId: string): Promise<string> {
  return (
    await tx.ratingPolicy.create({
      data: {
        versionNo: 1_000_000 + ++seq,
        authorUserId,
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
async function publishedPolicy(tx: Tx, author: string, approver: string): Promise<string> {
  const id = await draftPolicy(tx, author);
  await tx.ratingPolicy.update({ where: { id }, data: { status: "PUBLISHED", approverUserId: approver } });
  return id;
}
async function tariff(tx: Tx, authorUserId: string): Promise<string> {
  return (await tx.tariff.create({ data: { name: uniq("Plan"), currency: "USD", authorUserId } })).id;
}
async function draftVersion(tx: Tx, tariffId: string, authorUserId: string, effectiveFrom = future(), ratingPolicyId?: string) {
  return (
    await tx.tariffVersion.create({
      data: { tariffId, currency: "USD", versionNo: ++seq, effectiveFrom, authorUserId, ratingPolicyId },
    })
  ).id;
}

afterAll(async () => {
  await Promise.all([app.$disconnect(), authn.$disconnect(), finance.$disconnect()]);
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
      // A DRAFT may hold no parameter at all.
      const empty = await tx.ratingPolicy.create({ data: { versionNo: 2_000_000 + ++seq, authorUserId: author } });
      expect(empty.status).toBe("DRAFT");
      expect(empty.minimumBilledSeconds).toBeNull();
      // Publishing with a NULL parameter is refused.
      expect(
        await attempt(tx, `UPDATE "RatingPolicy" SET "status" = 'PUBLISHED', "approverUserId" = $2::uuid WHERE "id" = $1::uuid`, empty.id, approver),
      ).toBe("23514");
      // Created only as a live DRAFT; versionNo unique and positive.
      expect(
        await attempt(tx, `INSERT INTO "RatingPolicy" ("versionNo","authorUserId","status") VALUES ($1, $2::uuid, 'PUBLISHED')`, 3_000_000 + ++seq, author),
      ).toBe("TR001");
      expect(await attempt(tx, `INSERT INTO "RatingPolicy" ("versionNo","authorUserId") VALUES ($1, $2::uuid)`, empty.versionNo, author)).toBe("23505");
      expect(await attempt(tx, `INSERT INTO "RatingPolicy" ("versionNo","authorUserId") VALUES (0, $1::uuid)`, author)).toBe("23514");
      // Shape: increments positive, mode names identifier-shaped.
      expect(await attempt(tx, `UPDATE "RatingPolicy" SET "initialIncrementSeconds" = 0 WHERE "id" = $1::uuid`, empty.id)).toBe("23514");
      expect(await attempt(tx, `UPDATE "RatingPolicy" SET "minimumBilledSeconds" = -1 WHERE "id" = $1::uuid`, empty.id)).toBe("23514");
      expect(await attempt(tx, `UPDATE "RatingPolicy" SET "subSecondMode" = 'round up' WHERE "id" = $1::uuid`, empty.id)).toBe("23514");

      const id = await draftPolicy(tx, author);
      // Maker-checker: approver required and never the author.
      expect(await attempt(tx, `UPDATE "RatingPolicy" SET "status" = 'PUBLISHED' WHERE "id" = $1::uuid`, id)).toBe("23514");
      expect(
        await attempt(tx, `UPDATE "RatingPolicy" SET "status" = 'PUBLISHED', "approverUserId" = "authorUserId" WHERE "id" = $1::uuid`, id),
      ).toBe("23514");
      expect(await attempt(tx, `UPDATE "RatingPolicy" SET "status" = 'RETIRED' WHERE "id" = $1::uuid`, id)).toBe("TR004");
      const pub = await tx.ratingPolicy.update({ where: { id }, data: { status: "PUBLISHED", approverUserId: approver } });
      expect(pub.publishedAt).toBeInstanceOf(Date);
      // Immutable once PUBLISHED; never back to DRAFT; never soft- or hard-deleted.
      expect(await attempt(tx, `UPDATE "RatingPolicy" SET "subsequentIncrementSeconds" = 2 WHERE "id" = $1::uuid`, id)).toBe("TR003");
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
      const t = await tariff(tx, author);
      const draftPol = await draftPolicy(tx, author);
      const pol = await publishedPolicy(tx, author, approver);

      // The version carries the tariff currency (composite FK) and starts as a live DRAFT.
      expect(
        await attempt(tx, `INSERT INTO "TariffVersion" ("tariffId","currency","versionNo","effectiveFrom","authorUserId") VALUES ($1::uuid,'EUR',1,now() + interval '1 day',$2::uuid)`, t, author),
      ).toBe("23503");
      expect(
        await attempt(tx, `INSERT INTO "TariffVersion" ("tariffId","currency","versionNo","effectiveFrom","authorUserId","status") VALUES ($1::uuid,'USD',1,now() + interval '1 day',$2::uuid,'PUBLISHED')`, t, author),
      ).toBe("TR001");

      const v1 = await draftVersion(tx, t, author);
      const pub = `UPDATE "TariffVersion" SET "status" = 'PUBLISHED', "approverUserId" = $2::uuid WHERE "id" = $1::uuid`;
      expect(await attempt(tx, pub, v1, approver)).toBe("23514"); // no rating policy
      await tx.tariffVersion.update({ where: { id: v1 }, data: { ratingPolicyId: draftPol } });
      expect(await attempt(tx, pub, v1, approver)).toBe("TR005"); // policy not PUBLISHED
      await tx.tariffVersion.update({ where: { id: v1 }, data: { ratingPolicyId: pol, effectiveFrom: new Date(Date.now() - DAY) } });
      expect(await attempt(tx, pub, v1, approver)).toBe("TR006"); // effectiveFrom in the past
      const from = future(2);
      await tx.tariffVersion.update({ where: { id: v1 }, data: { effectiveFrom: from } });
      expect(await attempt(tx, pub, v1, author)).toBe("23514"); // approver = author
      expect(await attempt(tx, pub, v1, approver)).toBe("OK");

      // Immutable once PUBLISHED.
      expect(await attempt(tx, `UPDATE "TariffVersion" SET "effectiveFrom" = "effectiveFrom" + interval '1 hour' WHERE "id" = $1::uuid`, v1)).toBe("TR003");
      expect(await attempt(tx, `UPDATE "TariffVersion" SET "deletedAt" = now() WHERE "id" = $1::uuid`, v1)).toBe("TR003");
      expect(await attempt(tx, `UPDATE "TariffVersion" SET "versionNo" = 99 WHERE "id" = $1::uuid`, v1)).toBe("TR002");
      expect(await attempt(tx, `DELETE FROM "TariffVersion" WHERE "id" = $1::uuid`, v1)).toBe("TR008");

      // No two published versions of a tariff share an effectiveFrom; drafts may.
      const v2 = await draftVersion(tx, t, author, from, pol);
      expect(await attempt(tx, pub, v2, approver)).toBe("23505");
      // A DRAFT can be soft-deleted, and is frozen afterwards.
      await tx.tariffVersion.update({ where: { id: v2 }, data: { deletedAt: new Date() } });
      expect(await attempt(tx, pub, v2, approver)).toBe("TR003");

      // Retire; the tariff with published history can neither be deleted nor change currency.
      expect(await attempt(tx, `UPDATE "TariffVersion" SET "status" = 'RETIRED' WHERE "id" = $1::uuid`, v1)).toBe("OK");
      expect(await attempt(tx, `UPDATE "Tariff" SET "deletedAt" = now() WHERE "id" = $1::uuid`, t)).toBe("TR012");
      expect(await attempt(tx, `UPDATE "Tariff" SET "currency" = 'EUR' WHERE "id" = $1::uuid`, t)).toBe("TR002");
      expect(await attempt(tx, `DELETE FROM "Tariff" WHERE "id" = $1::uuid`, t)).toBe("TR008");
      // A RETIRED tariff accepts no new version and cannot be re-activated.
      await tx.tariff.update({ where: { id: t }, data: { status: "RETIRED" } });
      expect(
        await attempt(tx, `INSERT INTO "TariffVersion" ("tariffId","currency","versionNo","effectiveFrom","authorUserId") VALUES ($1::uuid,'USD',77,now() + interval '1 day',$2::uuid)`, t, author),
      ).toBe("TR011");
      expect(await attempt(tx, `UPDATE "Tariff" SET "status" = 'ACTIVE', "retiredAt" = NULL WHERE "id" = $1::uuid`, t)).toBe("TR004");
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
      const ins = `INSERT INTO "TariffRate" ("versionId","currency","direction","matchPrefix","ratePerMinuteMicros","connectFeeMicros")
                   VALUES ($1::uuid,$2::"Currency",$3::"TariffDirection",$4,$5::bigint,$6::bigint)`;

      const rate = await tx.tariffRate.create({
        data: { versionId: v, currency: "USD", direction: "OUTBOUND", matchPrefix: "44", ratePerMinuteMicros: 1n },
      });
      expect(rate.ratePerMinuteMicros).toBe(1n);
      expect(rate.connectFeeMicros).toBeNull();
      // The amount is tagged with the version currency (composite FK), integer-only, never negative.
      expect(await attempt(tx, ins, v, "EUR", "OUTBOUND", "45", "1", null)).toBe("23503");
      expect(await attempt(tx, ins, v, "USD", "OUTBOUND", "46", "1.5", null)).toBe("22P02");
      expect(await attempt(tx, ins, v, "USD", "OUTBOUND", "47", "-1", null)).toBe("23514");
      expect(await attempt(tx, ins, v, "USD", "OUTBOUND", "48", "1", "-1")).toBe("23514");
      // E.164 digits only, at most 15.
      expect(await attempt(tx, ins, v, "USD", "OUTBOUND", "+44", "1", null)).toBe("23514");
      expect(await attempt(tx, ins, v, "USD", "OUTBOUND", "1234567890123456", "1", null)).toBe("23514");
      expect(await attempt(tx, ins, v, "USD", "OUTBOUND", "", "1", null)).toBe("23514");
      // One live rate per (version, direction, prefix); the other direction is independent.
      expect(await attempt(tx, ins, v, "USD", "OUTBOUND", "44", "2", null)).toBe("23505");
      expect(await attempt(tx, ins, v, "USD", "INBOUND", "44", "2", null)).toBe("OK");
      await tx.tariffRate.update({ where: { id: rate.id }, data: { deletedAt: new Date() } });
      expect(await attempt(tx, ins, v, "USD", "OUTBOUND", "44", "2", null)).toBe("OK");
      expect(await attempt(tx, `UPDATE "TariffRate" SET "ratePerMinuteMicros" = 3 WHERE "id" = $1::uuid`, rate.id)).toBe("TR003");
      expect(await attempt(tx, `DELETE FROM "TariffRate" WHERE "versionId" = $1::uuid`, v)).toBe("TR008");

      // Published: rates are frozen.
      expect(await attempt(tx, `UPDATE "TariffVersion" SET "status" = 'PUBLISHED', "approverUserId" = $2::uuid WHERE "id" = $1::uuid`, v, approver)).toBe("OK");
      expect(await attempt(tx, ins, v, "USD", "OUTBOUND", "49", "1", null)).toBe("TR007");
      expect(await attempt(tx, `UPDATE "TariffRate" SET "connectFeeMicros" = 1 WHERE "versionId" = $1::uuid AND "deletedAt" IS NULL`, v)).toBe("TR007");
    });
  });
});

describe("TariffAssignment: tenant-owned, effective-dated, non-overlapping per billing account", () => {
  it("enforces tenant consistency, ranges and non-overlap", async () => {
    await rolledBack(async (tx) => {
      const actor = await user(tx);
      const tenant = await customer(tx);
      const other = await customer(tx);
      const ba = await billingAccount(tx, tenant);
      const t = await tariff(tx, actor);
      const t0 = future(1);
      const t1 = future(10);
      const ins = `INSERT INTO "TariffAssignment" ("tenantId","billingAccountId","tariffId","effectiveFrom","effectiveTo","createdByUserId")
                   VALUES ($1::uuid,$2::uuid,$3::uuid,$4::timestamptz,$5::timestamptz,$6::uuid)`;

      const a1 = await tx.tariffAssignment.create({
        data: { tenantId: tenant, billingAccountId: ba, tariffId: t, effectiveFrom: t0, effectiveTo: t1, createdByUserId: actor },
      });
      // The billing account must belong to the row's tenant (composite FK).
      expect(await attempt(tx, ins, other, ba, t, future(20), null, actor)).toBe("23503");
      // [from, to) with to > from.
      expect(await attempt(tx, ins, tenant, ba, t, t1, t1, actor)).toBe("23514");
      // Overlap refused; the half-open boundary is not an overlap.
      expect(await attempt(tx, ins, tenant, ba, t, future(5), null, actor)).toBe("TR009");
      expect(await attempt(tx, ins, tenant, ba, t, new Date(t0.getTime() - DAY), future(2), actor)).toBe("TR009");
      expect(await attempt(tx, ins, tenant, ba, t, t1, null, actor)).toBe("OK");
      // Extending the first range into the second is refused; the start and owner are immutable.
      expect(await attempt(tx, `UPDATE "TariffAssignment" SET "effectiveTo" = $2::timestamptz WHERE "id" = $1::uuid`, a1.id, future(11))).toBe("TR009");
      expect(await attempt(tx, `UPDATE "TariffAssignment" SET "effectiveTo" = NULL WHERE "id" = $1::uuid`, a1.id)).toBe("TR009");
      expect(await attempt(tx, `UPDATE "TariffAssignment" SET "effectiveFrom" = "effectiveFrom" + interval '1 hour' WHERE "id" = $1::uuid`, a1.id)).toBe("TR002");
      expect(await attempt(tx, `UPDATE "TariffAssignment" SET "tenantId" = $2::uuid WHERE "id" = $1::uuid`, a1.id, other)).toBe("TR002");
      expect(await attempt(tx, `DELETE FROM "TariffAssignment" WHERE "id" = $1::uuid`, a1.id)).toBe("TR008");
      // A soft-deleted assignment no longer blocks its period, and is frozen.
      await tx.tariffAssignment.update({ where: { id: a1.id }, data: { deletedAt: new Date() } });
      expect(await attempt(tx, ins, tenant, ba, t, t0, t1, actor)).toBe("OK");
      expect(await attempt(tx, `UPDATE "TariffAssignment" SET "deletedAt" = NULL WHERE "id" = $1::uuid`, a1.id)).toBe("TR003");
      // A tariff with a live assignment cannot be deleted; a retired tariff cannot be assigned.
      expect(await attempt(tx, `UPDATE "Tariff" SET "deletedAt" = now() WHERE "id" = $1::uuid`, t)).toBe("TR012");
      const ba2 = await billingAccount(tx, tenant);
      await tx.tariff.update({ where: { id: t }, data: { status: "RETIRED" } });
      expect(await attempt(tx, ins, tenant, ba2, t, t0, null, actor)).toBe("TR011");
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
        fix.$transaction(async (t2) => {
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

  it("leaves every tariff table empty afterwards", async () => {
    for (const t of TABLES) {
      const r = await fix.$queryRawUnsafe<Array<{ n: bigint }>>(`SELECT count(*) AS n FROM "${t}"`);
      expect(Number(r[0].n), t).toBe(0);
    }
  });
});
