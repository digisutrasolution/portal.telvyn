"use client";

import * as React from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field } from "@/components/ui/field";
import { useSession } from "@/lib/session/session-context";
import type { BankReceivingAccount, BankReconSummary, ReconCurrencySummary } from "@/lib/contracts";
import { formatUtc } from "@/lib/billing/balances-actions";
import {
  RECON_REASON_CODES,
  accountProposeOperation,
  decideAccount,
  getSummary,
  listAccounts,
  normalizeAccountIdentifier,
  proposeAccount,
} from "@/lib/billing/reconciliation-actions";
import { Loading, ReadFailureNotice, type ReadFailure } from "@/components/billing/billing-states";
import { CURRENCIES, Money, SelectField, StatusBadge, Table, opt, reconReadFailure, td } from "./shared";
import type { StepUpRequest } from "./step-up-dialog";

/**
 * Overview (ADR-0028 R13): per-currency figures — never aggregated across currencies —
 * and the receiving-account registry. The cash_clearing figure is the ledger balance;
 * a bank-reported balance is shown separately and is not expected to equal it.
 */
export function OverviewPanel({ reloadKey, askStepUp }: { reloadKey: number; askStepUp: (r: StepUpRequest) => void }) {
  const { hasPermission, context } = useSession();
  const userId = context?.userId;
  const [summary, setSummary] = React.useState<BankReconSummary | null>(null);
  const [accounts, setAccounts] = React.useState<BankReceivingAccount[] | null>(null);
  const [failure, setFailure] = React.useState<ReadFailure | null>(null);
  const [nonce, setNonce] = React.useState(0);
  const [showRegister, setShowRegister] = React.useState(false);

  React.useEffect(() => {
    const ac = new AbortController();
    let active = true;
    setFailure(null);
    setSummary(null);
    setAccounts(null);
    Promise.all([getSummary(ac.signal), listAccounts(ac.signal)])
      .then(([s, a]) => {
        if (!active) return;
        setSummary(s);
        setAccounts(a.items);
      })
      .catch((err: unknown) => {
        if (!active || ac.signal.aborted) return;
        setFailure(reconReadFailure(err, "the reconciliation overview"));
      });
    return () => {
      active = false;
      ac.abort();
    };
  }, [reloadKey, nonce]);

  const reload = () => setNonce((n) => n + 1);

  if (failure) return <ReadFailureNotice failure={failure} onRetry={reload} />;
  if (!summary || !accounts) return <Loading label="Loading the reconciliation overview…" />;

  return (
    <div className="space-y-6">
      <section aria-labelledby="recon-summary-heading">
        <h2 id="recon-summary-heading" className="mb-2 text-[14px] font-semibold text-ink">By currency</h2>
        {summary.currencies.length === 0 ? (
          <p className="rounded-lg border border-dashed border-line bg-surface px-4 py-8 text-center text-[13px] text-ink-2">
            No receiving accounts, statements or posted funding yet.
          </p>
        ) : (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            {summary.currencies.map((c) => (
              <CurrencyCard key={c.currency} s={c} />
            ))}
          </div>
        )}
        <p className="mt-2 text-[11px] text-muted">
          As of {formatUtc(summary.asOf)} UTC. Figures are per currency and never added across currencies. Reconciliation never changes a balance.
        </p>
      </section>

      <section aria-labelledby="recon-accounts-heading">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 id="recon-accounts-heading" className="text-[14px] font-semibold text-ink">Receiving accounts</h2>
          {hasPermission("billing.recon.propose") && (
            <Button size="sm" variant="secondary" onClick={() => setShowRegister((v) => !v)} aria-expanded={showRegister} aria-controls="register-account-form">
              {showRegister ? "Close" : "Register account"}
            </Button>
          )}
        </div>
        {showRegister && <RegisterAccountForm askStepUp={askStepUp} onDone={() => { setShowRegister(false); reload(); }} />}
        {accounts.length === 0 ? (
          <p className="rounded-lg border border-dashed border-line bg-surface px-4 py-8 text-center text-[13px] text-ink-2">No receiving account is registered.</p>
        ) : (
          <Table caption="Registered receiving bank accounts" head={["Account", "Status", "Ledger account", "Window", "Coverage", "Bank-reported closing", ""]}>
            {accounts.map((a) => (
              <tr key={a.id} className="border-b border-line last:border-0">
                <td className={td}>
                  <div className="font-medium text-ink">{a.label}</div>
                  <div className="font-mono text-[11px] text-muted">•••• {a.accountHint} · {a.currency}</div>
                </td>
                <td className={td}><StatusBadge value={a.status} /></td>
                <td className={`${td} font-mono text-[12px]`}>{a.ledgerAccountCode}</td>
                <td className={td}>±{a.valueDateWindowDays} d</td>
                <td className={`${td} text-[12px]`}>{a.coverageFrom ? `${a.coverageFrom} → ${a.coverageTo}` : "No statement"}</td>
                <td className={td}><Money amount={a.latestBankReportedClosingBalance} currency={a.currency} /></td>
                <td className={`${td} text-right`}>
                  {a.status === "PENDING" && hasPermission("billing.recon.approve") && (
                    <AccountDecision account={a} askStepUp={askStepUp} onDone={reload} selfProposed={a.proposedByUserId === userId} />
                  )}
                </td>
              </tr>
            ))}
          </Table>
        )}
      </section>
    </div>
  );
}

function CurrencyCard({ s }: { s: ReconCurrencySummary }) {
  const c = s.currency;
  const rows: Array<[string, React.ReactNode]> = [
    ["Imported receipts", <>{s.importedReceipts.count} · <Money amount={s.importedReceipts.amount} currency={c} /></>],
    ["Reconciled receipts", <>{s.reconciledReceipts.count} · <Money amount={s.reconciledReceipts.amount} currency={c} /></>],
    ["Match proposed", <>{s.matchProposedReceipts.count} · <Money amount={s.matchProposedReceipts.amount} currency={c} /></>],
    ["Unmatched receipts", <>{s.unmatchedReceipts.count} · <Money amount={s.unmatchedReceipts.amount} currency={c} /> {s.unmatchedReceipts.oldestDays !== null && <span className="text-muted">(oldest {s.unmatchedReceipts.oldestDays} d)</span>}</>],
    ["Explained / referred", <>{s.explainedReceipts.count} / {s.referredReceipts.count}</>],
    ["Debits (excluded)", <>{s.excludedDebits.count} · <Money amount={s.excludedDebits.amount} currency={c} /></>],
    ["Posted funding", <>{s.postedFunding.count} · <Money amount={s.postedFunding.amount} currency={c} /></>],
    ["Unreconciled funding", <>{s.unreconciledFunding.count} · <Money amount={s.unreconciledFunding.amount} currency={c} /></>],
    ["Unresolved exceptions", <>{s.unresolvedExceptions.count}{s.unresolvedExceptions.oldestDays !== null && <span className="text-muted"> (oldest {s.unresolvedExceptions.oldestDays} d)</span>}</>],
    ["cash_clearing (ledger)", <Money key="cc" amount={s.cashClearingLedgerBalance} currency={c} />],
    ["Statement coverage", s.coverageFrom ? `${s.coverageFrom} → ${s.coverageTo}` : "None"],
  ];
  return (
    <article aria-label={`${c} reconciliation`} className="rounded-lg border border-line bg-surface p-4">
      <h3 className="mb-2 font-mono text-[13px] font-semibold text-ink">{c} <span className="font-sans text-[12px] font-normal text-muted">· {s.receivingAccountCount} receiving account(s)</span></h3>
      <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-[12px] sm:grid-cols-[minmax(0,1fr)_auto]">
        {rows.map(([k, v]) => (
          <React.Fragment key={k}>
            <dt className="text-muted">{k}</dt>
            <dd className="mb-1 text-ink sm:mb-0 sm:text-right">{v}</dd>
          </React.Fragment>
        ))}
      </dl>
    </article>
  );
}

function RegisterAccountForm({ askStepUp, onDone }: { askStepUp: (r: StepUpRequest) => void; onDone: () => void }) {
  const [currency, setCurrency] = React.useState("USD");
  const [label, setLabel] = React.useState("");
  const [identifier, setIdentifier] = React.useState("");
  const [window, setWindow] = React.useState("3");
  const normalized = normalizeAccountIdentifier(identifier);
  const labelError = label && (/^[=+@-]/.test(label.trim()) || label.trim().length > 64) ? "Use up to 64 printable characters, not starting with = + - @." : null;
  const idError = identifier && !/^[A-Z0-9]{8,34}$/.test(normalized) ? "8–34 letters and digits (spaces and hyphens are ignored)." : null;
  const ok = label.trim() && !labelError && normalized && !idError;

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!ok) return;
    const input = { currency, label, accountIdentifier: identifier, valueDateWindowDays: Number(window) };
    askStepUp({
      title: "Register receiving account",
      summary: [["Currency", currency], ["Label", label.trim()], ["Account", `•••• ${normalized.slice(-4)}`], ["Value-date window", `±${window} days`]],
      purpose: "bank_recon.account.propose",
      operation: accountProposeOperation(input),
      run: async (s) => {
        await proposeAccount(input, s);
        onDone();
      },
    });
  }

  return (
    <form id="register-account-form" onSubmit={submit} className="mb-3 grid grid-cols-1 gap-3 rounded-lg border border-line bg-surface p-4 sm:grid-cols-2">
      <SelectField id="ra-currency" label="Currency" value={currency} onChange={setCurrency} options={opt(CURRENCIES)} />
      <SelectField id="ra-window" label="Value-date window (days)" value={window} onChange={setWindow} options={opt(["0", "1", "2", "3", "4", "5", "7", "10"])} />
      <Field id="ra-label" label="Label" error={labelError}>
        <Input id="ra-label" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={64} aria-invalid={labelError ? true : undefined} />
      </Field>
      <Field id="ra-identifier" label="Account identifier (IBAN or account number)" error={idError} hint="Used only to derive a fingerprint and the last four characters; never stored.">
        <Input id="ra-identifier" value={identifier} onChange={(e) => setIdentifier(e.target.value)} autoComplete="off" spellCheck={false} aria-invalid={idError ? true : undefined} />
      </Field>
      <div className="sm:col-span-2 flex justify-end">
        <Button type="submit" variant="primary" size="sm" disabled={!ok}>Propose registration</Button>
      </div>
    </form>
  );
}

function AccountDecision({ account, askStepUp, onDone, selfProposed }: { account: BankReceivingAccount; askStepUp: (r: StepUpRequest) => void; onDone: () => void; selfProposed: boolean }) {
  if (selfProposed) return <span className="text-[12px] text-muted">Awaiting another approver</span>;
  const decide = (decision: "APPROVE" | "REJECT") => {
    const reasonCode = decision === "APPROVE" ? RECON_REASON_CODES.accountApprove[0] : RECON_REASON_CODES.accountReject[0];
    const d = { decision, reasonCode, expectedDetailsHash: account.detailsHash };
    askStepUp({
      title: `${decision === "APPROVE" ? "Approve" : "Reject"} receiving account ${account.label}`,
      summary: [["Account", `•••• ${account.accountHint} · ${account.currency}`], ["Reviewed details", account.detailsHash], ["Reason", reasonCode]],
      purpose: "bank_recon.account.decide",
      operation: { receivingAccountId: account.id, ...d },
      run: async (s) => {
        await decideAccount(account.id, d, s);
        onDone();
      },
    });
  };
  return (
    <div className="flex justify-end gap-1">
      <Button size="sm" variant="primary" onClick={() => decide("APPROVE")} aria-label={`Approve ${account.label}`}>Approve</Button>
      <Button size="sm" variant="danger" onClick={() => decide("REJECT")} aria-label={`Reject ${account.label}`}>Reject</Button>
    </div>
  );
}
