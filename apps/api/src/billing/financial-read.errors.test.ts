import { describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import { financialReadErrorKind, financialReadHttpError, sqlstateOf } from "./financial-read.errors";

const known = (code: string, meta?: Record<string, unknown>) =>
  new Prisma.PrismaClientKnownRequestError(`test ${code}`, { code, clientVersion: "6", meta });
const raw = (sqlstate: string) => known("P2010", { code: sqlstate, message: "raw query failed" });

describe("financial read error mapping (S8)", () => {
  it("maps the read functions' authority and input errors", () => {
    expect(financialReadHttpError(raw("RD001"))?.getStatus()).toBe(403);
    expect(financialReadHttpError(raw("RD002"))?.getStatus()).toBe(400);
    expect(financialReadHttpError(raw("RD003"))?.getStatus()).toBe(400);
  });

  it.each([
    ["pool timeout P2024", known("P2024")],
    ["transaction start / timeout P2028", known("P2028")],
    ["statement timeout 57014", raw("57014")],
    ["too many connections 53300", raw("53300")],
  ])("maps capacity exhaustion (%s) to 503", (_label, err) => {
    const mapped = financialReadHttpError(err);
    expect(mapped?.getStatus()).toBe(503);
    expect(JSON.stringify(mapped?.getResponse())).not.toMatch(/P20|57014|53300|prisma|transaction/i);
  });

  it.each([
    ["privilege denial 42501", raw("42501")],
    ["unique violation P2002", known("P2002")],
    ["unknown raw SQLSTATE", raw("XX000")],
    ["plain error", new Error("boom")],
    ["null", null],
    ["string", "oops"],
  ])("does not map %s (surfaces as 500)", (_label, err) => {
    expect(financialReadHttpError(err)).toBeUndefined();
  });

  it("an overload-looking SQLSTATE outside a raw-query error is not trusted", () => {
    expect(financialReadHttpError({ code: "57014" })).toBeUndefined();
    expect(sqlstateOf({ code: "P2028", meta: { code: "57014" } })).toBeUndefined();
  });

  it("classifies errors for logs by code or class name only, never the message", () => {
    expect(financialReadErrorKind(raw("57014"))).toBe("57014");
    expect(financialReadErrorKind(known("P2028"))).toBe("P2028");
    expect(financialReadErrorKind(new TypeError("secret detail"))).toBe("TypeError");
    expect(financialReadErrorKind({ code: "not-a-code" })).toBe("unknown");
    expect(financialReadErrorKind(undefined)).toBe("unknown");
  });
});
