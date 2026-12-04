import "../e2e-guard"; // INC-DB-001B: two-stage target guard — must stay the FIRST import
import { API_PORT, API_URL, WEB_PORT, WEB_URL } from "./web-acceptance-env"; // before any app module
import { fixturePrisma } from "../fixture-db";
/**
 * Browser acceptance harness (WS-D, WEB-E2E-001; docs/launch/WS-D-PLAYWRIGHT-LANE.md).
 *
 * Runs ONLY in the guarded lane (vitest.web-acceptance.config.ts: Gate A + Gate B +
 * exclusive run lease, worker fence), so the browser suite can never reach a shared
 * or protected data plane. It:
 *   1. boots the API exactly as the E2E harness does (authn + finance in-process,
 *      real HTTP, own database identities) on 127.0.0.1 with WEB_ORIGIN = the web;
 *   2. seeds run-scoped SYNTHETIC tenants and users (random passwords, fixture TOTP
 *      secrets, governed billing.* keys through owner FIXTURE assignments) — no
 *      owner credentials, nothing read from any other source;
 *   3. writes a run manifest (0600) to a temporary directory OUTSIDE the repository
 *      and runs each Playwright spec file of apps/web/e2e in its own process,
 *      resetting only this run's rate-limit windows between files;
 *   4. revokes the run's sessions and fixture assignments and deletes the manifest.
 * No migration, no schema change, no deletion of financial or governance rows
 * (append-only by design); every name carries the run id, so the database stays
 * re-runnable.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { authenticator } from "otplib";
import * as argon2 from "argon2";
import Redis from "ioredis";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { RUN_EMAIL_SUFFIX, RUN_ID, resetRunRateLimits } from "../e2e-run";

import { createApp } from "../../src/main";
import { encryptSecret } from "../../src/common/crypto.util";
import { loadEnv } from "../../src/config/env";
import { ARGON2_OPTIONS } from "../../src/auth/account-flows.service";
import { grantFixtureAssignments, revokeFixtureAssignments } from "../financial-permission-fixture";
import { fixtureBillingAccount } from "../ledger-authorization-fixture";

const fix = fixturePrisma;
const redis = new Redis(process.env.REDIS_URL!);
const WEB_DIR = path.resolve(__dirname, "../../../web");
const SPEC_DIR = path.join(WEB_DIR, "e2e");
const OUT_DIR = process.env.TELVYN_WEB_ACCEPTANCE_OUT;

const PLATFORM_KEYS = ["billing.recon.read", "billing.recon.import", "billing.recon.propose", "billing.balance.read"];
const CUSTOMER_KEYS = ["billing.balance.read"];

interface SeededUser {
  role: string;
  email: string;
  password: string;
  totpSecret: string;
  userId: string;
  membershipId: string;
  tenantId: string;
  tenantName: string;
  tenantType: "PLATFORM" | "CUSTOMER";
}

let nest: NestExpressApplication;
let manifestDir: string;
const users: SeededUser[] = [];
const owner = { id: "" };

async function assertPortFree(port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const s = createServer();
    s.once("error", () => reject(new Error(`port ${port} on 127.0.0.1 is in use — refusing to start (another process owns it)`)));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve()));
  });
}

async function tenant(type: "PLATFORM" | "CUSTOMER", label: string) {
  const name = `Acceptance ${label} ${RUN_ID}`;
  const t = await fix.tenant.create({ data: { slug: `acc-${label.toLowerCase().replace(/\s+/g, "-")}-${RUN_ID}`.slice(0, 60), name, type, status: "ACTIVE" } });
  return { id: t.id, name };
}

async function user(role: string, t: { id: string; name: string }, type: "PLATFORM" | "CUSTOMER", keys: string[]): Promise<SeededUser> {
  const password = randomBytes(18).toString("base64url");
  const totpSecret = authenticator.generateSecret();
  const email = `${role}.${randomBytes(3).toString("hex")}${RUN_EMAIL_SUFFIX}`;
  const u = await fix.user.create({
    data: {
      email,
      fullName: `Acceptance ${role}`,
      emailVerifiedAt: new Date(),
      passwordHash: await argon2.hash(password, ARGON2_OPTIONS),
      status: "ACTIVE",
      mfaEnabled: true,
      mfaSecretEnc: encryptSecret(totpSecret, loadEnv().APP_ENCRYPTION_KEY),
    },
  });
  const m = await fix.membership.create({ data: { userId: u.id, tenantId: t.id, status: "ACTIVE" } });
  if (keys.length) await grantFixtureAssignments(fix, m.id, keys);
  const s: SeededUser = { role, email, password, totpSecret, userId: u.id, membershipId: m.id, tenantId: t.id, tenantName: t.name, tenantType: type };
  users.push(s);
  return s;
}

function runPlaywright(spec: string, env: NodeJS.ProcessEnv): Promise<number> {
  const cli = path.join(WEB_DIR, "node_modules", "@playwright", "test", "cli.js");
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "test", "--config", "playwright.config.ts", path.posix.join("e2e", spec)], {
      cwd: WEB_DIR,
      env,
      stdio: ["ignore", "inherit", "inherit"],
    });
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? 1));
  });
}

beforeAll(async () => {
  expect(OUT_DIR, "TELVYN_WEB_ACCEPTANCE_OUT (evidence directory outside the repository) must be set").toBeTruthy();
  expect(path.resolve(OUT_DIR!).startsWith(path.resolve(__dirname, "../../../.."))).toBe(false);
  await assertPortFree(API_PORT);
  await assertPortFree(WEB_PORT);
  for (const k of PLATFORM_KEYS) expect(await fix.permission.findUnique({ where: { key: k } }), `${k} must be seeded`).not.toBeNull();

  nest = await createApp();
  await nest.init();
  await nest.listen(API_PORT, "127.0.0.1");

  const P = await tenant("PLATFORM", "Platform");
  const A = await tenant("CUSTOMER", "Customer A");
  const B = await tenant("CUSTOMER", "Customer B");
  // The revoker of the run's fixture assignments at teardown (state-coherence CHECK needs one).
  owner.id = (await user("revoker", P, "PLATFORM", [])).userId;
  // Pools: one TOTP step per user per 30 s, so specs rotate through several users.
  for (let i = 1; i <= 6; i++) await user(`platform${i}`, P, "PLATFORM", PLATFORM_KEYS);
  for (let i = 1; i <= 5; i++) await user(`customer${i}`, A, "CUSTOMER", CUSTOMER_KEYS);
  await user("customerb1", B, "CUSTOMER", CUSTOMER_KEYS);
  await user("lockout1", A, "CUSTOMER", CUSTOMER_KEYS); // wrong-password form test only
  const account = async (tenantId: string) => {
    const id = await fixtureBillingAccount(fix, tenantId, RUN_ID);
    // PREPAID accounts read balances from their customer_funds ledger account (as in the
    // financial-balances E2E fixture): opened by the owner function, platform context.
    await fix.$transaction(async (tx) => {
      await tx.$queryRawUnsafe(`SELECT set_config('app.is_platform', 'on', true)`);
      await tx.$queryRawUnsafe(`SELECT billing.ledger_account_open($1::uuid, $2::uuid, 'USD'::"Currency", 'customer_funds') AS id`, id, tenantId);
    });
    const row = await fix.billingAccount.findUniqueOrThrow({ where: { id }, select: { id: true, label: true } });
    return { id: row.id, label: row.label };
  };
  const accountA = await account(A.id);
  const accountB = await account(B.id);

  manifestDir = mkdtempSync(path.join(os.tmpdir(), "telvyn-web-acceptance-"));
  const manifest = {
    runId: RUN_ID,
    apiUrl: API_URL,
    webUrl: WEB_URL,
    tenants: { platform: P, customerA: A, customerB: B },
    billingAccounts: { customerA: accountA, customerB: accountB },
    users: users.filter((u) => u.role !== "revoker").map(({ role, email, password, totpSecret, tenantId, tenantName, tenantType }) => ({ role, email, password, totpSecret, tenantId, tenantName, tenantType })),
  };
  writeFileSync(path.join(manifestDir, "manifest.json"), JSON.stringify(manifest), { mode: 0o600 });
}, 180_000);

afterAll(async () => {
  try {
    if (manifestDir && existsSync(manifestDir)) rmSync(manifestDir, { recursive: true, force: true });
    const ids = users.map((u) => u.userId);
    if (ids.length) await fix.session.updateMany({ where: { userId: { in: ids }, revokedAt: null }, data: { revokedAt: new Date(), revokedReason: "e2e_teardown" } });
    for (const u of users) if (u.role !== "revoker") await revokeFixtureAssignments(fix, u.membershipId, owner.id);
    await resetRunRateLimits(redis);
  } finally {
    await nest?.close();
    await redis.quit();
    await fix.$disconnect();
  }
}, 180_000);

describe("browser acceptance (Playwright, apps/web/e2e)", () => {
  it("every spec file passes against the guarded environment", async () => {
    const specs = readdirSync(SPEC_DIR).filter((f) => f.endsWith(".spec.ts")).sort();
    expect(specs.length).toBeGreaterThan(0);
    const results: Record<string, number> = {};
    for (const spec of specs) {
      await resetRunRateLimits(redis); // only this run's loopback / run-email windows
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        USERPROFILE: process.env.USERPROFILE,
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        APPDATA: process.env.APPDATA,
        SystemDrive: process.env.SystemDrive,
        WINDIR: process.env.WINDIR,
        ComSpec: process.env.ComSpec,
        HOME: process.env.HOME,
        TELVYN_WEB_ACCEPTANCE_MANIFEST: path.join(manifestDir, "manifest.json"),
        TELVYN_WEB_ACCEPTANCE_OUT: OUT_DIR,
        TELVYN_WEB_ACCEPTANCE_SPEC: spec,
        NEXT_DIST_DIR: process.env.NEXT_DIST_DIR ?? ".next-acceptance",
        NEXT_PUBLIC_API_URL: API_URL,
        NEXT_TELEMETRY_DISABLED: "1",
      };
      results[spec] = await runPlaywright(spec, env);
      console.log(`WEB_ACCEPTANCE_SPEC ${spec} exit=${results[spec]}`);
    }
    expect(results).toEqual(Object.fromEntries(specs.map((s) => [s, 0])));
  });
});
