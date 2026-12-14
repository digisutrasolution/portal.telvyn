import { expect, test } from "@playwright/test";
import { freshTotp, manifest, signIn, signInHeading, tenantButton, userFor, wrongTotp } from "./support";

/**
 * Accessible forms: every control has a programmatic label, errors are announced
 * (role=alert) and tied to the field (aria-invalid + aria-describedby), and a form
 * recovers after an error. Uses the dedicated `lockout1` user (one wrong password,
 * one wrong code — far below any lockout threshold).
 */
test.describe.configure({ mode: "serial" });

test("sign-in and two-factor forms: labels, announced errors, recovery", async ({ browser }) => {
  const user = userFor("lockout1");
  const context = await browser.newContext({ baseURL: manifest.webUrl });
  const page = await context.newPage();
  await page.goto("/");
  await expect(signInHeading(page)).toBeVisible();
  const email = page.getByLabel("Email");
  const password = page.getByLabel("Password");
  await expect(email).toBeFocused(); // autofocus on the first field
  await expect(email).toHaveAttribute("autocomplete", "email");
  await expect(password).toHaveAttribute("autocomplete", "current-password");

  await email.fill(user.email);
  await password.fill(`${user.password}-wrong`);
  await page.keyboard.press("Enter"); // submit by keyboard
  // The form's own error (Next.js also renders an empty role=alert route announcer).
  const alert = page.locator("#login-error");
  await expect(alert).toBeVisible();
  await expect(alert).toHaveAttribute("role", "alert");
  await expect(alert).not.toBeEmpty();
  await expect(signInHeading(page)).toBeVisible();

  await password.fill(user.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  const code = page.getByLabel("Authentication code");
  await expect(code).toBeFocused();
  await expect(code).toHaveAttribute("autocomplete", "one-time-code");
  await code.fill(wrongTotp(user));
  await page.keyboard.press("Enter");
  await expect(page.locator("#login-error")).toBeVisible();
  await expect(code).toHaveAttribute("aria-invalid", "true");
  const describedBy = await code.getAttribute("aria-describedby");
  expect(describedBy).toBeTruthy();
  await expect(page.locator(`[id="${describedBy}"]`)).toHaveAttribute("role", "alert");

  await code.fill(await freshTotp(user));
  await page.getByRole("button", { name: "Verify" }).click();
  await expect(tenantButton(page)).toBeVisible();
  await context.close();
});

test("reconciliation registration form: labelled fields and inline validation", async ({ browser }) => {
  const context = await browser.newContext({ baseURL: manifest.webUrl });
  const page = await context.newPage();
  await signIn(page, userFor("platform2"), "/reconciliation");
  await page.getByRole("button", { name: "Register account" }).click();
  const form = page.locator("#register-account-form");
  await expect(form.getByLabel("Currency")).toBeVisible();
  await expect(form.getByLabel("Value-date window (days)")).toBeVisible();
  const label = form.getByLabel("Label");
  const identifier = form.getByLabel("Account identifier (IBAN or account number)");
  await label.fill("=SUM(A1)");
  await expect(label).toHaveAttribute("aria-invalid", "true");
  await identifier.fill("abc");
  await expect(identifier).toHaveAttribute("aria-invalid", "true");
  await expect(form.getByText("8–34 letters and digits (spaces and hyphens are ignored).")).toBeVisible();
  await expect(form.getByRole("button", { name: "Propose registration" })).toBeDisabled();
  await label.fill("Acceptance form");
  await identifier.fill("DE89 3704 0044 0532 0130 00");
  await expect(label).not.toHaveAttribute("aria-invalid", "true");
  await expect(identifier).not.toHaveAttribute("aria-invalid", "true");
  await expect(form.getByRole("button", { name: "Propose registration" })).toBeEnabled();
  await context.close();
});
