"use client";

import * as React from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field } from "@/components/ui/field";
import { isApiError } from "@/lib/api/problem";
import { useSession } from "@/lib/session/session-context";
import type { BankReceivingAccount, BankStatementImport, BankStatementImportResult } from "@/lib/contracts";
import { formatUtc } from "@/lib/billing/balances-actions";
import {
  STATEMENT_MAX_BYTES,
  bytesToBase64,
  importStatement,
  listAccounts,
  listImports,
  previewImport,
  safeFileName,
  type ImportInput,
} from "@/lib/billing/reconciliation-actions";
import { ListState, LoadMore, Money, Notice, SelectField, Table, td, usePagedList } from "./shared";

const BALANCE = /^-?(?:0|[1-9][0-9]{0,14})(?:\.[0-9]{1,6})?$/;

/**
 * Statement import (ADR-0028 R3–R5): choose an ACTIVE receiving account and a CSV in
 * the documented format, preview (nothing is stored), then import. The file is
 * validated strictly on the server; an invalid file is refused as a whole with the
 * line and column of the first problem. Re-importing the same file is refused.
 */
export function ImportPanel({ reloadKey, onChanged }: { reloadKey: number; onChanged: () => void }) {
  const { hasPermission } = useSession();
  const canImport = hasPermission("billing.recon.import");
  const [accounts, setAccounts] = React.useState<BankReceivingAccount[]>([]);
  const [accountId, setAccountId] = React.useState("");
  const [file, setFile] = React.useState<{ name: string; base64: string; size: number } | null>(null);
  const [fileError, setFileError] = React.useState<string | null>(null);
  const [opening, setOpening] = React.useState("");
  const [closing, setClosing] = React.useState("");
  const [preview, setPreview] = React.useState<BankStatementImportResult | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [notice, setNotice] = React.useState<{ text: string; tone: "ok" | "error" } | null>(null);
  const fileRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    const ac = new AbortController();
    listAccounts(ac.signal)
      .then((r) => {
        const active = r.items.filter((a) => a.status === "ACTIVE");
        setAccounts(active);
        setAccountId((cur) => cur || active[0]?.id || "");
      })
      .catch(() => undefined);
    return () => ac.abort();
  }, [reloadKey]);

  const list = usePagedList<BankStatementImport>((cursor, signal) => listImports({ cursor }, signal), "statement imports", [reloadKey]);

  const openingErr = opening && !BALANCE.test(opening) ? "A decimal amount, e.g. 1250.00 (up to 6 decimals)." : null;
  const closingErr = closing && !BALANCE.test(closing) ? "A decimal amount, e.g. 3750.00 (up to 6 decimals)." : null;
  const ready = canImport && accountId && file && !openingErr && !closingErr && !busy;

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    setPreview(null);
    setNotice(null);
    setFileError(null);
    const f = e.target.files?.[0];
    if (!f) return setFile(null);
    if (f.size === 0 || f.size > STATEMENT_MAX_BYTES) {
      setFile(null);
      return setFileError("The statement must be a non-empty CSV of at most 1 MiB.");
    }
    const bytes = new Uint8Array(await f.arrayBuffer());
    setFile({ name: safeFileName(f.name), base64: bytesToBase64(bytes), size: f.size });
  }

  const input = (): ImportInput => ({
    receivingAccountId: accountId,
    fileName: file!.name,
    contentBase64: file!.base64,
    ...(opening ? { bankOpeningBalance: opening } : {}),
    ...(closing ? { bankClosingBalance: closing } : {}),
  });

  async function run(kind: "preview" | "import") {
    if (!ready) return;
    setBusy(true);
    setNotice(null);
    try {
      if (kind === "preview") {
        setPreview(await previewImport(input()));
      } else {
        const r = await importStatement(input());
        setNotice({ text: `Imported ${r.newCount} new transaction(s); ${r.duplicateCount} duplicate(s) skipped, ${r.conflictCount} conflict(s) and ${r.exceptionCount} exception(s) recorded.`, tone: "ok" });
        setPreview(null);
        setFile(null);
        if (fileRef.current) fileRef.current.value = "";
        list.reload();
        onChanged();
      }
    } catch (err) {
      setNotice({ text: isApiError(err) ? (err.problem.detail ?? err.problem.title) : "The request did not complete. Check your connection and try again.", tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      {canImport && (
        <section aria-labelledby="import-heading" className="rounded-lg border border-line bg-surface p-4">
          <h2 id="import-heading" className="mb-1 text-[14px] font-semibold text-ink">Import a bank statement</h2>
          <p className="mb-3 text-[12px] text-muted">
            CSV with the header <code className="break-all font-mono">bank_transaction_id,receiving_account,bank_reference,booking_date,value_date,currency,direction,amount,description</code>. One account and one currency per file; up to 2,000 rows (split larger statements; overlapping rows are deduplicated).
          </p>
          {accounts.length === 0 ? (
            <p className="text-[13px] text-ink-2">No ACTIVE receiving account. Register one on the Overview tab and have another approver approve it.</p>
          ) : (
            <form onSubmit={(e) => { e.preventDefault(); void run("preview"); }} className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <SelectField id="imp-account" label="Receiving account" value={accountId} onChange={(v) => { setAccountId(v); setPreview(null); }} options={accounts.map((a) => ({ value: a.id, label: `${a.label} · ${a.currency} · •••• ${a.accountHint}` }))} />
              <Field id="imp-file" label="Statement file (CSV)" error={fileError}>
                <input ref={fileRef} id="imp-file" type="file" accept=".csv,text/csv" onChange={(e) => void onFile(e)} className="block w-full text-[13px] text-ink file:mr-3 file:rounded-md file:border file:border-line-strong file:bg-surface file:px-2.5 file:py-1 file:text-[12px] file:text-ink" />
              </Field>
              <Field id="imp-opening" label="Bank-reported opening balance (optional)" error={openingErr}>
                <Input id="imp-opening" inputMode="decimal" value={opening} onChange={(e) => { setOpening(e.target.value.trim()); setPreview(null); }} aria-invalid={openingErr ? true : undefined} />
              </Field>
              <Field id="imp-closing" label="Bank-reported closing balance (optional)" error={closingErr}>
                <Input id="imp-closing" inputMode="decimal" value={closing} onChange={(e) => { setClosing(e.target.value.trim()); setPreview(null); }} aria-invalid={closingErr ? true : undefined} />
              </Field>
              <div className="flex flex-wrap justify-end gap-2 sm:col-span-2">
                <Button type="submit" variant="secondary" size="sm" disabled={!ready}>{busy ? "Working…" : "Preview"}</Button>
                <Button variant="primary" size="sm" disabled={!ready || !preview} onClick={() => void run("import")}>Import statement</Button>
              </div>
            </form>
          )}
          {preview && (
            <div role="status" aria-live="polite" className="mt-3 rounded-md border border-line bg-surface-2 px-3 py-2 text-[12px] text-ink">
              <p className="font-medium">Preview — nothing has been stored.</p>
              <p>
                {preview.rowCount} row(s): {preview.newCount} new, {preview.duplicateCount} duplicate, {preview.conflictCount} conflicting, {preview.debitCount} debit(s); {preview.exceptionCount} exception(s) would be opened. Coverage {preview.coverageFrom ?? "—"} → {preview.coverageTo ?? "—"}.
              </p>
              <p className="break-all font-mono text-muted">SHA-256 {preview.contentSha256}</p>
            </div>
          )}
          {notice && <div className="mt-3"><Notice message={notice.text} tone={notice.tone} /></div>}
        </section>
      )}

      <section aria-labelledby="imports-heading">
        <h2 id="imports-heading" className="mb-2 text-[14px] font-semibold text-ink">Imported statements</h2>
        <ListState loading={list.loading} failure={list.failure} empty={list.items.length === 0} emptyText="No statement has been imported." onRetry={list.reload} label="statement imports">
          <Table caption="Imported bank statements" head={["Imported (UTC)", "Account", "File", "Rows", "New / dup / conflict / debit", "Coverage", "Bank-reported closing"]}>
            {list.items.map((i) => (
              <tr key={i.id} className="border-b border-line last:border-0">
                <td className={`${td} whitespace-nowrap`}>{formatUtc(i.createdAt)}</td>
                <td className={`${td} font-mono text-[12px]`}>•••• {i.accountHint} · {i.currency}</td>
                <td className={td}><div className="max-w-[220px] truncate" title={i.fileName}>{i.fileName}</div></td>
                <td className={td}>{i.rowCount}</td>
                <td className={td}>{i.newCount} / {i.duplicateCount} / {i.conflictCount} / {i.debitCount}</td>
                <td className={`${td} whitespace-nowrap text-[12px]`}>{i.coverageFrom ? `${i.coverageFrom} → ${i.coverageTo}` : "—"}</td>
                <td className={td}><Money amount={i.bankReportedClosingBalance} currency={i.currency} /></td>
              </tr>
            ))}
          </Table>
          <LoadMore cursor={list.cursor} loadingMore={list.loadingMore} onClick={() => void list.loadMore()} />
        </ListState>
      </section>
    </div>
  );
}
