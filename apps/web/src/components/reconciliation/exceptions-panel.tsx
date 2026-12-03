"use client";

import * as React from "react";
import { Button } from "@/components/ui/button";
import { isApiError } from "@/lib/api/problem";
import { useSession } from "@/lib/session/session-context";
import type { ReconException } from "@/lib/contracts";
import { formatUtc } from "@/lib/billing/balances-actions";
import { RECON_REASON_CODES, decideResolution, listExceptions, openException, proposeResolution } from "@/lib/billing/reconciliation-actions";
import { ListState, LoadMore, Money, Notice, SelectField, StatusBadge, Table, opt, td, usePagedList } from "./shared";
import type { StepUpRequest } from "./step-up-dialog";

export const EXCEPTION_KINDS = [
  "AMOUNT_MISMATCH",
  "CURRENCY_MISMATCH",
  "AMBIGUOUS_REFERENCE",
  "DATE_DISCREPANCY",
  "DUPLICATE_EVIDENCE",
  "IDENTITY_CONFLICT",
  "UNMATCHED_RECEIPT",
  "UNMATCHED_FUNDING",
  "OTHER",
] as const;
export const RESOLUTION_CODES = ["NOT_CUSTOMER_FUNDING", "DUPLICATE_EVIDENCE_CONFIRMED", "BANK_ERROR_CONFIRMED", "REFERRED_FOR_CORRECTION", "NO_ACTION_REQUIRED"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Exceptions (ADR-0028 R11): the investigation queue. Opening an exception is a
 * proposer action (no step-up: it changes no state beyond the queue). A resolution is
 * proposed with step-up and decided by a different person with step-up. Resolving an
 * exception never moves money and never posts to the ledger.
 */
export function ExceptionsPanel({ reloadKey, askStepUp, onChanged }: { reloadKey: number; askStepUp: (r: StepUpRequest) => void; onChanged: () => void }) {
  const { hasPermission, context } = useSession();
  const userId = context?.userId;
  const [status, setStatus] = React.useState("UNRESOLVED");
  const [kind, setKind] = React.useState("");
  const [showOpen, setShowOpen] = React.useState(false);
  const list = usePagedList<ReconException>((cursor, signal) => listExceptions({ status: status || undefined, kind: kind || undefined, cursor }, signal), "exceptions", [status, kind, reloadKey]);
  const changed = () => {
    list.reload();
    onChanged();
  };

  return (
    <section aria-labelledby="exc-heading" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="exc-heading" className="text-[14px] font-semibold text-ink">Exceptions</h2>
        {hasPermission("billing.recon.propose") && (
          <Button size="sm" variant="secondary" onClick={() => setShowOpen((v) => !v)} aria-expanded={showOpen} aria-controls="open-exception-form">
            {showOpen ? "Close" : "Open exception"}
          </Button>
        )}
      </div>
      {showOpen && <OpenExceptionForm onDone={() => { setShowOpen(false); changed(); }} />}
      <div className="flex flex-wrap items-end gap-3">
        <SelectField id="exc-status" label="Status" value={status} onChange={setStatus} options={opt(["UNRESOLVED", "OPEN", "RESOLUTION_PROPOSED", "RESOLVED"])} allLabel="All statuses" />
        <SelectField id="exc-kind" label="Kind" value={kind} onChange={setKind} options={opt(EXCEPTION_KINDS)} allLabel="All kinds" />
      </div>
      <ListState loading={list.loading} failure={list.failure} empty={list.items.length === 0} emptyText="No exception in this view." onRetry={list.reload} label="exceptions">
        <Table caption="Reconciliation exceptions" head={["Opened (UTC)", "Kind", "Status", "Bank side", "Funding side", "Age", ""]}>
          {list.items.map((e) => (
            <tr key={e.id} className="border-b border-line last:border-0">
              <td className={`${td} whitespace-nowrap`}>{formatUtc(e.createdAt)}</td>
              <td className={td}>
                <div className="text-[12px] font-medium text-ink">{e.kind.replaceAll("_", " ")}</div>
                <div className="font-mono text-[11px] text-muted">{e.openReasonCode}</div>
              </td>
              <td className={td}>
                <StatusBadge value={e.status} />
                {e.resolutionCode && <div className="mt-1 font-mono text-[11px] text-muted">{e.resolutionCode}</div>}
              </td>
              <td className={`${td} text-[12px]`}>
                {e.bankTransactionId ? (
                  <>
                    <Money amount={e.bankAmount} currency={e.currency} />
                    <div className="max-w-[200px] truncate font-mono text-[11px] text-muted" title={e.bankReference ?? ""}>{e.bankReference} · {e.bankValueDate}</div>
                  </>
                ) : "—"}
              </td>
              <td className={`${td} text-[12px]`}>
                {e.fundingRequestId ? (
                  <>
                    <Money amount={e.fundingAmount} currency={e.currency} />
                    <div className="max-w-[200px] truncate font-mono text-[11px] text-muted" title={e.fundingBankReference ?? ""}>{e.fundingBankReference} · {e.fundingValueDate}</div>
                  </>
                ) : "—"}
              </td>
              <td className={td}>{e.ageDays} d</td>
              <td className={`${td} text-right`}>
                <ExceptionActions e={e} userId={userId} canPropose={hasPermission("billing.recon.propose")} canApprove={hasPermission("billing.recon.approve")} askStepUp={askStepUp} onDone={changed} />
              </td>
            </tr>
          ))}
        </Table>
        <LoadMore cursor={list.cursor} loadingMore={list.loadingMore} onClick={() => void list.loadMore()} />
      </ListState>
    </section>
  );
}

function OpenExceptionForm({ onDone }: { onDone: () => void }) {
  const [kind, setKind] = React.useState<string>("UNMATCHED_RECEIPT");
  const [side, setSide] = React.useState<"bank" | "funding">("bank");
  const [ref, setRef] = React.useState("");
  const [reason, setReason] = React.useState<string>(RECON_REASON_CODES.exceptionOpen[3]);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const idErr = ref && !UUID.test(ref.trim()) ? "Paste the id shown in the matching workspace or the funding list." : null;

  async function submit(ev: React.FormEvent) {
    ev.preventDefault();
    if (!ref || idErr || busy) return;
    setBusy(true);
    setError(null);
    try {
      const id = ref.trim().toLowerCase();
      await openException({ kind, reasonCode: reason, ...(side === "bank" ? { bankTransactionId: id } : { fundingRequestId: id }) });
      onDone();
    } catch (err) {
      setError(isApiError(err) ? (err.problem.detail ?? err.problem.title) : "The request did not complete.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form id="open-exception-form" onSubmit={submit} className="grid grid-cols-1 gap-3 rounded-lg border border-line bg-surface p-4 sm:grid-cols-2">
      <SelectField id="oe-kind" label="Kind" value={kind} onChange={setKind} options={opt(EXCEPTION_KINDS)} />
      <SelectField id="oe-reason" label="Reason" value={reason} onChange={setReason} options={opt(RECON_REASON_CODES.exceptionOpen)} />
      <SelectField id="oe-side" label="Concerns" value={side} onChange={(v) => setSide(v as "bank" | "funding")} options={[{ value: "bank", label: "A bank transaction" }, { value: "funding", label: "A funding request" }]} />
      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor="oe-id" className="text-[12px] font-medium text-ink-2">{side === "bank" ? "Bank transaction id" : "Funding request id"}</label>
        <input id="oe-id" value={ref} onChange={(e) => setRef(e.target.value)} spellCheck={false} autoComplete="off" aria-invalid={idErr ? true : undefined} aria-describedby={idErr ? "oe-id-error" : undefined} className="h-8 w-full min-w-0 rounded-md border border-line-strong bg-surface px-2 font-mono text-[12px] text-ink focus-visible:outline-2 focus-visible:outline-accent" />
        {idErr && <p id="oe-id-error" role="alert" className="text-[12px] text-danger">{idErr}</p>}
      </div>
      {error && <div className="sm:col-span-2"><Notice message={error} tone="error" /></div>}
      <div className="flex justify-end sm:col-span-2">
        <Button type="submit" size="sm" variant="primary" disabled={!ref || Boolean(idErr) || busy}>{busy ? "Opening…" : "Open exception"}</Button>
      </div>
    </form>
  );
}

function ExceptionActions({ e, userId, canPropose, canApprove, askStepUp, onDone }: { e: ReconException; userId?: string; canPropose: boolean; canApprove: boolean; askStepUp: (r: StepUpRequest) => void; onDone: () => void }) {
  const [code, setCode] = React.useState<string>(RESOLUTION_CODES[4]);
  /** Row identity for per-row control names (several rows carry the same buttons). */
  const exceptionName = `${e.kind.replaceAll("_", " ")}${e.bankReference ? ` ${e.bankReference}` : ""}`;
  if (e.status === "OPEN" && canPropose) {
    return (
      <div className="flex flex-wrap items-center justify-end gap-1">
        <label htmlFor={`res-${e.id}`} className="sr-only">{`Resolution for ${exceptionName}`}</label>
        <select id={`res-${e.id}`} value={code} onChange={(ev) => setCode(ev.target.value)} className="h-7 rounded-md border border-line-strong bg-surface px-1 text-[12px] text-ink">
          {RESOLUTION_CODES.map((c) => <option key={c} value={c}>{c.replaceAll("_", " ")}</option>)}
        </select>
        <Button
          size="sm"
          variant="secondary"
          aria-label={`Propose resolution for ${exceptionName}`}
          onClick={() =>
            askStepUp({
              title: "Propose resolution",
              summary: [["Exception", e.kind], ["Resolution", code]],
              purpose: "bank_recon.exception.propose",
              operation: { exceptionId: e.id, resolutionCode: code },
              run: async (s) => {
                await proposeResolution(e.id, code, s);
                onDone();
              },
            })
          }
        >
          Propose
        </Button>
      </div>
    );
  }
  if (e.status === "RESOLUTION_PROPOSED" && canApprove && e.detailsHash) {
    if (e.resolutionProposedByUserId === userId) return <span className="text-[12px] text-muted">Awaiting another approver</span>;
    const hash = e.detailsHash;
    const decide = (decision: "APPROVE" | "REJECT") => {
      const reasonCode = decision === "APPROVE" ? RECON_REASON_CODES.resolutionApprove[0] : RECON_REASON_CODES.resolutionReject[0];
      const d = { decision, reasonCode, expectedDetailsHash: hash };
      askStepUp({
        title: `${decision === "APPROVE" ? "Approve" : "Reject"} resolution`,
        summary: [["Exception", e.kind], ["Resolution", e.resolutionCode ?? ""], ["Reviewed details", hash], ["Reason", reasonCode]],
        purpose: "bank_recon.exception.decide",
        operation: { exceptionId: e.id, ...d },
        run: async (s) => {
          await decideResolution(e.id, d, s);
          onDone();
        },
      });
    };
    return (
      <div className="flex justify-end gap-1">
        <Button size="sm" variant="primary" onClick={() => decide("APPROVE")} aria-label={`Approve resolution for ${exceptionName}`}>Approve</Button>
        <Button size="sm" variant="danger" onClick={() => decide("REJECT")} aria-label={`Reject resolution for ${exceptionName}`}>Reject</Button>
      </div>
    );
  }
  return null;
}
