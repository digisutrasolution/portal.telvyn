import { expect, test } from "@playwright/test";
import { apiSignIn, manifest, newSignedInPage, tenantButton, userFor } from "./support";

/**
 * SHELL-TENANT-001: the shell names the ACTIVE tenant (MeContext.tenantName), and the
 * tenant boundary holds in the UI and at the API.
 */
test.describe.configure({ mode: "serial" });

test("a PLATFORM member sees the platform tenant's name", async ({ browser }) => {
  const { context, page } = await newSignedInPage(browser, userFor("platform3"), "/billing");
  await expect(tenantButton(page)).toHaveAccessibleName(`Tenant: ${manifest.tenants.platform.name}`);
  await tenantButton(page).click();
  await expect(page.getByRole("menu")).toContainText(manifest.tenants.platform.name);
  await expect(page.getByRole("menu")).toContainText("Platform");
  await page.keyboard.press("Escape");
  await context.close();
});

test("a CUSTOMER member sees its own tenant's name and never another tenant's", async ({ browser }) => {
  const { context, page } = await newSignedInPage(browser, userFor("customer3"), "/billing");
  await expect(tenantButton(page)).toHaveAccessibleName(`Tenant: ${manifest.tenants.customerA.name}`);
  await expect(page.getByRole("heading", { name: "Billing", level: 1 })).toBeVisible();
  await expect(page.getByText(manifest.billingAccounts.customerA.label)).toBeVisible();
  const body = page.locator("body");
  await expect(body).not.toContainText(manifest.tenants.platform.name);
  await expect(body).not.toContainText(manifest.tenants.customerB.name);
  await expect(body).not.toContainText(manifest.billingAccounts.customerB.label);

  // Platform-only screen: denied in the UI.
  await page.goto("/reconciliation");
  await expect(tenantButton(page)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Access restricted" })).toBeVisible();
  await context.close();
});

test("cross-tenant reads are refused by the API", async () => {
  const { api, accessToken } = await apiSignIn(userFor("customer4"));
  const auth = { authorization: `Bearer ${accessToken}` };
  const own = await api.get(`/v1/billing-accounts/${manifest.billingAccounts.customerA.id}/balance`, { headers: auth });
  expect(own.status(), "own tenant's account").toBe(200);
  const foreign = await api.get(`/v1/billing-accounts/${manifest.billingAccounts.customerB.id}/balance`, { headers: auth });
  expect([403, 404], `other tenant's account returned ${foreign.status()}`).toContain(foreign.status());
  const platform = await api.get("/v1/platform/billing-balances", { headers: auth });
  expect(platform.status(), "platform scope").toBe(403);
  const recon = await api.get("/v1/platform/bank-reconciliation/summary", { headers: auth });
  expect([403, 404], `reconciliation returned ${recon.status()}`).toContain(recon.status());
  await api.dispose();
});
