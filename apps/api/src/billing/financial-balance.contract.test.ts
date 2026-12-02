import { describe, expect, it } from "vitest";
import {
  BALANCE_PERIOD_MAX_DAYS,
  CalendarDate,
  ListOwnBalancesQuery,
  ListPlatformBalancesQuery,
  makeListLedgerEntriesQuery,
  makeStatementQuery,
  microsFromDb,
  minorToMicros,
  moneyAmount,
  normalBalanceMicros,
  periodBounds,
} from "./financial-balance.contract";
import type { Micros } from "./money";

const m = (v: bigint) => v as Micros;
const NOW = () => new Date("2026-12-02T12:00:00.000Z");

describe("ADR-0027 balance interpretation (exact micros, sign-preserving)", () => {
  it("mandatory example: USD 2,500.00 funding", () => {
    const clearingRaw = m(2_500_000_000n); // cash_clearing:USD — ASSET, DEBIT-normal
    const fundsRaw = m(-2_500_000_000n); // customer_funds — LIABILITY, CREDIT-normal
    expect(normalBalanceMicros(clearingRaw, "DEBIT")).toBe(2_500_000_000n);
    expect(normalBalanceMicros(fundsRaw, "CREDIT")).toBe(2_500_000_000n);
    expect(moneyAmount(normalBalanceMicros(fundsRaw, "CREDIT"), "USD")).toEqual({ micros: "2500000000", display: "2500.00", exact: true });
    // The raw values are never changed by interpretation.
    expect(clearingRaw + fundsRaw).toBe(0n);
  });

  it("zero balance is a reported zero, never negative zero", () => {
    expect(moneyAmount(m(0n), "USD")).toEqual({ micros: "0", display: "0.00", exact: true });
    expect(moneyAmount(normalBalanceMicros(m(0n), "CREDIT"), "EUR").display).toBe("0.00");
  });

  it("display truncates toward zero and flags lost sub-minor micros (never rounds)", () => {
    expect(moneyAmount(m(1_999_999n), "USD")).toEqual({ micros: "1999999", display: "1.99", exact: false });
    expect(moneyAmount(m(-1_999_999n), "USD")).toEqual({ micros: "-1999999", display: "-1.99", exact: false });
    expect(moneyAmount(m(-9_999n), "USD")).toEqual({ micros: "-9999", display: "0.00", exact: false });
    expect(moneyAmount(m(1n), "GBP")).toEqual({ micros: "1", display: "0.00", exact: false });
    expect(moneyAmount(m(10_000n), "INR")).toEqual({ micros: "10000", display: "0.01", exact: true });
  });

  it("JPY has no minor digits", () => {
    expect(moneyAmount(m(1_500_000_000n), "JPY")).toEqual({ micros: "1500000000", display: "1500", exact: true });
    expect(moneyAmount(m(1_500_500_000n), "JPY")).toEqual({ micros: "1500500000", display: "1500", exact: false });
  });

  it("large exact values survive (no float conversion anywhere)", () => {
    const big = m(123_456_789_012_345_678_901n); // beyond Number.MAX_SAFE_INTEGER and the per-amount bound
    expect(moneyAmount(big, "USD")).toEqual({ micros: "123456789012345678901", display: "123456789012345.67", exact: false });
    expect(microsFromDb("-123456789012345678901")).toBe(-123_456_789_012_345_678_901n);
  });

  it("minor units convert to micros exactly per currency", () => {
    expect(minorToMicros(250_000n, "USD")).toBe(2_500_000_000n);
    expect(minorToMicros(2_500n, "JPY")).toBe(2_500_000_000n);
  });

  it("malformed database amounts are refused (server fault, not a silent zero)", () => {
    for (const bad of ["", "1.5", "1e9", " 1", "abc", "--1"]) expect(() => microsFromDb(bad)).toThrow();
  });
});

describe("ADR-0027 D7 period rules (UTC calendar dates, half-open, ≤ 366 days)", () => {
  const Entries = makeListLedgerEntriesQuery(NOW);
  const Statement = makeStatementQuery(NOW);

  it("bounds are [from 00:00Z, to + 1 day 00:00Z)", () => {
    const b = periodBounds("2026-11-01", "2026-11-30");
    expect(b.startsAt.toISOString()).toBe("2026-11-01T00:00:00.000Z");
    expect(b.endsBefore.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    const leap = periodBounds("2028-02-29", "2028-02-29");
    expect(leap.endsBefore.toISOString()).toBe("2028-03-01T00:00:00.000Z");
  });

  it("calendar dates are validated", () => {
    for (const ok of ["2026-01-01", "2028-02-29", "2026-12-31"]) expect(CalendarDate.safeParse(ok).success).toBe(true);
    for (const bad of ["2026-02-30", "2026-13-01", "2027-02-29", "2026-1-1", "2026-01-01T00:00:00Z", "", "20260101"])
      expect(CalendarDate.safeParse(bad).success).toBe(false);
  });

  it("a single day and the 366-day maximum are accepted; 367 days is refused", () => {
    expect(Statement.safeParse({ from: "2026-11-30", to: "2026-11-30" }).success).toBe(true);
    expect(Statement.safeParse({ from: "2025-12-02", to: "2026-12-02" }).success).toBe(true); // 366 days
    expect(Statement.safeParse({ from: "2025-12-01", to: "2026-12-02" }).success).toBe(false); // 367 days
    expect(BALANCE_PERIOD_MAX_DAYS).toBe(366);
  });

  it("to before from, and a future from, are refused", () => {
    expect(Statement.safeParse({ from: "2026-11-02", to: "2026-11-01" }).success).toBe(false);
    expect(Statement.safeParse({ from: "2026-12-03", to: "2026-12-04" }).success).toBe(false);
  });

  it("history query: defaults, allowlisted category/order, strict keys, limit bounds, uuid cursor", () => {
    const ok = Entries.parse({ from: "2026-11-01", to: "2026-11-30" });
    expect(ok).toEqual({ from: "2026-11-01", to: "2026-11-30", order: "desc", limit: 25 });
    expect(Entries.safeParse({ from: "2026-11-01", to: "2026-11-30", category: "FUNDING", order: "asc", limit: "100" }).success).toBe(true);
    expect(Entries.safeParse({ from: "2026-11-01", to: "2026-11-30", limit: "101" }).success).toBe(false);
    expect(Entries.safeParse({ from: "2026-11-01", to: "2026-11-30", limit: "0" }).success).toBe(false);
    expect(Entries.safeParse({ from: "2026-11-01", to: "2026-11-30", category: "REFUND" }).success).toBe(false);
    expect(Entries.safeParse({ from: "2026-11-01", to: "2026-11-30", order: "random" }).success).toBe(false);
    expect(Entries.safeParse({ from: "2026-11-01", to: "2026-11-30", cursor: "not-a-uuid" }).success).toBe(false);
    expect(Entries.safeParse({ from: "2026-11-01", to: "2026-11-30", sort: "amount" }).success).toBe(false);
    expect(Entries.safeParse({ from: "2026-11-01", to: "2026-11-30", tenantId: "01960000-0000-7000-8000-000000000001" }).success).toBe(false);
    expect(Entries.safeParse({ to: "2026-11-30" }).success).toBe(false);
  });

  it("tenant list refuses a tenant filter; platform list accepts one", () => {
    const t = "01960000-0000-7000-8000-000000000001";
    expect(ListOwnBalancesQuery.safeParse({ tenantId: t }).success).toBe(false);
    expect(ListPlatformBalancesQuery.safeParse({ tenantId: t }).success).toBe(true);
    expect(ListOwnBalancesQuery.safeParse({ currency: "XXX" }).success).toBe(false);
  });
});
