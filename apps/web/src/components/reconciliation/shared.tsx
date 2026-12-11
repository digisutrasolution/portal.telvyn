"use client";

import * as React from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScrollRegion } from "@/components/ui/scroll-region";
import type { MoneyAmount } from "@/lib/contracts";
import { formatMoney } from "@/lib/billing/balances-actions";
import { Loading, ReadFailureNotice, readFailure, type ReadFailure } from "@/components/billing/billing-states";

type Tone = "ok" | "info" | "warn" | "danger" | "frozen" | "neutral";

const STATUS_TONE: Record<string, Tone> = {
  ACTIVE: "ok",
  PENDING: "warn",
  REJECTED: "neutral",
  PROPOSED: "warn",
  CONFIRMED: "ok",
  REOPEN_PROPOSED: "warn",
  REOPENED: "neutral",
  OPEN: "danger",
  RESOLUTION_PROPOSED: "warn",
  RESOLVED: "ok",
  UNMATCHED: "warn",
  MATCH_PROPOSED: "info",
  RECONCILED: "ok",
  EXPLAINED: "neutral",
  REFERRED: "frozen",
  EXCEPTION: "danger",
  EXCLUDED_DEBIT: "neutral",
  UNRECONCILED: "warn",
  EXACT: "ok",
  REFERENCE_VARIANT: "warn",
  AMBIGUOUS: "warn",
  AMOUNT_DATE_ONLY: "warn",
  AMOUNT_MISMATCH: "danger",
  CURRENCY_MISMATCH: "danger",
  DATE_DISCREPANCY: "danger",
};

export function StatusBadge({ value, label }: { value: string; label?: string }) {
  return <Badge tone={STATUS_TONE[value] ?? "neutral"}>{label ?? value.replaceAll("_", " ")}</Badge>;
}

export function Money({ amount, currency }: { amount: MoneyAmount | null | undefined; currency: string }) {
  if (!amount) return <span className="text-muted">—</span>;
  return <span className="font-mono tabular-nums">{formatMoney(amount, currency)}</span>;
}

export const shortId = (id: string | null | undefined) => (id ? `${id.slice(0, 8)}…${id.slice(-4)}` : "—");

/** Keyset-paged list loader for the reconciliation reads. `deps` changes reset the list. */
export function usePagedList<T>(
  fetcher: (cursor: string | undefined, signal?: AbortSignal) => Promise<{ items: T[]; nextCursor?: string | null }>,
  what: string,
  deps: React.DependencyList,
) {
  const [items, setItems] = React.useState<T[]>([]);
  const [cursor, setCursor] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [loadingMore, setLoadingMore] = React.useState(false);
  const [failure, setFailure] = React.useState<ReadFailure | null>(null);
  const [nonce, setNonce] = React.useState(0);
  const ref = React.useRef(fetcher);
  ref.current = fetcher;

  React.useEffect(() => {
    const ac = new AbortController();
    let active = true;
    setLoading(true);
    setFailure(null);
    ref.current(undefined, ac.signal)
      .then((p) => {
        if (!active) return;
        setItems(p.items);
        setCursor(p.nextCursor ?? null);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!active || ac.signal.aborted) return;
        setItems([]);
        setCursor(null);
        setFailure(reconReadFailure(err, what));
        setLoading(false);
      });
    return () => {
      active = false;
      ac.abort();
    };
  }, [...deps, nonce]);

  async function loadMore() {
    if (!cursor) return;
    setLoadingMore(true);
    try {
      const p = await ref.current(cursor);
      setItems((prev) => [...prev, ...p.items]);
      setCursor(p.nextCursor ?? null);
    } catch (err) {
      setFailure(reconReadFailure(err, what));
    } finally {
      setLoadingMore(false);
    }
  }

  return { items, cursor, loading, loadingMore, failure, loadMore, reload: () => setNonce((n) => n + 1) };
}

/** Like the billing read failure, but naming the reconciliation permission. */
export function reconReadFailure(err: unknown, what: string): ReadFailure {
  const f = readFailure(err, what);
  if (f.kind === "forbidden") return { ...f, message: `You don't have access to ${what}. Reconciliation needs the governed billing.recon.read permission.` };
  return f;
}

export function ListState({
  loading,
  failure,
  empty,
  emptyText,
  onRetry,
  label,
  children,
}: {
  loading: boolean;
  failure: ReadFailure | null;
  empty: boolean;
  emptyText: string;
  onRetry: () => void;
  label: string;
  children: React.ReactNode;
}) {
  if (loading) return <Loading label={`Loading ${label}…`} />;
  if (failure) return <ReadFailureNotice failure={failure} onRetry={onRetry} />;
  if (empty) return <p className="rounded-lg border border-dashed border-line bg-surface px-4 py-8 text-center text-[13px] text-ink-2">{emptyText}</p>;
  return <>{children}</>;
}

export function LoadMore({ cursor, loadingMore, onClick }: { cursor: string | null; loadingMore: boolean; onClick: () => void }) {
  if (!cursor) return null;
  return (
    <div className="mt-3 flex justify-center">
      <Button variant="secondary" size="sm" onClick={onClick} disabled={loadingMore}>{loadingMore ? "Loading…" : "Load more"}</Button>
    </div>
  );
}

export function Table({ caption, head, children }: { caption: string; head: string[]; children: React.ReactNode }) {
  return (
    <ScrollRegion label={caption} className="rounded-lg border border-line bg-surface">
      <table className="w-full text-left text-[13px]">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr className="border-b border-line text-[11px] uppercase tracking-wide text-muted">
            {head.map((h, i) => (
              <th key={i} scope="col" className="whitespace-nowrap px-3 py-2 font-semibold">{h || <span className="sr-only">Actions</span>}</th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </ScrollRegion>
  );
}

export const td = "px-3 py-2 align-top";

/** Outcome message after a write (polite live region). */
export function Notice({ message, tone = "ok" }: { message: string | null; tone?: "ok" | "error" }) {
  if (!message) return null;
  return (
    <p role={tone === "error" ? "alert" : "status"} aria-live="polite" className={`rounded-md border px-3 py-2 text-[13px] ${tone === "error" ? "border-danger bg-danger-soft text-danger" : "border-line bg-surface-2 text-ink"}`}>
      {message}
    </p>
  );
}

export function SelectField({
  id,
  label,
  value,
  onChange,
  options,
  allLabel,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: Array<{ value: string; label: string }>;
  allLabel?: string;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-[12px] font-medium text-ink-2">{label}</label>
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="h-8 w-full min-w-0 rounded-md border border-line-strong bg-surface px-2 text-[13px] text-ink focus-visible:outline-2 focus-visible:outline-accent"
      >
        {allLabel !== undefined && <option value="">{allLabel}</option>}
        {options.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>
    </div>
  );
}

export const CURRENCIES = ["USD", "EUR", "GBP", "INR", "AUD", "CAD", "JPY"];
export const opt = (values: readonly string[]) => values.map((v) => ({ value: v, label: v.replaceAll("_", " ") }));
