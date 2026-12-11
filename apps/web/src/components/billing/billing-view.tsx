"use client";

import * as React from "react";
import { Wallet } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScrollRegion } from "@/components/ui/scroll-region";
import { Input } from "@/components/ui/input";
import { ListFilters } from "@/components/telecom/list-filters";
import { useSession } from "@/lib/session/session-context";
import type { BillingAccountBalance, PlatformLedgerBalances } from "@/lib/contracts";
import { formatMoney, formatUtc, getPlatformLedgerBalances, listBalances, type BalanceScope } from "@/lib/billing/balances-actions";
import { Loading, NotYet, ReadFailureNotice, readFailure, type ReadFailure } from "./billing-states";
import { AccountActivity } from "./account-activity";

type Tone = "ok" | "info" | "warn" | "danger" | "frozen" | "neutral";
const STATUS_TONE: Record<BillingAccountBalance["status"], Tone> = { ACTIVE: "ok", SUSPENDED: "warn", CLOSING: "frozen", CLOSED: "neutral" };
const CURRENCY_OPTIONS = ["USD", "EUR", "GBP", "INR", "AUD", "CAD", "JPY"].map((c) => ({ value: c, label: c }));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Billing (Phase 13-3D; ADR-0027): ledger-derived balances, transaction history and
 * on-demand statements. Read-only: no funding or governance actions live here.
 *
 * - Tenant members see their own tenant's accounts.
 * - Members acting under the PLATFORM tenant see every tenant's accounts (optional
 *   tenant filter), pending funding and the platform ledger accounts.
 * - Unsupported figures (available to spend, reserved, exposure) are shown as
 *   "Not available yet", never as zero.
 * - The route and nav gate on `billing.balance.read`; the API and the database
 *   re-check every read.
 */
export function BillingView() {
  const { isPlatform } = useSession();
  const scope: BalanceScope = isPlatform ? "platform" : "tenant";
  const [items, setItems] = React.useState<BillingAccountBalance[]>([]);
  const [cursor, setCursor] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [loadingMore, setLoadingMore] = React.useState(false);
  const [failure, setFailure] = React.useState<ReadFailure | null>(null);
  const [moreError, setMoreError] = React.useState<ReadFailure | null>(null);
  const [reloadKey, setReloadKey] = React.useState(0);
  const [currency, setCurrency] = React.useState("");
  const [tenantInput, setTenantInput] = React.useState("");
  const [tenantId, setTenantId] = React.useState("");
  const [selected, setSelected] = React.useState<BillingAccountBalance | null>(null);

  const tenantInputInvalid = tenantInput.trim() !== "" && !UUID_RE.test(tenantInput.trim());

  React.useEffect(() => {
    const ac = new AbortController();
    let active = true;
    setLoading(true);
    setFailure(null);
    setMoreError(null);
    listBalances(scope, { currency: currency || undefined, tenantId: tenantId || undefined }, ac.signal)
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
        setFailure(readFailure(err, "billing balances"));
        setLoading(false);
      });
    return () => {
      active = false;
      ac.abort();
    };
  }, [scope, currency, tenantId, reloadKey]);

  async function loadMore() {
    if (!cursor) return;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const page = await listBalances(scope, { currency: currency || undefined, tenantId: tenantId || undefined, cursor });
      setItems((prev) => [...prev, ...page.items]);
      setCursor(page.nextCursor ?? null);
    } catch (err) {
      setMoreError(readFailure(err, "more balances"));
    } finally {
      setLoadingMore(false);
    }
  }

  function refresh() {
    setReloadKey((k) => k + 1);
  }

  const filtered = Boolean(currency || tenantId);

  return (
    <section aria-labelledby="billing-heading" className="space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 id="billing-heading" className="font-display text-[19px] font-semibold text-ink">Billing</h1>
          <p className="text-[13px] text-muted">
            {isPlatform
              ? "Ledger-derived balances across all tenants, platform clearing accounts and pending funding."
              : "Funded balances, transaction history and statements for your billing accounts, computed from the ledger."}
          </p>
        </div>
        <Button variant="secondary" size="sm" onClick={refresh} disabled={loading}>Refresh</Button>
      </header>

      {isPlatform && <PlatformLedgerPanel reloadKey={reloadKey} />}

      <div>
        <h2 className="mb-2 text-[14px] font-semibold text-ink">{isPlatform ? "Billing accounts (all tenants)" : "Billing accounts"}</h2>
        <div className="mb-3 flex flex-wrap items-end gap-3">
          <ListFilters
            selects={[{ name: "currency", label: "Filter by currency", value: currency, options: CURRENCY_OPTIONS, allLabel: "All currencies", onChange: setCurrency }]}
            canClear={filtered}
            onClear={() => {
              setCurrency("");
              setTenantInput("");
              setTenantId("");
            }}
          />
          {isPlatform && (
            <form
              className="flex w-full min-w-0 items-center gap-2 sm:w-auto"
              onSubmit={(e) => {
                e.preventDefault();
                if (!tenantInputInvalid) setTenantId(tenantInput.trim());
              }}
            >
              <label htmlFor="billing-tenant-filter" className="sr-only">Filter by tenant id</label>
              <Input
                id="billing-tenant-filter"
                value={tenantInput}
                onChange={(e) => setTenantInput(e.target.value)}
                placeholder="Tenant id (UUID)"
                aria-invalid={tenantInputInvalid || undefined}
                className="h-8 min-w-0 flex-1 sm:w-[300px] sm:flex-none"
              />
              <Button type="submit" variant="secondary" size="sm" disabled={tenantInputInvalid}>Apply</Button>
            </form>
          )}
        </div>

        {loading ? (
          <Loading label="Loading balances…" />
        ) : failure ? (
          <ReadFailureNotice failure={failure} onRetry={refresh} />
        ) : items.length === 0 ? (
          <div className="mx-auto flex max-w-md flex-col items-center gap-3 rounded-lg bg-surface px-8 py-14 text-center shadow-elev-1">
            <Wallet aria-hidden className="size-7 text-muted" strokeWidth={1.5} />
            <p className="text-[13px] text-ink-2">{filtered ? "No billing accounts match your filters." : "No billing accounts exist yet."}</p>
          </div>
        ) : (
          <>
            <ScrollRegion label="Billing account balances" className="rounded-lg border border-line bg-surface">
              <table className="w-full text-left text-[13px]">
                <caption className="sr-only">Billing account balances, computed from committed ledger entries</caption>
                <thead>
                  <tr className="border-b border-line text-[11px] uppercase tracking-wide text-muted">
                    <th scope="col" className="px-3 py-2 font-semibold">Account</th>
                    {isPlatform && <th scope="col" className="px-3 py-2 font-semibold">Tenant</th>}
                    <th scope="col" className="px-3 py-2 font-semibold">Status</th>
                    <th scope="col" className="px-3 py-2 text-right font-semibold">Funded balance</th>
                    <th scope="col" className="px-3 py-2 font-semibold">Available to spend</th>
                    <th scope="col" className="px-3 py-2 font-semibold">Pending funding</th>
                    <th scope="col" className="px-3 py-2 font-semibold">Last activity</th>
                    <th scope="col" className="px-3 py-2 font-semibold"><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((a) => (
                    <tr key={a.billingAccountId} className="border-b border-line last:border-0" aria-selected={selected?.billingAccountId === a.billingAccountId}>
                      <td className="px-3 py-2">
                        <div className="font-medium text-ink">{a.label}</div>
                        <div className="font-mono text-[11px] text-muted">{a.accountNumber} · {a.currency} · {a.mode}</div>
                      </td>
                      {isPlatform && <td className="px-3 py-2 font-mono text-[11px] text-ink-2">{a.tenantId}</td>}
                      <td className="px-3 py-2"><Badge tone={STATUS_TONE[a.status]}>{a.status}</Badge></td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-ink">
                        {a.balance.state === "reported" ? formatMoney(a.balance.fundedBalance, a.currency) : <NotYet reason={a.balance.reason} />}
                      </td>
                      <td className="px-3 py-2"><NotYet reason={a.availableToSpend.reason} /></td>
                      <td className="px-3 py-2 text-ink-2">
                        {a.pendingFunding.state === "reported" ? (
                          <span title="Pending requests are never part of any balance">
                            {a.pendingFunding.count === 0 ? "None" : `${a.pendingFunding.count} · ${formatMoney(a.pendingFunding.amount, a.currency)}`}
                          </span>
                        ) : (
                          <span className="text-[12px] text-muted" title={a.pendingFunding.reason}>—<span className="sr-only">{a.pendingFunding.reason}</span></span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-ink-2">
                        {a.balance.state === "reported" && a.balance.lastEffectiveAt ? formatUtc(a.balance.lastEffectiveAt) : "—"}
                      </td>
                      <td className="px-3 py-2 text-right">
                        {a.balance.state === "reported" && (
                          <Button variant="ghost" size="sm" onClick={() => setSelected(a)} aria-label={`Open activity of ${a.label}`}>
                            Activity
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollRegion>
            <p className="mt-2 text-[11px] text-muted">
              Balances are computed from committed ledger entries only, as of {formatUtc(items[0].asOf)} UTC. Pending, rejected,
              cancelled and expired funding requests never change a balance.
            </p>
            {moreError && <div className="mt-3"><ReadFailureNotice failure={moreError} onRetry={loadMore} /></div>}
            {cursor && (
              <div className="mt-3 flex justify-center">
                <Button variant="secondary" size="sm" onClick={loadMore} disabled={loadingMore}>{loadingMore ? "Loading…" : "Load more"}</Button>
              </div>
            )}
          </>
        )}
      </div>

      {selected && (
        <AccountActivity key={selected.billingAccountId} scope={scope} account={selected} onClose={() => setSelected(null)} />
      )}
    </section>
  );
}

/** Platform-only: clearing accounts and per-currency customer-fund totals (never mixed across currencies). */
function PlatformLedgerPanel({ reloadKey }: { reloadKey: number }) {
  const [data, setData] = React.useState<PlatformLedgerBalances | null>(null);
  const [failure, setFailure] = React.useState<ReadFailure | null>(null);
  const [nonce, setNonce] = React.useState(0);

  React.useEffect(() => {
    const ac = new AbortController();
    let active = true;
    setData(null);
    setFailure(null);
    getPlatformLedgerBalances(ac.signal)
      .then((d) => active && setData(d))
      .catch((err: unknown) => {
        if (active && !ac.signal.aborted) setFailure(readFailure(err, "platform ledger balances"));
      });
    return () => {
      active = false;
      ac.abort();
    };
  }, [reloadKey, nonce]);

  return (
    <div aria-labelledby="platform-ledger-heading">
      <h2 id="platform-ledger-heading" className="mb-2 text-[14px] font-semibold text-ink">Platform ledger</h2>
      {failure ? (
        <ReadFailureNotice failure={failure} onRetry={() => setNonce((n) => n + 1)} />
      ) : !data ? (
        <Loading label="Loading platform ledger…" />
      ) : data.platformAccounts.length === 0 && data.customerFundsTotals.length === 0 ? (
        <p className="text-[13px] text-muted">No platform ledger accounts exist yet.</p>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          <ScrollRegion label="Platform accounts" className="rounded-lg border border-line bg-surface">
            <table className="w-full text-left text-[13px]">
              <caption className="px-3 pt-2 text-left text-[12px] font-semibold text-ink-2">Platform accounts</caption>
              <thead>
                <tr className="border-b border-line text-[11px] uppercase tracking-wide text-muted">
                  <th scope="col" className="px-3 py-2 font-semibold">Account</th>
                  <th scope="col" className="px-3 py-2 font-semibold">Type</th>
                  <th scope="col" className="px-3 py-2 text-right font-semibold">Balance (normal side)</th>
                  <th scope="col" className="px-3 py-2 text-right font-semibold">Entries</th>
                </tr>
              </thead>
              <tbody>
                {data.platformAccounts.map((p) => (
                  <tr key={p.ledgerAccountId} className="border-b border-line last:border-0">
                    <td className="px-3 py-2 font-mono text-[12px] text-ink">{p.code}</td>
                    <td className="px-3 py-2 text-ink-2">{p.type} · {p.normalBalance}</td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums text-ink" title={`Raw (debit positive): ${p.rawBalanceMicros} micros`}>
                      {formatMoney(p.balance, p.currency)}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums text-ink-2">{p.entryCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollRegion>
          <ScrollRegion label="Customer funds held, per currency" className="rounded-lg border border-line bg-surface">
            <table className="w-full text-left text-[13px]">
              <caption className="px-3 pt-2 text-left text-[12px] font-semibold text-ink-2">Customer funds held, per currency</caption>
              <thead>
                <tr className="border-b border-line text-[11px] uppercase tracking-wide text-muted">
                  <th scope="col" className="px-3 py-2 font-semibold">Currency</th>
                  <th scope="col" className="px-3 py-2 text-right font-semibold">Accounts</th>
                  <th scope="col" className="px-3 py-2 text-right font-semibold">Funded total</th>
                </tr>
              </thead>
              <tbody>
                {data.customerFundsTotals.length === 0 ? (
                  <tr><td colSpan={3} className="px-3 py-3 text-muted">No customer-funds accounts yet.</td></tr>
                ) : (
                  data.customerFundsTotals.map((c) => (
                    <tr key={c.currency} className="border-b border-line last:border-0">
                      <td className="px-3 py-2 font-medium text-ink">{c.currency}</td>
                      <td className="px-3 py-2 text-right tabular-nums text-ink-2">{c.accountCount}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-ink" title={`Raw (debit positive): ${c.rawBalanceMicros} micros`}>
                        {formatMoney(c.fundedBalance, c.currency)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </ScrollRegion>
        </div>
      )}
    </div>
  );
}
