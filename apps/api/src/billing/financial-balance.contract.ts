import { Currency } from "@prisma/client";
import { z } from "zod";
import { currencyMinorDigits } from "./prepaid-funding.contract";
import { MICROS_PER_UNIT, type Micros } from "./money";

/**
 * Ledger-derived balances, transaction history and on-demand statements (Phase 13-3D;
 * ADR-0027). Request DTOs, period rules, the balance interpretation and the fixed
 * response projections.
 *
 * - Every amount comes from committed ledger legs: signed integer micros, debit positive.
 * - Amounts travel as decimal strings of micros. Display strings are truncated toward
 *   zero to the currency's minor digits, never rounded, and never used for arithmetic.
 * - Nothing is aggregated across currencies.
 */

export const BILLING_BALANCE_READ_PERMISSION = "billing.balance.read";

/** Longest period a history or statement request may cover (UTC calendar days, inclusive). */
export const BALANCE_PERIOD_MAX_DAYS = 366;
/** Statement lines read in the statement's single snapshot; beyond this `linesTruncated` is set. */
export const STATEMENT_MAX_LINES = 500;
/** Page size the statement uses to read its lines (the read functions accept at most 101). */
export const STATEMENT_LINE_PAGE = 100;

const DAY_MS = 86_400_000;
const Limit = z.coerce.number().int().min(1).max(100).default(25);
const Cursor = z.string().uuid().optional();

/** A real UTC calendar date `YYYY-MM-DD` (rejects 2026-02-30, 2026-13-01, …). */
export const CalendarDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD")
  .refine((s) => {
    const d = new Date(`${s}T00:00:00.000Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }, "not a calendar date");

/** Period = [from 00:00Z, to + 1 day 00:00Z); at most 366 days; `from` not in the future. */
export function periodBounds(from: string, to: string): { startsAt: Date; endsBefore: Date } {
  const startsAt = new Date(`${from}T00:00:00.000Z`);
  const endsBefore = new Date(new Date(`${to}T00:00:00.000Z`).getTime() + DAY_MS);
  return { startsAt, endsBefore };
}

function refinePeriod(q: { from: string; to: string }, ctx: z.RefinementCtx, now: () => Date) {
  const { startsAt, endsBefore } = periodBounds(q.from, q.to);
  if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsBefore.getTime())) return; // CalendarDate already failed
  const days = (endsBefore.getTime() - startsAt.getTime()) / DAY_MS;
  if (days < 1) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["to"], message: "to must not be before from" });
  else if (days > BALANCE_PERIOD_MAX_DAYS)
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["to"], message: `period must not exceed ${BALANCE_PERIOD_MAX_DAYS} days` });
  if (startsAt.getTime() > now().getTime()) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["from"], message: "from must not be in the future" });
}

/** Tenant path: the caller's own tenant only; no tenant filter accepted. */
export const ListOwnBalancesQuery = z.object({ currency: z.nativeEnum(Currency).optional(), limit: Limit, cursor: Cursor }).strict();
export type ListOwnBalancesInput = z.infer<typeof ListOwnBalancesQuery>;

/** Platform path: optional explicit tenant filter (cross-tenant when absent). */
export const ListPlatformBalancesQuery = ListOwnBalancesQuery.extend({ tenantId: z.string().uuid().optional() }).strict();
export type ListPlatformBalancesInput = z.infer<typeof ListPlatformBalancesQuery>;

export const LEDGER_ENTRY_CATEGORIES = ["FUNDING", "OTHER"] as const;
export type LedgerEntryCategory = (typeof LEDGER_ENTRY_CATEGORIES)[number];

export const makeListLedgerEntriesQuery = (now: () => Date = () => new Date()) =>
  z
    .object({
      from: CalendarDate,
      to: CalendarDate,
      category: z.enum(LEDGER_ENTRY_CATEGORIES).optional(),
      order: z.enum(["asc", "desc"]).default("desc"),
      limit: Limit,
      cursor: Cursor,
    })
    .strict()
    .superRefine((q, ctx) => refinePeriod(q, ctx, now));
export const ListLedgerEntriesQuery = makeListLedgerEntriesQuery();
export type ListLedgerEntriesInput = z.infer<typeof ListLedgerEntriesQuery>;

export const makeStatementQuery = (now: () => Date = () => new Date()) =>
  z
    .object({ from: CalendarDate, to: CalendarDate })
    .strict()
    .superRefine((q, ctx) => refinePeriod(q, ctx, now));
export const StatementQuery = makeStatementQuery();
export type StatementInput = z.infer<typeof StatementQuery>;

// ---- interpretation (pure) ----

export type NormalBalanceSide = "DEBIT" | "CREDIT";

/** An exact amount: integer micros, plus a display string at the currency's minor digits. */
export interface MoneyAmount {
  /** Signed integer micros as a decimal string (exact). */
  micros: string;
  /** Display string, truncated toward zero to the currency's minor digits (never rounded). */
  display: string;
  /** False when the display string dropped non-zero sub-minor micros. */
  exact: boolean;
}

/** Micros → display string truncated toward zero to `currency`'s minor digits. */
export function moneyAmount(micros: Micros, currency: Currency): MoneyAmount {
  const digits = currencyMinorDigits(currency);
  const unitPerMinor = MICROS_PER_UNIT / 10n ** BigInt(digits);
  const neg = micros < 0n;
  const abs = neg ? -micros : micros;
  const minor = abs / unitPerMinor; // truncation toward zero
  const exact = abs % unitPerMinor === 0n;
  const scale = 10n ** BigInt(digits);
  const whole = minor / scale;
  const frac = minor % scale;
  const body = digits === 0 ? whole.toString() : `${whole.toString()}.${frac.toString().padStart(digits, "0")}`;
  return { micros: micros.toString(), display: `${neg && minor !== 0n ? "-" : ""}${body}`, exact };
}

/** Normal-balance interpretation: raw for DEBIT-normal, −raw for CREDIT-normal accounts. */
export function normalBalanceMicros(raw: Micros, side: NormalBalanceSide): Micros {
  return (side === "DEBIT" ? raw : -raw) as Micros;
}

/** Integer minor units → micros (pending funding amounts are stored in minor units). */
export function minorToMicros(minor: bigint, currency: Currency): Micros {
  return (minor * (MICROS_PER_UNIT / 10n ** BigInt(currencyMinorDigits(currency)))) as Micros;
}

/**
 * Parses an integer sum returned as text by a read function into exact micros.
 * Aggregates (balances, period totals) are exact but may exceed the per-amount
 * ±1e15 bound, so only the integer shape is enforced; anything else is a server fault.
 */
export function microsFromDb(text: string): Micros {
  if (typeof text !== "string" || !/^-?\d{1,40}$/.test(text)) throw new Error("financial read returned a malformed integer amount");
  return BigInt(text) as Micros;
}

// ---- response projections (fixed field lists; nothing else is ever returned) ----

export interface NotSupported {
  state: "not_supported";
  reason: string;
}
export interface NotAvailable {
  state: "not_available";
  reason: string;
}

export interface LedgerAccountRef {
  id: string;
  code: string;
  normalBalance: NormalBalanceSide;
}

export interface LedgerBalance {
  state: "reported";
  /** Σ legs exactly as stored (debit positive). */
  rawBalanceMicros: string;
  /** The raw balance on the account's natural side (positive = natural side). */
  normalBalanceMicros: string;
  /** Customer-facing funded balance (customer_funds is CREDIT-normal: −raw). */
  fundedBalance: MoneyAmount;
  entryCount: number;
  lastEffectiveAt: string | null;
}

export interface PendingFunding {
  state: "reported";
  count: number;
  amount: MoneyAmount;
  /** Always false: pending requests never affect any balance. */
  includedInBalance: false;
}

export interface BillingAccountBalanceView {
  billingAccountId: string;
  tenantId: string;
  accountNumber: string;
  label: string;
  currency: Currency;
  mode: string;
  status: string;
  ledgerAccount: LedgerAccountRef | null;
  balance: LedgerBalance | NotSupported;
  availableToSpend: NotSupported;
  reserved: NotSupported;
  outstandingExposure: NotSupported;
  pendingFunding: PendingFunding | NotAvailable;
  asOf: string;
}

export interface LedgerEntryView {
  transactionId: string;
  category: LedgerEntryCategory;
  operation: string;
  effectiveAt: string;
  recordedAt: string;
  currency: Currency;
  /** Side of the account's net leg amount in this transaction. */
  side: NormalBalanceSide;
  /** Net signed leg amount on the account (debit positive). */
  amountMicros: string;
  /** Effect on the customer-facing funded balance (−amount for customer_funds). */
  fundedEffect: MoneyAmount;
  /** Raw running balance after this entry (whole history, all categories). */
  runningBalanceMicros: string;
  runningFundedBalance: MoneyAmount;
  bankReference: string | null;
  /** Platform scope only. */
  fundingRequestId?: string | null;
}

export interface LedgerEntryPage {
  items: LedgerEntryView[];
  nextCursor: string | null;
}

export interface LedgerEntryLegView {
  ledgerAccountCode: string;
  ledgerAccountType: string;
  amountMicros: string;
  side: NormalBalanceSide;
  isSubjectAccount: boolean;
}

export interface LedgerEntryDetailView {
  transactionId: string;
  category: LedgerEntryCategory;
  operation: string;
  effectiveAt: string;
  recordedAt: string;
  currency: Currency;
  side: NormalBalanceSide;
  amountMicros: string;
  fundedEffect: MoneyAmount;
  bankReference: string | null;
  valueDate: string | null;
  /** Platform scope only. */
  fundingRequestId?: string | null;
  /** Tenant scope: the account's own leg(s) only; platform scope: every leg. */
  legs: LedgerEntryLegView[];
}

export interface StatementFigure {
  rawMicros: string;
  funded: MoneyAmount;
}

export interface StatementView {
  /** Always "ON_DEMAND": generated on request, never stored, numbered or issued. */
  kind: "ON_DEMAND";
  billingAccountId: string;
  tenantId: string;
  accountNumber: string;
  label: string;
  currency: Currency;
  ledgerAccount: LedgerAccountRef;
  period: { from: string; to: string; timezone: "UTC"; startsAt: string; endsBefore: string };
  generatedAt: string;
  opening: StatementFigure;
  /** Σ positive (debit) entry amounts in the period. Funded: decreases. */
  debits: StatementFigure;
  /** Σ |negative| (credit) entry amounts in the period. Funded: increases. */
  credits: StatementFigure;
  closing: StatementFigure;
  entryCount: number;
  lines: LedgerEntryView[];
  linesTruncated: boolean;
}

export interface PlatformLedgerAccountBalanceView {
  ledgerAccountId: string;
  code: string;
  currency: Currency;
  type: string;
  normalBalance: NormalBalanceSide;
  rawBalanceMicros: string;
  balance: MoneyAmount;
  entryCount: number;
}

export interface CustomerFundsTotalView {
  currency: Currency;
  accountCount: number;
  entryCount: number;
  rawBalanceMicros: string;
  fundedBalance: MoneyAmount;
}

export interface PlatformLedgerBalancesView {
  asOf: string;
  platformAccounts: PlatformLedgerAccountBalanceView[];
  customerFundsTotals: CustomerFundsTotalView[];
}
