"use client";

import * as React from "react";
import type { BankReceivingAccount } from "@/lib/contracts";

/** Upper bound of the receiving-account list read (billing.bank_recon_accounts_read). */
export const RECEIVING_ACCOUNT_LIST_BOUND = 200;

export function accountOptionLabel(a: BankReceivingAccount): string {
  return `${a.label} · ${a.currency} · •••• ${a.accountHint}`;
}

/** Case-insensitive match on label, currency and last-4 hint (every term must match). */
export function matchesAccount(a: BankReceivingAccount, query: string): boolean {
  const haystack = `${a.label} ${a.currency} ${a.accountHint}`.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((term) => haystack.includes(term));
}

/**
 * Searchable receiving-account picker (WAI-ARIA 1.2 combobox with a listbox popup).
 *
 * Type to filter by label, currency or last-4 hint; ArrowDown/ArrowUp move the
 * active option, Enter selects, Escape closes (and, when already closed, clears the
 * query). The selected account is always shown in the input when the popup is closed.
 * The list it searches is the bounded server read; when that bound is reached a hint
 * says so, so an operator never assumes an absent account does not exist.
 */
export function AccountCombobox({
  id,
  label,
  accounts,
  value,
  onChange,
  maxVisible = 50,
}: {
  id: string;
  label: string;
  accounts: BankReceivingAccount[];
  value: string;
  onChange: (id: string) => void;
  /** Options rendered at once; refine the search to see others. */
  maxVisible?: number;
}) {
  const listId = `${id}-listbox`;
  const hintId = `${id}-hint`;
  const selected = accounts.find((a) => a.id === value) ?? null;
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [active, setActive] = React.useState(0);

  const matches = React.useMemo(() => accounts.filter((a) => matchesAccount(a, query)), [accounts, query]);
  const visible = matches.slice(0, maxVisible);
  const activeOption = open ? visible[Math.min(active, visible.length - 1)] : undefined;

  function choose(a: BankReceivingAccount) {
    onChange(a.id);
    setOpen(false);
    setQuery("");
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!open) {
        setOpen(true);
        setActive(0);
      } else setActive((i) => Math.min(i + 1, Math.max(visible.length - 1, 0)));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (open) setActive((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      if (open && activeOption) {
        e.preventDefault();
        choose(activeOption);
      }
    } else if (e.key === "Escape") {
      if (open) {
        e.preventDefault();
        setOpen(false);
      } else setQuery("");
    }
  }

  const status =
    matches.length === 0
      ? "No matching account."
      : matches.length > visible.length
        ? `${matches.length} matching accounts; showing the first ${visible.length}. Refine the search to narrow the list.`
        : `${matches.length} matching account${matches.length === 1 ? "" : "s"}.`;

  return (
    <div className="relative flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-[12px] font-medium text-ink-2">{label}</label>
      <input
        id={id}
        type="text"
        role="combobox"
        autoComplete="off"
        spellCheck={false}
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={activeOption ? `${id}-opt-${activeOption.id}` : undefined}
        aria-describedby={hintId}
        placeholder="Search by name, currency or last 4 digits"
        value={open ? query : selected ? accountOptionLabel(selected) : query}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
          setOpen(true);
        }}
        // Select the shown label on focus so typing replaces it with a search.
        onFocus={(e) => e.currentTarget.select()}
        onClick={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={onKeyDown}
        className="h-8 w-full min-w-0 rounded-md border border-line-strong bg-surface px-2 text-[13px] text-ink placeholder:text-muted focus-visible:outline-2 focus-visible:outline-accent"
      />
      <ul
        id={listId}
        role="listbox"
        aria-label={label}
        hidden={!open}
        className="absolute left-0 right-0 top-full z-20 mt-1 max-h-64 overflow-y-auto rounded-md border border-line bg-surface py-1 shadow-elev-2"
      >
        {visible.map((a, i) => (
          <li
            key={a.id}
            id={`${id}-opt-${a.id}`}
            role="option"
            aria-selected={a.id === value}
            // mousedown (not click) so the choice lands before the input's blur closes the popup.
            onMouseDown={(e) => {
              e.preventDefault();
              choose(a);
            }}
            onMouseEnter={() => setActive(i)}
            className={`cursor-pointer px-2 py-1.5 text-[13px] [overflow-wrap:anywhere] ${activeOption?.id === a.id ? "bg-surface-2 text-ink" : "text-ink-2"}`}
          >
            {accountOptionLabel(a)}
          </li>
        ))}
      </ul>
      <p id={hintId} className="text-[11px] text-muted">
        <span role="status" aria-live="polite">{open ? status : ""}</span>
        {accounts.length >= RECEIVING_ACCOUNT_LIST_BOUND && (
          <span> Only the first {RECEIVING_ACCOUNT_LIST_BOUND} receiving accounts are searchable here.</span>
        )}
      </p>
    </div>
  );
}
