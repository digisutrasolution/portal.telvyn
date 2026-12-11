import { expect, request as pwRequest, test } from "@playwright/test";
import { apiSignIn, manifest, newSignedInPage, refreshCookie, signInHeading, tenantButton, userFor } from "./support";

/**
 * AUTH-REFRESH-001 and the refresh-token security model, through the real browser:
 * a reload restores the session from the httpOnly cookie; every refresh rotates the
 * cookie; replaying a rotated token is detected and revokes the session; sign-out and
 * sign-out-everywhere revoke server-side.
 */
test.describe.configure({ mode: "serial" });

const isRefresh = (url: string) => url.endsWith("/v1/auth/refresh");

test("a reload restores the session with one refresh, and every refresh rotates the cookie", async ({ browser }) => {
  const { context, page } = await newSignedInPage(browser, userFor("platform1"), "/billing");
  const first = await refreshCookie(context);
  expect(first, "the login sets the httpOnly refresh cookie").toBeTruthy();

  const refreshes: number[] = [];
  page.on("response", (r) => {
    if (isRefresh(r.url()) && r.request().method() === "POST") refreshes.push(r.status());
  });

  await page.reload();
  await expect(tenantButton(page)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Billing", level: 1 })).toBeVisible();
  await expect(signInHeading(page)).toHaveCount(0);
  const second = await refreshCookie(context);
  expect(second).toBeTruthy();
  expect(second, "refresh rotates the token").not.toBe(first);

  await page.reload();
  await expect(tenantButton(page)).toBeVisible();
  const third = await refreshCookie(context);
  expect(third).not.toBe(second);

  // Two tabs of the same browser reloading at once both stay signed in.
  const other = await context.newPage();
  await other.goto("/billing");
  await expect(tenantButton(other)).toBeVisible();
  await Promise.all([page.reload(), other.reload()]);
  await expect(tenantButton(page)).toBeVisible();
  await expect(tenantButton(other)).toBeVisible();

  expect(refreshes.length, "one refresh per page load").toBeGreaterThanOrEqual(3);
  expect(refreshes.every((s) => s === 200), `refresh statuses ${refreshes.join(",")}`).toBe(true);
  await context.close();
});

test("replaying a rotated refresh token is rejected and revokes the session", async ({ browser }) => {
  const { context, page } = await newSignedInPage(browser, userFor("customer1"), "/billing");
  const stale = await refreshCookie(context);
  await page.reload(); // rotates: `stale` is now a used token
  await expect(tenantButton(page)).toBeVisible();
  expect(await refreshCookie(context)).not.toBe(stale);

  const attacker = await pwRequest.newContext({ baseURL: manifest.apiUrl });
  const replay = await attacker.post("/v1/auth/refresh", { headers: { cookie: `tv_refresh=${stale}` } });
  expect(replay.status(), "reuse of a rotated token").toBe(401);
  await attacker.dispose();

  // Reuse detection revoked the whole session: the legitimate browser is signed out too.
  await page.reload();
  await expect(signInHeading(page)).toBeVisible();
  await expect(tenantButton(page)).toHaveCount(0);
  await context.close();
});

test("sign-out revokes the session server-side", async ({ browser }) => {
  const { context, page } = await newSignedInPage(browser, userFor("platform2"), "/billing");
  const token = await refreshCookie(context);

  await page.getByRole("button", { name: "Account" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(signInHeading(page)).toBeVisible();

  await page.reload();
  await expect(signInHeading(page)).toBeVisible();

  const api = await pwRequest.newContext({ baseURL: manifest.apiUrl });
  const after = await api.post("/v1/auth/refresh", { headers: { cookie: `tv_refresh=${token}` } });
  expect(after.status(), "the signed-out session cannot be refreshed").toBe(401);
  await api.dispose();
  await context.close();
});

test("sign-out everywhere revokes every other session of the user", async ({ browser }) => {
  const user = userFor("customer2");
  const { context, page } = await newSignedInPage(browser, user, "/billing");
  const { api, accessToken } = await apiSignIn(user);

  const all = await api.post("/v1/auth/logout-all", { headers: { authorization: `Bearer ${accessToken}` } });
  expect(all.status()).toBe(204);
  await api.dispose();

  await page.reload();
  await expect(signInHeading(page)).toBeVisible();
  await context.close();
});
