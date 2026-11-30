import { describe, expect, it } from "vitest";
import {
  FINANCIAL_AUDIT_MAX_RANGE_DAYS,
  ListFinancialAuditQuery,
  ListOwnBillingAccountsQuery,
  ListPlatformBillingAccountsQuery,
  ListTransitionsQuery,
  pageOf,
} from "./financial-read.contract";

const UUID = "01960000-0000-7000-8000-000000000001";

describe("financial read DTOs (Phase 13-2B S8)", () => {
  it("defaults the page size to 25 and accepts 1..100", () => {
    expect(ListOwnBillingAccountsQuery.parse({}).limit).toBe(25);
    expect(ListOwnBillingAccountsQuery.parse({ limit: "1" }).limit).toBe(1);
    expect(ListOwnBillingAccountsQuery.parse({ limit: "100" }).limit).toBe(100);
  });

  it.each(["0", "101", "-1", "2.5", "abc"])("rejects limit=%s", (limit) => {
    expect(ListOwnBillingAccountsQuery.safeParse({ limit }).success).toBe(false);
    expect(ListTransitionsQuery.safeParse({ limit }).success).toBe(false);
    expect(ListFinancialAuditQuery.safeParse({ limit }).success).toBe(false);
  });

  it("the tenant path refuses a tenant filter, unknown keys and a sort parameter", () => {
    expect(ListOwnBillingAccountsQuery.safeParse({ tenantId: UUID }).success).toBe(false);
    expect(ListOwnBillingAccountsQuery.safeParse({ sort: "label" }).success).toBe(false);
    expect(ListOwnBillingAccountsQuery.safeParse({ orderBy: "createdAt" }).success).toBe(false);
    expect(ListTransitionsQuery.safeParse({ actorUserId: UUID }).success).toBe(false);
  });

  it("the platform path accepts only a uuid tenant filter", () => {
    expect(ListPlatformBillingAccountsQuery.parse({ tenantId: UUID }).tenantId).toBe(UUID);
    expect(ListPlatformBillingAccountsQuery.safeParse({ tenantId: "not-a-uuid" }).success).toBe(false);
    expect(ListPlatformBillingAccountsQuery.safeParse({ sort: "id" }).success).toBe(false);
  });

  it("allowlists status and currency enums and a uuid cursor", () => {
    expect(ListOwnBillingAccountsQuery.parse({ status: "ACTIVE", currency: "USD" })).toMatchObject({ status: "ACTIVE", currency: "USD" });
    expect(ListOwnBillingAccountsQuery.safeParse({ status: "DELETED" }).success).toBe(false);
    expect(ListOwnBillingAccountsQuery.safeParse({ currency: "usd'--" }).success).toBe(false);
    expect(ListOwnBillingAccountsQuery.safeParse({ cursor: "1 OR 1=1" }).success).toBe(false);
    expect(ListOwnBillingAccountsQuery.parse({ cursor: UUID }).cursor).toBe(UUID);
  });

  it("audit filters: operation format, decision enum, offset datetimes", () => {
    expect(ListFinancialAuditQuery.parse({ operation: "billing_account.transition", decision: "DENIED" })).toMatchObject({
      operation: "billing_account.transition",
      decision: "DENIED",
    });
    for (const operation of ["Billing.X", "billing", "billing.*", "billing.x;drop", "a".repeat(70) + ".b"]) {
      expect(ListFinancialAuditQuery.safeParse({ operation }).success, operation).toBe(false);
    }
    expect(ListFinancialAuditQuery.safeParse({ decision: "MAYBE" }).success).toBe(false);
    expect(ListFinancialAuditQuery.safeParse({ from: "2026-11-01" }).success).toBe(false);
    expect(ListFinancialAuditQuery.parse({ from: "2026-11-01T00:00:00Z" }).from).toBe("2026-11-01T00:00:00Z");
  });

  it(`audit date range must be positive and at most ${FINANCIAL_AUDIT_MAX_RANGE_DAYS} days`, () => {
    const from = "2026-08-01T00:00:00Z";
    const ok = new Date(Date.parse(from) + FINANCIAL_AUDIT_MAX_RANGE_DAYS * 86_400_000).toISOString();
    const tooLong = new Date(Date.parse(from) + FINANCIAL_AUDIT_MAX_RANGE_DAYS * 86_400_000 + 1000).toISOString();
    expect(ListFinancialAuditQuery.safeParse({ from, to: ok }).success).toBe(true);
    expect(ListFinancialAuditQuery.safeParse({ from, to: tooLong }).success).toBe(false);
    expect(ListFinancialAuditQuery.safeParse({ from, to: from }).success).toBe(false);
    expect(ListFinancialAuditQuery.safeParse({ from: ok, to: from }).success).toBe(false);
  });
});

describe("pageOf", () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `id-${i}` }));

  it("returns no cursor when the (limit + 1) probe row is absent", () => {
    expect(pageOf(rows(0), 25)).toEqual({ items: [], nextCursor: null });
    expect(pageOf(rows(25), 25)).toMatchObject({ nextCursor: null });
    expect(pageOf(rows(25), 25).items).toHaveLength(25);
  });

  it("trims the probe row and uses the last returned id as the cursor", () => {
    const p = pageOf(rows(26), 25);
    expect(p.items).toHaveLength(25);
    expect(p.nextCursor).toBe("id-24");
  });
});
