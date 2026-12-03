import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { STATEMENT_HEADER, decimalToMicros, declaredBalanceToMicros, parseBankStatementCsv, splitLine } from "./bank-statement-csv";

const HEADER = STATEMENT_HEADER.join(",");
const TODAY = () => "2026-12-03";
const row = (o: Partial<Record<(typeof STATEMENT_HEADER)[number], string>> = {}) =>
  [
    o.bank_transaction_id ?? "BTX-0001",
    o.receiving_account ?? "GB33 BUKB 2020 1555 5555 55",
    o.bank_reference ?? "FT26335ABC123",
    o.booking_date ?? "2026-12-01",
    o.value_date ?? "2026-12-01",
    o.currency ?? "USD",
    o.direction ?? "CREDIT",
    o.amount ?? "2500.00",
    o.description ?? "Customer transfer",
  ].join(",");
const file = (...lines: string[]) => Buffer.from(`${[HEADER, ...lines].join("\n")}\n`, "utf8");
const parse = (b: Buffer) => parseBankStatementCsv(b, TODAY);
function fails(b: Buffer) {
  const r = parse(b);
  if (r.ok) throw new Error("expected a refusal");
  return r.error;
}

describe("parseBankStatementCsv — accepted files (ADR-0028 R3)", () => {
  it("parses the template into exact integer micros and normalized identifiers", () => {
    const b = file(row());
    const r = parse(b);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.contentSha256).toBe(createHash("sha256").update(b).digest("hex"));
    expect(r.currency).toBe("USD");
    expect(r.accountIdentifier).toBe("GB33BUKB20201555555555");
    expect(r.rows).toEqual([
      {
        bankTransactionId: "BTX-0001",
        accountIdentifier: "GB33BUKB20201555555555",
        bankReference: "FT26335ABC123",
        bookingDate: "2026-12-01",
        valueDate: "2026-12-01",
        currency: "USD",
        direction: "CREDIT",
        amountMicros: "2500000000",
        description: "Customer transfer",
      },
    ]);
  });
  it("tolerates a UTF-8 BOM and CRLF line breaks; the hash covers the exact bytes", () => {
    const b = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`${HEADER}\r\n${row()}\r\n`, "utf8")]);
    const r = parse(b);
    expect(r.ok).toBe(true);
    expect(r.contentSha256).toBe(createHash("sha256").update(b).digest("hex"));
  });
  it("accepts RFC 4180 quoted fields with escaped quotes and commas; empty optional fields become null", () => {
    const r = parse(file(row({ bank_transaction_id: "", bank_reference: '"REF, ""A"""', description: "" })));
    expect(r.ok && r.rows[0]).toMatchObject({ bankTransactionId: null, bankReference: 'REF, "A"', description: null });
  });
  it("JPY has no minor digits; 1500 → 1,500,000,000 micros", () => {
    const r = parse(file(row({ currency: "JPY", amount: "1500" })));
    expect(r.ok && r.rows[0].amountMicros).toBe("1500000000");
  });
  it("keeps DEBIT rows (excluded from matching, kept as evidence)", () => {
    const r = parse(file(row(), row({ bank_transaction_id: "BTX-0002", direction: "DEBIT", amount: "10.00" })));
    expect(r.ok && r.rows.map((x) => x.direction)).toEqual(["CREDIT", "DEBIT"]);
  });
});

describe("parseBankStatementCsv — refusals", () => {
  it.each([
    ["empty", Buffer.alloc(0)],
    ["header only", Buffer.from(`${HEADER}\n`)],
  ])("%s file", (_n, b) => expect(fails(b).line).toBe(0));
  it("over 1 MiB", () => expect(fails(Buffer.alloc(1024 * 1024 + 1, 0x41)).problem).toMatch(/1 MiB/));
  it("invalid UTF-8", () => expect(fails(Buffer.concat([file(row()), Buffer.from([0xc3, 0x28])])).problem).toMatch(/UTF-8/));
  it("NUL / tab / stray CR control characters", () => {
    expect(fails(file(row({ description: "a\u0000b" }))).line).toBe(2);
    expect(fails(file(row({ description: "a\tb" }))).line).toBe(2);
    expect(fails(Buffer.from(`${HEADER}\n${row()}\rX\n`)).line).toBe(2);
  });
  it("invisible formatting characters (bidi overrides / isolates, zero-width, word joiner)", () => {
    for (const ch of ["‮", "⁦", "​", "‏", "⁠", "﻿"]) {
      expect(fails(file(row({ bank_reference: `FT26${ch}335ABC` }))).line).toBe(2);
    }
  });
  it("a wrong header", () => expect(fails(Buffer.from(`amount,currency\n${row()}\n`)).line).toBe(1));
  it("more than 2,000 data rows", () => {
    const lines = Array.from({ length: 2001 }, (_, i) => row({ bank_transaction_id: `T${i}` }));
    expect(fails(file(...lines)).problem).toMatch(/2000/);
  });
  it("wrong field count, a blank line, unterminated or stray quotes", () => {
    expect(fails(file("a,b,c")).problem).toMatch(/expected 9 fields/);
    expect(fails(file(row(), "", row({ bank_transaction_id: "B2" }))).problem).toMatch(/blank/);
    expect(fails(file(row({ description: '"open' }))).problem).toMatch(/unterminated/);
    expect(fails(file(row({ description: 'a"b' }))).problem).toMatch(/quote/);
    expect(fails(file(`${row()},extra`)).problem).toMatch(/fields/);
  });
  it.each(["=SUM(A1)", "+1", "-1", "@cmd", '"=HYPERLINK(1)"'])("formula-injection cell %s is refused, not rewritten", (cell) => {
    const e = fails(file(row({ description: cell })));
    expect(e.problem).toMatch(/formula/);
    expect(e.column).toBe("description");
  });
  it("amount: sign, exponent, separators, spaces, zero, too many decimals, above the bound", () => {
    for (const amount of ["-1.00", "1e3", "\"1,000.00\"", "1 000", "0", "0.00", "10.001", "1000000000.01", "01.00"]) {
      expect(fails(file(row({ amount }))).column).toBe("amount");
    }
    expect(fails(file(row({ currency: "JPY", amount: "1.5" }))).column).toBe("amount");
  });
  it("dates: format, impossible, before 2000, future", () => {
    for (const d of ["2026/12/01", "2026-02-30", "1999-12-31", "2026-12-04"]) expect(fails(file(row({ value_date: d }))).column).toBe("value_date");
  });
  it("currency, direction, identifiers, reference and description formats", () => {
    expect(fails(file(row({ currency: "usd" }))).column).toBe("currency");
    for (const inherited of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
      expect(fails(file(row({ currency: inherited }))).column).toBe("currency");
    }
    expect(fails(file(row({ direction: "credit" }))).column).toBe("direction");
    expect(fails(file(row({ receiving_account: "12AB" }))).column).toBe("receiving_account");
    expect(fails(file(row({ bank_transaction_id: "bad id!" }))).column).toBe("bank_transaction_id");
    expect(fails(file(row({ bank_reference: "---" }))).column).toBe("bank_reference");
    expect(fails(file(row({ bank_reference: "x".repeat(141) }))).column).toBe("bank_reference");
    expect(fails(file(row({ description: "d".repeat(141) }))).column).toBe("description");
  });
  it("one currency and one receiving account per file", () => {
    expect(fails(file(row(), row({ bank_transaction_id: "B2", currency: "EUR" }))).column).toBe("currency");
    expect(fails(file(row(), row({ bank_transaction_id: "B2", receiving_account: "DE89370400440532013000" }))).column).toBe("receiving_account");
  });
});

describe("money helpers (no floats, no rounding)", () => {
  it("decimalToMicros is exact string arithmetic", () => {
    expect(decimalToMicros("2500.00", 2, 2)).toBe("2500000000");
    expect(decimalToMicros("0.01", 2, 2)).toBe("10000");
    expect(decimalToMicros("1000000000", 2, 2)).toBe("1000000000000000");
  });
  it("declaredBalanceToMicros handles signs and up to 6 fraction digits", () => {
    expect(declaredBalanceToMicros("-12.5")).toBe("-12500000");
    expect(declaredBalanceToMicros("0")).toBe("0");
    expect(declaredBalanceToMicros("7.000001")).toBe("7000001");
  });
  it("splitLine handles quoted and unquoted fields", () => {
    expect(splitLine('a,"b,c",d', 1)).toEqual(["a", "b,c", "d"]);
    expect(splitLine(",,", 1)).toEqual(["", "", ""]);
  });
});
