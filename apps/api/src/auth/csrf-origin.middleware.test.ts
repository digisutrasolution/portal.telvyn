import { describe, expect, it } from "vitest";
import { csrfRefusal, normaliseOrigin, type CsrfRequestFacts } from "./csrf-origin.middleware";

const WEB = "https://portal.telvyn.co";
const allowed = [WEB];
const facts = (over: Partial<CsrfRequestFacts>): CsrfRequestFacts => ({
  method: "POST",
  origin: undefined,
  secFetchSite: undefined,
  contentType: undefined,
  ...over,
});

describe("csrfRefusal (cookie-bearing /v1/auth surface)", () => {
  it("lets the web app's own JSON requests through", () => {
    expect(csrfRefusal(facts({ origin: WEB, secFetchSite: "same-site", contentType: "application/json" }), allowed)).toBeNull();
    expect(csrfRefusal(facts({ origin: WEB, secFetchSite: "same-origin", contentType: "application/json; charset=utf-8" }), allowed)).toBeNull();
  });

  it("lets a bodiless refresh from the web app through (no Content-Type)", () => {
    expect(csrfRefusal(facts({ origin: WEB, secFetchSite: "same-site" }), allowed)).toBeNull();
  });

  it("lets non-browser clients (no Origin, no Sec-Fetch-Site) through", () => {
    expect(csrfRefusal(facts({ contentType: "application/json" }), allowed)).toBeNull();
    expect(csrfRefusal(facts({}), allowed)).toBeNull();
  });

  it("refuses a foreign Origin, including a same-site sibling host", () => {
    expect(csrfRefusal(facts({ origin: "https://evil.example", contentType: "application/json" }), allowed)?.kind).toBe("origin");
    expect(csrfRefusal(facts({ origin: "https://www.telvyn.co", secFetchSite: "same-site" }), allowed)?.kind).toBe("origin");
    expect(csrfRefusal(facts({ origin: "null" }), allowed)?.kind).toBe("origin");
  });

  it("refuses a browser-marked cross-site request even without Origin", () => {
    expect(csrfRefusal(facts({ secFetchSite: "cross-site" }), allowed)?.kind).toBe("fetch-site");
    expect(csrfRefusal(facts({ secFetchSite: "Cross-Site" }), allowed)?.kind).toBe("fetch-site");
  });

  it("refuses the preflight-free body types a page can send cross-origin (login CSRF)", () => {
    for (const ct of ["application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "text/plain;charset=UTF-8"]) {
      expect(csrfRefusal(facts({ contentType: ct }), allowed)?.kind).toBe("content-type");
    }
  });

  it("never interferes with safe methods", () => {
    for (const method of ["GET", "HEAD", "OPTIONS", "get"]) {
      expect(csrfRefusal(facts({ method, origin: "https://evil.example", secFetchSite: "cross-site", contentType: "text/plain" }), allowed)).toBeNull();
    }
  });

  it("applies to every unsafe method", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(csrfRefusal(facts({ method, origin: "https://evil.example" }), allowed)?.kind).toBe("origin");
    }
  });

  it("normalises the configured origin to the browser serialisation", () => {
    expect(normaliseOrigin("https://portal.telvyn.co/")).toBe(WEB);
    expect(normaliseOrigin("http://localhost:3211")).toBe("http://localhost:3211");
    expect(normaliseOrigin("HTTPS://Portal.Telvyn.co:443/app")).toBe(WEB);
  });
});
