import "./e2e-guard"; // INC-DB-001B: two-stage target guard — must stay the FIRST import
import { RUN_EMAIL_SUFFIX, ownedUserWhere, resetRunRateLimits, scanKeys } from "./e2e-run";
import { fixturePrisma } from "./fixture-db";
/**
 * WS-E security baseline, against the REAL api (Postgres + Redis on the guarded E2E target):
 *  - F-01: the global ExplicitAccessGuard + explicit @Public on a real boot (public health,
 *          unauthenticated protected route, @AllowAnyMember route, permission-protected route).
 *  - F-02: CSRF defence on the cookie-bearing /v1/auth surface.
 *  - F-07: client-IP resolution end to end — rate-limit bucket and LoginAttempt.ipAddress
 *          (audit) for a direct caller, a spoofed X-Forwarded-For, a trusted proxy, a client-forged
 *          prefix, multiple hops, IPv6 (/64 bucket) and IPv4-mapped IPv6.
 * Client addresses are documentation ranges (RFC 5737 / RFC 3849) only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import * as argon2 from "argon2";
import Redis from "ioredis";
import type { NestExpressApplication } from "@nestjs/platform-express";

process.env.NODE_ENV = "test";
process.env.JWT_ACCESS_SECRET ??= "test-secret-test-secret-test-secret-42";
process.env.APP_ENCRYPTION_KEY ??= Buffer.alloc(32, 3).toString("base64");
process.env.COOKIE_SECURE ??= "false";

import { createApp } from "../src/main";
import { ARGON2_OPTIONS } from "../src/auth/account-flows.service";
import { TRUST_NONE, configureTrustedProxies, parseTrustedProxies } from "../src/common/client-ip";
import { loadEnv } from "../src/config/env";

const prisma = fixturePrisma;
const redis = new Redis(process.env.REDIS_URL!);
let app: NestExpressApplication;
let http: ReturnType<NestExpressApplication["getHttpServer"]>;

const EMAIL = `wse.${Date.now()}${RUN_EMAIL_SUFFIX}`;
const PASSWORD = "correct-horse-battery-staple-9";
const TRANSPORT = { "x-token-transport": "body" } as const;

// Rate-limit keys this file creates for documentation-range clients (reset only these).
const DOC_KEYS = ["203.0.113.7", "203.0.113.9", "198.51.100.77", "2001:db8:1:2::/64"];
// The harness connects over IPv4 loopback; the proxy tier in the trusted-proxy cases is loopback.
const LOOPBACK_PROXY = parseTrustedProxies("127.0.0.0/8, ::1");

async function failedLogin(headers: Record<string, string> = {}) {
  return request(http).post("/v1/auth/login").set(headers).send({ email: EMAIL, password: "wrong-password-123" });
}

/** The ipAddress recorded on the newest LoginAttempt for EMAIL. */
async function lastAttemptIp(): Promise<string | null> {
  const row = await prisma.loginAttempt.findFirst({ where: { emailTried: EMAIL }, orderBy: { createdAt: "desc" } });
  return row?.ipAddress ?? null;
}

async function loginIpKeys(): Promise<string[]> {
  return (await scanKeys(redis, "rl:login-ip:*")).sort();
}

beforeAll(async () => {
  app = await createApp();
  await app.init();
  await app.listen(0, "127.0.0.1"); // a listening server: no per-request ephemeral listen (S6-D1 / F-06)
  http = app.getHttpServer();
  await prisma.user.create({
    data: { email: EMAIL, passwordHash: await argon2.hash(PASSWORD, ARGON2_OPTIONS), status: "ACTIVE" },
  });
});

beforeEach(async () => {
  configureTrustedProxies(TRUST_NONE);
  await resetRunRateLimits(redis, DOC_KEYS);
});

afterEach(async () => {
  configureTrustedProxies(TRUST_NONE);
  await resetRunRateLimits(redis, DOC_KEYS);
});

afterAll(async () => {
  await prisma.loginAttempt.deleteMany({ where: { emailTried: EMAIL } });
  await prisma.user.deleteMany({ where: ownedUserWhere() });
  await prisma.$disconnect();
  await redis.quit();
  await app.close();
});

describe("F-01 explicit access policy on a real boot", () => {
  it("@Public health endpoint answers without credentials", async () => {
    const res = await request(http).get("/healthz");
    expect(res.status).toBe(200);
  });

  it("a guarded route refuses an anonymous caller (401), never falls open", async () => {
    expect((await request(http).get("/v1/auth/me")).status).toBe(401);
    expect((await request(http).get("/v1/me/context")).status).toBe(401);
    expect((await request(http).get("/v1/fraud/kill-switch/global")).status).toBe(401);
  });

  it("an authenticated-only route admits the user; a platform permission route refuses a user without it (403)", async () => {
    const login = await request(http).post("/v1/auth/login").set(TRANSPORT).send({ email: EMAIL, password: PASSWORD });
    expect(login.status).toBe(200);
    const bearer = { authorization: `Bearer ${login.body.accessToken as string}` };
    expect((await request(http).get("/v1/auth/me").set(bearer)).status).toBe(200);
    expect((await request(http).get("/v1/fraud/kill-switch/global").set(bearer)).status).toBe(403);
  });
});

describe("F-02 CSRF on the cookie-bearing /v1/auth surface", () => {
  it("refuses a form-encoded login (login CSRF via an HTML form) with 415", async () => {
    const res = await request(http)
      .post("/v1/auth/login")
      .type("form")
      .send(`email=${encodeURIComponent(EMAIL)}&password=${encodeURIComponent(PASSWORD)}`);
    expect(res.status).toBe(415);
  });

  it("refuses a foreign Origin and Sec-Fetch-Site: cross-site with 403", async () => {
    expect((await failedLogin({ origin: "https://attacker.example" })).status).toBe(403);
    expect((await failedLogin({ "sec-fetch-site": "cross-site" })).status).toBe(403);
  });

  it("admits the web origin with a JSON body (the legitimate flow still works)", async () => {
    const res = await request(http)
      .post("/v1/auth/login")
      .set({ origin: loadEnv().WEB_ORIGIN, "sec-fetch-site": "same-site" })
      .send({ email: EMAIL, password: PASSWORD });
    expect(res.status).toBe(200);
  });

  it("does not CSRF-refuse a bodiless refresh (the web's cookie refresh)", async () => {
    const res = await request(http).post("/v1/auth/refresh").set({ origin: loadEnv().WEB_ORIGIN });
    expect([403, 415]).not.toContain(res.status);
  });
});

describe("F-07 client IP: rate-limit bucket and audit IP", () => {
  it("direct request (default trust none): recorded IP is the socket peer; a spoofed X-Forwarded-For is ignored", async () => {
    expect((await failedLogin({ "x-forwarded-for": "198.51.100.77" })).status).toBe(401);
    expect(await lastAttemptIp()).toBe("127.0.0.1");
    expect(await loginIpKeys()).toEqual(["rl:login-ip:127.0.0.1"]);
  });

  it("spoofed X-Forwarded-For from an UNTRUSTED peer is ignored even when proxies are configured", async () => {
    configureTrustedProxies(parseTrustedProxies("10.0.0.0/24"));
    await failedLogin({ "x-forwarded-for": "198.51.100.77" });
    expect(await lastAttemptIp()).toBe("127.0.0.1");
    expect(await loginIpKeys()).toEqual(["rl:login-ip:127.0.0.1"]);
  });

  it("trusted proxy: the forwarded client is recorded and gets its own bucket", async () => {
    configureTrustedProxies(LOOPBACK_PROXY);
    await failedLogin({ "x-forwarded-for": "203.0.113.7" });
    expect(await lastAttemptIp()).toBe("203.0.113.7");
    expect(await loginIpKeys()).toEqual(["rl:login-ip:203.0.113.7"]);
  });

  it("a client-forged prefix in front of the proxy entry is never reached; multiple trusted hops are skipped", async () => {
    configureTrustedProxies(LOOPBACK_PROXY);
    await failedLogin({ "x-forwarded-for": "198.51.100.77, 203.0.113.9" });
    expect(await lastAttemptIp()).toBe("203.0.113.9");
    await failedLogin({ "x-forwarded-for": "198.51.100.77, 203.0.113.9, 127.0.0.2, 127.0.0.3" });
    expect(await lastAttemptIp()).toBe("203.0.113.9");
    expect(await loginIpKeys()).toEqual(["rl:login-ip:203.0.113.9"]);
  });

  it("IPv6 client behind the proxy: audit keeps the full address, the bucket is its /64", async () => {
    configureTrustedProxies(LOOPBACK_PROXY);
    await failedLogin({ "x-forwarded-for": "2001:db8:1:2::42" });
    expect(await lastAttemptIp()).toBe("2001:db8:1:2::42");
    await failedLogin({ "x-forwarded-for": "2001:db8:1:2::43" });
    expect(await lastAttemptIp()).toBe("2001:db8:1:2::43");
    expect(await loginIpKeys()).toEqual(["rl:login-ip:2001:db8:1:2::/64"]);
    expect(Number(await redis.get("rl:login-ip:2001:db8:1:2::/64"))).toBe(2);
  });

  it("IPv4-mapped IPv6 in X-Forwarded-For folds to IPv4 (one client, one bucket)", async () => {
    configureTrustedProxies(LOOPBACK_PROXY);
    await failedLogin({ "x-forwarded-for": "::ffff:203.0.113.7" });
    await failedLogin({ "x-forwarded-for": "203.0.113.7" });
    expect(await lastAttemptIp()).toBe("203.0.113.7");
    expect(await loginIpKeys()).toEqual(["rl:login-ip:203.0.113.7"]);
    expect(Number(await redis.get("rl:login-ip:203.0.113.7"))).toBe(2);
  });
});
