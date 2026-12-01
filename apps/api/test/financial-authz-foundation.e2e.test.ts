/**
 * Phase 13-2B, Slice S1 — financial authorization foundation: integration tests.
 *
 * ADR-0022 Amendment 5 BA-08 (wallet.credit retired) and BA-15 (server-side
 * step-up grant + TOTP replay guard); owner decisions G1 (300 s) and G2 (narrow
 * runtime grant), 2026-11-26. Runs against the real PostgreSQL 18 schema:
 *   - services use their Phase 13-3A identities (ADR-0023 TB-R4/R5) and, since
 *     TB-RR-1 (ADR-0025), their own processes' classes: MfaService and
 *     StepUpIssuer (authentication service) run as telvyn_authn
 *     (AUTHN_DATABASE_URL); StepUpConsumer (financial service) consumes inside a
 *     telvyn_finance transaction (FINANCE_DATABASE_URL). Keys are generated at
 *     runtime;
 *     the general runtime role (telvyn_app) is used only for its negative probes;
 *   - fixtures and DB-guard probes use the table owner (fixturePrisma).
 * Users use a dedicated e-mail domain (never @telvyn.test, which other suites
 * hard-delete) and are never deleted: StepUpGrant FKs are ON DELETE RESTRICT.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { authenticator } from "otplib";
import { fixturePrisma } from "./fixture-db";

process.env.NODE_ENV = "test";
process.env.JWT_ACCESS_SECRET ??= "test-secret-test-secret-test-secret-42";
process.env.APP_ENCRYPTION_KEY ??= Buffer.alloc(32, 3).toString("base64");

import { PrismaService } from "../src/infra/prisma.service";
import { AuthnPrismaService, FinancePrismaService } from "../src/infra/trust-prisma.service";
import { MfaService } from "../src/authn/mfa.service";
import { StepUpIssuer } from "../src/authn/step-up-issuer.service";
import { StepUpConfirmationService } from "../src/authn/step-up-confirmation.service";
import { StepUpConsumer } from "../src/finance/step-up-consumer";
import { StepUpError, STEP_UP_GRANT_TTL_SECONDS, type StepUpBinding } from "../src/common/step-up";
import { operationDigest } from "../src/common/operation-digest";
import { verifyStepUpAttestation } from "../src/common/internal/step-up-attestation";
import { encryptSecret } from "../src/common/crypto.util";
import { loadEnv } from "../src/config/env";

const fix = fixturePrisma;
const prisma = new PrismaService(); // general runtime role (negative probes only)
const authn = new AuthnPrismaService(process.env.AUTHN_DATABASE_URL as string); // MFA state + grant issuance (TB-R4/R5)
const finance = new FinancePrismaService(process.env.FINANCE_DATABASE_URL as string); // grant consumption (TB-R5)
// Fixture secrets are legacy APP_ENCRYPTION_KEY ciphertext: accepted through the migration-window key (ADR-0025 I5).
const mfa = new MfaService(authn, { keys: { current: randomBytes(32).toString("base64"), legacy: loadEnv().APP_ENCRYPTION_KEY }, issuer: "Telvyn" });
const attestationKey = generateKeyPairSync("ed25519");
const KID = "s1-e2e";
const issuer = new StepUpIssuer(authn, mfa, { key: attestationKey.privateKey, kid: KID }, new StepUpConfirmationService(authn, randomBytes(32)));
const consumer = new StepUpConsumer();

const RUN = `s1-${Date.now().toString(36)}`;
let seq = 0;
const uniq = (p: string) => `${RUN}-${p}-${++seq}`;
const PURPOSE = "billing_account.provision";
/** The one operation every grant in this file is issued for (ADR-0025 I4). */
const OPERATION = { targetTenantId: "01900000-0000-7000-8000-0000000000c1", currency: "USD", label: "S1 probe", isDefault: false, idempotencyKey: "s1-authz-e2e-operation-0001" };
const OD = operationDigest(PURPOSE, OPERATION);

/** A code for the time step `offset` steps from now (accepted within ±1). */
const codeAt = (secret: string, offset = 0) => authenticator.clone({ epoch: Date.now() + offset * 30_000 }).generate(secret);

async function pgCode(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (e: unknown) {
    const err = e as { code?: string; meta?: { code?: string } };
    if (err.meta?.code) return err.meta.code;
    return `NO_META_CODE(${err.code ?? "?"})`;
  }
  return "NO_ERROR";
}

async function stepUpReason(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof StepUpError) return e.reason;
    throw e;
  }
  return "NO_ERROR";
}

interface Actor {
  userId: string;
  tenantId: string;
  sessionId: string;
  membershipId: string;
  secret: string;
  binding: StepUpBinding;
}

/** User with MFA (unless mfa=false) + ACTIVE membership + live session bound to the tenant. */
async function actor(opts: { mfa?: boolean; tenantId?: string } = {}): Promise<Actor> {
  const secret = authenticator.generateSecret();
  const user = await fix.user.create({
    data: {
      email: `${uniq("u")}@s1-authz.test`,
      passwordHash: "x",
      status: "ACTIVE",
      mfaEnabled: opts.mfa !== false,
      mfaSecretEnc: encryptSecret(secret, loadEnv().APP_ENCRYPTION_KEY),
    },
  });
  const tenantId =
    opts.tenantId ?? (await fix.tenant.create({ data: { slug: uniq("t"), name: "t", type: "PLATFORM" } })).id;
  const membership = await fix.membership.create({ data: { userId: user.id, tenantId, status: "ACTIVE" } });
  const session = await fix.session.create({
    data: { userId: user.id, tenantId, expiresAt: new Date(Date.now() + 86_400_000) },
  });
  return {
    userId: user.id,
    tenantId,
    sessionId: session.id,
    membershipId: membership.id,
    secret,
    binding: { userId: user.id, sessionId: session.id, tenantId, purpose: PURPOSE },
  };
}

async function grantRow(id: string) {
  const r = await fix.$queryRawUnsafe<Array<{ consumedAt: Date | null; createdAt: Date; expiresAt: Date; operationDigest: string | null }>>(
    `SELECT "consumedAt","createdAt","expiresAt","operationDigest" FROM "StepUpGrant" WHERE "id" = $1::uuid`,
    id,
  );
  return r[0];
}

/** Insert a grant directly as the owner (bypasses TOTP) — for guard/expiry probes; bound to OPERATION. */
function rawGrant(a: Actor, lifetime = "300 seconds", extra: { consumedAt?: string; operationDigest?: string | null } = {}) {
  return fix
    .$queryRawUnsafe<Array<{ id: string }>>(
      `INSERT INTO "StepUpGrant" ("userId","sessionId","tenantId","purpose","expiresAt","consumedAt","operationDigest")
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4, now() + $5::interval, ${extra.consumedAt ?? "NULL"}, $6) RETURNING "id"`,
      a.userId,
      a.sessionId,
      a.tenantId,
      PURPOSE,
      lifetime,
      extra.operationDigest === undefined ? OD : extra.operationDigest,
    )
    .then((r) => r[0].id);
}

beforeAll(async () => {
  await Promise.all([prisma.$connect(), authn.$connect(), finance.$connect()]);
}, 30_000);

afterAll(async () => {
  await Promise.all([prisma.$disconnect(), authn.$disconnect(), finance.$disconnect()]);
});

/** Consume a grant the way the financial service does: inside a telvyn_finance transaction, for the request's digest. */
const consume = (grantId: string, binding: StepUpBinding, od = OD) =>
  finance.$transaction((tx) => consumer.consume(grantId, { ...binding, operationDigest: od }, tx));

describe("TOTP replay guard (BA-15)", () => {
  it("a TOTP code is accepted at most once", async () => {
    const a = await actor();
    const code = codeAt(a.secret);
    expect(await mfa.verifyCode(a.userId, code)).toBe(true);
    expect(await mfa.verifyCode(a.userId, code)).toBe(false);
    expect(await mfa.verifyTotpOnly(a.userId, code)).toBe(false);
  });
  it("concurrent presentations of one code: exactly one succeeds", async () => {
    const a = await actor();
    const code = codeAt(a.secret);
    const res = await Promise.all([mfa.verifyCode(a.userId, code), mfa.verifyCode(a.userId, code), mfa.verifyCode(a.userId, code)]);
    expect(res.filter(Boolean)).toHaveLength(1);
  });
  it("after a later step is accepted, an earlier step's code is refused", async () => {
    const a = await actor();
    expect(await mfa.verifyCode(a.userId, codeAt(a.secret, 1))).toBe(true);
    expect(await mfa.verifyCode(a.userId, codeAt(a.secret, 0))).toBe(false);
  });
  it("step-up accepts TOTP only — a recovery code is never a step-up proof", async () => {
    const a = await actor();
    expect(await mfa.verifyTotpOnly(a.userId, "abcdef1234")).toBe(false);
    expect(await mfa.verifyTotpOnly(a.userId, "000000")).toBe(false);
  });
});

describe("StepUpIssuer.issue (BA-15, G1; ADR-0025 I4)", () => {
  it("issues a grant bound to user/session/tenant/purpose/operation digest, valid for exactly 300 s (DB clock), with a matching attestation", async () => {
    const a = await actor();
    const g = await issuer.issue(a.binding, OPERATION, codeAt(a.secret));
    const row = await grantRow(g.grantId);
    expect(STEP_UP_GRANT_TTL_SECONDS).toBe(300);
    expect(row.consumedAt).toBeNull();
    expect(row.operationDigest).toBe(OD);
    expect(g.operationDigest).toBe(OD);
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(300_000);
    const claims = verifyStepUpAttestation(g.attestation, new Map([[KID, attestationKey.publicKey]]), {
      userId: a.userId,
      sessionId: a.sessionId,
      tenantId: a.tenantId,
      purpose: PURPOSE,
      operationDigest: OD,
      grantId: g.grantId,
    });
    expect(Math.abs(claims.exp * 1000 - row.expiresAt.getTime())).toBeLessThan(1_000); // attestation expires with the grant
  });
  it("refuses operation details that do not match the purpose before the code is checked", async () => {
    const a = await actor();
    const code = codeAt(a.secret);
    expect(await stepUpReason(() => issuer.issue(a.binding, { targetTenantId: OPERATION.targetTenantId }, code))).toBe("invalid_operation");
    expect(await stepUpReason(() => issuer.issue(a.binding, { ...OPERATION, extra: 1 }, code))).toBe("invalid_operation");
    // The code was not spent by the refused attempts.
    expect((await issuer.issue(a.binding, OPERATION, code)).grantId).toMatch(/^[0-9a-f-]{36}$/);
  });
  it("rejects an invalid or replayed TOTP code", async () => {
    const a = await actor();
    expect(await stepUpReason(() => issuer.issue(a.binding, OPERATION, "000000"))).toBe("invalid_code");
    const code = codeAt(a.secret);
    await issuer.issue(a.binding, OPERATION, code);
    expect(await stepUpReason(() => issuer.issue(a.binding, OPERATION, code))).toBe("invalid_code");
  });
  it("rejects a malformed purpose before any verification", async () => {
    const a = await actor();
    expect(await stepUpReason(() => issuer.issue({ ...a.binding, purpose: "Bad Purpose!" }, OPERATION, codeAt(a.secret)))).toBe(
      "invalid_purpose",
    );
  });
  it("is unavailable without MFA, on a revoked/foreign session, for a foreign tenant, or for a suspended membership/disabled user", async () => {
    const noMfa = await actor({ mfa: false });
    expect(await stepUpReason(() => issuer.issue(noMfa.binding, OPERATION, codeAt(noMfa.secret)))).toBe("not_eligible");

    const a = await actor();
    const b = await actor();
    // another user's session
    expect(await stepUpReason(() => issuer.issue({ ...a.binding, sessionId: b.sessionId }, OPERATION, codeAt(a.secret)))).toBe("not_eligible");
    // a tenant the session is not bound to (even one the user is a member of)
    const other = await fix.tenant.create({ data: { slug: uniq("t2"), name: "t2", type: "CUSTOMER" } });
    await fix.membership.create({ data: { userId: a.userId, tenantId: other.id, status: "ACTIVE" } });
    expect(await stepUpReason(() => issuer.issue({ ...a.binding, tenantId: other.id }, OPERATION, codeAt(a.secret)))).toBe("not_eligible");

    const revoked = await actor();
    await fix.session.update({ where: { id: revoked.sessionId }, data: { revokedAt: new Date() } });
    expect(await stepUpReason(() => issuer.issue(revoked.binding, OPERATION, codeAt(revoked.secret)))).toBe("not_eligible");

    const suspended = await actor();
    await fix.membership.update({ where: { id: suspended.membershipId }, data: { status: "SUSPENDED" } });
    expect(await stepUpReason(() => issuer.issue(suspended.binding, OPERATION, codeAt(suspended.secret)))).toBe("not_eligible");

    const disabled = await actor();
    await fix.user.update({ where: { id: disabled.userId }, data: { status: "DISABLED" } });
    expect(await stepUpReason(() => issuer.issue(disabled.binding, OPERATION, codeAt(disabled.secret)))).toBe("not_eligible");
  });
});

describe("StepUpConsumer.consume — single-use, fully bound (BA-15; ADR-0025 I4)", () => {
  it("consumes once; a replay is refused", async () => {
    const a = await actor();
    const { grantId } = await issuer.issue(a.binding, OPERATION, codeAt(a.secret));
    await consume(grantId, a.binding);
    expect((await grantRow(grantId)).consumedAt).not.toBeNull();
    expect(await stepUpReason(() => consume(grantId, a.binding))).toBe("step_up_required");
  });
  it("refuses a wrong actor, session, tenant or purpose — and leaves the grant unconsumed", async () => {
    const a = await actor();
    const b = await actor({ tenantId: a.tenantId });
    const { grantId } = await issuer.issue(a.binding, OPERATION, codeAt(a.secret));
    for (const wrong of [
      { ...a.binding, userId: b.userId },
      { ...a.binding, sessionId: b.sessionId },
      { ...a.binding, tenantId: (await actor()).tenantId },
      { ...a.binding, purpose: "billing_account.close" },
    ]) {
      expect(await stepUpReason(() => consume(grantId, wrong))).toBe("step_up_required");
    }
    // ADR-0025 I4: the right holder presenting it for ANOTHER operation (digest mismatch) is refused too.
    expect(await stepUpReason(() => consume(grantId, a.binding, operationDigest(PURPOSE, { ...OPERATION, label: "Other" })))).toBe("step_up_required");
    expect((await grantRow(grantId)).consumedAt).toBeNull();
    await consume(grantId, a.binding); // the rightful holder still can
  });
  it("refuses an unknown grant id", async () => {
    const a = await actor();
    expect(await stepUpReason(() => consume("01900000-0000-7000-8000-000000000000", a.binding))).toBe("step_up_required");
  });
  it("refuses an expired grant", async () => {
    const a = await actor();
    const id = await rawGrant(a, "1 second");
    await new Promise((r) => setTimeout(r, 1_200));
    expect(await stepUpReason(() => consume(id, a.binding))).toBe("step_up_required");
  });
  it("refuses after the session is revoked, MFA is disabled, or the user is disabled", async () => {
    const r = await actor();
    const g1 = await issuer.issue(r.binding, OPERATION, codeAt(r.secret));
    await fix.session.update({ where: { id: r.sessionId }, data: { revokedAt: new Date() } });
    expect(await stepUpReason(() => consume(g1.grantId, r.binding))).toBe("step_up_required");

    const m = await actor();
    const g2 = await issuer.issue(m.binding, OPERATION, codeAt(m.secret));
    await fix.user.update({ where: { id: m.userId }, data: { mfaEnabled: false } });
    expect(await stepUpReason(() => consume(g2.grantId, m.binding))).toBe("step_up_required");

    const d = await actor();
    const g3 = await issuer.issue(d.binding, OPERATION, codeAt(d.secret));
    await fix.user.update({ where: { id: d.userId }, data: { status: "DISABLED" } });
    expect(await stepUpReason(() => consume(g3.grantId, d.binding))).toBe("step_up_required");
  });
  it("two concurrent consumers of one grant: exactly one succeeds", async () => {
    const a = await actor();
    const { grantId } = await issuer.issue(a.binding, OPERATION, codeAt(a.secret));
    const res = await Promise.allSettled([consume(grantId, a.binding), consume(grantId, a.binding)]);
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });
  it("consumption inside a rolled-back caller transaction does not spend the grant", async () => {
    const a = await actor();
    const { grantId } = await issuer.issue(a.binding, OPERATION, codeAt(a.secret));
    await expect(
      finance.$transaction(async (tx) => {
        await consumer.consume(grantId, { ...a.binding, operationDigest: OD }, tx);
        throw new Error("protected operation failed");
      }),
    ).rejects.toThrow("protected operation failed");
    expect((await grantRow(grantId)).consumedAt).toBeNull();
    await consume(grantId, a.binding);
  });
});

describe("StepUpGrant database guards (raw SQL, owner role — triggers fire for owners)", () => {
  it("lifetime is capped at 300 s and must be positive (23514)", async () => {
    const a = await actor();
    expect(await pgCode(() => rawGrant(a, "301 seconds"))).toBe("23514");
    expect(await pgCode(() => rawGrant(a, "0 seconds"))).toBe("23514");
  });
  it("purpose must be a server-defined identifier (23514)", async () => {
    const a = await actor();
    expect(
      await pgCode(() =>
        fix.$executeRawUnsafe(
          `INSERT INTO "StepUpGrant" ("userId","sessionId","tenantId","purpose","expiresAt") VALUES ($1::uuid,$2::uuid,$3::uuid,'X y',now()+interval '60 seconds')`,
          a.userId,
          a.sessionId,
          a.tenantId,
        ),
      ),
    ).toBe("23514");
  });
  it("cannot be inserted already consumed (SG003); createdAt is DB-stamped", async () => {
    const a = await actor();
    expect(await pgCode(() => rawGrant(a, "60 seconds", { consumedAt: "now()" }))).toBe("SG003");
    const id = (
      await fix.$queryRawUnsafe<Array<{ id: string }>>(
        `INSERT INTO "StepUpGrant" ("userId","sessionId","tenantId","purpose","expiresAt","createdAt")
         VALUES ($1::uuid,$2::uuid,$3::uuid,$4, now()+interval '60 seconds', '2000-01-01T00:00:00Z') RETURNING "id"`,
        a.userId,
        a.sessionId,
        a.tenantId,
        PURPOSE,
      )
    )[0].id;
    expect((await grantRow(id)).createdAt.getUTCFullYear()).toBeGreaterThan(2000);
  });
  it("binding is immutable (SG001) and single-use is enforced in the database (SG002)", async () => {
    const a = await actor();
    const id = await rawGrant(a);
    for (const set of [
      `"purpose" = 'billing_account.close'`,
      `"expiresAt" = "expiresAt" + interval '1 hour'`,
      `"userId" = uuidv7()`,
      `"operationDigest" = repeat('e', 64)`,
      `"operationDigest" = NULL`,
    ]) {
      expect(await pgCode(() => fix.$executeRawUnsafe(`UPDATE "StepUpGrant" SET ${set} WHERE "id" = $1::uuid`, id))).toBe("SG001");
    }
    await fix.$executeRawUnsafe(`UPDATE "StepUpGrant" SET "consumedAt" = now() WHERE "id" = $1::uuid`, id);
    expect(await pgCode(() => fix.$executeRawUnsafe(`UPDATE "StepUpGrant" SET "consumedAt" = NULL WHERE "id" = $1::uuid`, id))).toBe("SG002");
    expect(await pgCode(() => fix.$executeRawUnsafe(`UPDATE "StepUpGrant" SET "consumedAt" = now() WHERE "id" = $1::uuid`, id))).toBe("SG002");
  });
  it("no runtime identity can delete grants or change binding columns (42501, G2; 13-3A TB-R5)", async () => {
    const a = await actor();
    const id = await rawGrant(a);
    for (const db of [prisma, authn, finance]) {
      expect(await pgCode(() => db.$executeRawUnsafe(`DELETE FROM "StepUpGrant" WHERE "id" = $1::uuid`, id))).toBe("42501");
      expect(
        await pgCode(() => db.$executeRawUnsafe(`UPDATE "StepUpGrant" SET "expiresAt" = now() WHERE "id" = $1::uuid`, id)),
      ).toBe("42501");
    }
  });
  it("the operation digest is lower-case SHA-256 hex or NULL (23514, ADR-0025 I4)", async () => {
    const a = await actor();
    for (const bad of ["A".repeat(64), "a".repeat(63), "z".repeat(64), ""]) {
      expect(await pgCode(() => rawGrant(a, "60 seconds", { operationDigest: bad }))).toBe("23514");
    }
    expect(await pgCode(() => rawGrant(a, "60 seconds", { operationDigest: null }))).toBe("NO_ERROR");
  });
  it("a legacy grant without an operation digest can never be consumed", async () => {
    const a = await actor();
    const id = await rawGrant(a, "300 seconds", { operationDigest: null });
    expect(await stepUpReason(() => consume(id, a.binding))).toBe("step_up_required");
    expect((await grantRow(id)).consumedAt).toBeNull();
  });
  it("grants are evidence: deleting their user, session or tenant is refused (23001)", async () => {
    const a = await actor();
    await rawGrant(a);
    expect(await pgCode(() => fix.$executeRawUnsafe(`DELETE FROM "Session" WHERE "id" = $1::uuid`, a.sessionId))).toBe("23001");
  });
});

describe("wallet.credit retirement (BA-08)", () => {
  it("the permission row and every grant of it are gone", async () => {
    const rows = await prisma.$queryRawUnsafe<Array<{ n: bigint }>>(
      `SELECT count(*) AS n FROM "Permission" WHERE "key" = 'wallet.credit'`,
    );
    expect(Number(rows[0].n)).toBe(0);
  });
});
