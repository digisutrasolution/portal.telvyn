import { api } from "@/lib/api/client";
import type {
  BillingAccountBalance,
  BillingBalancePage,
  LedgerEntryDetail,
  LedgerEntryPage,
  MoneyAmount,
  PlatformLedgerBalances,
  Statement,
} from "@/lib/contracts";

/**
 * Read-only balance / history / statement API calls (Phase 13-3D; ADR-0027;
 * `billing.balance.read`).
 *
 * - `scope: "platform"` uses the cross-tenant platform paths. The API re-checks the
 *   PLATFORM tenant and the governed key on every call.
 * - Amounts are exact strings from the ledger. This module never converts them to
 *   numbers.
 */
export type BalanceScope = "tenant" | "platform";

const base = (scope: BalanceScope) => (scope === "platform" ? "/v1/platform" : "/v1");

function query(params: Record<string, string | number | undefined>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") qs.set(k, String(v));
  const s = qs.toString();
  return s ? `?${s}` : "";
}

export interface ListBalancesParams {
  currency?: string;
  tenantId?: string;
  limit?: number;
  cursor?: string;
}

export function listBalances(scope: BalanceScope, params: ListBalancesParams = {}, signal?: AbortSignal): Promise<BillingBalancePage> {
  const { tenantId, ...rest } = params;
  return api.get<BillingBalancePage>(`${base(scope)}/billing-balances${query({ ...rest, ...(scope === "platform" ? { tenantId } : {}) })}`, { signal });
}

export function getBalance(scope: BalanceScope, billingAccountId: string, signal?: AbortSignal): Promise<BillingAccountBalance> {
  return api.get<BillingAccountBalance>(`${base(scope)}/billing-accounts/${billingAccountId}/balance`, { signal });
}

export interface ListEntriesParams {
  from: string;
  to: string;
  category?: "FUNDING" | "OTHER";
  order?: "asc" | "desc";
  limit?: number;
  cursor?: string;
}

export function listLedgerEntries(scope: BalanceScope, billingAccountId: string, params: ListEntriesParams, signal?: AbortSignal): Promise<LedgerEntryPage> {
  return api.get<LedgerEntryPage>(`${base(scope)}/billing-accounts/${billingAccountId}/ledger-entries${query({ ...params })}`, { signal });
}

export function getLedgerEntry(scope: BalanceScope, billingAccountId: string, transactionId: string, signal?: AbortSignal): Promise<LedgerEntryDetail> {
  return api.get<LedgerEntryDetail>(`${base(scope)}/billing-accounts/${billingAccountId}/ledger-entries/${transactionId}`, { signal });
}

export function getStatement(scope: BalanceScope, billingAccountId: string, period: { from: string; to: string }, signal?: AbortSignal): Promise<Statement> {
  return api.get<Statement>(`${base(scope)}/billing-accounts/${billingAccountId}/statement${query(period)}`, { signal });
}

export function getPlatformLedgerBalances(signal?: AbortSignal): Promise<PlatformLedgerBalances> {
  return api.get<PlatformLedgerBalances>("/v1/platform/ledger-balances", { signal });
}

// ---- presentation helpers (pure; string arithmetic only, never floats) ----

/** "2500.00" → "2,500.00"; "-1234567" → "-1,234,567". Grouping only; digits unchanged. */
export function groupDigits(display: string): string {
  const neg = display.startsWith("-");
  const body = neg ? display.slice(1) : display;
  const [whole, frac] = body.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : ""}${grouped}${frac !== undefined ? `.${frac}` : ""}`;
}

/**
 * A money amount for display: grouped digits + currency code. When the API flags the
 * display as inexact (sub-minor micros truncated), it is prefixed with "≈" so a
 * truncated value is never presented as exact.
 */
export function formatMoney(amount: MoneyAmount, currency: string): string {
  return `${amount.exact ? "" : "≈ "}${groupDigits(amount.display)} ${currency}`;
}

/** ISO timestamp → "YYYY-MM-DD HH:MM" in UTC (the API's timezone for every financial read). */
export function formatUtc(isoString: string): string {
  return `${isoString.slice(0, 10)} ${isoString.slice(11, 16)}`;
}

/** UTC calendar date (YYYY-MM-DD) of a Date. */
export function utcDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Default period: the current UTC month up to today. */
export function currentMonthPeriod(now: Date = new Date()): { from: string; to: string } {
  const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return { from: utcDate(first), to: utcDate(now) };
}

/** Client-side mirror of the API period rule (the API re-validates): from ≤ to ≤ 366 days, from not in the future. */
export function periodError(from: string, to: string, now: Date = new Date()): string | null {
  const re = /^\d{4}-\d{2}-\d{2}$/;
  if (!re.test(from) || !re.test(to)) return "Choose both a start and an end date.";
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return "Choose valid dates.";
  if (b < a) return "The end date must not be before the start date.";
  if ((b - a) / 86_400_000 + 1 > 366) return "The period must not exceed 366 days.";
  if (from > utcDate(now)) return "The start date must not be in the future.";
  return null;
}
