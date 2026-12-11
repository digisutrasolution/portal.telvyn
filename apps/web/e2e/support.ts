import { createHmac } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, request as pwRequest, type APIRequestContext, type Browser, type BrowserContext, type Page } from "@playwright/test";

/**
 * Shared helpers for the browser acceptance specs. Everything here reads the run
 * manifest written by the guarded harness; nothing is read from any other source and
 * nothing is written to the repository.
 */

export interface AcceptanceUser {
  role: string;
  email: string;
  password: string;
  totpSecret: string;
  tenantId: string;
  tenantName: string;
  tenantType: "PLATFORM" | "CUSTOMER";
}

export interface Manifest {
  runId: string;
  apiUrl: string;
  webUrl: string;
  tenants: Record<"platform" | "customerA" | "customerB", { id: string; name: string }>;
  billingAccounts: Record<"customerA" | "customerB", { id: string; label: string }>;
  users: AcceptanceUser[];
}

const MANIFEST_PATH = process.env.TELVYN_WEB_ACCEPTANCE_MANIFEST!;
export const OUT_DIR = process.env.TELVYN_WEB_ACCEPTANCE_OUT!;
export const manifest: Manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));

export function userFor(role: string): AcceptanceUser {
  const u = manifest.users.find((x) => x.role === role);
  if (!u) throw new Error(`no acceptance user with role ${role}`);
  return u;
}

// ---------- TOTP (RFC 6238, SHA-1, 6 digits, 30 s — the authenticator defaults) ----------

function base32Decode(input: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = input.replace(/=+$/, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) throw new Error("invalid base32 secret");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function totpAt(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", base32Decode(secret)).update(counter).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const bin = (mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return bin.toString().padStart(6, "0");
}

const stepNow = () => Math.floor(Date.now() / 30_000);

/**
 * A fresh code for `user`. The server accepts each TOTP step once per user (replay
 * protection), so the last step used is persisted beside the manifest (outside the
 * repository) across spec processes, and this waits for the next step when needed.
 */
export async function freshTotp(user: AcceptanceUser): Promise<string> {
  const file = path.join(path.dirname(MANIFEST_PATH), `totp-${user.role}.step`);
  const last = existsSync(file) ? Number(readFileSync(file, "utf8")) : -1;
  let step = stepNow();
  while (step <= last) {
    await new Promise((r) => setTimeout(r, 30_000 - (Date.now() % 30_000) + 250));
    step = stepNow();
  }
  // Avoid handing out a code in the last second of its step.
  if (30_000 - (Date.now() % 30_000) < 1_500) {
    await new Promise((r) => setTimeout(r, 1_750));
    step = stepNow();
  }
  writeFileSync(file, String(step), { mode: 0o600 });
  return totpAt(user.totpSecret, step);
}

/** A 6-digit code that is NOT valid for `user` in the current window (±1 step). */
export function wrongTotp(user: AcceptanceUser): string {
  const s = stepNow();
  const valid = new Set([totpAt(user.totpSecret, s - 1), totpAt(user.totpSecret, s), totpAt(user.totpSecret, s + 1)]);
  for (let n = 123456; ; n = (n + 7919) % 1_000_000) {
    const c = n.toString().padStart(6, "0");
    if (!valid.has(c)) return c;
  }
}

// ---------- sign-in through the real UI ----------

export const tenantButton = (page: Page) => page.getByRole("button", { name: /^Tenant: / });
export const signInHeading = (page: Page) => page.getByRole("heading", { name: "Sign in" });

/** Signs `user` in through the login form (email + password, then the TOTP step). */
export async function signIn(page: Page, user: AcceptanceUser, path = "/"): Promise<void> {
  await page.goto(path);
  await expect(signInHeading(page)).toBeVisible();
  await page.getByLabel("Email").fill(user.email);
  await page.getByLabel("Password").fill(user.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  const code = page.getByLabel("Authentication code");
  await expect(code).toBeVisible();
  await code.fill(await freshTotp(user));
  await page.getByRole("button", { name: "Verify" }).click();
  await expect(tenantButton(page)).toBeVisible();
}

export async function newSignedInPage(browser: Browser, user: AcceptanceUser, path = "/", options: Parameters<Browser["newContext"]>[0] = {}): Promise<{ context: BrowserContext; page: Page }> {
  // Manually created contexts do not inherit the config's `use`: pass the base URL.
  const context = await browser.newContext({ baseURL: manifest.webUrl, ...options });
  const page = await context.newPage();
  await signIn(page, user, path);
  return { context, page };
}

/** The httpOnly refresh cookie as the browser holds it (read by the test runner). */
export async function refreshCookie(context: BrowserContext): Promise<string | undefined> {
  // No URL filter: the cookie's Path is /v1/auth, so cookies(<origin>) would not list it.
  return (await context.cookies()).find((c) => c.name === "tv_refresh" && c.domain === "127.0.0.1")?.value;
}

/** API client signed in with body token transport (for API-level assertions only). */
export async function apiSignIn(user: AcceptanceUser): Promise<{ api: APIRequestContext; accessToken: string }> {
  const api = await pwRequest.newContext({ baseURL: manifest.apiUrl, extraHTTPHeaders: { "x-token-transport": "body" } });
  const login = await api.post("/v1/auth/login", { data: { email: user.email, password: user.password } });
  expect(login.status()).toBe(200);
  const { mfaToken } = (await login.json()) as { mfaToken: string };
  const verify = await api.post("/v1/auth/mfa/verify", { data: { mfaToken, code: await freshTotp(user) } });
  expect(verify.status()).toBe(200);
  const { accessToken } = (await verify.json()) as { accessToken: string };
  return { api, accessToken };
}

/** Horizontal overflow of the whole document, measured by the test runner. */
export async function documentOverflow(page: Page): Promise<{ scrollWidth: number; clientWidth: number }> {
  return page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth }));
}

export const evidencePath = (...parts: string[]) => path.join(OUT_DIR, ...parts);
