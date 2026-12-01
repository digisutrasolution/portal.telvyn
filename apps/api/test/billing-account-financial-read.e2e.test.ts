import "./e2e-guard"; // INC-DB-001B: two-stage target guard — must stay the FIRST import
import { fixturePrisma } from "./fixture-db";
/**
 * Phase 13-2B, Slice S8 — restricted financial metadata reads: integration tests.
 *
 * ADR-0022 Amendment 5 BA-01 / BA-12 + Amendment 7. Real PostgreSQL 18 + Redis
 * through the HTTP API, plus direct probes with the RESTRICTED runtime role
 * (telvyn_app):
 *   - tenant isolation: customer↔customer, reseller↔customer, IDOR on nested
 *     resources, cursor and filter tampering — unknown and foreign ids are the
 *     same 404 (no existence leak);
 *   - authority: explicit wildcard-excluded read keys (never via `*`), MFA,
 *     PLATFORM tenant for cross-tenant reads, financial audit platform-only;
 *   - masked projections (no provisioning keys/fingerprints, no network data,
 *     no step-up grant ids, no idempotency keys, no balances);
 *   - keyset pagination (default 25, max 100), allowlisted filters, no sort;
 *   - platform reads recorded in the operational audit log;
 *   - no write side effects; consistent reads under concurrent S6 transitions;
 *   - the runtime role reads only through the SECURITY DEFINER functions;
 *   - capacity exhaustion (real P2028 / 57014 errors) is a 503, never a 500.
 * Balances are NOT part of S8 (BA-12: balance/statement functions before 13-3),
 * so currency-aggregation and exact-money serialization are not applicable here.
 * Fixture accounts are inserted by the table owner; readers receive the keys via
 * owner FIXTURE assignments (Phase 13-3B, ADR-0024 — a custom role holding them
 * confers nothing). Nothing is deleted.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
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
import { PrismaService } from "../src/infra/prisma.service";
import { testAccountNumber, testFingerprint, testProvisioningKey } from "./billing-fixtures";
import { grantFixtureAssignments, grantRoleOnly } from "./financial-permission-fixture";
import { issueBoundGrant } from "./step-up-attestation-fixture";

const fix = fixturePrisma;
const runtime = new PrismaClient(); // DATABASE_URL → telvyn_app (restricted runtime role)
let app: NestExpressApplication;
let http: ReturnType<NestExpressApplication["getHttpServer"]>;
let tokens: TokenService;

const RUN = `s8-${Date.now().toString(36)}`;
let seq = 0;
const uniq = (p: string) => `${RUN}-${p}-${++seq}`;
const idem = () => `${RUN}-idem-${++seq}-${Math.random().toString(36).slice(2, 10)}`;
const TX = { timeout: 20_000, maxWait: 10_000 };

const READ = "billing.account.read";
const LIFECYCLE = "billing.lifecycle.read";
const AUDIT = "billing.audit.read";
const SUSPEND = "billing.account.suspend";
const NONE = "01960000-0000-7000-8000-00000000dead";
const MAX_UUID = "ffffffff-ffff-7fff-bfff-ffffffffffff";

const ACCOUNT_KEYS = ["accountNumber", "createdAt", "currency", "id", "isDefault", "label", "mode", "status", "statusChangedAt", "tenantId"];
const LEDGER_KEYS = ["code", "createdAt", "currency", "id", "normalBalance", "status", "type"];
const AUDIT_KEYS = [
  "actorTenantId",
  "actorUserId",
  "after",
  "before",
  "billingAccountId",
  "correlationId",
  "createdAt",
  "decision",
  "details",
  "id",
  "operation",
  "permission",
  "reasonCode",
  "tenantId",
];

type TType = "PLATFORM" | "CUSTOMER" | "RESELLER";

async function pgCode(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (e: unknown) {
    const err = e as { code?: string; meta?: { code?: string }; message?: string };
    if (err.meta?.code) return err.meta.code;
    const m = /\b(RD0\d\d|BL0\d\d|42501|25006|23\d{3})\b/.exec(err.message ?? "");
    return m ? m[1] : `NO_META_CODE(${err.code ?? "?"})`;
  }
  return "NO_ERROR";
}

async function tenant(type: TType = "CUSTOMER") {
  return fix.tenant.create({ data: { slug: uniq("t"), name: "s8", type, status: "ACTIVE" } });
}

interface Actor {
  userId: string;
  tenantId: string;
  membershipId: string;
  token: string;
}

/**
 * A member with an ACTIVE membership + live session; `perms` become owner-inserted FIXTURE assignments
 * (Phase 13-3B, ADR-0024: the only source of a billing.* key); `rolePerms` become ONE custom role
 * instead (which confers nothing for billing.* keys).
 */
async function actor(o: { tenantId: string; mfa?: boolean; perms?: string[]; rolePerms?: string[]; systemRoles?: string[] }): Promise<Actor> {
  const secret = authenticator.generateSecret();
  const user = await fix.user.create({
    data: {
      email: `${uniq("u")}@s8-read.test`,
      passwordHash: "x",
      status: "ACTIVE",
      mfaEnabled: o.mfa !== false,
      mfaSecretEnc: encryptSecret(secret, loadEnv().APP_ENCRYPTION_KEY),
    },
  });
  const m = await fix.membership.create({ data: { userId: user.id, tenantId: o.tenantId, status: "ACTIVE" } });
  const perms = o.perms ?? [];
  if (perms.length) await grantFixtureAssignments(fix, m.id, perms);
  if (o.rolePerms?.length) await grantRoleOnly(fix, m.id, o.tenantId, `s8_rd_${++seq}`, o.rolePerms);
  for (const k of o.systemRoles ?? []) {
    const r = await fix.role.findFirstOrThrow({ where: { tenantId: null, key: k } });
    await fix.membershipRole.create({ data: { membershipId: m.id, roleId: r.id } });
  }
  const session = await fix.session.create({ data: { userId: user.id, tenantId: o.tenantId, expiresAt: new Date(Date.now() + 86_400_000) } });
  return { userId: user.id, tenantId: o.tenantId, membershipId: m.id, token: tokens.signAccess(user.id, session.id, o.tenantId).accessToken };
}

async function account(tenantId: string, currency = "USD") {
  const r = await fix.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "BillingAccount"
       ("tenantId","accountNumber","label","currency","mode","isDefault","provisioningKey","provisioningFingerprint","updatedAt")
     VALUES ($1::uuid,$2,$3,$4::"Currency",'PREPAID',false,$5,$6,now()) RETURNING "id"`,
    tenantId,
    testAccountNumber(),
    uniq("label"),
    currency,
    testProvisioningKey(uniq("pk")),
    testFingerprint(uniq("fp")),
  );
  return r[0].id;
}

async function openLedger(baId: string, tenantId: string) {
  await fix.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(`SELECT set_config('app.is_platform', 'on', true)`);
    await tx.$queryRawUnsafe(`SELECT billing.ledger_account_open($1::uuid, $2::uuid, 'USD'::"Currency", 'customer_funds') AS id`, baId, tenantId);
  }, TX);
}

/**
 * Moves an account through the S6 transition endpoint with a fresh owner-inserted step-up grant bound to exactly
 * this transition, plus the matching authn attestation (ADR-0025 I4; test/step-up-attestation-fixture.ts).
 */
async function move(op: Actor, id: string, toStatus: "ACTIVE" | "SUSPENDED") {
  const s = await fix.session.findFirstOrThrow({ where: { userId: op.userId }, orderBy: { createdAt: "desc" } });
  const key = idem();
  const reasonCode = "OPERATIONAL_HOLD";
  const g = await issueBoundGrant(fix, { userId: op.userId, sessionId: s.id, tenantId: op.tenantId }, "billing_account.transition", {
    billingAccountId: id,
    toStatus,
    reasonCode,
    idempotencyKey: key,
  });
  const res = await request(http)
    .post(`/v1/platform/billing-accounts/${id}/transitions`)
    .set("Authorization", `Bearer ${op.token}`)
    .set("Idempotency-Key", key)
    .send({ toStatus, reasonCode, stepUpGrantId: g.grantId, stepUpAttestation: g.attestation });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}

const get = (a: Actor, path: string) => request(http).get(path).set("Authorization", `Bearer ${a.token}`);

interface Fx {
  A: string;
  B: string;
  R: string;
  P: string;
  a1: string;
  a2: string;
  a3eur: string;
  b1: string;
  r1: string;
  untouched: string;
}
let fx: Fx;
let readerA: Actor, readerA2: Actor, readerB: Actor, readerR: Actor, accountOnlyA: Actor;
let platformReader: Actor, platformAccountOnly: Actor, operator: Actor;

beforeAll(async () => {
  app = await createApp();
  await app.init();
  // Listen ONCE on an ephemeral loopback port: the concurrency test below fires many
  // requests at once, and supertest against a non-listening server opens and closes
  // a listener per request, which can reset in-flight connections (ECONNRESET).
  await app.listen(0, "127.0.0.1");
  http = app.getHttpServer();
  tokens = app.get(TokenService);
  await runtime.$connect();

  const [A, B, R, P] = await Promise.all([tenant("CUSTOMER"), tenant("CUSTOMER"), tenant("RESELLER"), tenant("PLATFORM")]);
  const a1 = await account(A.id);
  const a2 = await account(A.id);
  const a3eur = await account(A.id, "EUR");
  const untouched = a2;
  const b1 = await account(B.id);
  const r1 = await account(R.id);
  await openLedger(a1, A.id);
  fx = { A: A.id, B: B.id, R: R.id, P: P.id, a1, a2, a3eur, b1, r1, untouched };

  readerA = await actor({ tenantId: A.id, perms: [READ, LIFECYCLE] });
  readerA2 = await actor({ tenantId: A.id, perms: [READ, LIFECYCLE] });
  readerB = await actor({ tenantId: B.id, perms: [READ, LIFECYCLE] });
  readerR = await actor({ tenantId: R.id, perms: [READ, LIFECYCLE] });
  accountOnlyA = await actor({ tenantId: A.id, perms: [READ] });
  platformReader = await actor({ tenantId: P.id, perms: [READ, LIFECYCLE, AUDIT] });
  platformAccountOnly = await actor({ tenantId: P.id, perms: [READ] });
  operator = await actor({ tenantId: P.id, perms: [SUSPEND] });

  // Two lifecycle transitions + their ALLOWED financial audit events on a1 and b1.
  await move(operator, a1, "SUSPENDED");
  await move(operator, a1, "ACTIVE");
  await move(operator, b1, "SUSPENDED");
}, 120_000);

afterAll(async () => {
  await runtime.$disconnect();
  await app.close();
});

describe("tenant path — own tenant only", () => {
  it("lists exactly the caller's accounts, newest first, with the masked projection", async () => {
    const res = await get(readerA, "/v1/billing-accounts");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const ids = res.body.items.map((i: { id: string }) => i.id);
    expect(ids).toEqual([fx.a3eur, fx.a2, fx.a1]);
    expect(res.body.nextCursor).toBeNull();
    for (const item of res.body.items) {
      expect(Object.keys(item).sort()).toEqual(ACCOUNT_KEYS);
      expect(item.tenantId).toBe(fx.A);
    }
    expect(JSON.stringify(res.body)).not.toMatch(/provisioning|fingerprint|successor|balance/i);
  });

  it("reads one own account with its ledger-account identities and no balance", async () => {
    const res = await get(readerA, `/v1/billing-accounts/${fx.a1}`);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual([...ACCOUNT_KEYS, "ledgerAccounts"].sort());
    expect(res.body.ledgerAccounts).toHaveLength(1);
    expect(Object.keys(res.body.ledgerAccounts[0]).sort()).toEqual(LEDGER_KEYS);
    expect(res.body.ledgerAccounts[0]).toMatchObject({ currency: "USD", type: "LIABILITY", normalBalance: "CREDIT" });
    expect(JSON.stringify(res.body)).not.toMatch(/"(balance|availableBalance|accountingBalance|amount|amountMicros|legs)"/i);
  });

  it("customer↔customer IDOR: a foreign id is the same 404 as an unknown id (account and nested transitions)", async () => {
    const foreign = await get(readerA, `/v1/billing-accounts/${fx.b1}`);
    const unknown = await get(readerA, `/v1/billing-accounts/${NONE}`);
    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(foreign.body).toEqual(unknown.body);
    const ft = await get(readerA, `/v1/billing-accounts/${fx.b1}/transitions`);
    const ut = await get(readerA, `/v1/billing-accounts/${NONE}/transitions`);
    expect(ft.status).toBe(404);
    expect(ut.status).toBe(404);
    expect(ft.body).toEqual(ut.body);
    expect((await get(readerB, `/v1/billing-accounts/${fx.a1}`)).status).toBe(404);
  });

  it("reseller sees only its own accounts; reseller↔customer access is a 404", async () => {
    const res = await get(readerR, "/v1/billing-accounts");
    expect(res.status).toBe(200);
    expect(res.body.items.map((i: { id: string }) => i.id)).toEqual([fx.r1]);
    expect((await get(readerR, `/v1/billing-accounts/${fx.a1}`)).status).toBe(404);
    expect((await get(readerR, `/v1/billing-accounts/${fx.b1}/transitions`)).status).toBe(404);
    expect((await get(readerA, `/v1/billing-accounts/${fx.r1}`)).status).toBe(404);
  });

  it("filter bypass: a tenantId, sort or unknown parameter on the tenant path is a 400", async () => {
    for (const qs of [`tenantId=${fx.B}`, "sort=label", "orderBy=createdAt", "tenant_id=x", "limit=101", "limit=0", "cursor=1%20OR%201%3D1", "status=DELETED"]) {
      const res = await get(readerA, `/v1/billing-accounts?${qs}`);
      expect(res.status, qs).toBe(400);
    }
    expect((await get(readerA, "/v1/billing-accounts/not-a-uuid")).status).toBe(400);
  });

  it("cursor tampering: a foreign or maximal cursor never widens the scope", async () => {
    const foreignCursor = await get(readerA, `/v1/billing-accounts?cursor=${fx.r1}`);
    expect(foreignCursor.status).toBe(200);
    for (const i of foreignCursor.body.items) expect(i.tenantId).toBe(fx.A);
    const max = await get(readerA, `/v1/billing-accounts?cursor=${MAX_UUID}&limit=100`);
    expect(max.status).toBe(200);
    expect(max.body.items.map((i: { id: string }) => i.id)).toEqual([fx.a3eur, fx.a2, fx.a1]);
  });

  it("stable keyset pagination covers every row exactly once", async () => {
    const p1 = await get(readerA, "/v1/billing-accounts?limit=2");
    expect(p1.body.items).toHaveLength(2);
    expect(p1.body.nextCursor).toBe(p1.body.items[1].id);
    const p2 = await get(readerA, `/v1/billing-accounts?limit=2&cursor=${p1.body.nextCursor}`);
    expect(p2.body.items).toHaveLength(1);
    expect(p2.body.nextCursor).toBeNull();
    const all = [...p1.body.items, ...p2.body.items].map((i: { id: string }) => i.id);
    expect(all).toEqual([fx.a3eur, fx.a2, fx.a1]);
    const again = await get(readerA, "/v1/billing-accounts?limit=2");
    expect(again.body).toEqual(p1.body);
  });

  it("allowlisted filters: currency and status; an empty result is an empty page", async () => {
    const eur = await get(readerA, "/v1/billing-accounts?currency=EUR");
    expect(eur.body.items.map((i: { id: string }) => i.id)).toEqual([fx.a3eur]);
    const closed = await get(readerA, "/v1/billing-accounts?status=CLOSED");
    expect(closed.status).toBe(200);
    expect(closed.body).toEqual({ items: [], nextCursor: null });
  });

  it("lifecycle history for the tenant omits actor identities", async () => {
    const res = await get(readerA, `/v1/billing-accounts/${fx.a1}/transitions`);
    expect(res.status).toBe(200);
    expect(res.body.items.map((t: { toStatus: string }) => t.toStatus)).toEqual(["ACTIVE", "SUSPENDED"]);
    for (const t of res.body.items) expect(Object.keys(t).sort()).toEqual(["createdAt", "fromStatus", "id", "reasonCode", "toStatus"]);
    const none = await get(readerA, `/v1/billing-accounts/${fx.a2}/transitions`);
    expect(none.body).toEqual({ items: [], nextCursor: null });
    const p1 = await get(readerA, `/v1/billing-accounts/${fx.a1}/transitions?limit=1`);
    const p2 = await get(readerA, `/v1/billing-accounts/${fx.a1}/transitions?limit=1&cursor=${p1.body.nextCursor}`);
    expect([...p1.body.items, ...p2.body.items].map((t: { id: string }) => t.id)).toEqual(res.body.items.map((t: { id: string }) => t.id));
    expect(p2.body.nextCursor).toBeNull();
  });

  it("tenant reads are not written to the operational audit log", async () => {
    await get(readerA2, "/v1/billing-accounts");
    await get(readerA2, `/v1/billing-accounts/${fx.a1}`);
    expect(await fix.auditLog.count({ where: { actorId: readerA2.userId } })).toBe(0);
  });
});

describe("authority — explicit, wildcard-excluded, MFA-gated keys", () => {
  it("missing permission → 403 (no key; account key without lifecycle key)", async () => {
    const nobody = await actor({ tenantId: fx.A, perms: [] });
    expect((await get(nobody, "/v1/billing-accounts")).status).toBe(403);
    expect((await get(accountOnlyA, `/v1/billing-accounts/${fx.a1}`)).status).toBe(200);
    expect((await get(accountOnlyA, `/v1/billing-accounts/${fx.a1}/transitions`)).status).toBe(403);
  });

  it("no system role (owner `*`, admin, operator, auditor) confers financial reads", async () => {
    for (const k of ["owner", "admin", "operator", "auditor"]) {
      const a = await actor({ tenantId: fx.A, systemRoles: [k] });
      expect((await get(a, "/v1/billing-accounts")).status, k).toBe(403);
    }
    const platformOwner = await actor({ tenantId: fx.P, systemRoles: ["owner"] });
    expect((await get(platformOwner, "/v1/platform/billing-accounts")).status).toBe(403);
    expect((await get(platformOwner, "/v1/platform/financial-audit-events")).status).toBe(403);
  });

  it("a holder without MFA is refused (wildcard-excluded keys are MFA-effective only)", async () => {
    const noMfa = await actor({ tenantId: fx.A, perms: [READ], mfa: false });
    expect((await get(noMfa, "/v1/billing-accounts")).status).toBe(403);
  });

  it("a custom role holding the read keys confers NOTHING (403) — protected keys only from ACTIVE assignments (ADR-0024 G1)", async () => {
    const roleOnly = await actor({ tenantId: fx.A, rolePerms: [READ, LIFECYCLE] });
    expect((await get(roleOnly, "/v1/billing-accounts")).status).toBe(403);
    expect((await get(roleOnly, `/v1/billing-accounts/${fx.a1}`)).status).toBe(403);
    // The database re-check (definer read function) ignores the role grant too.
    expect(
      await pgCode(() => runtime.$queryRawUnsafe(`SELECT * FROM billing.billing_account_read($1::uuid,$2::uuid,'TENANT',$3::uuid)`, roleOnly.userId, fx.A, fx.a1)),
    ).toBe("RD001");
    const platformRoleOnly = await actor({ tenantId: fx.P, rolePerms: [READ, AUDIT] });
    expect((await get(platformRoleOnly, "/v1/platform/billing-accounts")).status).toBe(403);
    expect((await get(platformRoleOnly, "/v1/platform/financial-audit-events")).status).toBe(403);
  });

  it("non-platform tenants cannot use the platform path even with the read keys", async () => {
    for (const a of [readerA, readerR]) {
      expect((await get(a, "/v1/platform/billing-accounts")).status).toBe(403);
      expect((await get(a, `/v1/platform/billing-accounts/${fx.a1}`)).status).toBe(403);
      expect((await get(a, "/v1/platform/financial-audit-events")).status).toBe(403);
    }
  });

  it("a suspended membership is refused", async () => {
    const a = await actor({ tenantId: fx.A, perms: [READ] });
    await fix.membership.update({ where: { id: a.membershipId }, data: { status: "SUSPENDED" } });
    expect([401, 403]).toContain((await get(a, "/v1/billing-accounts")).status);
  });
});

describe("platform path — explicit cross-tenant authority, audited", () => {
  it("lists across tenants and honours an explicit tenant filter", async () => {
    const t = await get(platformReader, `/v1/platform/billing-accounts?tenantId=${fx.A}`);
    expect(t.status).toBe(200);
    expect(t.body.items.map((i: { id: string }) => i.id)).toEqual([fx.a3eur, fx.a2, fx.a1]);
    const all = await get(platformReader, "/v1/platform/billing-accounts?limit=100");
    expect(all.body.items.length).toBeGreaterThan(0);
    expect(all.body.items.length).toBeLessThanOrEqual(100);
    const ids = all.body.items.map((i: { id: string }) => i.id);
    expect([...ids].sort().reverse()).toEqual(ids);
    expect((await get(platformReader, "/v1/platform/billing-accounts?limit=101")).status).toBe(400);
    expect((await get(platformReader, "/v1/platform/billing-accounts?sort=tenantId")).status).toBe(400);
  });

  it("reads any tenant's account and lifecycle (with actors); unknown id → 404", async () => {
    const b = await get(platformReader, `/v1/platform/billing-accounts/${fx.b1}`);
    expect(b.status).toBe(200);
    expect(b.body.tenantId).toBe(fx.B);
    expect(b.body.ledgerAccounts).toEqual([]);
    const t = await get(platformReader, `/v1/platform/billing-accounts/${fx.a1}/transitions`);
    expect(t.body.items).toHaveLength(2);
    for (const i of t.body.items) expect(i).toMatchObject({ actorUserId: operator.userId, actorTenantId: fx.P });
    expect((await get(platformReader, `/v1/platform/billing-accounts/${NONE}`)).status).toBe(404);
    expect((await get(platformReader, `/v1/platform/billing-accounts/${NONE}/transitions`)).status).toBe(404);
    expect((await get(platformAccountOnly, `/v1/platform/billing-accounts/${fx.a1}/transitions`)).status).toBe(403);
  });

  it("financial audit: platform + billing.audit.read only; masked projection; filters", async () => {
    expect((await get(platformAccountOnly, "/v1/platform/financial-audit-events")).status).toBe(403);
    const res = await get(platformReader, `/v1/platform/financial-audit-events?billingAccountId=${fx.a1}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.items).toHaveLength(2);
    for (const e of res.body.items) {
      expect(Object.keys(e).sort()).toEqual(AUDIT_KEYS);
      expect(e).toMatchObject({ billingAccountId: fx.a1, tenantId: fx.A, operation: "billing_account.transition", decision: "ALLOWED", actorUserId: operator.userId });
    }
    expect(JSON.stringify(res.body)).not.toMatch(/ipAddress|userAgent|stepUpGrant|idempotency|ledgerTransaction|password|secret|token/i);
    const byTenant = await get(platformReader, `/v1/platform/financial-audit-events?tenantId=${fx.B}&operation=billing_account.transition&decision=ALLOWED`);
    expect(byTenant.body.items.map((e: { billingAccountId: string }) => e.billingAccountId)).toEqual([fx.b1]);
    const denied = await get(platformReader, `/v1/platform/financial-audit-events?tenantId=${fx.A}&decision=DENIED`);
    expect(denied.body).toEqual({ items: [], nextCursor: null });
    const p1 = await get(platformReader, `/v1/platform/financial-audit-events?billingAccountId=${fx.a1}&limit=1`);
    const p2 = await get(platformReader, `/v1/platform/financial-audit-events?billingAccountId=${fx.a1}&limit=1&cursor=${p1.body.nextCursor}`);
    expect([...p1.body.items, ...p2.body.items].map((e: { id: string }) => e.id)).toEqual(res.body.items.map((e: { id: string }) => e.id));
  });

  it("financial audit: bounded date range and strict filters", async () => {
    const from = new Date(Date.now() - 3_600_000).toISOString();
    const to = new Date(Date.now() + 3_600_000).toISOString();
    const ok = await get(platformReader, `/v1/platform/financial-audit-events?billingAccountId=${fx.a1}&from=${from}&to=${to}`);
    expect(ok.body.items).toHaveLength(2);
    const past = await get(platformReader, `/v1/platform/financial-audit-events?billingAccountId=${fx.a1}&from=2020-01-01T00:00:00Z&to=2020-02-01T00:00:00Z`);
    expect(past.body.items).toHaveLength(0);
    for (const qs of ["from=2026-01-01T00:00:00Z&to=2026-06-01T00:00:00Z", `from=${to}&to=${from}`, "operation=x", "decision=MAYBE", "ipAddress=1.2.3.4", "sort=createdAt"]) {
      expect((await get(platformReader, `/v1/platform/financial-audit-events?${qs}`)).status, qs).toBe(400);
    }
  });

  it("every platform read is recorded in the operational audit log (no network data in metadata)", async () => {
    const pr = await actor({ tenantId: fx.P, perms: [READ, LIFECYCLE, AUDIT] });
    await get(pr, `/v1/platform/billing-accounts?tenantId=${fx.A}`);
    await get(pr, `/v1/platform/billing-accounts/${fx.a1}`);
    await get(pr, `/v1/platform/billing-accounts/${fx.a1}/transitions`);
    await get(pr, `/v1/platform/financial-audit-events?tenantId=${fx.A}`);
    const rows = await fix.auditLog.findMany({ where: { actorId: pr.userId }, orderBy: { createdAt: "asc" } });
    expect(rows.map((r) => r.action)).toEqual(["billing_account.list_read", "billing_account.read", "billing_account.lifecycle_read", "financial_audit.read"]);
    expect(rows[1].resourceId).toBe(fx.a1);
    expect(rows[1].metadata).toMatchObject({ found: true, tenantId: fx.A });
    for (const r of rows) expect(JSON.stringify(r.metadata)).not.toMatch(/ipAddress|userAgent|token/i);
    // A platform probe of an unknown id is audited too.
    await get(pr, `/v1/platform/billing-accounts/${NONE}`);
    await get(pr, `/v1/platform/billing-accounts/${NONE}/transitions`);
    const misses = await fix.auditLog.findMany({ where: { actorId: pr.userId, resourceId: NONE }, orderBy: { createdAt: "asc" } });
    expect(misses.map((r) => [r.action, (r.metadata as { found?: boolean }).found])).toEqual([
      ["billing_account.read", false],
      ["billing_account.lifecycle_read", false],
    ]);
  });
});

describe("no write side effects; consistent reads under concurrent transitions", () => {
  async function snapshot() {
    const tenants = [fx.A, fx.B, fx.R];
    return {
      accounts: await fix.billingAccount.findMany({ where: { tenantId: { in: tenants } }, orderBy: { id: "asc" } }),
      transitions: await fix.billingAccountTransition.count({ where: { billingAccount: { tenantId: { in: tenants } } } }),
      audit: await fix.financialAuditEvent.count({ where: { tenantId: { in: tenants } } }),
      ledger: await fix.ledgerAccount.findMany({ where: { tenantId: { in: tenants } }, orderBy: { id: "asc" } }),
      grants: await fix.stepUpGrant.count({ where: { userId: { in: [readerA.userId, platformReader.userId] } } }),
    };
  }

  it("a full round of reads changes no financial row", async () => {
    const before = await snapshot();
    await get(readerA, "/v1/billing-accounts");
    await get(readerA, `/v1/billing-accounts/${fx.a1}`);
    await get(readerA, `/v1/billing-accounts/${fx.a1}/transitions`);
    await get(platformReader, "/v1/platform/billing-accounts");
    await get(platformReader, `/v1/platform/billing-accounts/${fx.b1}`);
    await get(platformReader, `/v1/platform/financial-audit-events?tenantId=${fx.A}`);
    expect(await snapshot()).toEqual(before);
  });

  it("reads running alongside S6 transitions always see a committed, consistent state", async () => {
    const target = fx.a2;
    const reads = Array.from({ length: 12 }, () => get(readerA, `/v1/billing-accounts/${target}`));
    const lifecycleReads = Array.from({ length: 6 }, () => get(readerA, `/v1/billing-accounts/${target}/transitions`));
    const writes = (async () => {
      await move(operator, target, "SUSPENDED");
      await move(operator, target, "ACTIVE");
    })();
    const [results, lifecycles] = await Promise.all([Promise.all(reads), Promise.all(lifecycleReads), writes]);
    for (const r of results) {
      expect(r.status).toBe(200);
      expect(["ACTIVE", "SUSPENDED"]).toContain(r.body.status);
    }
    for (const l of lifecycles) {
      expect(l.status).toBe(200);
      expect(l.body.items.length).toBeLessThanOrEqual(2);
    }
    const final = await get(readerA, `/v1/billing-accounts/${target}/transitions`);
    expect(final.body.items.map((t: { toStatus: string }) => t.toStatus)).toEqual(["ACTIVE", "SUSPENDED"]);
    expect((await get(readerA, `/v1/billing-accounts/${target}`)).body.status).toBe("ACTIVE");
  });
});

describe("capacity exhaustion → 503 (real PostgreSQL / Prisma errors, restricted role)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A runtime-role client with ONE pooled connection (same verified target as DATABASE_URL). */
  function singleConnectionClient(): PrismaClient {
    const u = new URL(process.env.DATABASE_URL as string);
    u.searchParams.set("connection_limit", "1");
    u.searchParams.set("application_name", "s8-overload-probe");
    return new PrismaClient({ datasources: { db: { url: u.toString() } } });
  }

  /** P2028: a second read transaction cannot start while the only connection is held. */
  async function realTransactionStartTimeout(): Promise<unknown> {
    const db = singleConnectionClient();
    await db.$connect();
    try {
      const holder = db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe("SELECT pg_sleep(1.5)");
      }, { timeout: 10_000, maxWait: 5_000 });
      await new Promise((r) => setTimeout(r, 200));
      let captured: unknown;
      try {
        await db.$transaction(async (tx) => tx.$executeRawUnsafe("SELECT 1"), { timeout: 5_000, maxWait: 200 });
      } catch (e) {
        captured = e;
      }
      await holder;
      return captured;
    } finally {
      await db.$disconnect();
    }
  }

  /** 57014: the statement timeout cancels a read on the restricted runtime role. */
  async function realStatementTimeout(): Promise<unknown> {
    try {
      await runtime.$transaction(async (tx) => {
        await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
        await tx.$executeRawUnsafe("SET LOCAL statement_timeout = 50");
        await tx.$executeRawUnsafe("SELECT pg_sleep(1)");
      }, TX);
    } catch (e) {
      return e;
    }
    return undefined;
  }

  it("the captured errors are the genuine overload codes", async () => {
    expect((await realTransactionStartTimeout()) as { code?: string }).toMatchObject({ code: "P2028" });
    expect((await realStatementTimeout()) as { code?: string; meta?: { code?: string } }).toMatchObject({ code: "P2010", meta: { code: "57014" } });
  });

  it.each([
    ["transaction could not start (P2028)", realTransactionStartTimeout],
    ["statement timeout (57014)", realStatementTimeout],
  ])("a %s on a tenant or platform read is a 503 without internals", async (_label, capture) => {
    const err = await capture();
    expect(err).toBeDefined();
    const prisma = app.get(PrismaService);
    const spy = vi.spyOn(prisma, "$transaction").mockRejectedValue(err);
    for (const path of [`/v1/billing-accounts`, `/v1/billing-accounts/${fx.a1}`, `/v1/billing-accounts/${fx.a1}/transitions`]) {
      const res = await get(readerA, path);
      expect(res.status, path).toBe(503);
      expect(JSON.stringify(res.body), path).not.toMatch(/P20\d\d|57014|prisma|pg_sleep|statement|transaction API/i);
    }
    const pr = await actor({ tenantId: fx.P, perms: [READ, AUDIT] });
    expect((await get(pr, `/v1/platform/billing-accounts/${fx.a1}`)).status).toBe(503);
    expect((await get(pr, "/v1/platform/financial-audit-events")).status).toBe(503);
    expect(spy).toHaveBeenCalled();
    // Nothing was read, so nothing is recorded as a platform read.
    expect(await fix.auditLog.count({ where: { actorId: pr.userId } })).toBe(0);
  });

  it("authority and input errors keep their status; an unrelated fault stays a 500", async () => {
    const prisma = app.get(PrismaService);
    vi.spyOn(prisma, "$transaction").mockRejectedValueOnce(new Error("unexpected"));
    expect((await get(readerA, "/v1/billing-accounts")).status).toBe(500);
    vi.restoreAllMocks();
    expect((await get(readerA, "/v1/billing-accounts")).status).toBe(200);
    expect((await get(readerB, `/v1/billing-accounts/${fx.a1}`)).status).toBe(404);
  });
});

describe("restricted runtime role — function-only reads (BA-12, X-R03)", () => {
  it("direct SELECT on every financial table is denied", async () => {
    for (const t of ["BillingAccount", "BillingAccountTransition", "FinancialAuditEvent", "LedgerAccount", "LedgerLeg", "LedgerTransaction"]) {
      expect(await pgCode(() => runtime.$queryRawUnsafe(`SELECT 1 FROM "${t}" LIMIT 1`)), t).toBe("42501");
    }
  });

  it("the INVOKER helpers are not executable by the runtime", async () => {
    expect(await pgCode(() => runtime.$queryRawUnsafe(`SELECT billing.financial_read_actor_scope($1::uuid,$2::uuid,'billing.account.read')`, readerA.userId, fx.A))).toBe("42501");
    expect(
      await pgCode(() => runtime.$queryRawUnsafe(`SELECT billing.financial_read_authorize($1::uuid,$2::uuid,'billing.account.read','TENANT',1)`, readerA.userId, fx.A)),
    ).toBe("42501");
  });

  const readOne = (user: string, tenantId: string, scope: string, id: string) =>
    runtime.$queryRawUnsafe<Array<{ id: string }>>(`SELECT * FROM billing.billing_account_read($1::uuid,$2::uuid,$3,$4::uuid)`, user, tenantId, scope, id);

  it("the database re-verifies the claimed actor: forged, keyless, wrong-tenant and non-platform claims are refused", async () => {
    expect(await pgCode(() => readOne(NONE, fx.A, "TENANT", fx.a1))).toBe("RD001");
    const keyless = await actor({ tenantId: fx.A, perms: [] });
    expect(await pgCode(() => readOne(keyless.userId, fx.A, "TENANT", fx.a1))).toBe("RD001");
    expect(await pgCode(() => readOne(readerA.userId, fx.B, "TENANT", fx.b1))).toBe("RD001"); // not a member of B
    expect(await pgCode(() => readOne(readerA.userId, fx.A, "PLATFORM", fx.b1))).toBe("RD001"); // CUSTOMER tenant
    expect(await pgCode(() => readOne(readerA.userId, fx.A, "ROOT", fx.a1))).toBe("RD003");
    expect(await readOne(readerA.userId, fx.A, "TENANT", fx.b1)).toEqual([]); // foreign id, own scope → nothing
    expect((await readOne(readerA.userId, fx.A, "TENANT", fx.a1)).map((r) => r.id)).toEqual([fx.a1]);
  });

  it("the functions reject a tenant filter on TENANT scope, oversize limits and non-platform audit reads", async () => {
    const list = (scope: string, tenantFilter: string | null, limit: number) =>
      runtime.$queryRawUnsafe(
        `SELECT * FROM billing.billing_account_read_list($1::uuid,$2::uuid,$3,$4::uuid,NULL,NULL,NULL,$5::int)`,
        readerA.userId,
        fx.A,
        scope,
        tenantFilter,
        limit,
      );
    expect(await pgCode(() => list("TENANT", fx.B, 10))).toBe("RD002");
    expect(await pgCode(() => list("TENANT", null, 102))).toBe("RD003");
    expect(await pgCode(() => list("TENANT", null, 0))).toBe("RD003");
    expect(
      await pgCode(() =>
        runtime.$queryRawUnsafe(
          `SELECT * FROM billing.financial_audit_read($1::uuid,$2::uuid,NULL,NULL,NULL,NULL,NULL,NULL,NULL,10)`,
          readerA.userId,
          fx.A,
        ),
      ),
    ).toBe("RD001");
    expect(
      await pgCode(() =>
        runtime.$queryRawUnsafe(
          `SELECT * FROM billing.financial_audit_read($1::uuid,$2::uuid,NULL,NULL,'Bad Op',NULL,NULL,NULL,NULL,10)`,
          platformReader.userId,
          fx.P,
        ),
      ),
    ).toBe("RD003");
  });

  it("the read functions run inside a READ ONLY transaction", async () => {
    const rows = await runtime.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
      return tx.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT * FROM billing.billing_account_read($1::uuid,$2::uuid,'TENANT',$3::uuid)`,
        readerA.userId,
        fx.A,
        fx.a1,
      );
    }, TX);
    expect(rows.map((r) => r.id)).toEqual([fx.a1]);
  });
});
