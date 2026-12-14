import { AxeBuilder } from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { evidencePath, manifest, signIn, signInHeading, userFor } from "./support";

/**
 * axe-core (WCAG 2.0/2.1/2.2 A + AA rules) on the shell and the 13-3D (Billing) and
 * 13-3E (Reconciliation) screens, in light and dark themes, including their dialogs.
 * REPORT-ONLY for this cycle (owner decision pending, WS-D-PLAYWRIGHT-LANE §8.3): every
 * violation is written to the evidence directory with its impact and node count; the
 * test asserts only that each scan ran.
 */
test.describe.configure({ mode: "serial" });

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
type Finding = { screen: string; theme: string; id: string; impact: string; nodes: number; help: string; targets: string[] };
const findings: Finding[] = [];
const scanned: string[] = [];

async function scan(page: Page, screen: string, theme: "light" | "dark") {
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  const result = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  scanned.push(`${screen} (${theme})`);
  for (const v of result.violations) {
    findings.push({ screen, theme, id: v.id, impact: v.impact ?? "unknown", nodes: v.nodes.length, help: v.help, targets: v.nodes.slice(0, 5).map((n) => n.target.join(" ")) });
  }
  expect(result.passes.length, `${screen}: axe ran`).toBeGreaterThan(0);
}

const noLoading = async (page: Page) => expect(page.getByText(/^(Loading|Generating)/)).toHaveCount(0);

test.afterAll(() => {
  const byImpact: Record<string, number> = {};
  const byRule: Record<string, { impact: string; screens: number; nodes: number; help: string }> = {};
  for (const f of findings) {
    byImpact[f.impact] = (byImpact[f.impact] ?? 0) + 1;
    const r = (byRule[f.id] ??= { impact: f.impact, screens: 0, nodes: 0, help: f.help });
    r.screens += 1;
    r.nodes += f.nodes;
  }
  mkdirSync(evidencePath("axe"), { recursive: true });
  writeFileSync(evidencePath("axe", "summary.json"), JSON.stringify({ runId: manifest.runId, tags: TAGS, scans: scanned.length, scanned, violationsByImpact: byImpact, byRule, findings }, null, 2));
  console.log(`AXE_SUMMARY scans=${scanned.length} violations=${findings.length} byImpact=${JSON.stringify(byImpact)} rules=${JSON.stringify(Object.fromEntries(Object.entries(byRule).map(([k, v]) => [k, `${v.impact}:${v.screens}x/${v.nodes}n`])))}`);
});

for (const theme of ["light", "dark"] as const) {
  test(`sign-in screens (${theme})`, async ({ browser }) => {
    const context = await browser.newContext({ baseURL: manifest.webUrl, colorScheme: theme });
    const page = await context.newPage();
    await page.goto("/");
    await expect(signInHeading(page)).toBeVisible();
    await scan(page, "sign-in", theme);
    await context.close();
  });

  test(`customer: shell, Billing, activity and statement (${theme})`, async ({ browser }) => {
    const context = await browser.newContext({ baseURL: manifest.webUrl, colorScheme: theme });
    const page = await context.newPage();
    await signIn(page, userFor(theme === "light" ? "customer3" : "customer4"), "/billing");
    await noLoading(page);
    await scan(page, "customer billing + shell", theme);
    await page.getByRole("button", { name: /^Open activity of / }).first().click();
    await expect(page.getByRole("tab", { name: "Transactions" })).toBeVisible();
    await noLoading(page);
    await scan(page, "customer account activity", theme);
    await page.getByRole("tab", { name: "Statement" }).click();
    await noLoading(page);
    await scan(page, "customer statement", theme);
    // Every shell menu while open (aria-hidden-focus re-check: menus are non-modal).
    for (const [name, screen] of [["Account", "account menu"], ["Theme", "theme menu"], [/^Tenant: /, "tenant menu"], [/^Region: /, "region menu"]] as const) {
      const trigger = page.getByRole("button", { name });
      await trigger.click();
      await expect(page.getByRole("menu")).toBeVisible();
      await scan(page, screen, theme);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);
      await expect(trigger).toBeFocused();
    }
    await context.close();
  });

  test(`platform: Billing, every Reconciliation tab, registration form, step-up and navigation dialogs (${theme})`, async ({ browser }) => {
    const context = await browser.newContext({ baseURL: manifest.webUrl, colorScheme: theme });
    const page = await context.newPage();
    await signIn(page, userFor(theme === "light" ? "platform3" : "platform4"), "/billing");
    await noLoading(page);
    await scan(page, "platform billing", theme);

    await page.goto("/reconciliation");
    await expect(page.getByRole("heading", { name: "Bank reconciliation" })).toBeVisible();
    for (const tab of ["Overview", "Import", "Matching", "Exceptions", "History"]) {
      await page.getByRole("tab", { name: tab }).click();
      await noLoading(page);
      await scan(page, `reconciliation ${tab.toLowerCase()}`, theme);
    }
    await page.getByRole("tab", { name: "Overview" }).click();
    await page.getByRole("button", { name: "Register account" }).click();
    await page.getByLabel("Label").fill("Acceptance a11y");
    await page.getByLabel("Account identifier (IBAN or account number)").fill("DE89370400440532013000");
    await scan(page, "reconciliation registration form", theme);
    await page.getByRole("button", { name: "Propose registration" }).click();
    await expect(page.getByRole("dialog", { name: "Register receiving account" })).toBeVisible();
    await scan(page, "step-up dialog", theme);
    await page.keyboard.press("Escape");

    await page.setViewportSize({ width: 375, height: 812 });
    await page.getByRole("button", { name: "Open navigation" }).click();
    await expect(page.getByRole("dialog", { name: "Navigation" })).toBeVisible();
    await scan(page, "mobile navigation dialog (375 px)", theme);
    await page.keyboard.press("Escape");
    await scan(page, "reconciliation overview (375 px)", theme);
    await context.close();
  });
}
