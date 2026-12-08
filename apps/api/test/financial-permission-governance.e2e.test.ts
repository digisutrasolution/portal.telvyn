import "./e2e-guard"; // INC-DB-001B: two-stage target guard — must stay the FIRST import
import { fixturePrisma } from "./fixture-db";
/**
 * Phase 13-3B — financial permission governance / maker-checker (ADR-0024):
 * integration tests.
 *
 * Real PostgreSQL 18 + Redis, through the HTTP API and directly through the
 * restricted runtime identities:
 *   - telvyn_finance (FINANCE_DATABASE_URL): the only identity that may EXECUTE the
 *     billing.fin_gov_* entry points; it consumes the step-up grant in the SAME
 *     transaction, then calls the function (the production path);
 *   - telvyn_app (DATABASE_URL): TenantGuard input only (4 assignment columns);
 *   - telvyn_authn (AUTHN_DATABASE_URL): issues step-up grants (DB-level tests insert
 *     grants through this identity — the TOTP layer is exercised over HTTP);
 *   - the schema owner (fixture connection): FIXTURE governance assignments and
 *     negative owner probes only.
 * Governors receive billing.governance.* keys through owner FIXTURE assignments
 * (E2E-marked database only, FG095); operational keys are granted ONLY through the
 * workflow under test. Probes that could write run in transactions that are
 * always rolled back. Rows are never deleted (FG091, RESTRICT FKs); every test uses
 * fresh users and memberships.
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
import { grantFixtureAssignments, grantRoleOnly, revokeFixtureAssignments } from "./financial-permission-fixture";
import { bindStepUp } from "./step-up-attestation-fixture";

const fix = fixturePrisma;
const app = new PrismaClient(); // DATABASE_URL → telvyn_app
const authn = new PrismaClient({ datasources: { db: { url: process.env.AUTHN_DATABASE_URL as string } } }); // telvyn_authn
const finance = new PrismaClient({ datasources: { db: { url: process.env.FINANCE_DATABASE_URL as string } } }); // telvyn_finance
let nest: NestExpressApplication;
let http: ReturnType<NestExpressApplication["getHttpServer"]>;
let tokens: TokenService;

const RUN = `fg-${Date.now().toString(36)}`;
let seq = 0;
const uniq = (p: string) => `${RUN}-${p}-${++seq}`;
const idem = () => `${RUN}-idem-${++seq}-${Math.random().toString(36).slice(2, 10)}`;
const TX = { timeout: 20_000, maxWait: 10_000 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const G_REQ = "billing.governance.request";
const G_APPROVE = "billing.governance.approve";
const G_REVOKE = "billing.governance.revoke";
const G_READ = "billing.governance.read";
const GOVERNANCE_KEYS = [G_REQ, G_APPROVE, G_REVOKE, G_READ];
const READ = "billing.account.read";
const PROVISION = "billing.account.provision";
const OPERATIONAL_KEYS = [PROVISION, "billing.account.suspend", "billing.account.close", READ, "billing.lifecycle.read", "billing.audit.read"];
const P_REQ = "financial_permission.request";
const P_APPROVE = "financial_permission.approve";
const P_REJECT = "financial_permission.reject";
const P_CANCEL = "financial_permission.cancel";
const P_REVOKE = "financial_permission.revoke";
const REQ_URL = "/v1/platform/financial-permission-requests";
const ASSIGN_URL = "/v1/platform/financial-permission-assignments";
const NONE = "01960000-0000-7000-8000-00000000dead";
const TABLES = ["FinancialPermissionPolicy", "FinancialPermissionRequest", "FinancialPermissionAssignment", "FinancialPermissionEvent"];

type TType = "PLATFORM" | "CUSTOMER" | "RESELLER";
type Client = PrismaClient;
type Tx = Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0];

// ---------------------------------------------------------------- SQLSTATE helpers
function sqlstate(e: unknown): string {
  const err = e as { code?: string; meta?: { code?: string }; message?: string };
  if (err?.meta?.code) return err.meta.code;
  const m = /\b(FG0\d\d|SG00\d|BP0\d\d|RD0\d\d|LC0\d\d|42501|23\d{3}|40001|40P01|55P03|0A000)\b/.exec(err?.message ?? "");
  return m ? m[1] : `NO_CODE(${err?.code ?? "?"}: ${(err?.message ?? "").slice(0, 160)})`;
}
class Rollback extends Error {
  constructor(readonly value: unknown) {
    super("rollback");
  }
}
interface Res<T> {
  code: string;
  value?: T;
}
/** Runs `fn` in one transaction on `client`; commits unless `rollback` (then deferred constraints are forced first). */
async function inTx<T>(client: Client, fn: (tx: Tx) => Promise<T>, rollback = false): Promise<Res<T>> {
  try {
    const value = await client.$transaction(async (tx) => {
      const v = await fn(tx);
      if (rollback) {
        await tx.$executeRawUnsafe("SET CONSTRAINTS ALL IMMEDIATE");
        throw new Rollback(v);
      }
      return v;
    }, TX);
    return { code: "OK", value };
  } catch (e) {
    if (e instanceof Rollback) return { code: "OK", value: e.value as T };
    return { code: sqlstate(e) };
  }
}
/** SQLSTATE of one statement on `client`, always rolled back ("OK" if it succeeded). */
const probe = async (client: Client, sql: string, ...args: unknown[]) =>
  (await inTx(client, (tx) => tx.$executeRawUnsafe(sql, ...args), true)).code;

// ---------------------------------------------------------------- fixtures
interface Member {
  userId: string;
  tenantId: string;
  membershipId: string;
  sessionId: string;
  secret: string;
  token: string;
  totp: number;
}

async function tenant(type: TType = "CUSTOMER", status: "ACTIVE" | "SUSPENDED" = "ACTIVE") {
  return (await fix.tenant.create({ data: { slug: uniq("t"), name: "fin-gov", type, status } })).id;
}

const fx = {} as { P: string; P2: string; C: string };

/**
 * A fresh user + ACTIVE membership + live session. `keys` are owner FIXTURE assignments (governance keys for
 * governors); `rolePerms` an owner custom role (confers nothing for billing.*); `systemRoles` system roles.
 */
async function member(
  o: { tenantId?: string; mfa?: boolean; keys?: string[]; rolePerms?: string[]; systemRoles?: string[]; userId?: string } = {},
): Promise<Member> {
  const secret = authenticator.generateSecret();
  const userId =
    o.userId ??
    (
      await fix.user.create({
        data: {
          email: `${uniq("u")}@fin-gov.test`,
          passwordHash: "x",
          status: "ACTIVE",
          mfaEnabled: o.mfa !== false,
          mfaSecretEnc: encryptSecret(secret, loadEnv().APP_ENCRYPTION_KEY),
        },
      })
    ).id;
  const tenantId = o.tenantId ?? fx.P;
  const m = await fix.membership.create({ data: { userId, tenantId, status: "ACTIVE" } });
  if (o.keys?.length) await grantFixtureAssignments(fix, m.id, o.keys);
  if (o.rolePerms?.length) await grantRoleOnly(fix, m.id, tenantId, `fg_role_${++seq}`, o.rolePerms);
  for (const k of o.systemRoles ?? []) {
    const r = await fix.role.findFirstOrThrow({ where: { tenantId: null, key: k } });
    await fix.membershipRole.create({ data: { membershipId: m.id, roleId: r.id } });
  }
  const session = await fix.session.create({ data: { userId, tenantId, expiresAt: new Date(Date.now() + 86_400_000) } });
  return { userId, tenantId, membershipId: m.id, sessionId: session.id, secret, token: tokens.signAccess(userId, session.id, tenantId).accessToken, totp: -1 };
}
const governor = (...keys: string[]) => member({ keys });

/** A step-up grant issued by the authentication identity (telvyn_authn — the only runtime issuer), without TOTP. */
async function grant(a: Member, purpose: string, o: { sessionId?: string; tenantId?: string; lifetimeSeconds?: number } = {}): Promise<string> {
  const r = await authn.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "StepUpGrant" ("userId","sessionId","tenantId","purpose","expiresAt")
     VALUES ($1::uuid,$2::uuid,$3::uuid,$4, now() + ($5::int * interval '1 second')) RETURNING "id"`,
    a.userId,
    o.sessionId ?? a.sessionId,
    o.tenantId ?? a.tenantId,
    purpose,
    o.lifetimeSeconds ?? 300,
  );
  return r[0].id;
}

/**
 * A step-up grant + attestation from the REAL endpoint (TOTP, replay guard: strictly increasing steps; at most 3
 * per member), bound to exactly `operation` (ADR-0025 I4).
 */
async function httpGrant(a: Member, purpose: string, operation: Record<string, unknown>): Promise<{ grantId: string; attestation: string }> {
  if (a.totp > 1) throw new Error("httpGrant: at most three TOTP steps per member in one window");
  const code = authenticator.clone({ epoch: Date.now() + a.totp++ * 30_000 }).generate(a.secret);
  const res = await request(http).post("/v1/auth/step-up").set("Authorization", `Bearer ${a.token}`).send({ purpose, operation, code });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  expect(res.body.purpose).toBe(purpose);
  expect(res.body.attestation).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  return { grantId: res.body.grantId as string, attestation: res.body.attestation as string };
}

const consumedAt = async (id: string) =>
  (await fix.$queryRawUnsafe<Array<{ c: Date | null }>>(`SELECT "consumedAt" AS c FROM "StepUpGrant" WHERE "id"=$1::uuid`, id))[0].c;

// ---------------------------------------------------------------- DB-level workflow calls (telvyn_finance)
type CreateRow = { request_id: string; status: string; details_hash: string; expires_at: Date; replayed: boolean };
type ApproveRow = { request_id: string; status: string; assignment_id: string | null };
type DecisionRow = { request_id: string; status: string };
type RevokeRow = { assignment_id: string; status: string };
interface CallOpts {
  grantId?: string; // default: a fresh grant for the call's purpose
  sessionId?: string; // p_session_id (default: the actor's session)
  actorTenantId?: string; // p_actor_tenant_id (default: the actor's tenant)
  consume?: boolean; // consume the grant in the same transaction first (default true)
  rollback?: boolean;
  client?: Client;
  then?: (tx: Tx) => Promise<void>; // runs in the same transaction after the call
}

/**
 * ADR-0026 F8 (RR-2): the definers refuse a grant whose digest is not that of their own
 * arguments, so a default grant is bound (owner stand-in for authn issuance) to exactly
 * `details` — the operation the call performs. A grant supplied by the test is used as is.
 */
async function govCall<T>(
  a: Member,
  purpose: string,
  sql: string,
  args: (g: string, s: string, t: string) => unknown[],
  o: CallOpts,
  details: Record<string, unknown>,
): Promise<Res<T>> {
  let g = o.grantId;
  if (!g) {
    g = await grant(a, purpose);
    await bindStepUp(fix, a, purpose, g, details);
  }
  const grantId = g;
  const r = await inTx(
    o.client ?? finance,
    async (tx) => {
      if (o.consume !== false) await tx.$executeRawUnsafe(`UPDATE "StepUpGrant" SET "consumedAt" = now() WHERE "id" = $1::uuid`, grantId);
      const rows = await tx.$queryRawUnsafe<T[]>(sql, ...args(grantId, o.sessionId ?? a.sessionId, o.actorTenantId ?? a.tenantId));
      if (o.then) await o.then(tx);
      return rows[0];
    },
    o.rollback,
  );
  return r;
}
const dbCreate = (maker: Member, subjectMembershipId: string, key: string, o: CallOpts & { idem?: string; reason?: string; justification?: string } = {}) => {
  const reasonCode = o.reason ?? "OPERATIONAL_NEED";
  const justification = o.justification ?? "E2E governance justification";
  const idempotencyKey = o.idem ?? idem();
  return govCall<CreateRow>(
    maker,
    P_REQ,
    `SELECT * FROM billing.fin_gov_request_create($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6,$7,$8,$9)`,
    (g, s, t) => [maker.userId, t, s, g, subjectMembershipId, key, reasonCode, justification, idempotencyKey],
    o,
    { subjectMembershipId, permissionKey: key, reasonCode, justification, idempotencyKey },
  );
};
const dbApprove = (checker: Member, requestId: string, hash: string, o: CallOpts = {}) =>
  govCall<ApproveRow>(
    checker,
    P_APPROVE,
    `SELECT * FROM billing.fin_gov_request_approve($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6)`,
    (g, s, t) => [checker.userId, t, s, g, requestId, hash],
    o,
    { requestId, expectedDetailsHash: hash },
  );
const dbReject = (checker: Member, requestId: string, o: CallOpts = {}) =>
  govCall<DecisionRow>(
    checker,
    P_REJECT,
    `SELECT * FROM billing.fin_gov_request_reject($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6)`,
    (g, s, t) => [checker.userId, t, s, g, requestId, "NOT_JUSTIFIED"],
    o,
    { requestId, reasonCode: "NOT_JUSTIFIED" },
  );
const dbCancel = (maker: Member, requestId: string, o: CallOpts = {}) =>
  govCall<DecisionRow>(
    maker,
    P_CANCEL,
    `SELECT * FROM billing.fin_gov_request_cancel($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid)`,
    (g, s, t) => [maker.userId, t, s, g, requestId],
    o,
    { requestId },
  );
const dbRevoke = (revoker: Member, assignmentId: string, o: CallOpts = {}) =>
  govCall<RevokeRow>(
    revoker,
    P_REVOKE,
    `SELECT * FROM billing.fin_gov_assignment_revoke($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6)`,
    (g, s, t) => [revoker.userId, t, s, g, assignmentId, "EMERGENCY_REVOCATION"],
    o,
    { assignmentId, reasonCode: "EMERGENCY_REVOCATION" },
  );

/** A committed PENDING request for `subject` (fresh maker unless given). */
async function pending(subject: Member, key = READ, maker?: Member) {
  const mk = maker ?? (await governor(G_REQ));
  const r = await dbCreate(mk, subject.membershipId, key);
  expect(r.code).toBe("OK");
  return { maker: mk, id: r.value!.request_id, hash: r.value!.details_hash };
}
/** A committed GOVERNED assignment of `key` to `subject` through the real workflow (fresh maker + checker). */
async function governed(subject: Member, key = READ) {
  const p = await pending(subject, key);
  const checker = await governor(G_APPROVE);
  const a = await dbApprove(checker, p.id, p.hash);
  expect(a.code).toBe("OK");
  expect(a.value).toMatchObject({ request_id: p.id, status: "APPROVED" });
  return { ...p, checker, assignmentId: a.value!.assignment_id as string };
}

const requestRow = (id: string) => fix.financialPermissionRequest.findUniqueOrThrow({ where: { id } });
const assignmentRow = (id: string) => fix.financialPermissionAssignment.findUniqueOrThrow({ where: { id } });
const assignmentsOf = (membershipId: string) => fix.financialPermissionAssignment.findMany({ where: { membershipId }, orderBy: { createdAt: "asc" } });
const eventsOfRequest = (requestId: string) => fix.financialPermissionEvent.findMany({ where: { requestId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
const eventsOfAssignment = (assignmentId: string) =>
  fix.financialPermissionEvent.findMany({ where: { assignmentId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
const requestsBy = (requesterUserId: string) => fix.financialPermissionRequest.count({ where: { requesterUserId } });
const denied = async (actorUserId: string) =>
  (await fix.financialAuditEvent.findMany({ where: { actorUserId, decision: "DENIED" }, orderBy: { createdAt: "asc" } })).map((d) => d.reasonCode);

/** Effective billing.account.read of a PLATFORM member as the DATABASE sees it (definer read → helper). "OK" or "RD001". */
const dbCanRead = (m: Member) =>
  app
    .$queryRawUnsafe(`SELECT count(*)::int AS n FROM billing.billing_account_read_list($1::uuid,$2::uuid,'PLATFORM',NULL::uuid,NULL,NULL,NULL,1)`, m.userId, m.tenantId)
    .then(
      () => "OK",
      (e) => sqlstate(e),
    );

// ---------------------------------------------------------------- HTTP helpers
const H = (m: Member) => ({ Authorization: `Bearer ${m.token}` });
const httpGet = (m: Member, path: string) => request(http).get(path).set(H(m));
/** The step-up purpose + operation details of a governance POST (ADR-0025 I4), derived from its path and body. */
function governanceOperation(path: string, body: Record<string, unknown>): { purpose: string; details: Record<string, unknown> } {
  if (path === REQ_URL) {
    const { subjectMembershipId, permissionKey, reasonCode, justification, idempotencyKey } = body;
    return { purpose: P_REQ, details: { subjectMembershipId, permissionKey, reasonCode, justification, idempotencyKey } };
  }
  const m = /\/([^/]+)\/(approve|reject|cancel|revoke)$/.exec(path);
  if (!m) throw new Error(`governanceOperation: unexpected path ${path}`);
  const [, id, action] = m;
  if (action === "approve") return { purpose: P_APPROVE, details: { requestId: id, expectedDetailsHash: body.expectedDetailsHash } };
  if (action === "reject") return { purpose: P_REJECT, details: { requestId: id, reasonCode: body.reasonCode } };
  if (action === "cancel") return { purpose: P_CANCEL, details: { requestId: id } };
  return { purpose: P_REVOKE, details: { assignmentId: id, reasonCode: body.reasonCode } };
}
/**
 * POST a governance action. Unless the test supplies its own `stepUpAttestation`, the presented grant is bound to
 * this exact operation and the authn attestation is attached (test/step-up-attestation-fixture.ts).
 */
async function httpPost(m: Member, path: string, body: Record<string, unknown>) {
  let sent = body;
  if (!("stepUpAttestation" in body)) {
    const op = governanceOperation(path, body);
    const attestation = await bindStepUp(fix, m, op.purpose, body.stepUpGrantId, op.details);
    if (attestation) sent = { ...body, stepUpAttestation: attestation };
  }
  return request(http).post(path).set(H(m)).send(sent);
}
const createBody = (subjectMembershipId: string, permissionKey: string, stepUpGrantId: string, over: Record<string, unknown> = {}) => ({
  subjectMembershipId,
  permissionKey,
  reasonCode: "OPERATIONAL_NEED",
  justification: "Needs read access for the reconciliation rota",
  idempotencyKey: idem(),
  stepUpGrantId,
  ...over,
});
const platformRead = (m: Member) => httpGet(m, "/v1/platform/billing-accounts?limit=1");

beforeAll(async () => {
  nest = await createApp();
  await nest.init();
  // CI-FLAKE (S6-D1 ECONNRESET): listen ONCE on an ephemeral loopback port. This suite fires
  // concurrent HTTP requests; supertest against a non-listening server opens and closes a
  // listener per request, which can reset in-flight connections (same fix as S6-D1 / S8).
  await nest.listen(0, "127.0.0.1");
  http = nest.getHttpServer();
  tokens = nest.get(TokenService);
  await Promise.all([app.$connect(), authn.$connect(), finance.$connect()]);
  // Preconditions (read-only): the catalogue rows this suite relies on exist.
  const keys = await fix.permission.findMany({ where: { key: { in: [...GOVERNANCE_KEYS, ...OPERATIONAL_KEYS] } }, select: { key: true } });
  expect(keys.map((k) => k.key).sort(), "Permission rows for every governed key must be seeded").toEqual([...GOVERNANCE_KEYS, ...OPERATIONAL_KEYS].sort());
  fx.P = await tenant("PLATFORM");
  fx.P2 = await tenant("PLATFORM");
  fx.C = await tenant("CUSTOMER");
}, 60_000);

afterAll(async () => {
  await Promise.all([app.$disconnect(), authn.$disconnect(), finance.$disconnect()]);
  await nest.close();
});

// =================================================================== 1. valid workflow
describe("maker-checker workflow (ADR-0024 G5/G7)", () => {
  it("[1] valid workflow end to end (HTTP + real TOTP step-up): create → approve → ACTIVE GOVERNED assignment the subject can use; events recorded", async () => {
    const maker = await governor(G_REQ);
    const checker = await governor(G_APPROVE);
    const subject = await member();
    expect((await platformRead(subject)).status).toBe(403);
    expect(await dbCanRead(subject)).toBe("RD001");

    const draft = createBody(subject.membershipId, READ, "");
    const s1 = await httpGrant(maker, P_REQ, governanceOperation(REQ_URL, draft).details);
    const g1 = s1.grantId;
    const created = await httpPost(maker, REQ_URL, { ...draft, stepUpGrantId: g1, stepUpAttestation: s1.attestation });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({ status: "PENDING", replayed: false });
    expect(created.body.detailsHash).toMatch(/^v1:[0-9a-f]{64}$/);
    const ttlH = (new Date(created.body.expiresAt).getTime() - Date.now()) / 3_600_000;
    expect(ttlH).toBeGreaterThan(23.9);
    expect(ttlH).toBeLessThanOrEqual(24.01);
    expect(JSON.stringify(created.body)).not.toMatch(/stepUp|idempotency/i);

    const s2 = await httpGrant(checker, P_APPROVE, { requestId: created.body.id, expectedDetailsHash: created.body.detailsHash });
    const g2 = s2.grantId;
    const approved = await httpPost(checker, `${REQ_URL}/${created.body.id}/approve`, {
      expectedDetailsHash: created.body.detailsHash,
      stepUpGrantId: g2,
      stepUpAttestation: s2.attestation,
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body).toMatchObject({ id: created.body.id, status: "APPROVED" });
    const assignmentId = approved.body.assignmentId as string;

    const req = await requestRow(created.body.id);
    expect(req).toMatchObject({
      status: "APPROVED", requesterUserId: maker.userId, requesterMembershipId: maker.membershipId, requestStepUpGrantId: g1,
      subjectMembershipId: subject.membershipId, subjectUserId: subject.userId, subjectTenantId: fx.P, permissionKey: READ,
      decidedByUserId: checker.userId, decidedByMembershipId: checker.membershipId, decisionStepUpGrantId: g2, assignmentId,
    });
    expect(await assignmentRow(assignmentId)).toMatchObject({
      membershipId: subject.membershipId, userId: subject.userId, tenantId: fx.P, permissionKey: READ, kind: "GOVERNED", status: "ACTIVE", requestId: req.id,
    });
    const ev = await eventsOfRequest(req.id);
    expect(ev.map((e) => e.eventType).sort()).toEqual(["ASSIGNMENT_GRANTED", "REQUEST_APPROVED", "REQUEST_CREATED"]);
    expect(ev.find((e) => e.eventType === "REQUEST_CREATED")).toMatchObject({ actorKind: "USER", actorUserId: maker.userId, stepUpGrantId: g1 });
    expect(ev.find((e) => e.eventType === "ASSIGNMENT_GRANTED")).toMatchObject({ actorKind: "USER", actorUserId: checker.userId, stepUpGrantId: g2, assignmentId });
    expect(await consumedAt(g1)).not.toBeNull();
    expect(await consumedAt(g2)).not.toBeNull();

    // The subject now holds the key — in the database helper and through the HTTP route.
    expect(await dbCanRead(subject)).toBe("OK");
    expect((await platformRead(subject)).status).toBe(200);
  });

  it("reject and cancel complete the state machine (DB + HTTP), each with its event; the maker alone may cancel (FG023)", async () => {
    const subject = await member();
    const p1 = await pending(subject, READ);
    const checker = await governor(G_APPROVE);
    const g = await grant(checker, P_REJECT);
    const rej = await httpPost(checker, `${REQ_URL}/${p1.id}/reject`, { reasonCode: "NOT_JUSTIFIED", stepUpGrantId: g });
    expect(rej.status, JSON.stringify(rej.body)).toBe(200);
    expect(rej.body).toEqual({ id: p1.id, status: "REJECTED" });
    expect((await eventsOfRequest(p1.id)).map((e) => e.eventType)).toEqual(["REQUEST_CREATED", "REQUEST_REJECTED"]);
    expect(await requestRow(p1.id)).toMatchObject({ decidedByUserId: checker.userId, decisionReasonCode: "NOT_JUSTIFIED", assignmentId: null });
    expect((await dbReject(checker, p1.id)).code).toBe("FG015");
    // The subject cannot reject a request about themselves either (DB-level, FG020).
    const p3 = await pending(subject, "billing.audit.read");
    const subjectChecker = await member({ tenantId: fx.P2, keys: [G_APPROVE], userId: subject.userId });
    expect((await dbReject(subjectChecker, p3.id)).code).toBe("FG020");
    expect((await dbReject(checker, p3.id)).value).toMatchObject({ request_id: p3.id, status: "REJECTED" });

    const p2 = await pending(subject, "billing.lifecycle.read");
    const other = await governor(G_REQ);
    expect((await dbCancel(other, p2.id)).code).toBe("FG023");
    const og = await grant(other, P_CANCEL);
    const notMaker = await httpPost(other, `${REQ_URL}/${p2.id}/cancel`, { stepUpGrantId: og });
    expect(notMaker.status).toBe(403);
    expect(notMaker.body.code).toBe("not_requester");
    const c = await dbCancel(p2.maker, p2.id);
    expect(c).toMatchObject({ code: "OK", value: { request_id: p2.id, status: "CANCELLED" } });
    expect((await requestRow(p2.id)).decidedByUserId).toBe(p2.maker.userId);
    expect((await eventsOfRequest(p2.id)).map((e) => e.eventType)).toEqual(["REQUEST_CREATED", "REQUEST_CANCELLED"]);
    expect(await assignmentsOf(subject.membershipId)).toHaveLength(0);
  });
});

// =================================================================== 2-7. authority and separation of duties
describe("independent authorization of maker and checker", () => {
  it("[2] missing maker permission → FG002 / 403 permission_denied (DENIED audit), nothing written", async () => {
    const notMaker = await governor(G_APPROVE, G_REVOKE, G_READ);
    const subject = await member();
    expect((await dbCreate(notMaker, subject.membershipId, READ)).code).toBe("FG002");
    const g = await grant(notMaker, P_REQ);
    const res = await httpPost(notMaker, REQ_URL, createBody(subject.membershipId, READ, g));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("permission_denied");
    expect(await consumedAt(g)).toBeNull();
    expect(await requestsBy(notMaker.userId)).toBe(0);
    expect(await denied(notMaker.userId)).toEqual(["PERMISSION_DENIED"]);
  });

  it("[3] missing checker permission → FG002 / 403 permission_denied; the request stays PENDING", async () => {
    const subject = await member();
    const p = await pending(subject);
    const notChecker = await governor(G_REQ, G_REVOKE, G_READ);
    expect((await dbApprove(notChecker, p.id, p.hash)).code).toBe("FG002");
    const res = await httpPost(notChecker, `${REQ_URL}/${p.id}/approve`, { expectedDetailsHash: p.hash, stepUpGrantId: await grant(notChecker, P_APPROVE) });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("permission_denied");
    expect((await requestRow(p.id)).status).toBe("PENDING");
    expect(await assignmentsOf(subject.membershipId)).toHaveLength(0);
  });

  it("[4] self-approval (checker = requester) → FG020 / 403 separation_of_duties", async () => {
    const both = await governor(G_REQ, G_APPROVE);
    const subject = await member();
    const p = await pending(subject, READ, both);
    expect((await dbApprove(both, p.id, p.hash)).code).toBe("FG020");
    const res = await httpPost(both, `${REQ_URL}/${p.id}/approve`, { expectedDetailsHash: p.hash, stepUpGrantId: await grant(both, P_APPROVE) });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("separation_of_duties");
    expect((await requestRow(p.id)).status).toBe("PENDING");
  });

  it("[5a] indirect self-granting: a request whose subject is the requester → FG020 / 403", async () => {
    const maker = await governor(G_REQ);
    expect((await dbCreate(maker, maker.membershipId, READ)).code).toBe("FG020");
    // Another membership of the SAME user (second platform tenant) is still self-granting.
    const sameUserOther = await member({ tenantId: fx.P2, userId: maker.userId });
    expect((await dbCreate(maker, sameUserOther.membershipId, READ)).code).toBe("FG020");
    const res = await httpPost(maker, REQ_URL, createBody(maker.membershipId, READ, await grant(maker, P_REQ)));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("separation_of_duties");
    expect(await requestsBy(maker.userId)).toBe(0);
  });

  it("[5b] indirect self-granting: the checker is the subject → FG020", async () => {
    const subjectChecker = await governor(G_APPROVE);
    const p = await pending(subjectChecker, READ);
    expect((await dbApprove(subjectChecker, p.id, p.hash)).code).toBe("FG020");
    expect((await requestRow(p.id)).status).toBe("PENDING");
    expect(await assignmentsOf(subjectChecker.membershipId).then((a) => a.filter((x) => x.permissionKey === READ))).toHaveLength(0);
  });

  it("[5c] reciprocal grant: a checker cannot approve for a maker who requested authority for the checker → FG021 / 403 reciprocal_grant", async () => {
    const m1 = await governor(G_REQ);
    const c = await governor(G_APPROVE);
    await pending(c, READ, m1); // m1 → authority for c (PENDING)
    const s = await member();
    const p = await pending(s, READ, m1); // m1 → authority for s
    expect((await dbApprove(c, p.id, p.hash)).code).toBe("FG021");
    const res = await httpPost(c, `${REQ_URL}/${p.id}/approve`, { expectedDetailsHash: p.hash, stepUpGrantId: await grant(c, P_APPROVE) });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("reciprocal_grant");
    // An independent checker may approve the same request.
    const independent = await governor(G_APPROVE);
    expect((await dbApprove(independent, p.id, p.hash)).code).toBe("OK");
  });

  it("[6] unauthorized delegation: holding every operational billing.* key (no governance key) cannot request, approve or revoke", async () => {
    const holder = await member();
    for (const k of OPERATIONAL_KEYS) await governed(holder, k);
    expect((await assignmentsOf(holder.membershipId)).filter((a) => a.status === "ACTIVE")).toHaveLength(OPERATIONAL_KEYS.length);
    const subject = await member();
    expect((await dbCreate(holder, subject.membershipId, PROVISION)).code).toBe("FG002");
    const p = await pending(subject, PROVISION);
    expect((await dbApprove(holder, p.id, p.hash)).code).toBe("FG002");
    const victim = await governed(await member(), READ);
    expect((await dbRevoke(holder, victim.assignmentId)).code).toBe("FG002");
    const res = await httpPost(holder, REQ_URL, createBody(subject.membershipId, READ, await grant(holder, P_REQ)));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("permission_denied");
    expect((await httpPost(holder, `${REQ_URL}/${p.id}/approve`, { expectedDetailsHash: p.hash, stepUpGrantId: await grant(holder, P_APPROVE) })).status).toBe(403);
    expect((await requestRow(p.id)).status).toBe("PENDING");
    expect((await assignmentRow(victim.assignmentId)).status).toBe("ACTIVE");
  });

  it("[7] wildcard / role exclusion: owner `*` plus a custom role holding EVERY billing.* key grants no governance or operational key (TenantGuard, helper, functions, routes)", async () => {
    const w = await member({ systemRoles: ["owner"], rolePerms: [...GOVERNANCE_KEYS, ...OPERATIONAL_KEYS] });
    const ctx = await httpGet(w, "/v1/me/context");
    expect(ctx.status).toBe(200);
    expect((ctx.body.permissions as string[]).filter((k) => k.startsWith("billing."))).toEqual([]);
    expect(ctx.body.permissions).toContain("member.read"); // ordinary keys keep the role path
    expect(await dbCanRead(w)).toBe("RD001");
    expect((await platformRead(w)).status).toBe(403);
    const subject = await member();
    expect((await dbCreate(w, subject.membershipId, READ)).code).toBe("FG002");
    const p = await pending(subject);
    expect((await dbApprove(w, p.id, p.hash)).code).toBe("FG002");
    const res = await httpPost(w, REQ_URL, createBody(subject.membershipId, READ, await grant(w, P_REQ)));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("permission_denied");
    expect((await httpGet(w, REQ_URL)).status).toBe(403);
    expect((await httpGet(w, ASSIGN_URL)).status).toBe(403);
  });
});

// =================================================================== 8-9. actor and subject eligibility
describe("actor tenant and subject eligibility", () => {
  it("[8a] cross-tenant: a maker that is not in a PLATFORM tenant → FG001 / 403 platform_required; a claimed foreign platform tenant → FG001", async () => {
    const customerMaker = await member({ tenantId: fx.C, keys: [G_REQ] });
    const subject = await member();
    expect((await dbCreate(customerMaker, subject.membershipId, READ)).code).toBe("FG001");
    const res = await httpPost(customerMaker, REQ_URL, createBody(subject.membershipId, READ, await grant(customerMaker, P_REQ)));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("platform_required");
    // A real platform governor claiming a platform tenant it is not a member of.
    const maker = await governor(G_REQ);
    const g = await grant(maker, P_REQ);
    expect((await dbCreate(maker, subject.membershipId, READ, { grantId: g, actorTenantId: fx.P2 })).code).toBe("FG001");
    expect(await requestsBy(customerMaker.userId)).toBe(0);
    expect(await requestsBy(maker.userId)).toBe(0);
  });

  it("[8b] subject tenant type not allowed by policy (billing.account.provision for a CUSTOMER membership) → FG011 / 422 subject_ineligible", async () => {
    const maker = await governor(G_REQ);
    const customerSubject = await member({ tenantId: fx.C });
    expect((await dbCreate(maker, customerSubject.membershipId, PROVISION)).code).toBe("FG011");
    const res = await httpPost(maker, REQ_URL, createBody(customerSubject.membershipId, PROVISION, await grant(maker, P_REQ)));
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("subject_ineligible");
    // Control: the policy allows billing.account.read for a CUSTOMER membership.
    expect((await dbCreate(maker, customerSubject.membershipId, READ)).code).toBe("OK");
  });

  it("[9] invalid target membership: suspended / soft-deleted / non-MFA / disabled user / nonexistent → FG011; also re-validated at approval", async () => {
    const maker = await governor(G_REQ);
    const suspended = await member();
    await fix.membership.update({ where: { id: suspended.membershipId }, data: { status: "SUSPENDED" } });
    const deleted = await member();
    await fix.membership.update({ where: { id: deleted.membershipId }, data: { deletedAt: new Date() } });
    const noMfa = await member({ mfa: false });
    const disabled = await member();
    await fix.user.update({ where: { id: disabled.userId }, data: { status: "DISABLED" } });
    for (const [label, id] of [["suspended", suspended.membershipId], ["deleted", deleted.membershipId], ["noMfa", noMfa.membershipId], ["disabled", disabled.membershipId], ["nonexistent", NONE]]) {
      expect((await dbCreate(maker, id, READ)).code, label).toBe("FG011");
    }
    const res = await httpPost(maker, REQ_URL, createBody(NONE, READ, await grant(maker, P_REQ)));
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("subject_ineligible");
    expect(await requestsBy(maker.userId)).toBe(0);
    // Eligible at creation, suspended before approval → FG011 at approval.
    const later = await member();
    const p = await pending(later);
    await fix.membership.update({ where: { id: later.membershipId }, data: { status: "SUSPENDED" } });
    expect((await dbApprove(await governor(G_APPROVE), p.id, p.hash)).code).toBe("FG011");
    expect((await requestRow(p.id)).status).toBe("PENDING");
  });
});

// =================================================================== 10. expiry
describe("expiry (ADR-0024 G6)", () => {
  it("[10] the TTL is fixed at 24 h, cannot be changed even by the owner (FG092), and the sweep is bounded and leaves live requests PENDING", async () => {
    const subject = await member();
    const p = await pending(subject);
    const row = await requestRow(p.id);
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(24 * 3_600_000);
    // Nobody can back-date a request to make it expire.
    expect(await probe(fix, `UPDATE "FinancialPermissionRequest" SET "expiresAt" = now() - interval '1 hour' WHERE "id" = $1::uuid`, p.id)).toBe("FG092");
    expect(await probe(finance, `UPDATE "FinancialPermissionRequest" SET "expiresAt" = now() WHERE "id" = $1::uuid`, p.id)).toBe("42501");
    // The sweep: bounded arguments (FG005), finance-only (42501 for the general runtime).
    for (const bad of [0, 1001]) expect(await probe(finance, `SELECT billing.fin_gov_expire_due($1::int)`, bad)).toBe("FG005");
    expect(await probe(app, `SELECT billing.fin_gov_expire_due(10)`)).toBe("42501");
    const dueBefore = await fix.financialPermissionRequest.findMany({ where: { status: "PENDING", expiresAt: { lte: new Date() } }, select: { id: true } });
    const swept = await inTx(finance, (tx) => tx.$queryRawUnsafe<Array<{ n: number }>>(`SELECT billing.fin_gov_expire_due(1000) AS n`));
    expect(swept.code).toBe("OK");
    expect(swept.value![0].n).toBeGreaterThanOrEqual(dueBefore.length > 1000 ? 1000 : dueBefore.length);
    expect((await requestRow(p.id)).status).toBe("PENDING");
    // Any genuinely due request (e.g. left PENDING by an earlier run more than 24 h ago) is now EXPIRED with a SYSTEM event.
    for (const d of dueBefore.slice(0, 20)) {
      expect((await requestRow(d.id)).status).toBe("EXPIRED");
      expect((await eventsOfRequest(d.id)).filter((e) => e.eventType === "REQUEST_EXPIRED")).toMatchObject([{ actorKind: "SYSTEM", reasonCode: "REQUEST_TTL_ELAPSED" }]);
    }
  });
});

// =================================================================== 11-12. step-up
describe("step-up grants (FG003)", () => {
  it("[11a] a reused grant is refused: FG003 without re-consumption, SG002 on re-consumption, 403 step_up_required over HTTP", async () => {
    const maker = await governor(G_REQ);
    const g = await grant(maker, P_REQ);
    // ADR-0026 F8 (RR-2): the grant is bound to exactly the first request.
    const s1 = (await member()).membershipId;
    const k1 = idem();
    await bindStepUp(fix, maker, P_REQ, g, {
      subjectMembershipId: s1, permissionKey: READ, reasonCode: "OPERATIONAL_NEED",
      justification: "E2E governance justification", idempotencyKey: k1,
    });
    expect((await dbCreate(maker, s1, READ, { grantId: g, idem: k1 })).code).toBe("OK");
    expect((await dbCreate(maker, (await member()).membershipId, READ, { grantId: g, consume: false })).code).toBe("FG003");
    expect((await dbCreate(maker, (await member()).membershipId, READ, { grantId: g })).code).toBe("SG002");
    const res = await httpPost(maker, REQ_URL, createBody((await member()).membershipId, READ, g));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("step_up_required");
    expect(await requestsBy(maker.userId)).toBe(1);
    // A grant never consumed in the calling transaction is refused too.
    expect((await dbCreate(maker, (await member()).membershipId, READ, { consume: false })).code).toBe("FG003");
  });

  it("[11b] an expired grant is refused over HTTP (StepUpConsumer.consume in the financial service) and its consumption rolls back", async () => {
    const maker = await governor(G_REQ);
    const g = await grant(maker, P_REQ, { lifetimeSeconds: 1 });
    await sleep(1_500);
    const res = await httpPost(maker, REQ_URL, createBody((await member()).membershipId, READ, g));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("step_up_required");
    expect(await consumedAt(g)).toBeNull();
    expect(await requestsBy(maker.userId)).toBe(0);
  });

  it("[11c] an expired grant is refused by the database itself (SG004 at consumption, 20261130210200)", async () => {
    const maker = await governor(G_REQ);
    const g = await grant(maker, P_REQ, { lifetimeSeconds: 1 });
    await sleep(1_500);
    // The financial identity stamps consumedAt itself (bypassing StepUpConsumer) — always rolled back.
    // The StepUpGrant expiry guard refuses the consumption before the definer runs.
    const r = await dbCreate(maker, (await member()).membershipId, READ, { grantId: g, rollback: true });
    expect(r.code).toBe("SG004");
    expect(await consumedAt(g)).toBeNull();
    expect(await requestsBy(maker.userId)).toBe(0);
  });

  it("[12] cross-session substitution, another purpose and another user's grant → FG003 / 403 step_up_required", async () => {
    const maker = await governor(G_REQ);
    const sessionB = await fix.session.create({ data: { userId: maker.userId, tenantId: fx.P, expiresAt: new Date(Date.now() + 86_400_000) } });
    const subject = await member();
    // A grant of session A used with session B.
    expect((await dbCreate(maker, subject.membershipId, READ, { sessionId: sessionB.id })).code).toBe("FG003");
    // Another purpose.
    expect((await dbCreate(maker, subject.membershipId, READ, { grantId: await grant(maker, P_APPROVE) })).code).toBe("FG003");
    // Another user's grant (same purpose).
    const other = await governor(G_REQ);
    expect((await dbCreate(maker, subject.membershipId, READ, { grantId: await grant(other, P_REQ) })).code).toBe("FG003");
    // HTTP: the session-B token presenting a session-A grant; a wrong-purpose grant.
    const tokenB = tokens.signAccess(maker.userId, sessionB.id, fx.P).accessToken;
    const gA = await grant(maker, P_REQ);
    const bodyB = createBody(subject.membershipId, READ, gA);
    // The attestation is for session B (the caller); the grant row is bound to session A → refused at consumption.
    const attB = await bindStepUp(fix, { userId: maker.userId, sessionId: sessionB.id, tenantId: fx.P }, P_REQ, gA, governanceOperation(REQ_URL, bodyB).details);
    const resB = await request(http).post(REQ_URL).set("Authorization", `Bearer ${tokenB}`).send({ ...bodyB, stepUpAttestation: attB });
    expect(resB.status).toBe(403);
    expect(resB.body.code).toBe("step_up_required");
    expect(await consumedAt(gA)).toBeNull();
    const resP = await httpPost(maker, REQ_URL, createBody(subject.membershipId, READ, await grant(maker, P_CANCEL)));
    expect(resP.status).toBe(403);
    expect(resP.body.code).toBe("step_up_required");
    expect(await requestsBy(maker.userId)).toBe(0);
  });
});

// =================================================================== 13-15. decision-time revalidation and races
describe("decision-time revalidation and concurrency", () => {
  it("[13] revoked requester: the maker loses billing.governance.request (or its membership) after creation → FG022 / 409 requester_ineligible", async () => {
    const s1 = await member();
    const p1 = await pending(s1);
    await revokeFixtureAssignments(fix, p1.maker.membershipId, p1.maker.userId, [G_REQ]);
    const checker = await governor(G_APPROVE);
    expect((await dbApprove(checker, p1.id, p1.hash)).code).toBe("FG022");
    const res = await httpPost(checker, `${REQ_URL}/${p1.id}/approve`, { expectedDetailsHash: p1.hash, stepUpGrantId: await grant(checker, P_APPROVE) });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("requester_ineligible");
    const s2 = await member();
    const p2 = await pending(s2);
    await fix.membership.update({ where: { id: p2.maker.membershipId }, data: { status: "SUSPENDED" } });
    expect((await dbApprove(checker, p2.id, p2.hash)).code).toBe("FG022");
    expect((await requestRow(p1.id)).status).toBe("PENDING");
    expect((await requestRow(p2.id)).status).toBe("PENDING");
  });

  it("[14] revoked checker: the checker's approve assignment is revoked → FG002 / 403", async () => {
    const s = await member();
    const p = await pending(s);
    const checker = await governor(G_APPROVE);
    await revokeFixtureAssignments(fix, checker.membershipId, checker.userId, [G_APPROVE]);
    expect((await dbApprove(checker, p.id, p.hash)).code).toBe("FG002");
    const res = await httpPost(checker, `${REQ_URL}/${p.id}/approve`, { expectedDetailsHash: p.hash, stepUpGrantId: await grant(checker, P_APPROVE) });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("permission_denied");
    expect((await requestRow(p.id)).status).toBe("PENDING");
  });

  it("[15a] duplicate approval → FG015 / 409 already_decided; a stale details hash → FG016 / 409 stale_approval", async () => {
    const s = await member();
    const p = await pending(s);
    const c1 = await governor(G_APPROVE);
    const c2 = await governor(G_APPROVE);
    expect((await dbApprove(c1, p.id, `v1:${"0".repeat(64)}`)).code).toBe("FG016");
    const stale = await httpPost(c1, `${REQ_URL}/${p.id}/approve`, { expectedDetailsHash: `v1:${"1".repeat(64)}`, stepUpGrantId: await grant(c1, P_APPROVE) });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("stale_approval");
    expect((await dbApprove(c1, p.id, p.hash)).code).toBe("OK");
    expect((await dbApprove(c2, p.id, p.hash)).code).toBe("FG015");
    expect((await dbApprove(c1, p.id, p.hash)).code).toBe("FG015");
    const res = await httpPost(c2, `${REQ_URL}/${p.id}/approve`, { expectedDetailsHash: p.hash, stepUpGrantId: await grant(c2, P_APPROVE) });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("already_decided");
    expect((await assignmentsOf(s.membershipId)).filter((a) => a.status === "ACTIVE")).toHaveLength(1);
  });

  it("[15b] concurrent approval by two checkers in parallel transactions: exactly one APPROVED + one ACTIVE assignment; the waiter gets FG015", async () => {
    const s = await member();
    const p = await pending(s);
    const c1 = await governor(G_APPROVE);
    const c2 = await governor(G_APPROVE);
    let approvedInTx1!: () => void;
    const tx1Approved = new Promise<void>((r) => (approvedInTx1 = r));
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const first = dbApprove(c1, p.id, p.hash, {
      then: async () => {
        approvedInTx1();
        await held; // keep the request row locked until the second approval is waiting on it
      },
    });
    await tx1Approved;
    let secondDone = false;
    const second = dbApprove(c2, p.id, p.hash).then((r) => {
      secondDone = true;
      return r;
    });
    await sleep(500);
    expect(secondDone).toBe(false); // blocked on the FOR UPDATE row lock
    release();
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.code).toBe("OK");
    expect(r2.code).toBe("FG015");
    expect((await requestRow(p.id))).toMatchObject({ status: "APPROVED", decidedByUserId: c1.userId });
    const active = (await assignmentsOf(s.membershipId)).filter((a) => a.status === "ACTIVE");
    expect(active).toHaveLength(1);
    expect((await eventsOfRequest(p.id)).filter((e) => e.eventType === "REQUEST_APPROVED")).toHaveLength(1);
  });

  it("[15c] concurrent approval over HTTP: one 200, one 409 already_decided (or 503 busy), one assignment", async () => {
    const s = await member();
    const p = await pending(s);
    const c1 = await governor(G_APPROVE);
    const c2 = await governor(G_APPROVE);
    const [g1, g2] = await Promise.all([grant(c1, P_APPROVE), grant(c2, P_APPROVE)]);
    const results = await Promise.all([
      httpPost(c1, `${REQ_URL}/${p.id}/approve`, { expectedDetailsHash: p.hash, stepUpGrantId: g1 }),
      httpPost(c2, `${REQ_URL}/${p.id}/approve`, { expectedDetailsHash: p.hash, stepUpGrantId: g2 }),
    ]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses[0]).toBe(200);
    expect([409, 503]).toContain(statuses[1]);
    expect((await assignmentsOf(s.membershipId)).filter((a) => a.status === "ACTIVE")).toHaveLength(1);
    // The loser's grant consumption rolled back.
    expect([await consumedAt(g1), await consumedAt(g2)].filter((c) => c !== null)).toHaveLength(1);
  });
});

// =================================================================== 16-17. immutability and audit atomicity
describe("immutability and audit atomicity (FG090..FG096)", () => {
  it("[16] request binding cannot be mutated after submission: owner FG092, finance / app / authn 42501; no deletes (FG091)", async () => {
    const s = await member();
    const p = await pending(s);
    const other = await member();
    for (const set of [`"subjectMembershipId" = '${other.membershipId}'::uuid`, `"permissionKey" = 'billing.audit.read'`, `"justification" = 'rewritten justification'`, `"status" = 'APPROVED'`]) {
      expect(await probe(fix, `UPDATE "FinancialPermissionRequest" SET ${set} WHERE "id" = $1::uuid`, p.id), set).toBe("FG092");
    }
    expect(await probe(fix, `DELETE FROM "FinancialPermissionRequest" WHERE "id" = $1::uuid`, p.id)).toBe("FG091");
    for (const c of [finance, app, authn]) {
      expect(await probe(c, `UPDATE "FinancialPermissionRequest" SET "permissionKey" = 'billing.audit.read' WHERE "id" = $1::uuid`, p.id)).toBe("42501");
    }
    // Assignments: owner may only revoke — binding immutable (FG094), no restoration (FG093), no delete (FG091).
    const a = await governed(await member());
    expect(await probe(fix, `UPDATE "FinancialPermissionAssignment" SET "membershipId" = $2::uuid WHERE "id" = $1::uuid`, a.assignmentId, other.membershipId)).toBe("FG094");
    expect(await probe(fix, `UPDATE "FinancialPermissionAssignment" SET "kind" = 'BOOTSTRAP' WHERE "id" = $1::uuid`, a.assignmentId)).toBe("FG094");
    expect(await probe(fix, `DELETE FROM "FinancialPermissionAssignment" WHERE "id" = $1::uuid`, a.assignmentId)).toBe("FG091");
    const revoked = await governed(await member());
    expect((await dbRevoke(await governor(G_REVOKE), revoked.assignmentId)).code).toBe("OK");
    expect(
      await probe(fix, `UPDATE "FinancialPermissionAssignment" SET "status" = 'ACTIVE', "revokedAt" = NULL, "revokedByUserId" = NULL, "revocationKind" = NULL, "revocationReasonCode" = NULL WHERE "id" = $1::uuid`, revoked.assignmentId),
    ).toBe("FG093");
    // Events: append-only for everyone; TRUNCATE refused.
    const ev = (await eventsOfRequest(p.id))[0];
    expect(await probe(fix, `UPDATE "FinancialPermissionEvent" SET "reasonCode" = 'TAMPERED' WHERE "id" = $1::uuid`, ev.id)).toBe("FG091");
    expect(await probe(fix, `DELETE FROM "FinancialPermissionEvent" WHERE "id" = $1::uuid`, ev.id)).toBe("FG091");
    expect(await probe(fix, `TRUNCATE "FinancialPermissionEvent"`)).toBe("FG091");
    expect((await requestRow(p.id))).toMatchObject({ status: "PENDING", subjectMembershipId: s.membershipId, permissionKey: READ });
    expect((await eventsOfRequest(p.id))[0].reasonCode).toBe(ev.reasonCode);
  });

  it("[17] audit atomicity: an assignment change without its event cannot commit (FG090) and nothing persists; a rolled-back approval leaves no trace", async () => {
    const m = await member();
    // Forced at statement time.
    const forced = await inTx(
      fix,
      (tx) =>
        tx.$executeRawUnsafe(
          `INSERT INTO "FinancialPermissionAssignment" ("membershipId","userId","tenantId","permissionId","permissionKey","kind")
           SELECT m."id", m."userId", m."tenantId", p."id", p."key", 'FIXTURE' FROM "Membership" m, "Permission" p WHERE m."id" = $1::uuid AND p."key" = $2`,
          m.membershipId,
          G_READ,
        ),
      true,
    );
    expect(forced.code).toBe("FG090");
    // At COMMIT (the normal path): the commit is refused.
    const committed = await inTx(fix, (tx) =>
      tx.$executeRawUnsafe(
        `INSERT INTO "FinancialPermissionAssignment" ("membershipId","userId","tenantId","permissionId","permissionKey","kind")
         SELECT m."id", m."userId", m."tenantId", p."id", p."key", 'FIXTURE' FROM "Membership" m, "Permission" p WHERE m."id" = $1::uuid AND p."key" = $2`,
        m.membershipId,
        G_READ,
      ),
    );
    expect(committed.code).not.toBe("OK");
    expect(await assignmentsOf(m.membershipId)).toHaveLength(0);
    // A revocation without its event is refused the same way.
    const held = await member({ keys: [G_READ] });
    const revokeNoEvent = await inTx(
      fix,
      (tx) =>
        tx.$executeRawUnsafe(
          `UPDATE "FinancialPermissionAssignment" SET "status" = 'REVOKED', "revokedAt" = now(), "revokedByUserId" = "userId", "revocationKind" = 'MANUAL', "revocationReasonCode" = 'NO_EVENT' WHERE "membershipId" = $1::uuid`,
          held.membershipId,
        ),
      true,
    );
    expect(revokeNoEvent.code).toBe("FG090");
    expect((await assignmentsOf(held.membershipId))[0].status).toBe("ACTIVE");
    // A successful approval whose transaction is then rolled back leaves no assignment, no event, a PENDING request and an unspent grant.
    const s = await member();
    const p = await pending(s);
    const checker = await governor(G_APPROVE);
    const g = await grant(checker, P_APPROVE);
    const rolled = await dbApprove(checker, p.id, p.hash, {
      grantId: g,
      then: async () => {
        throw new Error("caller fails after the approval");
      },
    });
    expect(rolled.code).not.toBe("OK");
    expect((await requestRow(p.id)).status).toBe("PENDING");
    expect(await assignmentsOf(s.membershipId)).toHaveLength(0);
    expect((await eventsOfRequest(p.id)).map((e) => e.eventType)).toEqual(["REQUEST_CREATED"]);
    expect(await consumedAt(g)).toBeNull();
  });
});

// =================================================================== 18-19. revocation
describe("revocation", () => {
  it("[18a] authorized revocation is immediate: helper false and HTTP 403 at once; ASSIGNMENT_REVOKED event; a second revoke → 409 already_decided", async () => {
    const subject = await member();
    const a = await governed(subject, READ);
    expect(await dbCanRead(subject)).toBe("OK");
    expect((await platformRead(subject)).status).toBe(200);
    const revoker = await governor(G_REVOKE);
    const g = await grant(revoker, P_REVOKE);
    const res = await httpPost(revoker, `${ASSIGN_URL}/${a.assignmentId}/revoke`, { reasonCode: "EMERGENCY_REVOCATION", stepUpGrantId: g });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ id: a.assignmentId, status: "REVOKED" });
    expect(await dbCanRead(subject)).toBe("RD001");
    expect((await platformRead(subject)).status).toBe(403);
    expect(await assignmentRow(a.assignmentId)).toMatchObject({ status: "REVOKED", revokedByUserId: revoker.userId, revocationKind: "MANUAL", revocationReasonCode: "EMERGENCY_REVOCATION" });
    expect((await eventsOfAssignment(a.assignmentId)).find((e) => e.eventType === "ASSIGNMENT_REVOKED")).toMatchObject({
      actorKind: "USER", actorUserId: revoker.userId, stepUpGrantId: g, reasonCode: "EMERGENCY_REVOCATION", requestId: a.id,
    });
    const again = await httpPost(revoker, `${ASSIGN_URL}/${a.assignmentId}/revoke`, { reasonCode: "EMERGENCY_REVOCATION", stepUpGrantId: await grant(revoker, P_REVOKE) });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("already_decided");
    expect((await dbRevoke(revoker, NONE)).code).toBe("FG014");
  });

  it("[18b] auto-revocation on membership suspension; re-activating the membership does NOT restore authority", async () => {
    const subject = await member();
    const a = await governed(subject, READ);
    expect((await platformRead(subject)).status).toBe(200);
    const upd = (status: "ACTIVE" | "SUSPENDED") =>
      app.$transaction(async (tx) => {
        await tx.$queryRawUnsafe(`SELECT set_config('app.tenant_id', $1, true)`, subject.tenantId);
        return tx.$executeRawUnsafe(`UPDATE "Membership" SET "status" = $2::"MembershipStatus", "updatedAt" = now() WHERE "id" = $1::uuid`, subject.membershipId, status);
      }, TX);
    expect(await upd("SUSPENDED")).toBe(1);
    expect(await upd("ACTIVE")).toBe(1);
    expect(await assignmentRow(a.assignmentId)).toMatchObject({ status: "REVOKED", revocationKind: "MEMBERSHIP_INACTIVE" });
    expect(await dbCanRead(subject)).toBe("RD001");
    expect((await platformRead(subject)).status).toBe(403);
    // Restoration needs a new governed request.
    await governed(subject, READ);
    expect((await platformRead(subject)).status).toBe(200);
  });

  it("[19] unauthorized revocation (no billing.governance.revoke) → FG002 / 403; the assignment stays ACTIVE", async () => {
    const subject = await member();
    const a = await governed(subject, READ);
    const noRevoke = await governor(G_REQ, G_APPROVE, G_READ);
    expect((await dbRevoke(noRevoke, a.assignmentId)).code).toBe("FG002");
    const res = await httpPost(noRevoke, `${ASSIGN_URL}/${a.assignmentId}/revoke`, { reasonCode: "EMERGENCY_REVOCATION", stepUpGrantId: await grant(noRevoke, P_REVOKE) });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("permission_denied");
    expect((await assignmentRow(a.assignmentId)).status).toBe("ACTIVE");
    expect(await dbCanRead(subject)).toBe("OK");
  });
});

// =================================================================== 20-22. identities and bootstrap
describe("database identities (ADR-0024 G10) and bootstrap restrictions", () => {
  it("[20] direct DB bypass: app / authn / finance DML on the four tables → 42501; app reads only 4 assignment columns; app / authn cannot EXECUTE fin_gov_*", async () => {
    for (const [label, c] of [["app", app], ["authn", authn], ["finance", finance]] as const) {
      for (const t of TABLES) {
        expect(await probe(c, `INSERT INTO "${t}" DEFAULT VALUES`), `${label} INSERT ${t}`).toBe("42501");
        expect(await probe(c, `UPDATE "${t}" SET "createdAt" = "createdAt" WHERE false`), `${label} UPDATE ${t}`).toBe("42501");
        expect(await probe(c, `DELETE FROM "${t}" WHERE false`), `${label} DELETE ${t}`).toBe("42501");
      }
    }
    expect(await probe(app, `SELECT "id","membershipId","permissionKey","status" FROM "FinancialPermissionAssignment" LIMIT 1`)).toBe("OK");
    for (const col of ["kind", "userId", "tenantId", "requestId", "revokedByUserId"]) {
      expect(await probe(app, `SELECT "${col}" FROM "FinancialPermissionAssignment" LIMIT 1`), col).toBe("42501");
    }
    for (const t of ["FinancialPermissionPolicy", "FinancialPermissionRequest", "FinancialPermissionEvent"]) {
      expect(await probe(app, `SELECT 1 FROM "${t}" LIMIT 1`), t).toBe("42501");
    }
    for (const t of TABLES) expect(await probe(authn, `SELECT 1 FROM "${t}" LIMIT 1`), t).toBe("42501");
    for (const t of TABLES) expect(await probe(finance, `SELECT 1 FROM "${t}" LIMIT 1`), t).toBe("OK");
    const calls = [
      `SELECT * FROM billing.fin_gov_request_create(NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL)`,
      `SELECT * FROM billing.fin_gov_request_approve(NULL,NULL,NULL,NULL,NULL,NULL)`,
      `SELECT * FROM billing.fin_gov_request_reject(NULL,NULL,NULL,NULL,NULL,NULL)`,
      `SELECT * FROM billing.fin_gov_request_cancel(NULL,NULL,NULL,NULL,NULL)`,
      `SELECT * FROM billing.fin_gov_assignment_revoke(NULL,NULL,NULL,NULL,NULL,NULL)`,
      `SELECT billing.fin_gov_expire_due(1)`,
    ];
    for (const c of [app, authn]) for (const sql of calls) expect(await probe(c, sql), sql).toBe("42501");
    // finance can execute the entry points (argument check FG005) but none of the internal helpers.
    for (const sql of calls.slice(0, 5)) expect(await probe(finance, sql), sql).toBe("FG005");
    for (const sql of [
      `SELECT billing.fin_gov_actor_check(NULL,NULL,NULL,NULL,NULL,NULL)`,
      `SELECT billing.fin_gov_subject_valid(NULL,NULL)`,
      `SELECT billing.fin_gov_expire_locked(NULL)`,
      `SELECT billing.fin_gov_revoke_for(ARRAY[]::uuid[], 'MANUAL')`,
    ]) {
      for (const c of [app, authn, finance]) expect(await probe(c, sql), sql).toBe("42501");
    }
  });

  it("[21] cross-role SET ROLE refusal: no runtime identity can assume telvyn_fin_gov / telvyn_ledger_fn / telvyn_migrator", async () => {
    for (const [label, c] of [["app", app], ["authn", authn], ["finance", finance]] as const) {
      for (const target of ["telvyn_fin_gov", "telvyn_ledger_fn", "telvyn_migrator"]) {
        expect(await probe(c, `SET LOCAL ROLE ${target}`), `${label} → ${target}`).toBe("42501");
      }
    }
    const r = await fix.$queryRawUnsafe<Array<{ login: boolean; members: number }>>(
      `SELECT r.rolcanlogin AS login, (SELECT count(*)::int FROM pg_auth_members m WHERE m.roleid = r.oid) AS members FROM pg_roles r WHERE r.rolname = 'telvyn_fin_gov'`,
    );
    expect(r[0]).toEqual({ login: false, members: 0 });
  });

  it("[22] bootstrap restrictions: runtime BOOTSTRAP insert refused; owner BOOTSTRAP of an operational key violates the CHECK; owner GOVERNED → FG092; FIXTURE needs the marker (FG095)", async () => {
    const m = await member();
    const ins = (kind: string, key: string, withEvent = true) => async (tx: Tx) => {
      const r = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `INSERT INTO "FinancialPermissionAssignment" ("membershipId","userId","tenantId","permissionId","permissionKey","kind")
         SELECT m."id", m."userId", m."tenantId", p."id", p."key", $3 FROM "Membership" m, "Permission" p WHERE m."id" = $1::uuid AND p."key" = $2 RETURNING "id"`,
        m.membershipId,
        key,
        kind,
      );
      if (withEvent) {
        await tx.$executeRawUnsafe(
          `INSERT INTO "FinancialPermissionEvent" ("eventType","assignmentId","actorKind","permissionKey","subjectMembershipId","reasonCode")
           VALUES ('ASSIGNMENT_GRANTED',$1::uuid,'OWNER',$2,$3::uuid,'E2E_PROBE')`,
          r[0].id,
          key,
          m.membershipId,
        );
      }
      return "OK";
    };
    for (const c of [app, authn, finance]) expect((await inTx(c, ins("BOOTSTRAP", G_APPROVE), true)).code).toBe("42501");
    const scope = await inTx(fix, ins("BOOTSTRAP", PROVISION), true);
    expect(scope.code).toBe("23514");
    expect((await inTx(fix, ins("GOVERNED", READ), true)).code).toBe("FG092");
    // Positive control (rolled back): an owner BOOTSTRAP of a governance key with its event satisfies every commit-time check.
    expect((await inTx(fix, ins("BOOTSTRAP", G_APPROVE), true)).code).toBe("OK");
    // FIXTURE is gated on the admin-set DATABASE marker (20261130210300, L3): clearing or forging the SESSION value
    // changes nothing (rolled back; the database-level marker itself is untouched). FG095 fires only on a database
    // without the marker, which drift G-R7 also refuses.
    const sessionCleared = await inTx(
      fix,
      async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL telvyn.e2e_instance = ''`);
        return ins("FIXTURE", G_READ)(tx);
      },
      true,
    );
    expect(sessionCleared.code).toBe("OK");
    const def = await fix.$queryRawUnsafe<Array<{ d: string }>>(`SELECT pg_get_functiondef('billing.fin_gov_assignment_guard()'::regprocedure) AS d`);
    expect(def[0].d).toMatch(/telvyn\.e2e_instance/);
    expect(def[0].d).toMatch(/pg_db_role_setting/);
    expect(def[0].d).not.toMatch(/current_setting\('telvyn\.e2e_instance'/);
    expect(def[0].d).toMatch(/FG095/);
    expect(await assignmentsOf(m.membershipId)).toHaveLength(0);
  });
});

// =================================================================== security-review hardening (20261130210300)
// SR-M3c (helper re-checks FinancialPermissionPolicy.allowedTenantTypes at use time) is SOURCE-INSPECTED and
// drift-pinned (G-R9): no test identity can both change the policy and run a runtime read in one transaction.
describe("security-review hardening (ADR-0024 security review M1/M3/L1)", () => {
  it("[SR-M1] a step-up grant issued after the consuming transaction began cannot be consumed (SG004)", async () => {
    const maker = await governor(G_REQ);
    const r = await inTx(
      finance,
      async (tx) => {
        await tx.$queryRawUnsafe(`SELECT 1`); // the transaction (and its transaction_timestamp) is now open
        await sleep(50);
        const g = await grant(maker, P_REQ); // issued by telvyn_authn on another connection, after BEGIN
        await tx.$executeRawUnsafe(`UPDATE "StepUpGrant" SET "consumedAt" = now() WHERE "id" = $1::uuid`, g);
        return "OK";
      },
      true,
    );
    expect(r.code).toBe("SG004");
  });

  it("[SR-M3a] the general runtime cannot change a tenant's type (AZ012); the owner can", async () => {
    const t = await tenant("CUSTOMER");
    const viaApp = await inTx(app, async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "Tenant" SET "type" = 'PLATFORM' WHERE "id" = $1::uuid`, t);
      return "OK";
    }, true);
    expect(viaApp.code).toBe("AZ012");
    // Renaming stays allowed for the runtime (the guard is scoped to the type column).
    const rename = await inTx(app, async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "Tenant" SET "name" = 'renamed' WHERE "id" = $1::uuid`, t);
      return "OK";
    }, true);
    expect(rename.code).toBe("OK");
    const viaOwner = await inTx(fix, async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "Tenant" SET "type" = 'RESELLER' WHERE "id" = $1::uuid`, t);
      return "OK";
    }, true);
    expect(viaOwner.code).toBe("OK");
  });

  it("[SR-M3b] a tenant leaving ACTIVE revokes its assignments (TENANT_INACTIVE, SYSTEM event); re-activation restores nothing", async () => {
    const t = await tenant("CUSTOMER");
    const holder = await member({ tenantId: t, keys: [READ] });
    // Effective authority as the DATABASE sees it: the runtime's TENANT-scope definer read (helper-gated).
    const helper = () =>
      app
        .$queryRawUnsafe(`SELECT count(*)::int AS n FROM billing.billing_account_read_list($1::uuid,$2::uuid,'TENANT',NULL::uuid,NULL,NULL,NULL,1)`, holder.userId, t)
        .then(
          () => true,
          (e) => (sqlstate(e) === "RD001" ? false : Promise.reject(e)),
        );
    expect(await helper()).toBe(true);
    await app.$executeRawUnsafe(`UPDATE "Tenant" SET "status" = 'SUSPENDED' WHERE "id" = $1::uuid`, t);
    const [a] = await assignmentsOf(holder.membershipId);
    expect(a.status).toBe("REVOKED");
    expect(a.revocationKind).toBe("TENANT_INACTIVE");
    const ev = await eventsOfAssignment(a.id);
    expect(ev.some((e) => e.eventType === "ASSIGNMENT_REVOKED" && e.actorKind === "SYSTEM")).toBe(true);
    await app.$executeRawUnsafe(`UPDATE "Tenant" SET "status" = 'ACTIVE' WHERE "id" = $1::uuid`, t);
    expect((await assignmentsOf(holder.membershipId))[0].status).toBe("REVOKED");
    expect(await helper()).toBe(false);
  });

  it("[SR-L1] one revoke step-up grant revokes at most one assignment (unique per grant)", async () => {
    const revoker = await governor(G_REVOKE);
    const h1 = await member({ keys: [READ] });
    const h2 = await member({ keys: [READ] });
    const [a1] = await assignmentsOf(h1.membershipId);
    const [a2] = await assignmentsOf(h2.membershipId);
    const g = await grant(revoker, P_REVOKE);
    // ADR-0026 F8 (RR-2): bound to the first revocation; the second call reaches the per-grant
    // uniqueness inside the core before the wrapper's digest check.
    await bindStepUp(fix, revoker, P_REVOKE, g, { assignmentId: a1.id, reasonCode: "EMERGENCY_REVOCATION" });
    const r = await dbRevoke(revoker, a1.id, {
      grantId: g,
      rollback: true,
      then: async (tx) => {
        await tx.$queryRawUnsafe(
          `SELECT * FROM billing.fin_gov_assignment_revoke($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,'EMERGENCY_REVOCATION')`,
          revoker.userId, revoker.tenantId, revoker.sessionId, g, a2.id);
      },
    });
    expect(r.code).toBe("23505");
    expect((await assignmentsOf(h1.membershipId))[0].status).toBe("ACTIVE");
    expect((await assignmentsOf(h2.membershipId))[0].status).toBe("ACTIVE");
  });
});

// =================================================================== 23-25. policy, idempotency, auto-revoke
describe("policy, idempotency and automatic revocation", () => {
  it("[23] OWNER_ONLY governance keys (and unknown keys) cannot be requested via the workflow → FG010 / 422 permission_not_grantable", async () => {
    const maker = await governor(G_REQ);
    const subject = await member();
    for (const k of [...GOVERNANCE_KEYS, "billing.unknown.key"]) {
      expect((await dbCreate(maker, subject.membershipId, k)).code, k).toBe("FG010");
    }
    const res = await httpPost(maker, REQ_URL, createBody(subject.membershipId, G_APPROVE, await grant(maker, P_REQ)));
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("permission_not_grantable");
    expect(await requestsBy(maker.userId)).toBe(0);
  });

  it("[24] idempotency: same key + same body replays (replayed=true, 200); different body → FG006 / 409; a second pending request → FG013 / 409; already held → FG012", async () => {
    const maker = await governor(G_REQ);
    const subject = await member();
    const k = idem();
    const first = await dbCreate(maker, subject.membershipId, READ, { idem: k });
    expect(first.value).toMatchObject({ status: "PENDING", replayed: false });
    const replay = await dbCreate(maker, subject.membershipId, READ, { idem: k });
    expect(replay.value).toMatchObject({ request_id: first.value!.request_id, details_hash: first.value!.details_hash, replayed: true });
    expect((await dbCreate(maker, subject.membershipId, READ, { idem: k, justification: "A different justification text" })).code).toBe("FG006");
    expect((await dbCreate(maker, subject.membershipId, READ)).code).toBe("FG013");
    // HTTP.
    const s2 = await member();
    const body = createBody(s2.membershipId, READ, await grant(maker, P_REQ));
    const h1 = await httpPost(maker, REQ_URL, body);
    expect(h1.status).toBe(201);
    const h2 = await httpPost(maker, REQ_URL, { ...body, stepUpGrantId: await grant(maker, P_REQ) });
    expect(h2.status).toBe(200);
    expect(h2.body).toMatchObject({ id: h1.body.id, replayed: true });
    const h3 = await httpPost(maker, REQ_URL, { ...body, reasonCode: "OTHER_REASON", stepUpGrantId: await grant(maker, P_REQ) });
    expect(h3.status).toBe(409);
    expect(h3.body.code).toBe("idempotency_conflict");
    const h4 = await httpPost(maker, REQ_URL, createBody(s2.membershipId, READ, await grant(maker, P_REQ)));
    expect(h4.status).toBe(409);
    expect(h4.body.code).toBe("request_conflict");
    expect(await fix.financialPermissionRequest.count({ where: { subjectMembershipId: s2.membershipId } })).toBe(1);
    // Already held.
    const holder = await member();
    await governed(holder, READ);
    expect((await dbCreate(maker, holder.membershipId, READ)).code).toBe("FG012");
    const h5 = await httpPost(maker, REQ_URL, createBody(holder.membershipId, READ, await grant(maker, P_REQ)));
    expect(h5.status).toBe(409);
    expect(h5.body.code).toBe("already_assigned");
  });

  it("[25] auto-revoke: membership suspension (app), user disable (app) and MFA disable (authn) each revoke ACTIVE assignments with a SYSTEM event", async () => {
    const cases: Array<[string, (m: Member) => Promise<number>]> = [
      ["MEMBERSHIP_INACTIVE", (m) => app.$executeRawUnsafe(`UPDATE "Membership" SET "status" = 'SUSPENDED', "updatedAt" = now() WHERE "id" = $1::uuid`, m.membershipId)],
      ["USER_INACTIVE", (m) => app.$executeRawUnsafe(`UPDATE "User" SET "status" = 'DISABLED', "updatedAt" = now() WHERE "id" = $1::uuid`, m.userId)],
      ["MFA_DISABLED", (m) => authn.$executeRawUnsafe(`UPDATE "User" SET "mfaEnabled" = false, "updatedAt" = now() WHERE "id" = $1::uuid`, m.userId)],
    ];
    for (const [kind, act] of cases) {
      const m = await member({ keys: [G_READ] });
      const g = await governed(m, READ);
      expect(await act(m), kind).toBe(1);
      const rows = await assignmentsOf(m.membershipId);
      expect(rows.map((r) => [r.permissionKey, r.status, r.revocationKind]).sort(), kind).toEqual([
        [READ, "REVOKED", kind],
        [G_READ, "REVOKED", kind],
      ]);
      for (const r of rows) {
        expect((await eventsOfAssignment(r.id)).find((e) => e.eventType === "ASSIGNMENT_REVOKED"), kind).toMatchObject({
          actorKind: "SYSTEM", actorUserId: null, stepUpGrantId: null, reasonCode: kind, subjectMembershipId: m.membershipId,
        });
      }
      expect((await eventsOfAssignment(g.assignmentId)).find((e) => e.eventType === "ASSIGNMENT_REVOKED")?.requestId).toBe(g.id);
    }
    // Soft delete of the membership too.
    const d = await member({ keys: [G_READ] });
    await fix.membership.update({ where: { id: d.membershipId }, data: { deletedAt: new Date() } });
    expect((await assignmentsOf(d.membershipId))[0]).toMatchObject({ status: "REVOKED", revocationKind: "MEMBERSHIP_INACTIVE" });
  });
});

// =================================================================== TB-RR-1 actor serialization
// ADR-0025 / migration 20261201090100: fin_gov_actor_check serializes with every
// revocation path of the ACTOR (user / membership / tenant advisory locks + FOR SHARE
// on the actor's governance assignment, VOLATILE re-read). Each test proves the
// ordering with DIRECT lock evidence (pg_blocking_pids names the other backend),
// not with timing: before 20261201090100 none of these waits existed.
function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
const backendPid = async (tx: Tx) => (await tx.$queryRawUnsafe<Array<{ pid: number }>>(`SELECT pg_backend_pid()::int AS pid`))[0].pid;
/** A distinct backend blocked specifically BY `blockerPid` (bounded poll; throws when none appears). */
async function waitForBlockedBy(blockerPid: number, timeoutMs = 8_000): Promise<{ pid: number; blockers: number[] }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await fix.$queryRawUnsafe<Array<{ pid: number; blockers: string | null }>>(
      `SELECT pid::int AS pid, array_to_string(pg_blocking_pids(pid), ',') AS blockers FROM pg_stat_activity WHERE pid <> pg_backend_pid()`,
    );
    const hit = rows
      .map((r) => ({ pid: r.pid, blockers: (r.blockers ?? "").split(",").filter(Boolean).map(Number) }))
      .find((r) => r.pid !== blockerPid && r.blockers.includes(blockerPid));
    if (hit) return hit;
    if (Date.now() >= deadline) throw new Error(`no backend observed blocked by pid ${blockerPid} within ${timeoutMs}ms`);
    await sleep(50);
  }
}
const suspendSql = `UPDATE "Membership" SET "status" = 'SUSPENDED', "updatedAt" = now() WHERE "id" = $1::uuid`;
const activeOf = async (membershipId: string, key?: string) =>
  (await assignmentsOf(membershipId)).filter((a) => a.status === "ACTIVE" && (key === undefined || a.permissionKey === key));

describe("TB-RR-1 governance actor serialization (approval vs revocation of the checker)", () => {
  it("[RACE-1] checker suspension uncommitted -> approval BLOCKS on it; suspension commits -> approval refused FG001, nothing granted", async () => {
    const s = await member();
    const p = await pending(s);
    const checker = await governor(G_APPROVE);
    const held = deferred<number>();
    const release = deferred();
    const suspension = app.$transaction(async (tx) => {
      const n = await tx.$executeRawUnsafe(suspendSql, checker.membershipId);
      held.resolve(await backendPid(tx));
      await release.promise;
      return n;
    }, TX);
    const suspPid = await held.promise;
    let approveDone = false;
    const approve = dbApprove(checker, p.id, p.hash).then((r) => ((approveDone = true), r));
    const blocked = await waitForBlockedBy(suspPid);
    expect(blocked.blockers).toContain(suspPid);
    expect(approveDone).toBe(false);
    release.resolve();
    expect(await suspension).toBe(1);
    expect((await approve).code).toBe("FG001");
    expect((await requestRow(p.id)).status).toBe("PENDING");
    expect(await activeOf(s.membershipId)).toHaveLength(0);
    expect((await eventsOfRequest(p.id)).filter((e) => e.eventType === "REQUEST_APPROVED")).toHaveLength(0);
  });

  it("[RACE-2] approval uncommitted -> checker suspension BLOCKS on it; approval commits first, then the suspension revokes the checker", async () => {
    const s = await member();
    const p = await pending(s);
    const checker = await governor(G_APPROVE);
    const held = deferred<number>();
    const release = deferred();
    const approve = dbApprove(checker, p.id, p.hash, {
      then: async (tx) => {
        held.resolve(await backendPid(tx));
        await release.promise;
      },
    });
    const approvePid = await held.promise;
    let suspDone = false;
    const suspension = app.$executeRawUnsafe(suspendSql, checker.membershipId).then((n) => ((suspDone = true), n));
    const blocked = await waitForBlockedBy(approvePid);
    expect(blocked.blockers).toContain(approvePid);
    expect(suspDone).toBe(false);
    release.resolve();
    expect((await approve).code).toBe("OK");
    expect(await suspension).toBe(1);
    // Totally ordered: the approval committed BEFORE the checker lost authority.
    expect(await activeOf(s.membershipId, READ)).toHaveLength(1);
    const checkerRows = await assignmentsOf(checker.membershipId);
    expect(checkerRows.map((r) => [r.permissionKey, r.status, r.revocationKind])).toEqual([[G_APPROVE, "REVOKED", "MEMBERSHIP_INACTIVE"]]);
    const approvedAt = (await eventsOfRequest(p.id)).find((e) => e.eventType === "REQUEST_APPROVED")!.createdAt;
    const revokedAt = (await eventsOfAssignment(checkerRows[0].id)).find((e) => e.eventType === "ASSIGNMENT_REVOKED")!.createdAt;
    expect(approvedAt.getTime()).toBeLessThanOrEqual(revokedAt.getTime());
  });

  it("[RACE-3] revocation of the checker's billing.governance.approve uncommitted -> approval BLOCKS (FOR SHARE); revocation commits -> FG002", async () => {
    const s = await member();
    const p = await pending(s);
    const checker = await governor(G_APPROVE);
    const revoker = await governor(G_REVOKE);
    const [checkerAssignment] = await activeOf(checker.membershipId, G_APPROVE);
    const held = deferred<number>();
    const release = deferred();
    const revoke = dbRevoke(revoker, checkerAssignment.id, {
      then: async (tx) => {
        held.resolve(await backendPid(tx));
        await release.promise;
      },
    });
    const revokePid = await held.promise;
    let approveDone = false;
    const approve = dbApprove(checker, p.id, p.hash).then((r) => ((approveDone = true), r));
    const blocked = await waitForBlockedBy(revokePid);
    expect(blocked.blockers).toContain(revokePid);
    expect(approveDone).toBe(false);
    release.resolve();
    expect((await revoke).code).toBe("OK");
    expect((await approve).code).toBe("FG002");
    expect((await requestRow(p.id)).status).toBe("PENDING");
    expect(await activeOf(s.membershipId)).toHaveLength(0);
  });

  it("[RACE-4] approval uncommitted -> revocation of the checker's authority BLOCKS on it; approval commits, then the revocation completes", async () => {
    const s = await member();
    const p = await pending(s);
    const checker = await governor(G_APPROVE);
    const revoker = await governor(G_REVOKE);
    const [checkerAssignment] = await activeOf(checker.membershipId, G_APPROVE);
    const held = deferred<number>();
    const release = deferred();
    const approve = dbApprove(checker, p.id, p.hash, {
      then: async (tx) => {
        held.resolve(await backendPid(tx));
        await release.promise;
      },
    });
    const approvePid = await held.promise;
    let revokeDone = false;
    const revoke = dbRevoke(revoker, checkerAssignment.id).then((r) => ((revokeDone = true), r));
    const blocked = await waitForBlockedBy(approvePid);
    expect(blocked.blockers).toContain(approvePid);
    expect(revokeDone).toBe(false);
    release.resolve();
    expect((await approve).code).toBe("OK");
    expect((await revoke).code).toBe("OK");
    expect(await activeOf(s.membershipId, READ)).toHaveLength(1);
    expect((await assignmentRow(checkerAssignment.id)).status).toBe("REVOKED");
  });

  it("[RACE-5] lock order (20261201090300): a concurrent governance action waits on the shared platform-tenant key HOLDING NO advisory lock — no cycle with subject locks (40P01) can form", async () => {
    const s1 = await member();
    const s2 = await member();
    const p1 = await pending(s1);
    const p2 = await pending(s2);
    const checkerA = await governor(G_APPROVE);
    const checkerB = await governor(G_APPROVE);
    const held = deferred<number>();
    const release = deferred();
    const first = dbApprove(checkerA, p1.id, p1.hash, {
      then: async (tx) => {
        held.resolve(await backendPid(tx));
        await release.promise;
      },
    });
    const firstPid = await held.promise;
    const second = dbApprove(checkerB, p2.id, p2.hash);
    const blocked = await waitForBlockedBy(firstPid);
    expect(blocked.blockers).toContain(firstPid);
    // Before 20261201090300 the waiter already held its own user + membership keys here
    // (the precondition of the A-approves-B / B-approves-A deadlock).
    const advisoryHeld = await fix.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT count(*)::int AS n FROM pg_locks WHERE pid = $1 AND locktype = 'advisory' AND granted`, blocked.pid);
    expect(advisoryHeld[0].n).toBe(0);
    release.resolve();
    expect((await first).code).toBe("OK");
    expect((await second).code).toBe("OK");
    expect(await activeOf(s1.membershipId, READ)).toHaveLength(1);
    expect(await activeOf(s2.membershipId, READ)).toHaveLength(1);
  });

  it("[RETRY-1] retries never duplicate: a replayed create adds no request or event; a repeated approval adds no assignment or event", async () => {
    const s = await member();
    const maker = await governor(G_REQ);
    const key = idem();
    const first = await dbCreate(maker, s.membershipId, READ, { idem: key });
    expect(first.code).toBe("OK");
    expect(first.value!.replayed).toBe(false);
    const requestId = first.value!.request_id;
    const eventsAfterCreate = (await eventsOfRequest(requestId)).length;
    const again = await dbCreate(maker, s.membershipId, READ, { idem: key });
    expect(again.code).toBe("OK");
    expect(again.value).toMatchObject({ request_id: requestId, replayed: true });
    expect(await requestsBy(maker.userId)).toBe(1);
    expect((await eventsOfRequest(requestId)).length).toBe(eventsAfterCreate);
    const checker = await governor(G_APPROVE);
    expect((await dbApprove(checker, requestId, first.value!.details_hash)).code).toBe("OK");
    const eventsAfterApprove = (await eventsOfRequest(requestId)).length;
    expect((await dbApprove(checker, requestId, first.value!.details_hash)).code).toBe("FG015");
    expect(await activeOf(s.membershipId, READ)).toHaveLength(1);
    expect((await assignmentsOf(s.membershipId)).length).toBe(1);
    expect((await eventsOfRequest(requestId)).length).toBe(eventsAfterApprove);
  });
});

// =================================================================== HTTP surface
describe("HTTP surface (contract)", () => {
  it("lists and reads with billing.governance.read (200); without it 403; unknown id 404; invalid bodies 400; unauthenticated 401", async () => {
    const reader = await governor(G_READ);
    const subject = await member();
    const p = await pending(subject);
    const list = await httpGet(reader, `${REQ_URL}?status=PENDING&limit=100`);
    expect(list.status).toBe(200);
    expect(Array.isArray(list.body.items)).toBe(true);
    for (const i of list.body.items) expect(i.status).toBe("PENDING");
    const one = await httpGet(reader, `${REQ_URL}/${p.id}`);
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({ id: p.id, status: "PENDING", subjectMembershipId: subject.membershipId, permissionKey: READ, detailsHash: p.hash });
    expect(JSON.stringify(one.body)).not.toMatch(/stepUp|idempotency/i);
    expect((await httpGet(reader, `${REQ_URL}/${NONE}`)).status).toBe(404);
    const held = await governed(await member(), READ);
    const assigns = await httpGet(reader, `${ASSIGN_URL}?userId=${held.checker.userId}`);
    expect(assigns.status).toBe(200);
    const bySubject = await httpGet(reader, `${ASSIGN_URL}?permissionKey=${READ}&status=ACTIVE&limit=100`);
    expect(bySubject.status).toBe(200);
    for (const i of bySubject.body.items) expect(i).toMatchObject({ permissionKey: READ, status: "ACTIVE" });
    expect((await httpGet(reader, `${REQ_URL}?limit=101`)).status).toBe(400);
    // Without the read key (even with every other governance key).
    const noRead = await governor(G_REQ, G_APPROVE, G_REVOKE);
    expect((await httpGet(noRead, REQ_URL)).status).toBe(403);
    expect((await httpGet(noRead, `${REQ_URL}/${p.id}`)).status).toBe(403);
    expect((await httpGet(noRead, ASSIGN_URL)).status).toBe(403);
    // Validation and authentication.
    const maker = await governor(G_REQ);
    const g = await grant(maker, P_REQ);
    for (const extra of [{ subjectUserId: subject.userId }, { justification: "short" }, { reasonCode: "lower_case" }, { permissionKey: "did.read" }]) {
      expect((await httpPost(maker, REQ_URL, createBody(subject.membershipId, READ, g, extra))).status, JSON.stringify(extra)).toBe(400);
    }
    expect(await consumedAt(g)).toBeNull();
    expect((await request(http).post(REQ_URL).send(createBody(subject.membershipId, READ, g))).status).toBe(401);
    expect((await request(http).get(REQ_URL)).status).toBe(401);
  });
});
