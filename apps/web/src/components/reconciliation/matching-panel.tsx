"use client";

import * as React from "react";
import { Button } from "@/components/ui/button";
import { isApiError } from "@/lib/api/problem";
import { useSession } from "@/lib/session/session-context";
import type { BankTransaction, MatchCandidate, ReconMatch } from "@/lib/contracts";
import {
  BANK_STATE_LABEL,
  RECON_REASON_CODES,
  decideMatch,
  decideReopen,
  listCandidates,
  listMatches,
  listTransactions,
  proposeMatch,
  proposeReopen,
} from "@/lib/billing/reconciliation-actions";
import { CURRENCIES, ListState, LoadMore, Money, Notice, SelectField, StatusBadge, Table, opt, shortId, td, usePagedList } from "./shared";
import type { StepUpRequest } from "./step-up-dialog";

/**
 * Matching workspace (ADR-0028 R6–R9). Deterministic candidates for one bank credit;
 * a person proposes a one-to-one match with step-up, and a different person confirms
 * or rejects it. Only APPROVED, ledger-verified funding is ever matchable. A
 * confirmed match never posts to the ledger; reopening it is itself maker-checker.
 */
export function MatchingPanel({ reloadKey, askStepUp, onChanged }: { reloadKey: number; askStepUp: (r: StepUpRequest) => void; onChanged: () => void }) {
  const { hasPermission, context } = useSession();
  const userId = context?.userId;
  const [currency, setCurrency] = React.useState("");
  const [state, setState] = React.useState("UNMATCHED");
  const [selected, setSelected] = React.useState<BankTransaction | null>(null);
  const [matchStatus, setMatchStatus] = React.useState("PROPOSED");

  const txs = usePagedList<BankTransaction>((cursor, signal) => listTransactions({ currency, state, cursor }, signal), "bank transactions", [currency, state, reloadKey]);
  const matches = usePagedList<ReconMatch>((cursor, signal) => listMatches({ status: matchStatus || undefined, cursor }, signal), "matches", [matchStatus, reloadKey]);

  const changed = () => {
    setSelected(null);
    txs.reload();
    matches.reload();
    onChanged();
  };

  return (
    <div className="space-y-6">
      <section aria-labelledby="tx-heading">
        <h2 id="tx-heading" className="mb-2 text-[14px] font-semibold text-ink">Bank transactions</h2>
        <div className="mb-3 flex flex-wrap items-end gap-3">
          <SelectField id="tx-currency" label="Currency" value={currency} onChange={setCurrency} options={opt(CURRENCIES)} allLabel="All currencies" />
          <SelectField id="tx-state" label="State" value={state} onChange={setState} options={Object.entries(BANK_STATE_LABEL).map(([value, label]) => ({ value, label }))} allLabel="All states" />
        </div>
        <ListState loading={txs.loading} failure={txs.failure} empty={txs.items.length === 0} emptyText="No bank transaction in this view." onRetry={txs.reload} label="bank transactions">
          <Table caption="Imported bank transactions" head={["Value date", "Account", "Reference", "Amount", "State", ""]}>
            {txs.items.map((t) => (
              <tr key={t.id} className={`border-b border-line last:border-0 ${selected?.id === t.id ? "bg-surface-2" : ""}`}>
                <td className={`${td} whitespace-nowrap`}>{t.valueDate}</td>
                <td className={`${td} font-mono text-[12px]`}>•••• {t.accountHint}</td>
                <td className={td}>
                  <div className="max-w-[240px] truncate font-mono text-[12px]" title={t.bankReference}>{t.bankReference}</div>
                  {t.description && <div className="max-w-[240px] truncate text-[11px] text-muted" title={t.description}>{t.description}</div>}
                </td>
                <td className={`${td} whitespace-nowrap`}>{t.direction === "DEBIT" ? "−" : ""}<Money amount={t.amount} currency={t.currency} /></td>
                <td className={td}><StatusBadge value={t.state} label={BANK_STATE_LABEL[t.state]} /></td>
                <td className={`${td} text-right`}>
                  {t.direction === "CREDIT" && t.state === "UNMATCHED" && (
                    <Button size="sm" variant="secondary" onClick={() => setSelected(t)} aria-pressed={selected?.id === t.id} aria-label={`Find candidates for ${t.bankReference}`}>
                      Candidates
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </Table>
          <LoadMore cursor={txs.cursor} loadingMore={txs.loadingMore} onClick={() => void txs.loadMore()} />
        </ListState>
      </section>

      {selected && (
        <CandidatesSection tx={selected} canPropose={hasPermission("billing.recon.propose")} askStepUp={askStepUp} onDone={changed} onClose={() => setSelected(null)} />
      )}

      <section aria-labelledby="matches-heading">
        <h2 id="matches-heading" className="mb-2 text-[14px] font-semibold text-ink">Matches</h2>
        <div className="mb-3 flex flex-wrap items-end gap-3">
          <SelectField id="match-status" label="Status" value={matchStatus} onChange={setMatchStatus} options={opt(["PROPOSED", "CONFIRMED", "REJECTED", "REOPEN_PROPOSED", "REOPENED"])} allLabel="All statuses" />
        </div>
        <ListState loading={matches.loading} failure={matches.failure} empty={matches.items.length === 0} emptyText="No match in this view." onRetry={matches.reload} label="matches">
          <Table caption="Reconciliation matches" head={["Status", "Amount", "Bank reference / funding reference", "Value dates", "Class", ""]}>
            {matches.items.map((m) => (
              <tr key={m.id} className="border-b border-line last:border-0">
                <td className={td}><StatusBadge value={m.status} /></td>
                <td className={`${td} whitespace-nowrap`}><Money amount={m.amount} currency={m.currency} /></td>
                <td className={`${td} font-mono text-[12px]`}>
                  <div className="max-w-[240px] truncate" title={m.bankReference}>{m.bankReference}</div>
                  <div className="max-w-[240px] truncate text-muted" title={m.fundingBankReference}>{m.fundingBankReference}</div>
                </td>
                <td className={`${td} whitespace-nowrap text-[12px]`}>{m.bankValueDate} / {m.fundingValueDate}</td>
                <td className={td}><StatusBadge value={m.candidateClass} />{m.requiresReview && <span className="ml-1 text-[11px] text-warn">review</span>}</td>
                <td className={`${td} text-right`}>
                  <MatchActions m={m} userId={userId} canPropose={hasPermission("billing.recon.propose")} canApprove={hasPermission("billing.recon.approve")} askStepUp={askStepUp} onDone={changed} />
                </td>
              </tr>
            ))}
          </Table>
          <LoadMore cursor={matches.cursor} loadingMore={matches.loadingMore} onClick={() => void matches.loadMore()} />
        </ListState>
      </section>
    </div>
  );
}

function CandidatesSection({ tx, canPropose, askStepUp, onDone, onClose }: { tx: BankTransaction; canPropose: boolean; askStepUp: (r: StepUpRequest) => void; onDone: () => void; onClose: () => void }) {
  const [items, setItems] = React.useState<MatchCandidate[] | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const headingRef = React.useRef<HTMLHeadingElement>(null);

  React.useEffect(() => {
    const ac = new AbortController();
    setItems(null);
    setError(null);
    listCandidates(tx.id, ac.signal)
      .then((r) => setItems(r.items))
      .catch((err: unknown) => {
        if (ac.signal.aborted) return;
        setError(isApiError(err) ? (err.problem.detail ?? err.problem.title) : "The candidates could not be loaded.");
      });
    headingRef.current?.focus();
    return () => ac.abort();
  }, [tx.id]);

  const propose = (c: MatchCandidate) => {
    const reasonCode = c.candidateClass === "EXACT" ? "EXACT_MATCH" : "REFERENCE_VERIFIED";
    const op = { bankTransactionId: tx.id, fundingRequestId: c.fundingRequestId, reasonCode } as const;
    askStepUp({
      title: "Propose match",
      summary: [["Bank credit", `${tx.bankReference} · ${tx.valueDate}`], ["Funding", `${c.bankReference} · ${c.valueDate}`], ["Class", c.candidateClass], ["Reason", reasonCode]],
      purpose: "bank_recon.match.propose",
      operation: op,
      run: async (s) => {
        await proposeMatch(op, s);
        onDone();
      },
    });
  };

  return (
    <section aria-labelledby="cand-heading" className="rounded-lg border border-line bg-surface p-4">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h2 id="cand-heading" ref={headingRef} tabIndex={-1} className="text-[14px] font-semibold text-ink outline-none">
          Candidates for {tx.bankReference} · <Money amount={tx.amount} currency={tx.currency} />
        </h2>
        <Button size="sm" variant="ghost" onClick={onClose}>Close</Button>
      </div>
      <p className="mb-3 text-[12px] text-muted">Approved, ledger-posted funding in {tx.currency}. Only EXACT and reference-variant candidates can be proposed; anything else needs an exception.</p>
      {error && <Notice message={error} tone="error" />}
      {!items && !error && <p className="text-[13px] text-muted">Loading candidates…</p>}
      {items && items.length === 0 && <p className="text-[13px] text-ink-2">No candidate. Open an exception from the Exceptions tab if this receipt needs investigation.</p>}
      {items && items.length > 0 && (
        <Table caption="Match candidates" head={["Funding reference", "Amount", "Value date (Δ days)", "Ledger", "Class", ""]}>
          {items.map((c) => (
            <tr key={c.fundingRequestId} className="border-b border-line last:border-0">
              <td className={`${td} font-mono text-[12px]`}><div className="max-w-[240px] truncate" title={c.bankReference}>{c.bankReference}</div></td>
              <td className={`${td} whitespace-nowrap`}><Money amount={c.amount} currency={c.currency} /></td>
              <td className={`${td} whitespace-nowrap`}>{c.valueDate} ({c.valueDateDifferenceDays})</td>
              <td className={td}>{c.postingVerified ? <StatusBadge value="CONFIRMED" label="Verified" /> : <StatusBadge value="AMOUNT_MISMATCH" label="Not verified" />}</td>
              <td className={td}><StatusBadge value={c.candidateClass} /></td>
              <td className={`${td} text-right`}>
                {canPropose && c.matchable && (
                  <Button size="sm" variant="primary" onClick={() => propose(c)} aria-label={`Propose match with ${c.bankReference}`}>Propose</Button>
                )}
                {!c.matchable && <span className="text-[11px] text-muted">Not matchable</span>}
              </td>
            </tr>
          ))}
        </Table>
      )}
      <span className="sr-only">Transaction {shortId(tx.id)}</span>
    </section>
  );
}

function MatchActions({ m, userId, canPropose, canApprove, askStepUp, onDone }: { m: ReconMatch; userId?: string; canPropose: boolean; canApprove: boolean; askStepUp: (r: StepUpRequest) => void; onDone: () => void }) {
  const base: Array<[string, string]> = [["Bank reference", m.bankReference], ["Funding reference", m.fundingBankReference]];
  if (m.status === "PROPOSED" && canApprove) {
    if (m.proposedByUserId === userId) return <span className="text-[12px] text-muted">Awaiting another approver</span>;
    const decide = (decision: "CONFIRM" | "REJECT") => {
      const reasonCode = decision === "CONFIRM" ? RECON_REASON_CODES.matchConfirm[0] : RECON_REASON_CODES.matchReject[0];
      const d = { decision, reasonCode, expectedDetailsHash: m.detailsHash };
      askStepUp({
        title: `${decision === "CONFIRM" ? "Confirm" : "Reject"} match`,
        summary: [...base, ["Reviewed details", m.detailsHash], ["Reason", reasonCode]],
        purpose: "bank_recon.match.decide",
        operation: { matchId: m.id, ...d },
        run: async (s) => {
          await decideMatch(m.id, d, s);
          onDone();
        },
      });
    };
    return (
      <div className="flex justify-end gap-1">
        <Button size="sm" variant="primary" onClick={() => decide("CONFIRM")} aria-label={`Confirm match ${m.bankReference}`}>Confirm</Button>
        <Button size="sm" variant="danger" onClick={() => decide("REJECT")} aria-label={`Reject match ${m.bankReference}`}>Reject</Button>
      </div>
    );
  }
  if (m.status === "CONFIRMED" && canPropose) {
    const reasonCode = RECON_REASON_CODES.reopenPropose[0];
    return (
      <Button
        size="sm"
        variant="secondary"
        aria-label={`Propose reopening match ${m.bankReference}`}
        onClick={() =>
          askStepUp({
            title: "Propose reopening this match",
            summary: [...base, ["Reason", reasonCode]],
            purpose: "bank_recon.reopen.propose",
            operation: { matchId: m.id, reasonCode },
            run: async (s) => {
              await proposeReopen(m.id, reasonCode, s);
              onDone();
            },
          })
        }
      >
        Reopen…
      </Button>
    );
  }
  if (m.status === "REOPEN_PROPOSED" && canApprove && m.reopenDetailsHash) {
    if (m.reopenProposedByUserId === userId) return <span className="text-[12px] text-muted">Awaiting another approver</span>;
    const hash = m.reopenDetailsHash;
    const decide = (decision: "APPROVE" | "REJECT") => {
      const reasonCode = decision === "APPROVE" ? RECON_REASON_CODES.reopenApprove[0] : RECON_REASON_CODES.reopenReject[0];
      const d = { decision, reasonCode, expectedDetailsHash: hash };
      askStepUp({
        title: `${decision === "APPROVE" ? "Approve" : "Reject"} reopening`,
        summary: [...base, ["Reviewed details", hash], ["Reason", reasonCode]],
        purpose: "bank_recon.reopen.decide",
        operation: { matchId: m.id, ...d },
        run: async (s) => {
          await decideReopen(m.id, d, s);
          onDone();
        },
      });
    };
    return (
      <div className="flex justify-end gap-1">
        <Button size="sm" variant="primary" onClick={() => decide("APPROVE")} aria-label={`Approve reopening match ${m.bankReference}`}>Approve reopen</Button>
        <Button size="sm" variant="danger" onClick={() => decide("REJECT")} aria-label={`Keep match ${m.bankReference}`}>Keep match</Button>
      </div>
    );
  }
  return null;
}
