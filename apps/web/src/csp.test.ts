import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { config, middleware as proxy } from "./middleware";

/**
 * Nonce CSP contract (docs/SECURITY.md). Added before the Next.js 16 middleware -> proxy
 * rename (WEB-NEXT16-001) so the move cannot silently change or drop the policy.
 */
const run = () => proxy(new NextRequest("http://127.0.0.1:3421/billing"));
const nonceOf = (csp: string) => /'nonce-([A-Za-z0-9+/=]+)'/.exec(csp)?.[1];

afterEach(() => vi.unstubAllEnvs());

describe("content security policy (proxy)", () => {
  it("production: a strict per-request nonce CSP on the response and on the request Next renders with", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.example.test/v1");
    const res = run();
    const csp = res.headers.get("content-security-policy");
    expect(csp).toBeTruthy();
    const nonce = nonceOf(csp!);
    expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/); // 16 random bytes, base64
    expect(csp).toContain(`script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`);
    expect(csp).toContain("connect-src 'self' https://api.example.test");
    for (const d of ["default-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'"]) {
      expect(csp).toContain(d);
    }
    expect(csp).not.toContain("unsafe-eval");
    expect(csp!.split("; ").find((d) => d.startsWith("script-src"))).not.toContain("unsafe-inline");
    // Next reads the nonce from the forwarded request headers (x-middleware-request-*).
    expect(res.headers.get("x-middleware-request-x-nonce")).toBe(nonce);
    expect(res.headers.get("x-middleware-request-content-security-policy")).toBe(csp);
  });

  it("production: the nonce differs on every request", () => {
    vi.stubEnv("NODE_ENV", "production");
    const seen = new Set(Array.from({ length: 5 }, () => nonceOf(run().headers.get("content-security-policy")!)));
    expect(seen.size).toBe(5);
  });

  it("development: no CSP (dev/HMR needs eval); the other headers come from next.config", () => {
    vi.stubEnv("NODE_ENV", "development");
    expect(run().headers.get("content-security-policy")).toBeNull();
  });

  it("applies to documents and skips static assets", () => {
    expect(config.matcher).toEqual([{ source: "/((?!_next/static|_next/image|favicon.ico).*)" }]);
  });
});
