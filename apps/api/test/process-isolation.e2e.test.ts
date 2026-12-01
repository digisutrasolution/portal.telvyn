import "./e2e-guard"; // INC-DB-001B: two-stage target guard — must stay the FIRST import
import { fixturePrisma } from "./fixture-db";
/**
 * TB-RR-1 — process isolation (ADR-0025): three REAL processes.
 *
 * The general API, the authentication service and the financial service are
 * spawned as separate Node processes (`node -r @swc-node/register
 * src/<service>/main.ts`) from explicit, per-process environment maps — never
 * the test process's environment, and never TELVYN_INPROCESS_SERVICES — each
 * holding only its own database identity and keys (generated here, at runtime).
 * Probes:
 *   - boot: each process refuses another process's secret (exit ≠ 0) without
 *     printing the secret;
 *   - end to end: TOTP step-up through the API → authn issues a grant bound to the
 *     operation digest + a signed attestation → the API forwards the provisioning
 *     to finance, which verifies the attestation, consumes the grant and commits;
 *   - the evidence does not authorize a different operation; a forged attestation
 *     (another key) is refused;
 *   - the internal endpoints refuse a missing / foreign-key / wrong-audience /
 *     replayed caller assertion and an oversize body;
 *   - finance unavailable → the API answers 503 with Retry-After (never success).
 * Uses the E2E database identities only (AUTHN_/FINANCE_/DATABASE_URL); fixture
 * rows use a dedicated e-mail domain and are never deleted (RESTRICT FKs).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import path from "node:path";
import { generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { authenticator } from "otplib";
import { JwtService } from "@nestjs/jwt";

process.env.NODE_ENV = "test";
process.env.JWT_ACCESS_SECRET ??= "test-secret-test-secret-test-secret-42";
process.env.APP_ENCRYPTION_KEY ??= Buffer.alloc(32, 3).toString("base64");

import { encryptSecret } from "../src/common/crypto.util";
import { INTERNAL_ASSERTION_HEADER, signCallerAssertion } from "../src/common/internal/caller-assertion";
import { signStepUpAttestation } from "../src/common/internal/step-up-attestation";
import { operationDigest } from "../src/common/operation-digest";
import { grantFixtureAssignments } from "./financial-permission-fixture";

const fix = fixturePrisma;
const API_DIR = path.resolve(__dirname, "..");
const RUN = `pi-${Date.now().toString(36)}`;
let seq = 0;
const uniq = (p: string) => `${RUN}-${p}-${++seq}`;
const key = () => `${RUN}-idem-${++seq}-${randomBytes(4).toString("hex")}`;
const PURPOSE = "billing_account.provision";
const PERM = "billing.account.provision";
const KID = "pi-e2e-1";

const env = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required for process-isolation.e2e`);
  return v;
};

// ---- runtime-generated key material (never written anywhere) ----------------------------
const caller = generateKeyPairSync("ed25519");
const attestation = generateKeyPairSync("ed25519");
const pem = (k: KeyObject) => k.export({ format: "pem", type: k.type === "private" ? "pkcs8" : "spki" }).toString();
const MFA_KEY = randomBytes(32).toString("base64");

/** OS variables a Node child needs on every platform; nothing application-specific. */
function baseEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]) {
    const v = process.env[k];
    if (v) out[k] = v;
  }
  return out;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      const port = typeof a === "object" && a ? a.port : 0;
      s.close(() => resolve(port));
    });
  });
}

interface Proc {
  child: ChildProcess;
  output: () => string;
  exited: Promise<number | null>;
}

function start(service: "api" | "authn" | "finance", vars: Record<string, string>): Proc {
  const child = spawn(process.execPath, ["-r", "@swc-node/register", service === "api" ? "src/main.ts" : `src/${service}/main.ts`], {
    cwd: API_DIR,
    env: { ...baseEnv(), ...vars },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let out = "";
  child.stdout?.on("data", (d: Buffer) => (out += d.toString("utf8")));
  child.stderr?.on("data", (d: Buffer) => (out += d.toString("utf8")));
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  return { child, output: () => out, exited };
}

async function waitHealthy(url: string, proc: Proc, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.child.exitCode !== null) throw new Error(`${url}: process exited early (${proc.child.exitCode}): ${proc.output().slice(-1500)}`);
    try {
      const r = await fetch(`${url}/healthz`);
      if (r.status === 200) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${url} did not become healthy`);
}

async function stop(p: Proc | undefined): Promise<void> {
  if (!p || p.child.exitCode !== null) return;
  p.child.kill();
  await Promise.race([p.exited, new Promise((r) => setTimeout(r, 5_000))]);
}

// ---- per-process environments ---------------------------------------------------------------
const ports = { api: 0, authn: 0, finance: 0 };
const url = (s: keyof typeof ports) => `http://127.0.0.1:${ports[s]}`;

const authnEnv = (): Record<string, string> => ({
  NODE_ENV: "test",
  AUTHN_PORT: String(ports.authn),
  AUTHN_BIND_HOST: "127.0.0.1",
  AUTHN_DATABASE_URL: env("AUTHN_DATABASE_URL"),
  MFA_ENCRYPTION_KEY: MFA_KEY,
  // Fixture TOTP secrets are legacy APP_ENCRYPTION_KEY ciphertext (documented migration window, ADR-0025 I5).
  MFA_LEGACY_DECRYPTION_KEY: env("APP_ENCRYPTION_KEY"),
  ATTESTATION_SIGNING_KEY: pem(attestation.privateKey),
  ATTESTATION_KEY_ID: KID,
  API_CALLER_PUBLIC_KEY: pem(caller.publicKey),
});
const financeEnv = (): Record<string, string> => ({
  NODE_ENV: "test",
  FINANCE_PORT: String(ports.finance),
  FINANCE_BIND_HOST: "127.0.0.1",
  FINANCE_DATABASE_URL: env("FINANCE_DATABASE_URL"),
  ATTESTATION_PUBLIC_KEY: pem(attestation.publicKey),
  ATTESTATION_KEY_ID: KID,
  API_CALLER_PUBLIC_KEY: pem(caller.publicKey),
});
const apiEnv = (): Record<string, string> => ({
  NODE_ENV: "test",
  API_PORT: String(ports.api),
  DATABASE_URL: env("DATABASE_URL"),
  REDIS_URL: env("REDIS_URL"),
  JWT_ACCESS_SECRET: env("JWT_ACCESS_SECRET"),
  APP_ENCRYPTION_KEY: env("APP_ENCRYPTION_KEY"),
  AUTHN_SERVICE_URL: url("authn"),
  FINANCE_SERVICE_URL: url("finance"),
  API_CALLER_SIGNING_KEY: pem(caller.privateKey),
});

let api: Proc | undefined;
let authn: Proc | undefined;
let finance: Proc | undefined;

// ---- fixtures ----------------------------------------------------------------------------------
const jwt = new JwtService({
  secret: env("JWT_ACCESS_SECRET"),
  signOptions: { issuer: "telvyn-api", audience: "telvyn-portal" },
});

interface Actor {
  userId: string;
  tenantId: string;
  sessionId: string;
  secret: string;
  token: string;
  step: number;
}

async function platformActor(): Promise<Actor> {
  const secret = authenticator.generateSecret();
  const user = await fix.user.create({
    data: {
      email: `${uniq("u")}@process-isolation.test`,
      passwordHash: "x",
      status: "ACTIVE",
      mfaEnabled: true,
      mfaSecretEnc: encryptSecret(secret, env("APP_ENCRYPTION_KEY")),
    },
  });
  const tenant = await fix.tenant.create({ data: { slug: uniq("p"), name: "pi", type: "PLATFORM", status: "ACTIVE" } });
  const m = await fix.membership.create({ data: { userId: user.id, tenantId: tenant.id, status: "ACTIVE" } });
  await grantFixtureAssignments(fix, m.id, [PERM]);
  const session = await fix.session.create({ data: { userId: user.id, tenantId: tenant.id, expiresAt: new Date(Date.now() + 86_400_000) } });
  const token = jwt.sign({ sub: user.id, sid: session.id, tid: tenant.id, purpose: "access" }, { expiresIn: 900 });
  return { userId: user.id, tenantId: tenant.id, sessionId: session.id, secret, token, step: 0 };
}

const customer = async () => (await fix.tenant.create({ data: { slug: uniq("c"), name: "pi", type: "CUSTOMER", status: "ACTIVE" } })).id;

/** A fresh TOTP code (strictly increasing steps: the replay guard accepts each step once). */
const nextCode = (a: Actor) => authenticator.clone({ epoch: Date.now() + a.step++ * 30_000 }).generate(a.secret);

async function apiPost(a: Actor, p: string, body: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(`${url("api")}${p}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${a.token}`, ...headers },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    json = { raw: text };
  }
  return { status: r.status, body: json, headers: r.headers };
}

async function stepUp(a: Actor, operation: Record<string, unknown>) {
  const r = await apiPost(a, "/v1/auth/step-up", { purpose: PURPOSE, operation, code: nextCode(a) });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return { grantId: r.body.grantId as string, attestation: r.body.attestation as string };
}

/** Call an internal finance operation directly (as an attacker or the real api would). */
async function internalCall(base: string, op: string, body: string, assertion: string | null) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (assertion !== null) headers[INTERNAL_ASSERTION_HEADER] = assertion;
  const r = await fetch(`${base}/internal/v1/${op}`, { method: "POST", headers, body });
  return r.status;
}

beforeAll(async () => {
  ports.api = await freePort();
  ports.authn = await freePort();
  ports.finance = await freePort();
  authn = start("authn", authnEnv());
  finance = start("finance", financeEnv());
  api = start("api", apiEnv());
  await Promise.all([waitHealthy(url("authn"), authn), waitHealthy(url("finance"), finance), waitHealthy(url("api"), api)]);
}, 120_000);

afterAll(async () => {
  await Promise.all([stop(api), stop(authn), stop(finance)]);
}, 30_000);

describe("boot isolation (ADR-0025 I1/I2)", () => {
  const cases: Array<[string, "api" | "authn" | "finance", () => Record<string, string>, string, string]> = [
    ["authn refuses the general runtime credential", "authn", authnEnv, "DATABASE_URL", "postgresql://foreign:secret-value-1@127.0.0.1:1/x"],
    ["finance refuses the TOTP key", "finance", financeEnv, "MFA_ENCRYPTION_KEY", Buffer.alloc(32, 9).toString("base64")],
    ["finance refuses the attestation SIGNING key", "finance", financeEnv, "ATTESTATION_SIGNING_KEY", "secret-value-3"],
    ["the api refuses the financial credential", "api", apiEnv, "FINANCE_DATABASE_URL", "postgresql://foreign:secret-value-4@127.0.0.1:1/x"],
    ["the api refuses the in-process test topology flag outside its harness", "api", apiEnv, "TELVYN_INPROCESS_SERVICES", "1"],
  ];
  for (const [label, service, vars, name, value] of cases) {
    it(label, async () => {
      const p = start(service, { ...vars(), [name]: value, ...(service === "api" ? { NODE_ENV: "development" } : {}) });
      const code = await Promise.race([p.exited, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 45_000))]);
      if (code === "timeout") await stop(p);
      expect(code).not.toBe("timeout");
      expect(code).not.toBe(0);
      // authn / finance report through their bootstrap ("failed to start"); the api refuses while its
      // modules load (ConfigError) — either way a non-zero exit naming the variable, never its value.
      expect(p.output()).toMatch(/failed to start|refusing to start|TELVYN_INPROCESS_SERVICES/);
      expect(p.output()).toContain(name);
      expect(p.output()).not.toContain(value.length > 2 ? value : "\u0000");
    }, 60_000);
  }
});

describe("end to end across three processes (ADR-0025 I3/I4/I7)", () => {
  it("step-up through the api → authn attestation → finance provisions exactly the attested operation once", async () => {
    const a = await platformActor();
    const target = await customer();
    const idem = key();
    const operation = { targetTenantId: target, currency: "USD", label: "Isolated", isDefault: false, idempotencyKey: idem };
    const s = await stepUp(a, operation);
    const row = await fix.stepUpGrant.findUniqueOrThrow({ where: { id: s.grantId } });
    expect(row.operationDigest).toBe(operationDigest(PURPOSE, operation));

    const body = { targetTenantId: target, currency: "USD", label: "Isolated", stepUpGrantId: s.grantId, stepUpAttestation: s.attestation };
    // The evidence for "Isolated" does not authorize "Other" (digest recomputed by finance).
    const other = await apiPost(a, "/v1/platform/billing-accounts", { ...body, label: "Other" }, { "idempotency-key": idem });
    expect(other.status).toBe(403);
    expect(JSON.stringify(other.body)).toMatch(/valid step-up grant/);
    expect((await fix.stepUpGrant.findUniqueOrThrow({ where: { id: s.grantId } })).consumedAt).toBeNull();

    const ok = await apiPost(a, "/v1/platform/billing-accounts", body, { "idempotency-key": idem });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body).toMatchObject({ tenantId: target, label: "Isolated", replayed: false });
    expect((await fix.stepUpGrant.findUniqueOrThrow({ where: { id: s.grantId } })).consumedAt).not.toBeNull();
    // Financial audit by finance, operational telemetry by the api.
    expect(await fix.financialAuditEvent.count({ where: { actorUserId: a.userId, decision: "ALLOWED", operation: PURPOSE } })).toBe(1);
    expect(await fix.auditLog.count({ where: { actorId: a.userId, action: "billing_account.provisioned" } })).toBe(1);

    // Single use: the same evidence again is refused.
    const again = await apiPost(a, "/v1/platform/billing-accounts", { ...body, label: "Again" }, { "idempotency-key": key() });
    expect(again.status).toBe(403);
  }, 60_000);

  it("an attestation signed with any other key is refused and the grant stays unconsumed", async () => {
    const a = await platformActor();
    const target = await customer();
    const idem = key();
    const operation = { targetTenantId: target, currency: "USD", label: "Forged", isDefault: false, idempotencyKey: idem };
    const s = await stepUp(a, operation);
    const forgedKey = generateKeyPairSync("ed25519");
    const now = Math.floor(Date.now() / 1000);
    const forged = signStepUpAttestation(
      { sub: a.userId, sid: a.sessionId, tid: a.tenantId, pur: PURPOSE, od: operationDigest(PURPOSE, operation), gid: s.grantId, iat: now, exp: now + 300 },
      forgedKey.privateKey,
      KID,
    );
    const r = await apiPost(
      a,
      "/v1/platform/billing-accounts",
      { targetTenantId: target, currency: "USD", label: "Forged", stepUpGrantId: s.grantId, stepUpAttestation: forged },
      { "idempotency-key": idem },
    );
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.body)).toMatch(/valid step-up grant/);
    expect((await fix.stepUpGrant.findUniqueOrThrow({ where: { id: s.grantId } })).consumedAt).toBeNull();
    const [denied] = await fix.financialAuditEvent.findMany({ where: { actorUserId: a.userId, decision: "DENIED" } });
    expect(denied).toMatchObject({ reasonCode: "STEP_UP_REQUIRED" });
    expect(denied.details).toMatchObject({ actorVerified: false });
  }, 60_000);
});

describe("internal protocol (ADR-0025 I3)", () => {
  const OP = "billing_account.provision";
  const payload = JSON.stringify({ actor: { userId: randomUuid(), sessionId: randomUuid(), tenantId: randomUuid() }, request: {}, idempotencyKey: null, correlationId: null });

  it("refuses a missing assertion, a foreign key, a wrong audience or operation, and a replay", async () => {
    expect(await internalCall(url("finance"), OP, payload, null)).toBe(401);
    const foreign = generateKeyPairSync("ed25519");
    expect(await internalCall(url("finance"), OP, payload, signCallerAssertion({ iss: "api", aud: "finance", op: OP, body: payload }, foreign.privateKey))).toBe(401);
    expect(await internalCall(url("finance"), OP, payload, signCallerAssertion({ iss: "api", aud: "authn", op: OP, body: payload }, caller.privateKey))).toBe(401);
    expect(
      await internalCall(url("finance"), OP, payload, signCallerAssertion({ iss: "api", aud: "finance", op: "billing_account.transition", body: payload }, caller.privateKey)),
    ).toBe(401);
    // A genuine assertion for a tampered body.
    const genuine = signCallerAssertion({ iss: "api", aud: "finance", op: OP, body: payload }, caller.privateKey);
    expect(await internalCall(url("finance"), OP, `${payload} `, genuine)).toBe(401);
    // Accepted once (the strict body then fails validation: 400), refused on replay (401).
    expect(await internalCall(url("finance"), OP, payload, genuine)).toBe(400);
    expect(await internalCall(url("finance"), OP, payload, genuine)).toBe(401);
    // The authentication service rejects an assertion addressed to finance.
    const toFinance = signCallerAssertion({ iss: "api", aud: "finance", op: "mfa.verify_login", body: "{}" }, caller.privateKey);
    expect(await internalCall(url("authn"), "mfa.verify_login", "{}", toFinance)).toBe(401);
  });

  it("refuses an oversize body (413) before verifying anything", async () => {
    const big = JSON.stringify({ pad: "x".repeat(20_000) });
    expect(await internalCall(url("finance"), OP, big, signCallerAssertion({ iss: "api", aud: "finance", op: OP, body: big }, caller.privateKey))).toBe(413);
  });

  it("the internal services expose readiness against their own database identity", async () => {
    expect((await fetch(`${url("authn")}/readyz`)).status).toBe(200);
    expect((await fetch(`${url("finance")}/readyz`)).status).toBe(200);
  });
});

describe("dependency failure (ADR-0025 I9)", () => {
  it("finance unavailable → the api answers 503 with Retry-After and nothing is provisioned", async () => {
    const a = await platformActor();
    const target = await customer();
    const idem = key();
    const operation = { targetTenantId: target, currency: "USD", label: "Down", isDefault: false, idempotencyKey: idem };
    const s = await stepUp(a, operation);
    await stop(finance);
    const r = await apiPost(
      a,
      "/v1/platform/billing-accounts",
      { targetTenantId: target, currency: "USD", label: "Down", stepUpGrantId: s.grantId, stepUpAttestation: s.attestation },
      { "idempotency-key": idem },
    );
    expect(r.status).toBe(503);
    expect(r.headers.get("retry-after")).toBe("5");
    expect(await fix.billingAccount.count({ where: { tenantId: target } })).toBe(0);
    expect((await fix.stepUpGrant.findUniqueOrThrow({ where: { id: s.grantId } })).consumedAt).toBeNull();
    // No secret of any process ever reached its output.
    for (const p of [api, authn, finance]) {
      const out = p?.output() ?? "";
      for (const v of [env("DATABASE_URL"), env("AUTHN_DATABASE_URL"), env("FINANCE_DATABASE_URL"), MFA_KEY, env("JWT_ACCESS_SECRET")]) {
        expect(out.includes(v)).toBe(false);
      }
      expect(out).not.toContain("PRIVATE KEY");
    }
  }, 60_000);
});

function randomUuid(): string {
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
