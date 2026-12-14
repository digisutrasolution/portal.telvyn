import { expect, request as pwRequest, test } from "@playwright/test";
import { manifest, signInHeading } from "./support";

/**
 * Nonce CSP on the real production server (`next start`, NODE_ENV=production) after the
 * Next.js 16 middleware -> proxy move (WEB-NEXT16-001; unit contract in src/csp.test.ts):
 * every document carries a strict nonce CSP, every <script> Next renders carries that same
 * nonce, the nonce changes per request, and the page hydrates without a CSP violation.
 */
const NONCE = /'nonce-([A-Za-z0-9+/=]+)'/;

async function fetchDocument(path: string) {
  const ctx = await pwRequest.newContext({ baseURL: manifest.webUrl });
  try {
    const res = await ctx.get(path);
    expect(res.status(), `${path} status`).toBeLessThan(400);
    return { csp: res.headers()["content-security-policy"] ?? "", html: await res.text() };
  } finally {
    await ctx.dispose();
  }
}

test("documents carry a per-request nonce CSP and every script carries that nonce", async () => {
  const first = await fetchDocument("/");
  const nonce = NONCE.exec(first.csp)?.[1];
  expect(nonce, "CSP header with a nonce").toBeTruthy();
  expect(first.csp).toContain(`script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`);
  expect(first.csp).toContain(`connect-src 'self' ${new URL(manifest.apiUrl).origin}`);
  expect(first.csp).not.toContain("unsafe-eval");

  const scripts = [...first.html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
  expect(scripts.length, "the document renders scripts").toBeGreaterThan(0);
  for (const tag of scripts) expect(tag, "script without the request nonce").toContain(`nonce="${nonce}"`);

  const second = await fetchDocument("/");
  expect(NONCE.exec(second.csp)?.[1]).not.toBe(nonce);
});

test("the sign-in page hydrates under the CSP without a policy violation", async ({ page }) => {
  const violations: string[] = [];
  page.on("console", (msg) => {
    if (/Content Security Policy|Content-Security-Policy|Refused to (execute|load|apply|connect)/i.test(msg.text())) violations.push(msg.text());
  });
  await page.goto("/");
  // next-themes' inline script (nonce passed from the root layout) set the theme attribute,
  // and the client-rendered sign-in form is on screen: both need nonce-allowed scripts.
  await expect(page.locator("html")).toHaveAttribute("data-theme", /^(light|dark)$/);
  await expect(signInHeading(page)).toBeVisible();
  await expect(page.getByLabel("Email")).toBeEditable();
  expect(violations).toEqual([]);
});
