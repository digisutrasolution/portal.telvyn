import { expect, test, type Locator, type Page } from "@playwright/test";
import { newSignedInPage, userFor } from "./support";

/**
 * Keyboard operation of the shell and the 13-3D / 13-3E screens: skip link, tab
 * strips (roving tabindex + arrow keys), menus, the mobile navigation dialog and the
 * step-up dialog (focus moves in, stays in, Escape closes, focus returns).
 */
test.describe.configure({ mode: "serial" });

async function expectFocusInside(page: Page, container: Locator, presses: number) {
  for (let i = 0; i < presses; i++) {
    await page.keyboard.press("Tab");
    const inside = await container.evaluate((el) => el.contains(document.activeElement));
    expect(inside, `focus left the dialog after ${i + 1} Tab press(es)`).toBe(true);
  }
}

test("platform: skip link, reconciliation tabs, theme menu and step-up dialog by keyboard", async ({ browser }) => {
  const { context, page } = await newSignedInPage(browser, userFor("platform1"), "/reconciliation");
  await expect(page.getByRole("heading", { name: "Bank reconciliation" })).toBeVisible();

  // Skip link is the first tab stop of a fresh page load and moves focus to <main>.
  await page.reload();
  await expect(page.getByRole("heading", { name: "Bank reconciliation" })).toBeVisible();
  await page.keyboard.press("Tab");
  const skip = page.getByRole("link", { name: "Skip to main content" });
  await expect(skip).toBeFocused();
  await expect(skip).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.locator("main#main")).toBeFocused();

  // Tab strip: one tab stop, arrows / Home / End move selection and focus.
  const tab = (name: string) => page.getByRole("tab", { name });
  await tab("Overview").focus();
  await page.keyboard.press("ArrowRight");
  await expect(tab("Import")).toBeFocused();
  await expect(tab("Import")).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("End");
  await expect(tab("History")).toBeFocused();
  await expect(tab("History")).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowRight");
  await expect(tab("Overview")).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(tab("History")).toBeFocused();
  await page.keyboard.press("Home");
  await expect(tab("Overview")).toHaveAttribute("aria-selected", "true");
  await expect(page.locator('[role="tab"][tabindex="0"]')).toHaveCount(1);

  // Theme menu: Enter opens, arrows move, Escape closes and returns focus.
  const themeButton = page.getByRole("button", { name: "Theme" });
  await themeButton.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menuitemcheckbox").first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(themeButton).toBeFocused();

  // Step-up dialog (opened by the registration form; cancelled, so nothing is submitted).
  // The disclosure button reads "Close" once expanded: locate it by what it controls.
  const register = page.locator('button[aria-controls="register-account-form"]');
  await expect(register).toHaveAccessibleName("Register account");
  await register.focus();
  await page.keyboard.press("Enter");
  await expect(register).toHaveAttribute("aria-expanded", "true");
  await page.getByLabel("Label").fill(`Acceptance keyboard`);
  await page.getByLabel("Account identifier (IBAN or account number)").fill("DE89370400440532013000");
  const propose = page.getByRole("button", { name: "Propose registration" });
  await propose.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Register receiving account" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Authenticator code")).toBeFocused();
  await expect(dialog.getByRole("button", { name: "Confirm" })).toBeDisabled();
  await expectFocusInside(page, dialog, 6);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(propose).toBeFocused();
  await context.close();
});

test("customer: account activity tabs and the mobile navigation dialog by keyboard", async ({ browser }) => {
  const { context, page } = await newSignedInPage(browser, userFor("customer1"), "/billing");
  const open = page.getByRole("button", { name: /^Open activity of / }).first();
  await open.focus();
  await page.keyboard.press("Enter");
  const transactions = page.getByRole("tab", { name: "Transactions" });
  await expect(transactions).toBeVisible();
  await transactions.focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "Statement" })).toBeFocused();
  await expect(page.getByRole("tab", { name: "Statement" })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: /^Close activity of / }).focus();
  await page.keyboard.press("Enter");
  await expect(transactions).toHaveCount(0);

  await page.setViewportSize({ width: 375, height: 812 });
  const navButton = page.getByRole("button", { name: "Open navigation" });
  await navButton.focus();
  await page.keyboard.press("Enter");
  const nav = page.getByRole("dialog", { name: "Navigation" });
  await expect(nav).toBeVisible();
  await expectFocusInside(page, nav, 4);
  await page.keyboard.press("Escape");
  await expect(nav).toHaveCount(0);
  await expect(navButton).toBeFocused();
  await context.close();
});
