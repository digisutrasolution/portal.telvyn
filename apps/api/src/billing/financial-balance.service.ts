import { Injectable, InternalServerErrorException, Logger, NotFoundException } from "@nestjs/common";
import type { Currency, Prisma } from "@prisma/client";
import { FinancialReadService, type ReadCaller, type ReadScope } from "./financial-read.service";
import {
  STATEMENT_LINE_PAGE,
  STATEMENT_MAX_LINES,
  microsFromDb,
  minorToMicros,
  moneyAmount,
  normalBalanceMicros,
  periodBounds,
  type BillingAccountBalanceView,
  type CustomerFundsTotalView,
  type LedgerEntryCategory,
  type LedgerEntryDetailView,
  type LedgerEntryPage,
  type LedgerEntryView,
  type ListLedgerEntriesInput,
  type ListOwnBalancesInput,
  type ListPlatformBalancesInput,
  type NormalBalanceSide,
  type PlatformLedgerAccountBalanceView,
  type PlatformLedgerBalancesView,
  type StatementFigure,
  type StatementInput,
  type StatementView,
} from "./financial-balance.contract";
import type { Micros } from "./money";

type BalanceRow = {
  billing_account_id: string;
  tenant_id: string;
  account_number: string;
  label: string;
  currency: Currency;
  mode: string;
  status: string;
  ledger_account_id: string | null;
  ledger_account_code: string | null;
  normal_balance: NormalBalanceSide | null;
  raw_balance_micros: string | null;
  entry_count: bigint | null;
  last_effective_at: Date | null;
  pending_count: bigint | null;
  pending_amount_minor: string | null;
};
type EntryRow = {
  found: boolean;
  transaction_id: string;
  category: LedgerEntryCategory;
  operation: string;
  effective_at: Date;
  recorded_at: Date;
  currency: Currency;
  amount_micros: string;
  running_balance_micros: string;
  bank_reference: string | null;
  funding_request_id: string | null;
};
type StatementRow = {
  found: boolean;
  ledger_account_id: string | null;
  currency: Currency | null;
  normal_balance: NormalBalanceSide | null;
  opening_micros: string | null;
  debit_micros: string | null;
  credit_micros: string | null;
  closing_micros: string | null;
  entry_count: bigint | null;
  generated_at: Date;
};
type EntryLegRow = {
  found: boolean;
  transaction_id: string;
  category: LedgerEntryCategory;
  operation: string;
  effective_at: Date;
  recorded_at: Date;
  currency: Currency;
  amount_micros: string;
  bank_reference: string | null;
  value_date: Date | null;
  funding_request_id: string | null;
  leg_account_code: string;
  leg_account_type: string;
  leg_amount_micros: string;
  leg_is_subject: boolean;
};
type PlatformRow = {
  kind: "PLATFORM_ACCOUNT" | "CUSTOMER_FUNDS_TOTAL";
  ledger_account_id: string | null;
  code: string;
  currency: Currency;
  type: string;
  normal_balance: NormalBalanceSide;
  raw_balance_micros: string;
  entry_count: bigint;
  account_count: bigint;
};

const iso = (d: Date) => new Date(d).toISOString();
const NOT_SUPPORTED_SPEND = { state: "not_supported", reason: "Usage reservations and charging are not implemented yet" } as const;
const NOT_SUPPORTED_RESERVED = { state: "not_supported", reason: "Fund reservations are not implemented yet" } as const;
const NOT_SUPPORTED_EXPOSURE = { state: "not_supported", reason: "Usage rating and credit exposure are not implemented yet" } as const;
const PENDING_NOT_AVAILABLE = { state: "not_available", reason: "Pending funding is visible to platform operators only" } as const;

/**
 * Ledger-derived balances, transaction history and on-demand statements (Phase 13-3D;
 * ADR-0027).
 *
 * - Every figure is computed on read from committed ledger legs by a SECURITY DEFINER
 *   read function. There is no stored balance.
 * - The functions re-verify the actor and the governed `billing.balance.read` key in the
 *   database and apply the scope:
 *     - TENANT = the caller's own tenant;
 *     - PLATFORM = cross-tenant, only for a member acting under the PLATFORM tenant.
 * - Reads run READ ONLY with a 5 s statement timeout. A statement's summary and lines are
 *   read in one REPEATABLE READ snapshot.
 * - Unknown and out-of-scope ids are the same 404.
 * - Platform reads are recorded in the operational audit log.
 */
@Injectable()
export class FinancialBalanceService {
  private readonly logger = new Logger("FinancialBalance");

  constructor(private readonly reads: FinancialReadService) {}

  async listBalances(
    caller: ReadCaller,
    scope: ReadScope,
    q: ListOwnBalancesInput | ListPlatformBalancesInput,
  ): Promise<{ items: BillingAccountBalanceView[]; nextCursor: string | null }> {
    const tenantFilter = "tenantId" in q ? (q.tenantId ?? null) : null;
    const { rows, asOf } = await this.reads.read(
      async (tx) => ({ rows: await this.balanceRows(tx, caller, scope, tenantFilter, q.currency ?? null, null, q.cursor ?? null, q.limit + 1), asOf: await snapshotTime(tx) }),
      { snapshot: true },
    );
    const hasMore = rows.length > q.limit;
    const items = (hasMore ? rows.slice(0, q.limit) : rows).map((r) => balanceView(r, scope, asOf));
    await this.reads.auditPlatformRead(caller, scope, "billing_balance.list_read", undefined, {
      tenantId: tenantFilter,
      currency: q.currency ?? null,
      returned: items.length,
    });
    return { items, nextCursor: hasMore && items.length > 0 ? items[items.length - 1].billingAccountId : null };
  }

  async getBalance(caller: ReadCaller, scope: ReadScope, billingAccountId: string): Promise<BillingAccountBalanceView> {
    const { rows, asOf } = await this.reads.read(
      async (tx) => ({ rows: await this.balanceRows(tx, caller, scope, null, null, billingAccountId, null, 1), asOf: await snapshotTime(tx) }),
      { snapshot: true },
    );
    const r = rows[0];
    await this.reads.auditPlatformRead(caller, scope, "billing_balance.read", billingAccountId, r ? { found: true, tenantId: r.tenant_id } : { found: false });
    if (!r) throw new NotFoundException("Billing account not found");
    return balanceView(r, scope, asOf);
  }

  async listEntries(caller: ReadCaller, scope: ReadScope, billingAccountId: string, q: ListLedgerEntriesInput): Promise<LedgerEntryPage> {
    const { startsAt, endsBefore } = periodBounds(q.from, q.to);
    const rows = await this.reads.read(
      (tx) => this.entryRows(tx, caller, scope, billingAccountId, startsAt, endsBefore, q.category ?? null, q.order, q.cursor ?? null, q.limit + 1),
      { snapshot: true },
    );
    if (rows.length === 1 && rows[0].found === false) {
      await this.reads.auditPlatformRead(caller, scope, "billing_balance.entries_read", billingAccountId, { found: false });
      throw new NotFoundException("Billing account not found");
    }
    const hasMore = rows.length > q.limit;
    const items = (hasMore ? rows.slice(0, q.limit) : rows).map((r) => entryView(r, scope));
    await this.reads.auditPlatformRead(caller, scope, "billing_balance.entries_read", billingAccountId, {
      from: q.from,
      to: q.to,
      category: q.category ?? null,
      returned: items.length,
    });
    return { items, nextCursor: hasMore && items.length > 0 ? items[items.length - 1].transactionId : null };
  }

  async getEntry(caller: ReadCaller, scope: ReadScope, billingAccountId: string, transactionId: string): Promise<LedgerEntryDetailView> {
    const { ctx } = caller;
    const rows = await this.reads.read((tx) =>
      tx.$queryRaw<EntryLegRow[]>`
        SELECT * FROM billing.billing_account_ledger_entry_read(
          ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${scope}, ${billingAccountId}::uuid, ${transactionId}::uuid)`,
    );
    const head = rows[0];
    if (!head || head.found === false) {
      await this.reads.auditPlatformRead(caller, scope, "billing_balance.entry_read", billingAccountId, { found: false, transactionId });
      throw new NotFoundException("Ledger entry not found");
    }
    const amount = microsFromDb(head.amount_micros);
    const view: LedgerEntryDetailView = {
      transactionId: head.transaction_id,
      category: head.category,
      operation: head.operation,
      effectiveAt: iso(head.effective_at),
      recordedAt: iso(head.recorded_at),
      currency: head.currency,
      side: sideOf(amount),
      amountMicros: amount.toString(),
      fundedEffect: moneyAmount(normalBalanceMicros(amount, "CREDIT"), head.currency),
      bankReference: head.bank_reference,
      valueDate: head.value_date ? iso(head.value_date).slice(0, 10) : null,
      ...(scope === "PLATFORM" ? { fundingRequestId: head.funding_request_id } : {}),
      legs: rows.map((l) => {
        const m = microsFromDb(l.leg_amount_micros);
        return { ledgerAccountCode: l.leg_account_code, ledgerAccountType: l.leg_account_type, amountMicros: m.toString(), side: sideOf(m), isSubjectAccount: l.leg_is_subject };
      }),
    };
    await this.reads.auditPlatformRead(caller, scope, "billing_balance.entry_read", billingAccountId, { found: true, transactionId });
    return view;
  }

  /**
   * On-demand statement (ADR-0027 D8). One READ ONLY, REPEATABLE READ snapshot covers
   * the account identity, the summary and up to STATEMENT_MAX_LINES lines. The
   * invariants are asserted before anything is returned:
   *   - opening + debits − credits = closing;
   *   - with complete lines, Σ lines = debits − credits and the last running balance = closing.
   */
  async getStatement(caller: ReadCaller, scope: ReadScope, billingAccountId: string, q: StatementInput): Promise<StatementView> {
    const { ctx } = caller;
    const { startsAt, endsBefore } = periodBounds(q.from, q.to);
    const snap = await this.reads.read(
      async (tx) => {
        const account = await this.balanceRows(tx, caller, scope, null, null, billingAccountId, null, 1);
        const summary = await tx.$queryRaw<StatementRow[]>`
          SELECT * FROM billing.billing_account_statement_read(
            ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${scope}, ${billingAccountId}::uuid, ${startsAt}::timestamptz, ${endsBefore}::timestamptz)`;
        const lines: EntryRow[] = [];
        let cursor: string | null = null;
        let truncated = false;
        if (summary[0]?.found && summary[0].ledger_account_id) {
          for (;;) {
            const page = await this.entryRows(tx, caller, scope, billingAccountId, startsAt, endsBefore, null, "asc", cursor, STATEMENT_LINE_PAGE + 1);
            const take = page.slice(0, STATEMENT_LINE_PAGE);
            lines.push(...take);
            if (page.length <= STATEMENT_LINE_PAGE) break;
            if (lines.length >= STATEMENT_MAX_LINES) {
              truncated = true;
              break;
            }
            cursor = take[take.length - 1].transaction_id;
          }
        }
        return { account: account[0], summary: summary[0], lines: lines.slice(0, STATEMENT_MAX_LINES), truncated: truncated || lines.length > STATEMENT_MAX_LINES };
      },
      { snapshot: true },
    );
    const s = snap.summary;
    if (!s || !s.found || !snap.account) {
      await this.reads.auditPlatformRead(caller, scope, "billing_balance.statement_read", billingAccountId, { found: false });
      throw new NotFoundException("Billing account not found");
    }
    if (!s.ledger_account_id || !s.currency || !s.normal_balance || s.opening_micros === null || s.debit_micros === null || s.credit_micros === null || s.closing_micros === null) {
      await this.reads.auditPlatformRead(caller, scope, "billing_balance.statement_read", billingAccountId, { found: true, ledger: false });
      throw new NotFoundException("This billing account has no customer-funds ledger account, so it has no statement");
    }
    const cur = s.currency;
    const opening = microsFromDb(s.opening_micros);
    const debits = microsFromDb(s.debit_micros);
    const credits = microsFromDb(s.credit_micros);
    const closing = microsFromDb(s.closing_micros);
    const entryCount = Number(s.entry_count ?? 0n);
    const lines = snap.lines.map((r) => entryView(r, scope));
    this.assertStatement(billingAccountId, opening, debits, credits, closing, entryCount, snap.lines, snap.truncated);
    const figure = (raw: Micros, magnitude = false): StatementFigure => ({
      rawMicros: raw.toString(),
      funded: moneyAmount(magnitude ? raw : normalBalanceMicros(raw, s.normal_balance as NormalBalanceSide), cur),
    });
    const view: StatementView = {
      kind: "ON_DEMAND",
      billingAccountId,
      tenantId: snap.account.tenant_id,
      accountNumber: snap.account.account_number,
      label: snap.account.label,
      currency: cur,
      ledgerAccount: { id: s.ledger_account_id, code: snap.account.ledger_account_code as string, normalBalance: s.normal_balance },
      period: { from: q.from, to: q.to, timezone: "UTC", startsAt: startsAt.toISOString(), endsBefore: endsBefore.toISOString() },
      generatedAt: iso(s.generated_at),
      opening: figure(opening),
      debits: figure(debits, true),
      credits: figure(credits, true),
      closing: figure(closing),
      entryCount,
      lines,
      linesTruncated: snap.truncated,
    };
    await this.reads.auditPlatformRead(caller, scope, "billing_balance.statement_read", billingAccountId, {
      found: true,
      from: q.from,
      to: q.to,
      entryCount,
    });
    return view;
  }

  async platformLedgerBalances(caller: ReadCaller): Promise<PlatformLedgerBalancesView> {
    const { ctx } = caller;
    const { rows, asOf } = await this.reads.read(
      async (tx) => ({
        rows: await tx.$queryRaw<PlatformRow[]>`SELECT * FROM billing.platform_ledger_balances_read(${ctx.userId}::uuid, ${ctx.tenantId}::uuid)`,
        asOf: await snapshotTime(tx),
      }),
      { snapshot: true },
    );
    const platformAccounts: PlatformLedgerAccountBalanceView[] = [];
    const customerFundsTotals: CustomerFundsTotalView[] = [];
    for (const r of rows) {
      const raw = microsFromDb(r.raw_balance_micros);
      if (r.kind === "PLATFORM_ACCOUNT") {
        platformAccounts.push({
          ledgerAccountId: r.ledger_account_id as string,
          code: r.code,
          currency: r.currency,
          type: r.type,
          normalBalance: r.normal_balance,
          rawBalanceMicros: raw.toString(),
          balance: moneyAmount(normalBalanceMicros(raw, r.normal_balance), r.currency),
          entryCount: Number(r.entry_count),
        });
      } else {
        customerFundsTotals.push({
          currency: r.currency,
          accountCount: Number(r.account_count),
          entryCount: Number(r.entry_count),
          rawBalanceMicros: raw.toString(),
          fundedBalance: moneyAmount(normalBalanceMicros(raw, "CREDIT"), r.currency),
        });
      }
    }
    await this.reads.auditPlatformRead(
      caller,
      "PLATFORM",
      "platform_ledger_balance.read",
      undefined,
      { platformAccounts: platformAccounts.length, currencies: customerFundsTotals.length },
      "ledger_account",
    );
    return { asOf, platformAccounts, customerFundsTotals };
  }

  private balanceRows(
    tx: Prisma.TransactionClient,
    caller: ReadCaller,
    scope: ReadScope,
    tenantFilter: string | null,
    currency: Currency | null,
    billingAccountId: string | null,
    cursor: string | null,
    limit: number,
  ) {
    const { ctx } = caller;
    return tx.$queryRaw<BalanceRow[]>`
      SELECT * FROM billing.billing_account_balances_read(
        ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${scope}, ${tenantFilter}::uuid, ${currency}::"Currency",
        ${billingAccountId}::uuid, ${cursor}::uuid, ${limit}::int)`;
  }

  private entryRows(
    tx: Prisma.TransactionClient,
    caller: ReadCaller,
    scope: ReadScope,
    billingAccountId: string,
    startsAt: Date,
    endsBefore: Date,
    category: string | null,
    order: "asc" | "desc",
    cursor: string | null,
    limit: number,
  ) {
    const { ctx } = caller;
    return tx.$queryRaw<EntryRow[]>`
      SELECT * FROM billing.billing_account_ledger_entries_read(
        ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${scope}, ${billingAccountId}::uuid,
        ${startsAt}::timestamptz, ${endsBefore}::timestamptz, ${category}, ${order.toUpperCase()},
        ${cursor}::uuid, ${limit}::int)`;
  }

  private assertStatement(
    billingAccountId: string,
    opening: Micros,
    debits: Micros,
    credits: Micros,
    closing: Micros,
    entryCount: number,
    lines: EntryRow[],
    truncated: boolean,
  ) {
    const fail = (what: string) => {
      this.logger.error(`statement invariant failed (${what}) for billing account ${billingAccountId}`);
      throw new InternalServerErrorException("Statement could not be generated consistently");
    };
    if (opening + debits - credits !== closing) fail("opening + debits - credits = closing");
    if (debits < 0n || credits < 0n) fail("debit / credit totals are magnitudes");
    if (truncated) return;
    if (lines.length !== entryCount) fail("line count");
    let sum = 0n;
    for (const l of lines) sum += microsFromDb(l.amount_micros);
    if (sum !== debits - credits) fail("lines sum to the period movement");
    if (lines.length > 0 && microsFromDb(lines[lines.length - 1].running_balance_micros) !== closing) fail("last running balance = closing");
  }
}

async function snapshotTime(tx: Prisma.TransactionClient): Promise<string> {
  const r = await tx.$queryRaw<Array<{ now: Date }>>`SELECT now() AS now`;
  return iso(r[0].now);
}

const sideOf = (m: Micros): NormalBalanceSide => (m >= 0n ? "DEBIT" : "CREDIT");

function balanceView(r: BalanceRow, scope: ReadScope, asOf: string): BillingAccountBalanceView {
  const hasLedger = r.ledger_account_id !== null && r.raw_balance_micros !== null && r.normal_balance !== null;
  let balance: BillingAccountBalanceView["balance"];
  if (hasLedger) {
    const raw = microsFromDb(r.raw_balance_micros as string);
    const normal = normalBalanceMicros(raw, r.normal_balance as NormalBalanceSide);
    balance = {
      state: "reported",
      rawBalanceMicros: raw.toString(),
      normalBalanceMicros: normal.toString(),
      fundedBalance: moneyAmount(normal, r.currency),
      entryCount: Number(r.entry_count ?? 0n),
      lastEffectiveAt: r.last_effective_at ? iso(r.last_effective_at) : null,
    };
  } else {
    balance = { state: "not_supported", reason: "This billing account has no customer-funds ledger account (not prepaid)" };
  }
  const pendingFunding: BillingAccountBalanceView["pendingFunding"] =
    scope === "PLATFORM" && r.pending_count !== null && r.pending_amount_minor !== null
      ? {
          state: "reported",
          count: Number(r.pending_count),
          amount: moneyAmount(minorToMicros(BigInt(r.pending_amount_minor), r.currency), r.currency),
          includedInBalance: false,
        }
      : PENDING_NOT_AVAILABLE;
  return {
    billingAccountId: r.billing_account_id,
    tenantId: r.tenant_id,
    accountNumber: r.account_number,
    label: r.label,
    currency: r.currency,
    mode: r.mode,
    status: r.status,
    ledgerAccount: hasLedger ? { id: r.ledger_account_id as string, code: r.ledger_account_code as string, normalBalance: r.normal_balance as NormalBalanceSide } : null,
    balance,
    availableToSpend: NOT_SUPPORTED_SPEND,
    reserved: NOT_SUPPORTED_RESERVED,
    outstandingExposure: NOT_SUPPORTED_EXPOSURE,
    pendingFunding,
    asOf,
  };
}

function entryView(r: EntryRow, scope: ReadScope): LedgerEntryView {
  const amount = microsFromDb(r.amount_micros);
  const running = microsFromDb(r.running_balance_micros);
  return {
    transactionId: r.transaction_id,
    category: r.category,
    operation: r.operation,
    effectiveAt: iso(r.effective_at),
    recordedAt: iso(r.recorded_at),
    currency: r.currency,
    side: sideOf(amount),
    amountMicros: amount.toString(),
    fundedEffect: moneyAmount(normalBalanceMicros(amount, "CREDIT"), r.currency),
    runningBalanceMicros: running.toString(),
    runningFundedBalance: moneyAmount(normalBalanceMicros(running, "CREDIT"), r.currency),
    bankReference: r.bank_reference,
    ...(scope === "PLATFORM" ? { fundingRequestId: r.funding_request_id } : {}),
  };
}
