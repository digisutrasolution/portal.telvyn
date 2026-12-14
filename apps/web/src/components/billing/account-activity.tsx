"use client";

import * as React from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScrollRegion } from "@/components/ui/scroll-region";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import type { BillingAccountBalance, LedgerEntry, LedgerEntryDetail, MoneyAmount, Statement } from "@/lib/contracts";
import {
  currentMonthPeriod,
  formatMoney,
  formatUtc,
  getLedgerEntry,
  getStatement,
  groupDigits,
  listLedgerEntries,
  periodError,
  type BalanceScope,
} from "@/lib/billing/balances-actions";
import { Loading, ReadFailureNotice, readFailure, type ReadFailure } from "./billing-states";

type Tab = "history" | "statement";

/** Signed funded effect: "+2,500.00 USD" (funds in) / "-10.00 USD" (funds out). */
function signedMoney(a: MoneyAmount, currency: string): string {
  const plus = a.display.startsWith("-") || /^0(\.0+)?$/.test(a.display) ? "" : "+";
  return `${a.exact ? "" : "≈ "}${plus}${groupDigits(a.display)} ${currency}`;
}

/**
 * One billing account's activity (Phase 13-3D): transaction history and on-demand
 * statement for a UTC calendar-date period.
 *
 * - Read-only.
 * - Amounts are the ledger's exact values. The display strings are truncated to the
 *   currency's minor digits, never rounded.
 */
export function AccountActivity({ scope, account, onClose }: { scope: BalanceScope; account: BillingAccountBalance; onClose: () => void }) {
  const [tab, setTab] = React.useState<Tab>("history");
  const initial = React.useMemo(() => currentMonthPeriod(), []);
  const [from, setFrom] = React.useState(initial.from);
  const [to, setTo] = React.useState(initial.to);
  const [applied, setApplied] = React.useState(initial);
  const invalid = periodError(from, to);
  const tabs: Array<{ id: Tab; label: string }> = [
    { id: "history", label: "Transactions" },
    { id: "statement", label: "Statement" },
  ];
  const tabRefs = React.useRef<Partial<Record<Tab, HTMLButtonElement | null>>>({});

  // WAI-ARIA tabs: one tab stop (roving tabindex); arrows / Home / End move selection and focus.
  function onTabKey(e: React.KeyboardEvent) {
    const i = tabs.findIndex((t) => t.id === tab);
    let next = -1;
    if (e.key === "ArrowRight") next = (i + 1) % tabs.length;
    else if (e.key === "ArrowLeft") next = (i - 1 + tabs.length) % tabs.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = tabs.length - 1;
    if (next < 0) return;
    e.preventDefault();
    setTab(tabs[next].id);
    tabRefs.current[tabs[next].id]?.focus();
  }

  return (
    <section aria-labelledby="activity-heading" className="rounded-lg border border-line bg-surface p-4 shadow-elev-1">
      <header className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="activity-heading" className="text-[15px] font-semibold text-ink">{account.label}</h2>
          <p className="font-mono text-[11px] text-muted">{account.accountNumber} · {account.currency}</p>
        </div>
        <Button variant="ghost" size="sm" onClick={onClose} aria-label={`Close activity of ${account.label}`}>Close</Button>
      </header>

      <form
        className="mb-3 flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!invalid) setApplied({ from, to });
        }}
      >
        <div className="flex flex-col gap-1">
          <label htmlFor="period-from" className="text-[12px] font-medium text-ink-2">From (UTC)</label>
          <Input id="period-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="h-8 w-[160px]" aria-invalid={invalid ? true : undefined} aria-describedby={invalid ? "period-error" : undefined} />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="period-to" className="text-[12px] font-medium text-ink-2">To (UTC, inclusive)</label>
          <Input id="period-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} className="h-8 w-[160px]" aria-invalid={invalid ? true : undefined} aria-describedby={invalid ? "period-error" : undefined} />
        </div>
        <Button type="submit" variant="secondary" size="sm" disabled={Boolean(invalid)}>Apply period</Button>
        {invalid && <p id="period-error" role="alert" className="text-[12px] text-danger">{invalid}</p>}
      </form>

      <div role="tablist" aria-label="Account activity" className="mb-3 flex gap-1 border-b border-line" onKeyDown={onTabKey}>
        {tabs.map((t) => (
          <button
            key={t.id}
            ref={(el) => { tabRefs.current[t.id] = el; }}
            type="button"
            role="tab"
            id={`tab-${t.id}`}
            aria-selected={tab === t.id}
            aria-controls={tab === t.id ? `panel-${t.id}` : undefined}
            tabIndex={tab === t.id ? 0 : -1}
            onClick={() => setTab(t.id)}
            className={`-mb-px border-b-2 px-3 py-1.5 text-[13px] font-medium ${tab === t.id ? "border-accent text-ink" : "border-transparent text-muted hover:text-ink-2"}`}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
        {tab === "history" ? (
          <HistoryPanel key={`${applied.from}|${applied.to}`} scope={scope} account={account} period={applied} />
        ) : (
          <StatementPanel key={`${applied.from}|${applied.to}`} scope={scope} account={account} period={applied} />
        )}
      </div>
    </section>
  );
}

const CATEGORY_LABEL: Record<LedgerEntry["category"], string> = { FUNDING: "Funding", OTHER: "Other" };

function HistoryPanel({ scope, account, period }: { scope: BalanceScope; account: BillingAccountBalance; period: { from: string; to: string } }) {
  const [category, setCategory] = React.useState<"" | "FUNDING" | "OTHER">("");
  const [order, setOrder] = React.useState<"desc" | "asc">("desc");
  const [items, setItems] = React.useState<LedgerEntry[]>([]);
  const [cursor, setCursor] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [loadingMore, setLoadingMore] = React.useState(false);
  const [failure, setFailure] = React.useState<ReadFailure | null>(null);
  const [moreFailure, setMoreFailure] = React.useState<ReadFailure | null>(null);
  const [nonce, setNonce] = React.useState(0);
  const [detail, setDetail] = React.useState<LedgerEntry | null>(null);
  const id = account.billingAccountId;

  const params = React.useMemo(() => ({ ...period, order, ...(category ? { category } : {}) }), [period, order, category]);

  React.useEffect(() => {
    const ac = new AbortController();
    let active = true;
    setLoading(true);
    setFailure(null);
    setMoreFailure(null);
    listLedgerEntries(scope, id, params, ac.signal)
      .then((page) => {
        if (!active) return;
        setItems(page.items);
        setCursor(page.nextCursor ?? null);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!active || ac.signal.aborted) return;
        setItems([]);
        setCursor(null);
        setFailure(readFailure(err, "the transaction history"));
        setLoading(false);
      });
    return () => {
      active = false;
      ac.abort();
    };
  }, [scope, id, params, nonce]);

  async function loadMore() {
    if (!cursor) return;
    setLoadingMore(true);
    setMoreFailure(null);
    try {
      const page = await listLedgerEntries(scope, id, { ...params, cursor });
      setItems((prev) => [...prev, ...page.items]);
      setCursor(page.nextCursor ?? null);
    } catch (err) {
      setMoreFailure(readFailure(err, "more transactions"));
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <div>
      <div className="mb-3 flex flex-wrap gap-2">
        <select aria-label="Filter by category" value={category} onChange={(e) => setCategory(e.target.value as typeof category)} className="h-8 rounded-md border border-line-strong bg-surface px-2 text-[13px] text-ink">
          <option value="">All categories</option>
          <option value="FUNDING">Funding</option>
          <option value="OTHER">Other</option>
        </select>
        <select aria-label="Sort order" value={order} onChange={(e) => setOrder(e.target.value as typeof order)} className="h-8 rounded-md border border-line-strong bg-surface px-2 text-[13px] text-ink">
          <option value="desc">Newest first</option>
          <option value="asc">Oldest first</option>
        </select>
      </div>

      {loading ? (
        <Loading label="Loading transactions…" />
      ) : failure ? (
        <ReadFailureNotice failure={failure} onRetry={() => setNonce((n) => n + 1)} />
      ) : items.length === 0 ? (
        <p className="rounded-md bg-surface-2 px-4 py-6 text-center text-[13px] text-ink-2">
          No transactions{category ? ` in category ${CATEGORY_LABEL[category]}` : ""} between {period.from} and {period.to} (UTC).
        </p>
      ) : (
        <>
          <ScrollRegion label="Ledger transactions" className="rounded-lg border border-line">
            <table className="w-full text-left text-[13px]">
              <caption className="sr-only">Ledger transactions of {account.label}, {period.from} to {period.to} UTC</caption>
              <thead>
                <tr className="border-b border-line text-[11px] uppercase tracking-wide text-muted">
                  <th scope="col" className="px-3 py-2 font-semibold">Effective (UTC)</th>
                  <th scope="col" className="px-3 py-2 font-semibold">Category</th>
                  <th scope="col" className="px-3 py-2 font-semibold">Reference</th>
                  <th scope="col" className="px-3 py-2 text-right font-semibold">Amount</th>
                  <th scope="col" className="px-3 py-2 text-right font-semibold">Balance after</th>
                  <th scope="col" className="px-3 py-2 font-semibold"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {items.map((e) => (
                  <tr key={e.transactionId} className="border-b border-line last:border-0">
                    <td className="px-3 py-2 text-ink-2">{formatUtc(e.effectiveAt)}</td>
                    <td className="px-3 py-2"><Badge tone={e.category === "FUNDING" ? "info" : "neutral"}>{CATEGORY_LABEL[e.category]}</Badge></td>
                    <td className="px-3 py-2 font-mono text-[12px] text-ink-2">{e.bankReference ?? "—"}</td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums text-ink">{signedMoney(e.fundedEffect, e.currency)}</td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums text-ink-2">{formatMoney(e.runningFundedBalance, e.currency)}</td>
                    <td className="px-3 py-2 text-right">
                      <Button variant="ghost" size="sm" onClick={() => setDetail(e)} aria-label={`Details of transaction on ${formatUtc(e.effectiveAt)}`}>Details</Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollRegion>
          {moreFailure && <div className="mt-3"><ReadFailureNotice failure={moreFailure} onRetry={loadMore} /></div>}
          {cursor && (
            <div className="mt-3 flex justify-center">
              <Button variant="secondary" size="sm" onClick={loadMore} disabled={loadingMore}>{loadingMore ? "Loading…" : "Load more"}</Button>
            </div>
          )}
        </>
      )}

      {detail && <EntryDetailDialog scope={scope} account={account} entry={detail} onClose={() => setDetail(null)} />}
    </div>
  );
}

function EntryDetailDialog({ scope, account, entry, onClose }: { scope: BalanceScope; account: BillingAccountBalance; entry: LedgerEntry; onClose: () => void }) {
  const [data, setData] = React.useState<LedgerEntryDetail | null>(null);
  const [failure, setFailure] = React.useState<ReadFailure | null>(null);

  React.useEffect(() => {
    const ac = new AbortController();
    let active = true;
    getLedgerEntry(scope, account.billingAccountId, entry.transactionId, ac.signal)
      .then((d) => active && setData(d))
      .catch((err: unknown) => {
        if (active && !ac.signal.aborted) setFailure(readFailure(err, "this transaction"));
      });
    return () => {
      active = false;
      ac.abort();
    };
  }, [scope, account.billingAccountId, entry.transactionId]);

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogTitle>Transaction details</DialogTitle>
        <DialogDescription className="text-[13px] text-ink-2">
          A committed ledger transaction on {account.label}. Ledger entries are immutable.
        </DialogDescription>
        {failure ? (
          <div className="mt-3"><ReadFailureNotice failure={failure} /></div>
        ) : !data ? (
          <div className="mt-3"><Loading label="Loading transaction…" /></div>
        ) : (
          <div className="mt-3 space-y-3 text-[13px]">
            <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 [&_dd]:[overflow-wrap:anywhere]">
              <dt className="text-muted">Category</dt><dd className="text-ink">{CATEGORY_LABEL[data.category]} <span className="font-mono text-[11px] text-muted">({data.operation})</span></dd>
              <dt className="text-muted">Amount</dt><dd className="font-mono text-ink">{signedMoney(data.fundedEffect, data.currency)}</dd>
              <dt className="text-muted">Effective</dt><dd className="text-ink">{formatUtc(data.effectiveAt)} UTC</dd>
              <dt className="text-muted">Recorded</dt><dd className="text-ink">{formatUtc(data.recordedAt)} UTC</dd>
              <dt className="text-muted">Bank reference</dt><dd className="font-mono text-ink">{data.bankReference ?? "—"}</dd>
              <dt className="text-muted">Value date</dt><dd className="text-ink">{data.valueDate ?? "—"}</dd>
              {data.fundingRequestId !== undefined && (<><dt className="text-muted">Funding request</dt><dd className="font-mono text-[12px] text-ink">{data.fundingRequestId ?? "—"}</dd></>)}
              <dt className="text-muted">Transaction id</dt><dd className="font-mono text-[11px] text-ink-2">{data.transactionId}</dd>
            </dl>
            <ScrollRegion label="Ledger legs">
            <table className="w-full text-left text-[12px]">
              <caption className="pb-1 text-left text-[12px] font-semibold text-ink-2">{scope === "platform" ? "Ledger legs" : "Ledger leg on your account"}</caption>
              <thead>
                <tr className="border-b border-line text-[11px] uppercase tracking-wide text-muted">
                  <th scope="col" className="py-1 pr-2 font-semibold">Account</th>
                  <th scope="col" className="py-1 pr-2 font-semibold">Side</th>
                  <th scope="col" className="py-1 text-right font-semibold">Micros (debit +)</th>
                </tr>
              </thead>
              <tbody>
                {data.legs.map((l, i) => (
                  <tr key={`${l.ledgerAccountCode}-${i}`} className="border-b border-line last:border-0">
                    <td className="py-1 pr-2 font-mono text-ink">{l.ledgerAccountCode}</td>
                    <td className="py-1 pr-2 text-ink-2">{l.side}</td>
                    <td className="py-1 text-right font-mono tabular-nums text-ink">{groupDigits(l.amountMicros)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            </ScrollRegion>
          </div>
        )}
        <div className="mt-4 flex justify-end">
          <Button type="button" variant="secondary" size="sm" onClick={onClose}>Close</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function StatementPanel({ scope, account, period }: { scope: BalanceScope; account: BillingAccountBalance; period: { from: string; to: string } }) {
  const [data, setData] = React.useState<Statement | null>(null);
  const [failure, setFailure] = React.useState<ReadFailure | null>(null);
  const [nonce, setNonce] = React.useState(0);

  React.useEffect(() => {
    const ac = new AbortController();
    let active = true;
    setData(null);
    setFailure(null);
    getStatement(scope, account.billingAccountId, period, ac.signal)
      .then((d) => active && setData(d))
      .catch((err: unknown) => {
        if (active && !ac.signal.aborted) setFailure(readFailure(err, "the statement"));
      });
    return () => {
      active = false;
      ac.abort();
    };
  }, [scope, account.billingAccountId, period, nonce]);

  if (failure) return <ReadFailureNotice failure={failure} onRetry={() => setNonce((n) => n + 1)} />;
  if (!data) return <Loading label="Generating statement…" />;
  const cur = data.currency;
  const figures: Array<{ label: string; hint: string; value: string }> = [
    { label: "Opening balance", hint: `Before ${data.period.from} 00:00 UTC`, value: formatMoney(data.opening.funded, cur) },
    { label: "Funds in", hint: scope === "platform" ? "Credits to this account's customer funds" : "Credits to your customer funds", value: formatMoney(data.credits.funded, cur) },
    { label: "Funds out", hint: scope === "platform" ? "Debits from this account's customer funds" : "Debits from your customer funds", value: formatMoney(data.debits.funded, cur) },
    { label: "Closing balance", hint: `End of ${data.period.to} UTC`, value: formatMoney(data.closing.funded, cur) },
  ];

  return (
    <div className="space-y-3">
      <p className="rounded-md border border-line bg-surface-2 px-3 py-2 text-[12px] text-ink-2">
        On-demand statement view generated {formatUtc(data.generatedAt)} UTC for {data.period.from} – {data.period.to} (UTC). It is not an issued
        accounting document. A transaction recorded later with an earlier effective date changes this view when it is regenerated.
      </p>
      <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {figures.map((f) => (
          <div key={f.label} className="rounded-lg border border-line bg-surface px-3 py-2">
            <dt className="text-[11px] uppercase tracking-wide text-muted">{f.label}</dt>
            <dd className="font-mono text-[15px] tabular-nums text-ink">{f.value}</dd>
            <dd className="text-[11px] text-muted">{f.hint}</dd>
          </div>
        ))}
      </dl>
      {data.lines.length === 0 ? (
        <p className="rounded-md bg-surface-2 px-4 py-6 text-center text-[13px] text-ink-2">No transactions in this period.</p>
      ) : (
        <ScrollRegion label="Statement lines" className="rounded-lg border border-line">
          <table className="w-full text-left text-[13px]">
            <caption className="sr-only">Statement lines, oldest first</caption>
            <thead>
              <tr className="border-b border-line text-[11px] uppercase tracking-wide text-muted">
                <th scope="col" className="px-3 py-2 font-semibold">Effective (UTC)</th>
                <th scope="col" className="px-3 py-2 font-semibold">Recorded (UTC)</th>
                <th scope="col" className="px-3 py-2 font-semibold">Category</th>
                <th scope="col" className="px-3 py-2 font-semibold">Reference</th>
                <th scope="col" className="px-3 py-2 text-right font-semibold">Amount</th>
                <th scope="col" className="px-3 py-2 text-right font-semibold">Balance after</th>
              </tr>
            </thead>
            <tbody>
              {data.lines.map((e) => (
                <tr key={e.transactionId} className="border-b border-line last:border-0">
                  <td className="px-3 py-2 text-ink-2">{formatUtc(e.effectiveAt)}</td>
                  <td className="px-3 py-2 text-ink-2">{formatUtc(e.recordedAt)}</td>
                  <td className="px-3 py-2 text-ink-2">{CATEGORY_LABEL[e.category]}</td>
                  <td className="px-3 py-2 font-mono text-[12px] text-ink-2">{e.bankReference ?? "—"}</td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums text-ink">{signedMoney(e.fundedEffect, cur)}</td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums text-ink-2">{formatMoney(e.runningFundedBalance, cur)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollRegion>
      )}
      {data.linesTruncated && (
        <p role="status" className="text-[12px] text-warn">
          This period has {data.entryCount} transactions; the first {data.lines.length} are listed. The totals cover all of them. Use the Transactions tab to page through the rest.
        </p>
      )}
    </div>
  );
}
