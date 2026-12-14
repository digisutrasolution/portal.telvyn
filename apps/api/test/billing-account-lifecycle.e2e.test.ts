import "./e2e-guard"; // INC-DB-001B: two-stage target guard — must stay the FIRST import
import { fixturePrisma } from "./fixture-db";
/**
 * Phase 13-2B, Slice S6 — BillingAccount lifecycle transitions: integration tests.
 *
 * ADR-0022 Amendment 5 BA-06/BA-07 + Amendment 6; owner decisions S6-D1..D4
 * (2026-11-28). Real PostgreSQL 18 + Redis through the HTTP API, plus direct
 * probes with the RESTRICTED runtime role (telvyn_app), the financial identity
 * (telvyn_finance — since Phase 13-3A the only runtime identity that may EXECUTE
 * billing_account_transition, ADR-0023 TB-R2) and the table owner:
 *   - matrix: ACTIVE<->SUSPENDED, ACTIVE/SUSPENDED->CLOSING, CLOSING->ACTIVE,
 *     CLOSING->CLOSED; CLOSED terminal; everything else refused (BL007);
 *   - authorization: platform + the edge's wildcard-excluded, MFA-effective
 *     permission + a fresh single-use step-up grant + reason code, every time —
 *     re-checked in the database;
 *   - closure: CLOSING->CLOSED refused on a non-zero ledger balance (BL008);
 *   - atomicity: status + history row + ALLOWED audit in one transaction (BL010),
 *     append-only history (BL011), DENIED attempts recorded;
 *   - idempotency, concurrency, lock timeout (2 s, 3 retries -> 503) and ordered
 *     locking.
 * Fixture accounts are inserted by the table owner (provisionedByUserId NULL).
 * Nothing is deleted: audit, ledger and billing FKs are ON DELETE RESTRICT.
 */
import { afterAll, beforeAll, afterEach, describe, expect, it, vi } from "vitest";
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
import { FinancialAuditWriter } from "../src/billing/financial-audit.writer";
import { StepUpConsumer } from "../src/finance/step-up-consumer";
import { transitionFingerprint } from "../src/billing/billing-account-lifecycle.contract";
import { testAccountNumber, testFingerprint, testProvisioningKey } from "./billing-fixtures";
import { auditAsOwner, authorizeAsOwner, ensureFixtureOperation, type FixtureAuthorization } from "./ledger-authorization-fixture";
import { grantFixtureAssignments, grantRoleOnly } from "./financial-permission-fixture";
import { bindStepUp } from "./step-up-attestation-fixture";

const fix = fixturePrisma;
const runtime = new PrismaClient(); // DATABASE_URL → telvyn_app (restricted runtime role)
// FINANCE_DATABASE_URL → telvyn_finance: direct calls of the lifecycle function (13-3A).
const finance = new PrismaClient({ datasources: { db: { url: process.env.FINANCE_DATABASE_URL as string } } });
const FIXTURE_OP = "e2e_fixture.lifecycle_balance";
let app: NestExpressApplication;
let http: ReturnType<NestExpressApplication["getHttpServer"]>;
let tokens: TokenService;

const RUN = `s6-${Date.now().toString(36)}`;
let seq = 0;
const uniq = (p: string) => `${RUN}-${p}-${++seq}`;
const key = () => `${RUN}-idem-${++seq}-${Math.random().toString(36).slice(2, 10)}`;
const PURPOSE = "billing_account.transition";
const SUSPEND = "billing.account.suspend";
const CLOSE = "billing.account.close";
const TX = { timeout: 20_000, maxWait: 10_000 };
const url = (id: string) => `/v1/platform/billing-accounts/${id}/transitions`;

type TType = "PLATFORM" | "CUSTOMER" | "RESELLER";
type Status = "ACTIVE" | "SUSPENDED" | "CLOSING" | "CLOSED";

async function pgCode(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (e: unknown) {
    const err = e as { code?: string; meta?: { code?: string }; message?: string };
    if (err.meta?.code) return err.meta.code;
    const m = /\b(BL0\d\d|BA0\d\d|42501|55P03|40P01|23\d{3})\b/.exec(err.message ?? "");
    return m ? m[1] : `NO_META_CODE(${err.code ?? "?"})`;
  }
  return "NO_ERROR";
}

class Rollback extends Error {}
/** Runs one statement as the table owner inside a transaction that is ALWAYS rolled back. */
async function ownerCodeRolledBack(sql: string, ...args: unknown[]): Promise<string> {
  let code = "NO_ERROR";
  await fix
    .$transaction(async (tx) => {
      code = await pgCode(() => tx.$executeRawUnsafe(sql, ...args));
      throw new Rollback();
    }, TX)
    .catch((e) => {
      if (!(e instanceof Rollback)) throw e;
    });
  return code;
}

async function tenant(type: TType = "CUSTOMER") {
  return fix.tenant.create({ data: { slug: uniq("t"), name: "s6", type, status: "ACTIVE" } });
}

interface Actor {
  userId: string;
  tenantId: string;
  sessionId: string;
  secret: string;
  token: string;
}

/**
 * A member with an ACTIVE membership + live session; `perms` become owner-inserted FIXTURE assignments
 * (Phase 13-3B, ADR-0024: the only source of a billing.* key); `rolePerms` become ONE custom role instead
 * (which confers nothing for billing.* keys).
 */
async function actor(o: { tenantId?: string; type?: TType; mfa?: boolean; perms?: string[]; rolePerms?: string[]; systemRoles?: string[] } = {}): Promise<Actor> {
  const secret = authenticator.generateSecret();
  const user = await fix.user.create({
    data: {
      email: `${uniq("u")}@s6-lifecycle.test`,
      passwordHash: "x",
      status: "ACTIVE",
      mfaEnabled: o.mfa !== false,
      mfaSecretEnc: encryptSecret(secret, loadEnv().APP_ENCRYPTION_KEY),
    },
  });
  const tenantId = o.tenantId ?? (await tenant(o.type ?? "PLATFORM")).id;
  const m = await fix.membership.create({ data: { userId: user.id, tenantId, status: "ACTIVE" } });
  const perms = o.perms ?? [SUSPEND, CLOSE];
  if (perms.length) await grantFixtureAssignments(fix, m.id, perms);
  if (o.rolePerms?.length) await grantRoleOnly(fix, m.id, tenantId, `s6_lc_${++seq}`, o.rolePerms);
  for (const k of o.systemRoles ?? []) {
    const r = await fix.role.findFirstOrThrow({ where: { tenantId: null, key: k } });
    await fix.membershipRole.create({ data: { membershipId: m.id, roleId: r.id } });
  }
  const session = await fix.session.create({ data: { userId: user.id, tenantId, expiresAt: new Date(Date.now() + 86_400_000) } });
  const token = tokens.signAccess(user.id, session.id, tenantId).accessToken;
  return { userId: user.id, tenantId, sessionId: session.id, secret, token };
}

/** A step-up grant inserted by the owner (bypasses TOTP) — the HTTP issuance path is tested separately. */
async function grant(a: Actor, o: { purpose?: string; sessionId?: string } = {}): Promise<string> {
  const r = await fix.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "StepUpGrant" ("userId","sessionId","tenantId","purpose","expiresAt")
     VALUES ($1::uuid,$2::uuid,$3::uuid,$4, now() + interval '300 seconds') RETURNING "id"`,
    a.userId,
    o.sessionId ?? a.sessionId,
    a.tenantId,
    o.purpose ?? PURPOSE,
  );
  return r[0].id;
}

const consumedAt = async (id: string) =>
  (await fix.$queryRawUnsafe<Array<{ c: Date | null }>>(`SELECT "consumedAt" AS c FROM "StepUpGrant" WHERE "id"=$1::uuid`, id))[0].c;

/** An ACTIVE fixture account (owner insert; provisionedByUserId NULL → no S5 completeness), optionally moved to `status` by the owner. */
async function account(o: { tenantId?: string; isDefault?: boolean; status?: Status } = {}) {
  const tenantId = o.tenantId ?? (await tenant()).id;
  const num = testAccountNumber();
  const r = await fix.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "BillingAccount"
       ("tenantId","accountNumber","label","currency","mode","isDefault","provisioningKey","provisioningFingerprint","updatedAt")
     VALUES ($1::uuid,$2,$3,'USD','PREPAID',$4,$5,$6,now()) RETURNING "id"`,
    tenantId,
    num,
    uniq("label"),
    o.isDefault ?? false,
    testProvisioningKey(uniq("pk")),
    testFingerprint(uniq("fp")),
  );
  const id = r[0].id;
  if (o.status && o.status !== "ACTIVE") {
    await fix.$executeRawUnsafe(`UPDATE "BillingAccount" SET "status" = $2::"BillingAccountStatus" WHERE "id" = $1::uuid`, id, o.status);
  }
  return { id, tenantId, num };
}

const statusOf = async (id: string) => (await fix.billingAccount.findUniqueOrThrow({ where: { id } })).status;
const history = (billingAccountId: string) =>
  fix.billingAccountTransition.findMany({ where: { billingAccountId }, orderBy: { createdAt: "asc" } });
const audits = (actorUserId: string, decision?: "ALLOWED" | "DENIED") =>
  fix.financialAuditEvent.findMany({ where: { actorUserId, operation: PURPOSE, ...(decision ? { decision } : {}) }, orderBy: { createdAt: "asc" } });

/**
 * POST a transition. ADR-0025 I4: unless the test supplies its own `stepUpAttestation`, the presented
 * grant is bound to this exact operation and the authn attestation is attached
 * (test/step-up-attestation-fixture.ts).
 */
async function transition(a: Actor, id: string, b: Record<string, unknown>, idem: string | null, headers: Record<string, string> = {}) {
  let sent = b;
  if (!("stepUpAttestation" in b)) {
    const attestation = await bindStepUp(fix, a, PURPOSE, b.stepUpGrantId, {
      billingAccountId: id,
      toStatus: b.toStatus,
      reasonCode: b.reasonCode,
      idempotencyKey: idem,
    });
    if (attestation) sent = { ...b, stepUpAttestation: attestation };
  }
  const r = request(http).post(url(id)).set("Authorization", `Bearer ${a.token}`);
  if (idem !== null) r.set("Idempotency-Key", idem);
  for (const [h, v] of Object.entries(headers)) r.set(h, v);
  return r.send(sent);
}
const body = (toStatus: Status, stepUpGrantId: string, reasonCode = "OPERATIONAL_HOLD") => ({ toStatus, reasonCode, stepUpGrantId });

/** Moves an account through the API (fresh grant each time); asserts success. */
async function move(a: Actor, id: string, to: Status, reason = "OPERATIONAL_HOLD") {
  const res = await transition(a, id, body(to, await grant(a), reason), key());
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res;
}

async function platformContext(db: Pick<PrismaClient, "$queryRawUnsafe">, userId: string) {
  await db.$queryRawUnsafe(`SELECT set_config('app.tenant_id','',true), set_config('app.is_platform','on',true), set_config('app.actor_id',$1,true)`, userId);
}

/** Direct call of the database function as a given client (restricted-role probes). */
function callTransition(db: Pick<PrismaClient, "$queryRawUnsafe">, a: { userId: string; tenantId: string }, grantId: string, accountId: string, to: Status, k = key()) {
  const fp = transitionFingerprint({ actorUserId: a.userId, actorTenantId: a.tenantId, billingAccountId: accountId, toStatus: to, reasonCode: "OPERATIONAL_HOLD" });
  return db.$queryRawUnsafe<Array<{ transition_id: string; replayed: boolean }>>(
    `SELECT * FROM billing.billing_account_transition($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::"BillingAccountStatus",'OPERATIONAL_HOLD',$6,$7)`,
    a.userId,
    a.tenantId,
    grantId,
    accountId,
    to,
    k,
    fp,
  );
}

beforeAll(async () => {
  app = await createApp();
  await app.init();
  // CI-FLAKE (S6-D1 ECONNRESET): listen ONCE on an ephemeral loopback port. The S6-D1
  // concurrency cases fire several requests at once; supertest against a non-listening
  // server opens and closes a listener per request, which can reset in-flight connections
  // (the same root cause fixed for S8 in billing-account-financial-read.e2e.test.ts).
  await app.listen(0, "127.0.0.1");
  http = app.getHttpServer();
  tokens = app.get(TokenService);
  await Promise.all([runtime.$connect(), finance.$connect()]);
  await ensureFixtureOperation(fix, FIXTURE_OP);
}, 60_000);

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await Promise.all([runtime.$disconnect(), finance.$disconnect()]);
  await app.close();
});

describe("happy path — status + history + ALLOWED audit in one transaction", () => {
  it("ACTIVE -> SUSPENDED records the history row, one ALLOWED audit event and consumes the grant", async () => {
    const a = await actor();
    const acc = await account();
    const g = await grant(a);
    const idem = key();
    const res = await transition(a, acc.id, body("SUSPENDED", g, "NON_PAYMENT"), idem, { "x-correlation-id": "corr-s6-1" });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      billingAccountId: acc.id,
      tenantId: acc.tenantId,
      accountNumber: acc.num,
      fromStatus: "ACTIVE",
      toStatus: "SUSPENDED",
      reasonCode: "NON_PAYMENT",
      replayed: false,
    });
    expect(await statusOf(acc.id)).toBe("SUSPENDED");

    const h = await history(acc.id);
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({
      id: res.body.transitionId,
      tenantId: acc.tenantId,
      fromStatus: "ACTIVE",
      toStatus: "SUSPENDED",
      reasonCode: "NON_PAYMENT",
      actorUserId: a.userId,
      actorTenantId: a.tenantId,
      idempotencyKey: idem,
    });
    expect(h[0].fingerprint).toMatch(/^v1:[0-9a-f]{64}$/);

    const allowed = await audits(a.userId, "ALLOWED");
    expect(allowed).toHaveLength(1);
    expect(allowed[0]).toMatchObject({
      actorTenantId: a.tenantId,
      tenantId: acc.tenantId,
      billingAccountId: acc.id,
      permission: SUSPEND,
      stepUpGrantId: g,
      reasonCode: "NON_PAYMENT",
      idempotencyKey: idem,
      correlationId: "corr-s6-1",
      ipAddress: null,
      userAgent: null,
      before: { status: "ACTIVE" },
      after: { status: "SUSPENDED", accountNumber: acc.num },
      details: { fingerprintVersion: "v1", transitionId: res.body.transitionId },
    });
    expect(await consumedAt(g)).not.toBeNull();
    expect(await fix.auditLog.count({ where: { actorId: a.userId, action: "billing_account.transitioned", resourceId: acc.id } })).toBe(1);
  });

  it("walks every approved edge with the edge's permission recorded in the audit", async () => {
    const a = await actor();
    const acc = await account();
    const path: Array<[Status, string]> = [
      ["SUSPENDED", SUSPEND],
      ["ACTIVE", SUSPEND],
      ["CLOSING", CLOSE],
      ["ACTIVE", CLOSE],
      ["SUSPENDED", SUSPEND],
      ["CLOSING", CLOSE],
      ["CLOSED", CLOSE],
    ];
    for (const [to] of path) await move(a, acc.id, to, "CUSTOMER_REQUEST");
    expect(await statusOf(acc.id)).toBe("CLOSED");
    const h = await history(acc.id);
    expect(h.map((t) => `${t.fromStatus}->${t.toStatus}`)).toEqual([
      "ACTIVE->SUSPENDED",
      "SUSPENDED->ACTIVE",
      "ACTIVE->CLOSING",
      "CLOSING->ACTIVE",
      "ACTIVE->SUSPENDED",
      "SUSPENDED->CLOSING",
      "CLOSING->CLOSED",
    ]);
    expect((await audits(a.userId, "ALLOWED")).map((e) => e.permission)).toEqual(path.map(([, p]) => p));
  });
});

describe("transition matrix (S6-D4)", () => {
  it("refuses edges outside the matrix (409) and leaves the account unchanged", async () => {
    const a = await actor();
    const active = await account();
    for (const to of ["ACTIVE", "CLOSED"] as const) {
      const g = await grant(a);
      const res = await transition(a, active.id, body(to, g), key());
      expect(res.status).toBe(409);
      expect(await consumedAt(g)).toBeNull(); // the whole transaction rolled back
    }
    const suspended = await account({ status: "SUSPENDED" });
    expect((await transition(a, suspended.id, body("CLOSED", await grant(a)), key())).status).toBe(409);
    expect((await transition(a, suspended.id, body("SUSPENDED", await grant(a)), key())).status).toBe(409);
    const closing = await account({ status: "CLOSING" });
    expect((await transition(a, closing.id, body("SUSPENDED", await grant(a)), key())).status).toBe(409);
    expect(await statusOf(active.id)).toBe("ACTIVE");
    expect(await statusOf(suspended.id)).toBe("SUSPENDED");
    expect(await statusOf(closing.id)).toBe("CLOSING");
    const denied = await audits(a.userId, "DENIED");
    expect(denied.map((d) => d.reasonCode)).toEqual(Array(5).fill("TRANSITION_NOT_ALLOWED"));
    expect(denied[0].details).toEqual({ billingAccountId: active.id, toStatus: "ACTIVE" });
  });

  it("CLOSED is terminal: every target is refused", async () => {
    const a = await actor();
    const acc = await account({ status: "CLOSING" });
    await move(a, acc.id, "CLOSED");
    for (const to of ["ACTIVE", "SUSPENDED", "CLOSING", "CLOSED"] as const) {
      expect((await transition(a, acc.id, body(to, await grant(a)), key())).status).toBe(409);
    }
    expect(await statusOf(acc.id)).toBe("CLOSED");
    expect(await history(acc.id)).toHaveLength(1);
  });
});

describe("authorization (S6-D3) — platform, explicit per-edge permission, MFA, step-up every time", () => {
  it("suspend-only actors cannot close; close-only actors cannot suspend (403, recorded)", async () => {
    const suspender = await actor({ perms: [SUSPEND] });
    const closer = await actor({ perms: [CLOSE] });
    const acc = await account();
    const g = await grant(suspender);
    expect((await transition(suspender, acc.id, body("CLOSING", g), key())).status).toBe(403);
    expect(await consumedAt(g)).toBeNull();
    expect((await transition(closer, acc.id, body("SUSPENDED", await grant(closer)), key())).status).toBe(403);
    expect(await statusOf(acc.id)).toBe("ACTIVE");
    expect((await audits(suspender.userId, "DENIED"))[0]).toMatchObject({ reasonCode: "PERMISSION_DENIED", permission: null });
    expect((await audits(closer.userId, "DENIED"))[0]).toMatchObject({ reasonCode: "PERMISSION_DENIED" });
    // Each holds its own edges.
    await move(suspender, acc.id, "SUSPENDED");
    await move(closer, acc.id, "CLOSING");
  });

  it("the platform owner role (`*`) does NOT confer the lifecycle keys; MFA-less holders and non-platform members are refused", async () => {
    const acc = await account();
    const owner = await actor({ perms: [], systemRoles: ["owner"] });
    const noMfa = await actor({ mfa: false });
    const cust = await tenant("CUSTOMER");
    const nonPlatform = await actor({ tenantId: cust.id });
    for (const x of [owner, noMfa, nonPlatform]) {
      expect((await transition(x, acc.id, body("SUSPENDED", await grant(x)), key())).status).toBe(403);
    }
    expect((await audits(owner.userId, "DENIED"))[0].reasonCode).toBe("PERMISSION_DENIED");
    expect((await audits(noMfa.userId, "DENIED"))[0].reasonCode).toBe("PERMISSION_DENIED");
    expect((await audits(nonPlatform.userId, "DENIED"))[0].reasonCode).toBe("PLATFORM_REQUIRED");
    expect(await statusOf(acc.id)).toBe("ACTIVE");
  });

  it("a custom role holding the lifecycle keys confers NOTHING (403 PERMISSION_DENIED; BL002 in the database) — ADR-0024 G1", async () => {
    const acc = await account();
    const roleOnly = await actor({ perms: [], rolePerms: [SUSPEND, CLOSE] });
    expect((await transition(roleOnly, acc.id, body("SUSPENDED", await grant(roleOnly)), key())).status).toBe(403);
    expect((await audits(roleOnly.userId, "DENIED"))[0].reasonCode).toBe("PERMISSION_DENIED");
    const g = await grant(roleOnly);
    const code = await pgCode(() =>
      finance.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`UPDATE "StepUpGrant" SET "consumedAt" = now() WHERE "id" = $1::uuid`, g);
        await platformContext(tx, roleOnly.userId);
        await callTransition(tx, roleOnly, g, acc.id, "SUSPENDED");
      }, TX),
    );
    expect(code).toBe("BL002");
    expect(await statusOf(acc.id)).toBe("ACTIVE");
  });

  it("requires a fresh grant for THIS purpose and session; a grant is single-use", async () => {
    const a = await actor();
    const acc = await account();
    const wrongPurpose = await grant(a, { purpose: "billing_account.provision" });
    expect((await transition(a, acc.id, body("SUSPENDED", wrongPurpose), key())).status).toBe(403);
    const other = await fix.session.create({ data: { userId: a.userId, tenantId: a.tenantId, expiresAt: new Date(Date.now() + 86_400_000) } });
    expect((await transition(a, acc.id, body("SUSPENDED", await grant(a, { sessionId: other.id })), key())).status).toBe(403);
    expect((await transition(a, acc.id, body("SUSPENDED", "0193b6a0-0000-7000-8000-00000000dead"), key())).status).toBe(403);
    const g = await grant(a);
    expect((await transition(a, acc.id, body("SUSPENDED", g), key())).status).toBe(201);
    expect((await transition(a, acc.id, body("ACTIVE", g), key())).status).toBe(403); // reuse
    expect(await statusOf(acc.id)).toBe("SUSPENDED");
    expect((await audits(a.userId, "DENIED")).map((d) => d.reasonCode)).toEqual(Array(4).fill("STEP_UP_REQUIRED"));
  });

  it("validates the request at the boundary (400) and refuses a missing/invalid Idempotency-Key (400, recorded)", async () => {
    const a = await actor();
    const acc = await account();
    expect((await transition(a, acc.id, { toStatus: "SUSPENDED", stepUpGrantId: await grant(a) }, key())).status).toBe(400);
    expect((await transition(a, acc.id, body("SUSPENDED", await grant(a), "BECAUSE"), key())).status).toBe(400);
    expect((await transition(a, acc.id, { ...body("SUSPENDED", await grant(a)), tenantId: acc.tenantId }, key())).status).toBe(400);
    expect((await transition(a, "not-a-uuid", body("SUSPENDED", await grant(a)), key())).status).toBe(400);
    expect((await transition(a, acc.id, body("SUSPENDED", await grant(a)), null)).status).toBe(400);
    expect((await transition(a, acc.id, body("SUSPENDED", await grant(a)), "short")).status).toBe(400);
    expect((await audits(a.userId, "DENIED")).map((d) => d.reasonCode)).toEqual(["INVALID_REQUEST", "INVALID_REQUEST"]);
    expect(await statusOf(acc.id)).toBe("ACTIVE");
  });

  it("an unknown account is 404 and the grant consumption rolls back", async () => {
    const a = await actor();
    const g = await grant(a);
    const res = await transition(a, "0193b6a0-0000-7000-8000-0000000000aa", body("SUSPENDED", g), key());
    expect(res.status).toBe(404);
    expect(await consumedAt(g)).toBeNull();
    expect((await audits(a.userId, "DENIED"))[0].reasonCode).toBe("ACCOUNT_NOT_FOUND");
  });

  it("issues a transition-purpose grant + attestation over HTTP for ONE operation and accepts it once", async () => {
    const a = await actor();
    const acc = await account();
    const idem = key();
    const operation = { billingAccountId: acc.id, toStatus: "SUSPENDED", reasonCode: "OPERATIONAL_HOLD", idempotencyKey: idem };
    const issued = await request(http)
      .post("/v1/auth/step-up")
      .set("Authorization", `Bearer ${a.token}`)
      .send({ purpose: PURPOSE, operation, code: authenticator.generate(a.secret) });
    expect(issued.status).toBe(201);
    expect(issued.body.purpose).toBe(PURPOSE);
    const evidence = { stepUpAttestation: issued.body.attestation };
    // The evidence does not authorize another transition of the same account (ADR-0025 I4).
    expect((await transition(a, acc.id, { ...body("CLOSING", issued.body.grantId), ...evidence }, idem)).status).toBe(403);
    expect(await consumedAt(issued.body.grantId)).toBeNull();
    expect((await transition(a, acc.id, { ...body("SUSPENDED", issued.body.grantId), ...evidence }, idem)).status).toBe(201);
  });
});

describe("idempotency", () => {
  it("same key + same request + a FRESH grant replays (200) without a second history row or audit event", async () => {
    const a = await actor();
    const acc = await account();
    const idem = key();
    const first = await transition(a, acc.id, body("SUSPENDED", await grant(a)), idem);
    expect(first.status).toBe(201);
    const again = await transition(a, acc.id, body("SUSPENDED", await grant(a)), idem);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ transitionId: first.body.transitionId, fromStatus: "ACTIVE", toStatus: "SUSPENDED", replayed: true });
    expect(await history(acc.id)).toHaveLength(1);
    expect(await audits(a.userId, "ALLOWED")).toHaveLength(1);
    expect(await fix.auditLog.count({ where: { actorId: a.userId, action: "billing_account.transition_replayed" } })).toBe(1);
  });

  it("same key with a different request, or by another actor, is refused (409)", async () => {
    const a = await actor();
    const b = await actor({ tenantId: a.tenantId });
    const acc = await account();
    const idem = key();
    expect((await transition(a, acc.id, body("SUSPENDED", await grant(a)), idem)).status).toBe(201);
    expect((await transition(a, acc.id, body("SUSPENDED", await grant(a), "FRAUD_SUSPECTED"), idem)).status).toBe(409);
    expect((await transition(a, acc.id, body("CLOSING", await grant(a)), idem)).status).toBe(409);
    expect((await transition(b, acc.id, body("SUSPENDED", await grant(b)), idem)).status).toBe(409);
    expect((await audits(a.userId, "DENIED")).map((d) => d.reasonCode)).toEqual(["IDEMPOTENCY_CONFLICT", "IDEMPOTENCY_CONFLICT"]);
    expect(await history(acc.id)).toHaveLength(1);
  });
});

describe("closure invariants (BA-06)", () => {
  it("CLOSING -> CLOSED is refused while a linked ledger account has a non-zero balance (409 CLOSURE_BLOCKED)", async () => {
    const a = await actor();
    const acc = await account();
    const liab = await fix.$queryRawUnsafe<Array<{ id: string }>>(
      `INSERT INTO "LedgerAccount" ("tenantId","currency","code","name","type","normalBalance","billingAccountId")
       VALUES ($1::uuid,'USD',$2,$2,'LIABILITY','CREDIT',$3::uuid) RETURNING "id"`,
      acc.tenantId,
      `customer_funds:${acc.num}`,
      acc.id,
    );
    const asset = await fix.ledgerAccount.create({
      data: { tenantId: acc.tenantId, currency: "USD", code: uniq("ASSET"), name: "s6 asset", type: "ASSET", normalBalance: "DEBIT" },
    });
    // A non-zero balance needs a posting; since 13-3A only an owner-fixture authorization
    // (same transaction) plus an ALLOWED audit row lets one commit (ADR-0023 TB-R11).
    await fix.$transaction(async (tx) => {
      const auth: FixtureAuthorization = {
        operation: FIXTURE_OP, actorUserId: a.userId, actorTenantId: a.tenantId, tenantId: acc.tenantId,
        billingAccountId: acc.id, currency: "USD", ledgerAccountIds: [asset.id, liab[0].id],
      };
      await tx.$queryRawUnsafe(`SELECT set_config('app.is_platform','off',true), set_config('app.tenant_id',$1,true), set_config('app.actor_id',$2,true)`, acc.tenantId, a.userId);
      const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>(`SELECT billing.ledger_post($1::jsonb) AS id`, JSON.stringify({
        operation: FIXTURE_OP,
        currency: "USD",
        effectiveAt: new Date().toISOString(),
        ownerTenantId: acc.tenantId,
        actorId: a.userId,
        authorizationId: await authorizeAsOwner(tx, auth),
        idempotencyKey: uniq("ledger"),
        requestFingerprint: uniq("fp"),
        fingerprintVersion: 1,
        legs: [
          { accountId: asset.id, amountMicros: 2_500_000 },
          { accountId: liab[0].id, amountMicros: -2_500_000 },
        ],
      }));
      await auditAsOwner(tx, auth, rows[0].id);
    }, TX);
    await move(a, acc.id, "CLOSING", "CONTRACT_ENDED");
    const g = await grant(a);
    const res = await transition(a, acc.id, body("CLOSED", g, "CONTRACT_ENDED"), key());
    expect(res.status).toBe(409);
    expect(await statusOf(acc.id)).toBe("CLOSING");
    expect(await consumedAt(g)).toBeNull();
    expect((await audits(a.userId, "DENIED"))[0].reasonCode).toBe("CLOSURE_BLOCKED");
    // CLOSING -> ACTIVE remains available (D4).
    await move(a, acc.id, "ACTIVE", "ISSUE_RESOLVED");
  });

  it("reactivating a CLOSING default account while another open default exists is refused (409 ACCOUNT_CONFLICT)", async () => {
    const a = await actor();
    const t = await tenant();
    const first = await account({ tenantId: t.id, isDefault: true });
    await move(a, first.id, "CLOSING");
    await account({ tenantId: t.id, isDefault: true }); // the default slot is free while CLOSING
    const res = await transition(a, first.id, body("ACTIVE", await grant(a), "ERROR_CORRECTION"), key());
    expect(res.status).toBe(409);
    expect(await statusOf(first.id)).toBe("CLOSING");
    expect((await audits(a.userId, "DENIED"))[0].reasonCode).toBe("ACCOUNT_CONFLICT");
  });
});

describe("atomicity and append-only history", () => {
  it("an audit-write failure rolls back the status change, the history row and the grant consumption (500)", async () => {
    const a = await actor();
    const acc = await account();
    const g = await grant(a);
    vi.spyOn(FinancialAuditWriter.prototype, "record").mockRejectedValueOnce(new Error("audit unavailable"));
    expect((await transition(a, acc.id, body("SUSPENDED", g), key())).status).toBe(500);
    expect(await statusOf(acc.id)).toBe("ACTIVE");
    expect(await history(acc.id)).toHaveLength(0);
    expect(await consumedAt(g)).toBeNull();
  });

  it("deferred completeness (BL010): a transition without its ALLOWED audit event cannot commit", async () => {
    const a = await actor();
    const acc = await account();
    const g = await grant(a);
    // ADR-0026 F8 (RR-2): the grant is bound to exactly this transition.
    const k1 = key();
    await bindStepUp(fix, a, PURPOSE, g, { billingAccountId: acc.id, toStatus: "SUSPENDED", reasonCode: "OPERATIONAL_HOLD", idempotencyKey: k1 });
    const code = await pgCode(() =>
      finance.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`UPDATE "StepUpGrant" SET "consumedAt" = now() WHERE "id" = $1::uuid`, g);
        await platformContext(tx, a.userId);
        await callTransition(tx, a, g, acc.id, "SUSPENDED", k1);
        await tx.$executeRawUnsafe(`SET CONSTRAINTS billing_account_transition_complete IMMEDIATE`);
      }, TX),
    );
    expect(code).toBe("BL010");
    const g2 = await grant(a);
    const k2 = key();
    await bindStepUp(fix, a, PURPOSE, g2, { billingAccountId: acc.id, toStatus: "SUSPENDED", reasonCode: "OPERATIONAL_HOLD", idempotencyKey: k2 });
    await expect(
      finance.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`UPDATE "StepUpGrant" SET "consumedAt" = now() WHERE "id" = $1::uuid`, g2);
        await platformContext(tx, a.userId);
        await callTransition(tx, a, g2, acc.id, "SUSPENDED", k2);
      }, TX),
    ).rejects.toThrow();
    expect(await statusOf(acc.id)).toBe("ACTIVE");
    expect(await history(acc.id)).toHaveLength(0);
    expect(await consumedAt(g)).toBeNull();
    expect(await consumedAt(g2)).toBeNull();
  });

  it("history rows are append-only, even for the table owner (BL011)", async () => {
    const a = await actor();
    const acc = await account();
    const res = await move(a, acc.id, "SUSPENDED");
    const id = res.body.transitionId as string;
    expect(await ownerCodeRolledBack(`UPDATE "BillingAccountTransition" SET "reasonCode" = 'NON_PAYMENT' WHERE "id" = $1::uuid`, id)).toBe("BL011");
    expect(await ownerCodeRolledBack(`DELETE FROM "BillingAccountTransition" WHERE "id" = $1::uuid`, id)).toBe("BL011");
    expect(await ownerCodeRolledBack(`TRUNCATE TABLE "BillingAccountTransition"`)).toBe("BL011");
    expect(await history(acc.id)).toHaveLength(1);
  });
});

describe("restricted runtime role — no bypass (Amendment 6)", () => {
  it("the general runtime role cannot call the lifecycle function at all (42501, ADR-0023 TB-R2)", async () => {
    const acc = await account();
    const a = await actor();
    expect(await pgCode(() => runtime.$transaction(async (tx) => {
      await platformContext(tx, a.userId);
      await callTransition(tx, a, await grant(a), acc.id, "SUSPENDED");
    }, TX))).toBe("42501");
    expect(await statusOf(acc.id)).toBe("ACTIVE");
  });

  it("cannot change a status, touch the history, or use the lock primitive / helpers directly (42501)", async () => {
    const acc = await account();
    expect(await pgCode(() => runtime.$executeRawUnsafe(`UPDATE "BillingAccount" SET "status" = 'SUSPENDED' WHERE "id" = $1::uuid`, acc.id))).toBe("42501");
    expect(await pgCode(() => runtime.$queryRawUnsafe(`SELECT 1 FROM "BillingAccountTransition" LIMIT 1`))).toBe("42501");
    expect(await pgCode(() => runtime.$queryRawUnsafe(`SELECT * FROM billing.billing_account_lock_ordered(ARRAY[$1::uuid])`, acc.id))).toBe("42501");
    expect(await pgCode(() => runtime.$queryRawUnsafe(`SELECT billing.billing_account_edge_permission('ACTIVE','SUSPENDED')`))).toBe("42501");
    // The financial identity has no table path either: functions only.
    expect(await pgCode(() => finance.$executeRawUnsafe(`UPDATE "BillingAccount" SET "status" = 'SUSPENDED' WHERE "id" = $1::uuid`, acc.id))).toBe("42501");
    expect(await pgCode(() => finance.$queryRawUnsafe(`SELECT 1 FROM "BillingAccountTransition" LIMIT 1`))).toBe("42501");
    expect(await pgCode(() => finance.$queryRawUnsafe(`SELECT * FROM billing.billing_account_lock_ordered(ARRAY[$1::uuid])`, acc.id))).toBe("42501");
    expect(await statusOf(acc.id)).toBe("ACTIVE");
  });

  it("the function re-checks the grant (BL003), platform authority (BL001) and the edge permission (BL002)", async () => {
    const acc = await account();
    const a = await actor();
    // Grant not consumed in this transaction.
    expect(
      await pgCode(() =>
        finance.$transaction(async (tx) => {
          await platformContext(tx, a.userId);
          await callTransition(tx, a, await grant(a), acc.id, "SUSPENDED");
        }, TX),
      ),
    ).toBe("BL003");
    const probe = (x: { userId: string; tenantId: string }, grantOf: Actor, to: Status = "SUSPENDED") =>
      pgCode(() =>
        grant(grantOf).then((g) =>
          finance.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(`UPDATE "StepUpGrant" SET "consumedAt" = now() WHERE "id" = $1::uuid`, g);
            await platformContext(tx, x.userId);
            await callTransition(tx, x, g, acc.id, to);
          }, TX)),
      );
    const cust = await tenant("CUSTOMER");
    const nonPlatform = await actor({ tenantId: cust.id });
    const noMfa = await actor({ mfa: false });
    const owner = await actor({ perms: [], systemRoles: ["owner"] });
    const suspender = await actor({ perms: [SUSPEND] });
    const stranger = await actor();
    expect(await probe(nonPlatform, nonPlatform)).toBe("BL001");
    expect(await probe(noMfa, noMfa)).toBe("BL001");
    expect(await probe(owner, owner)).toBe("BL002");
    expect(await probe(suspender, suspender, "CLOSING")).toBe("BL002");
    expect(await probe({ userId: a.userId, tenantId: stranger.tenantId }, a)).toBe("BL001");
    expect(await statusOf(acc.id)).toBe("ACTIVE");
  });
});

describe("concurrency and locking (S6-D1)", () => {
  it("the same key in parallel (fresh grant each) yields exactly one transition and one ALLOWED audit", async () => {
    const a = await actor();
    const acc = await account();
    const idem = key();
    const grants = await Promise.all(Array.from({ length: 5 }, () => grant(a)));
    const results = await Promise.all(grants.map((g) => transition(a, acc.id, body("SUSPENDED", g), idem)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 201]);
    expect(new Set(results.map((r) => r.body.transitionId)).size).toBe(1);
    expect(await history(acc.id)).toHaveLength(1);
    expect(await audits(a.userId, "ALLOWED")).toHaveLength(1);
  });

  it("different keys in parallel serialize on the account lock: one wins, the rest see the new status (409)", async () => {
    const a = await actor();
    const acc = await account();
    const grants = await Promise.all(Array.from({ length: 4 }, () => grant(a)));
    const results = await Promise.all(grants.map((g) => transition(a, acc.id, body("SUSPENDED", g), key())));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
    expect(await history(acc.id)).toHaveLength(1);
    expect((await Promise.all(grants.map(consumedAt))).filter((c) => c !== null)).toHaveLength(1);
  });

  it(
    "a lock held past lock_timeout (2 s) through 3 retries is refused with 503 ACCOUNT_BUSY; nothing changes",
    async () => {
      const a = await actor();
      const acc = await account();
      const g = await grant(a);
      let locked!: () => void;
      const isLocked = new Promise<void>((r) => (locked = r));
      const holder = fix.$transaction(
        async (tx) => {
          await tx.$queryRawUnsafe(`SELECT id FROM billing.billing_account_lock_ordered(ARRAY[$1::uuid])`, acc.id);
          locked();
          await tx.$executeRawUnsafe(`SELECT pg_sleep(12)`);
        },
        { timeout: 30_000, maxWait: 10_000 },
      );
      await isLocked;
      const consume = vi.spyOn(StepUpConsumer.prototype, "consume");
      const started = Date.now();
      const res = await transition(a, acc.id, body("SUSPENDED", g), key());
      const elapsed = Date.now() - started;
      // ADR-0025 I9: the api's finance-call budget (15 s) exceeds the financial service's bounded
      // retry budget, so the api relays finance's own definitive 503 ACCOUNT_BUSY (not a timeout).
      expect(res.status).toBe(503);
      expect(res.headers["retry-after"]).toBe("5");
      expect(JSON.stringify(res.body)).toMatch(/billing account is busy/);
      // Exactly 4 attempts (1 initial + 3 retries), each its own transaction bounded by the 2 s lock_timeout,
      // all finished before the response.
      expect(consume).toHaveBeenCalledTimes(4);
      expect(elapsed).toBeGreaterThanOrEqual(4 * 2_000 - 250);
      consume.mockRestore();
      await holder;
      expect(await statusOf(acc.id)).toBe("ACTIVE");
      expect(await history(acc.id)).toHaveLength(0);
      // Every attempt rolled back (grant consumption included) before the next one; no ALLOWED event,
      // exactly one DENIED event for the whole request.
      expect(await consumedAt(g)).toBeNull();
      expect(await audits(a.userId, "ALLOWED")).toHaveLength(0);
      const denied = await audits(a.userId, "DENIED");
      expect(denied).toHaveLength(1);
      expect(denied[0].reasonCode).toBe("ACCOUNT_BUSY");
      // The same request succeeds once the lock is released.
      expect((await transition(a, acc.id, body("SUSPENDED", await grant(a)), key())).status).toBe(201);
    },
    45_000,
  );

  it("the ordered lock primitive locks in ascending id order regardless of input order (no lock-order deadlock)", async () => {
    const x = await account();
    const y = await account();
    const [lo, hi] = [x.id, y.id].sort();
    const run = (ids: string[]) =>
      fix.$transaction(
        async (tx) => {
          const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>(
            `SELECT id FROM billing.billing_account_lock_ordered($1::uuid[])`,
            ids,
          );
          await tx.$executeRawUnsafe(`SELECT pg_sleep(0.3)`);
          return rows.map((r) => r.id);
        },
        TX,
      );
    const results = await Promise.all([run([hi, lo]), run([lo, hi]), run([hi, lo])]);
    for (const r of results) expect(r).toEqual([lo, hi]);
    expect(await pgCode(() => fix.$queryRawUnsafe(`SELECT * FROM billing.billing_account_lock_ordered(ARRAY[]::uuid[])`))).toBe("BL005");
  });
});
