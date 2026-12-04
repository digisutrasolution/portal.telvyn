import { devices, expect, test, type Page } from "@playwright/test";
import { documentOverflow, evidencePath, newSignedInPage, tenantButton, userFor } from "./support";

/**
 * SHELL-MOBILE-OVERFLOW-001 and the theme contract: no horizontal document overflow at
 * 375 px, on desktop and on an emulated phone, in light and dark themes, on the 13-3D
 * (Billing) and 13-3E (Reconciliation) screens. Overflow is measured by the test runner
 * in its own browser; full-page screenshots go to the evidence directory.
 */
test.describe.configure({ mode: "serial" });

const RECON_TABS = ["Overview", "Import", "Matching", "Exceptions", "History"] as const;

async function chooseTheme(page: Page, theme: "light" | "dark") {
  await page.emulateMedia({ colorScheme: theme });
  await page.getByRole("button", { name: "Theme" }).click();
  await page.getByRole("menuitemcheckbox", { name: theme === "dark" ? "Dark" : "Light" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
}

async function expectNoOverflow(page: Page, label: string) {
  const { scrollWidth, clientWidth } = await documentOverflow(page);
  expect(scrollWidth, `${label}: document scrollWidth ${scrollWidth} > clientWidth ${clientWidth}`).toBeLessThanOrEqual(clientWidth);
  await page.screenshot({ path: evidencePath("screenshots", `${label}.png`), fullPage: true });
}

for (const theme of ["light", "dark"] as const) {
  test(`platform: Billing and every Reconciliation tab at 1440 px and 375 px (${theme})`, async ({ browser }) => {
    const { context, page } = await newSignedInPage(browser, userFor(theme === "light" ? "platform4" : "platform5"), "/billing");
    await chooseTheme(page, theme);
    for (const width of [1440, 375]) {
      await page.setViewportSize({ width, height: width === 375 ? 812 : 900 });
      await page.goto("/billing");
      await expect(page.getByRole("heading", { name: "Billing", level: 1 })).toBeVisible();
      await expect(page.getByRole("heading", { name: "Billing accounts (all tenants)" })).toBeVisible();
      await expect(page.getByText("Loading balances…")).toHaveCount(0);
      await expectNoOverflow(page, `platform-billing-${width}-${theme}`);

      await page.goto("/reconciliation");
      await expect(page.getByRole("heading", { name: "Bank reconciliation" })).toBeVisible();
      for (const tab of RECON_TABS) {
        await page.getByRole("tab", { name: tab }).click();
        await expect(page.getByRole("tab", { name: tab })).toHaveAttribute("aria-selected", "true");
        await expect(page.locator('[role="tabpanel"]').getByText(/^Loading/)).toHaveCount(0);
        await expectNoOverflow(page, `platform-recon-${tab.toLowerCase()}-${width}-${theme}`);
      }
    }
    await context.close();
  });
}

test("customer: Billing and account activity at 375 px (light and dark)", async ({ browser }) => {
  const { context, page } = await newSignedInPage(browser, userFor("customer5"), "/billing", { viewport: { width: 375, height: 812 } });
  for (const theme of ["light", "dark"] as const) {
    await chooseTheme(page, theme);
    await expect(page.getByRole("heading", { name: "Billing accounts" })).toBeVisible();
    await expect(page.getByText("Loading balances…")).toHaveCount(0);
    await expectNoOverflow(page, `customer-billing-375-${theme}`);
    const open = page.getByRole("button", { name: /^Open activity of / }).first();
    await open.click();
    await expect(page.getByRole("tab", { name: "Transactions" })).toBeVisible();
    await expectNoOverflow(page, `customer-activity-375-${theme}`);
    await page.getByRole("tab", { name: "Statement" }).click();
    await expect(page.getByText("Generating statement…")).toHaveCount(0);
    await expectNoOverflow(page, `customer-statement-375-${theme}`);
    await page.getByRole("button", { name: /^Close activity of / }).click();
  }
  await context.close();
});

test("emulated phone (Pixel 7, touch, mobile UA): shell, Billing and Reconciliation", async ({ browser }) => {
  const { context, page } = await newSignedInPage(browser, userFor("platform6"), "/billing", { ...devices["Pixel 7"] });
  await expect(tenantButton(page)).toBeVisible();
  await expect(page.getByRole("button", { name: "Open navigation" })).toBeVisible();
  await expect(page.getByText("Loading balances…")).toHaveCount(0);
  await expectNoOverflow(page, "phone-billing");
  await page.getByRole("button", { name: "Open navigation" }).click();
  const nav = page.getByRole("dialog", { name: "Navigation" });
  await expect(nav).toBeVisible();
  await nav.getByRole("link", { name: "Reconciliation" }).click();
  await expect(nav).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Bank reconciliation" })).toBeVisible();
  await expectNoOverflow(page, "phone-recon-overview");
  await context.close();
});
