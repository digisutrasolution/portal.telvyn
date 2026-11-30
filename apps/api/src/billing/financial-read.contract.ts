import { BillingAccountStatus, Currency, FinancialAuditDecision } from "@prisma/client";
import { z } from "zod";

/**
 * Restricted financial metadata reads (Phase 13-2B S8; ADR-0022 Amendment 5
 * BA-01 / BA-12, Amendment 7). Request DTOs and the fixed response projections.
 *
 * Pagination follows the project convention (`common/pagination.ts`): keyset on
 * UUIDv7 ids, newest first, the last id of a page is the next cursor; limit
 * 1..100, default 25. A cursor never carries authority — the database function
 * re-applies the actor's scope on every page.
 *
 * Balances, statements and exports are NOT part of S8 (BA-12: balance/statement
 * functions before 13-3; export rules open).
 */

export const BILLING_ACCOUNT_READ_PERMISSION = "billing.account.read";
export const BILLING_LIFECYCLE_READ_PERMISSION = "billing.lifecycle.read";
export const BILLING_AUDIT_READ_PERMISSION = "billing.audit.read";

/** Statement timeout applied inside every read-only read transaction (ms). */
export const FINANCIAL_READ_STATEMENT_TIMEOUT_MS = 5_000;
/** Maximum audit query window when both bounds are given (days). */
export const FINANCIAL_AUDIT_MAX_RANGE_DAYS = 92;

const Limit = z.coerce.number().int().min(1).max(100).default(25);
const Cursor = z.string().uuid().optional();

/** Tenant path — the caller's own tenant only; no tenant filter accepted. */
export const ListOwnBillingAccountsQuery = z
  .object({
    status: z.nativeEnum(BillingAccountStatus).optional(),
    currency: z.nativeEnum(Currency).optional(),
    limit: Limit,
    cursor: Cursor,
  })
  .strict();
export type ListOwnBillingAccountsInput = z.infer<typeof ListOwnBillingAccountsQuery>;

/** Platform path — optional explicit tenant filter (cross-tenant when absent). */
export const ListPlatformBillingAccountsQuery = ListOwnBillingAccountsQuery.extend({
  tenantId: z.string().uuid().optional(),
}).strict();
export type ListPlatformBillingAccountsInput = z.infer<typeof ListPlatformBillingAccountsQuery>;

export const ListTransitionsQuery = z.object({ limit: Limit, cursor: Cursor }).strict();
export type ListTransitionsInput = z.infer<typeof ListTransitionsQuery>;

export const ListFinancialAuditQuery = z
  .object({
    tenantId: z.string().uuid().optional(),
    billingAccountId: z.string().uuid().optional(),
    operation: z
      .string()
      .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/)
      .max(64)
      .optional(),
    decision: z.nativeEnum(FinancialAuditDecision).optional(),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    limit: Limit,
    cursor: Cursor,
  })
  .strict()
  .superRefine((q, ctx) => {
    if (q.from && q.to) {
      const span = Date.parse(q.to) - Date.parse(q.from);
      if (!(span > 0)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["to"], message: "to must be after from" });
      else if (span > FINANCIAL_AUDIT_MAX_RANGE_DAYS * 86_400_000)
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["to"], message: `range must not exceed ${FINANCIAL_AUDIT_MAX_RANGE_DAYS} days` });
    }
  });
export type ListFinancialAuditInput = z.infer<typeof ListFinancialAuditQuery>;

// ---- response projections (fixed field lists; nothing else is ever returned) ----

export interface BillingAccountView {
  id: string;
  tenantId: string;
  accountNumber: string;
  label: string;
  currency: Currency;
  mode: string;
  status: BillingAccountStatus;
  statusChangedAt: string;
  isDefault: boolean;
  createdAt: string;
}

export interface LedgerAccountIdentityView {
  id: string;
  code: string;
  currency: Currency;
  type: string;
  normalBalance: string;
  status: string;
  createdAt: string;
}

export interface BillingAccountDetailView extends BillingAccountView {
  /** Linked ledger-account identities only — no legs, no balances (BA-12). */
  ledgerAccounts: LedgerAccountIdentityView[];
}

export interface BillingAccountTransitionView {
  id: string;
  fromStatus: BillingAccountStatus;
  toStatus: BillingAccountStatus;
  reasonCode: string;
  createdAt: string;
  /** Platform path only; omitted for tenant callers. */
  actorUserId?: string;
  actorTenantId?: string;
}

export interface FinancialAuditEventView {
  id: string;
  createdAt: string;
  operation: string;
  decision: FinancialAuditDecision;
  tenantId: string;
  billingAccountId: string | null;
  actorUserId: string;
  actorTenantId: string;
  permission: string | null;
  reasonCode: string;
  before: unknown;
  after: unknown;
  details: unknown;
  correlationId: string | null;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/** Splits a (limit + 1) row set into a page and the next cursor. */
export function pageOf<T extends { id: string }>(rows: T[], limit: number): Page<T> {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  return { items, nextCursor: hasMore && items.length > 0 ? items[items.length - 1].id : null };
}
