import { describe, expect, it } from "vitest";
import { currentMonthPeriod, formatMoney, formatUtc, groupDigits, periodError } from "./balances-actions";

describe("billing presentation helpers (string arithmetic only)", () => {
  it("groups digits without changing them", () => {
    expect(groupDigits("2500.00")).toBe("2,500.00");
    expect(groupDigits("-1234567")).toBe("-1,234,567");
    expect(groupDigits("999")).toBe("999");
    expect(groupDigits("123456789012345.67")).toBe("123,456,789,012,345.67");
    expect(groupDigits("0.00")).toBe("0.00");
  });

  it("formats money with the currency code; JPY has no minor digits", () => {
    expect(formatMoney({ micros: "2500000000", display: "2500.00", exact: true }, "USD")).toBe("2,500.00 USD");
    expect(formatMoney({ micros: "1500000000", display: "1500", exact: true }, "JPY")).toBe("1,500 JPY");
  });

  it("marks a truncated (inexact) display instead of presenting it as exact", () => {
    expect(formatMoney({ micros: "4999", display: "0.00", exact: false }, "USD")).toBe("≈ 0.00 USD");
    expect(formatMoney({ micros: "-1234567890", display: "-1234.56", exact: false }, "USD")).toBe("≈ -1,234.56 USD");
  });

  it("UTC timestamps and the default current-month period", () => {
    expect(formatUtc("2026-11-15T10:05:59.999Z")).toBe("2026-11-15 10:05");
    expect(currentMonthPeriod(new Date("2026-12-02T23:59:00Z"))).toEqual({ from: "2026-12-01", to: "2026-12-02" });
  });

  it("mirrors the API period rule", () => {
    const now = new Date("2026-12-02T12:00:00Z");
    expect(periodError("2026-11-01", "2026-11-30", now)).toBeNull();
    expect(periodError("2025-12-02", "2026-12-02", now)).toBeNull(); // 366 days
    expect(periodError("2025-12-01", "2026-12-02", now)).toMatch(/366/);
    expect(periodError("2026-11-30", "2026-11-01", now)).toMatch(/before/);
    expect(periodError("2026-12-03", "2026-12-04", now)).toMatch(/future/);
    expect(periodError("", "2026-12-01", now)).toMatch(/Choose/);
  });
});
