"use client";

import * as React from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field } from "@/components/ui/field";
import type { ReconHistoryEvent } from "@/lib/contracts";
import { formatUtc } from "@/lib/billing/balances-actions";
import { listHistory } from "@/lib/billing/reconciliation-actions";
import { ListState, LoadMore, StatusBadge, Table, shortId, td, usePagedList } from "./shared";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * History (ADR-0028 R12): the immutable financial-audit trail for one reconciliation
 * entity (receiving account, import, bank transaction, match or exception), including
 * refused attempts. Read-only.
 */
export function HistoryPanel() {
  const [draft, setDraft] = React.useState("");
  const [entityId, setEntityId] = React.useState<string | null>(null);
  const err = draft && !UUID.test(draft.trim()) ? "Enter the id of a receiving account, import, transaction, match or exception." : null;
  return (
    <section aria-labelledby="hist-heading" className="space-y-3">
      <h2 id="hist-heading" className="text-[14px] font-semibold text-ink">Audit history</h2>
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (draft && !err) setEntityId(draft.trim().toLowerCase());
        }}
      >
        <Field id="hist-entity" label="Entity id" error={err} className="min-w-[min(380px,100%)]">
          <Input id="hist-entity" value={draft} onChange={(e) => setDraft(e.target.value)} spellCheck={false} autoComplete="off" className="font-mono" aria-invalid={err ? true : undefined} />
        </Field>
        <Button type="submit" size="sm" variant="secondary" disabled={!draft || Boolean(err)}>Show history</Button>
      </form>
      {entityId ? <HistoryList key={entityId} entityId={entityId} /> : <p className="text-[13px] text-muted">Every proposal, decision and refusal is recorded with its actor, reason and the evidence it was bound to.</p>}
    </section>
  );
}

function HistoryList({ entityId }: { entityId: string }) {
  const list = usePagedList<ReconHistoryEvent>((cursor, signal) => listHistory({ entityId, cursor }, signal), "the audit history", [entityId]);
  return (
    <ListState loading={list.loading} failure={list.failure} empty={list.items.length === 0} emptyText="No recorded event for this id." onRetry={list.reload} label="the audit history">
      <Table caption={`Audit history for ${entityId}`} head={["When (UTC)", "Operation", "Decision", "Reason", "Actor"]}>
        {list.items.map((h) => (
          <tr key={h.id} className="border-b border-line last:border-0">
            <td className={`${td} whitespace-nowrap`}>{formatUtc(h.createdAt)}</td>
            <td className={`${td} font-mono text-[12px]`}>{h.operation}</td>
            <td className={td}><StatusBadge value={h.decision === "ALLOWED" ? "CONFIRMED" : "OPEN"} label={h.decision} /></td>
            <td className={`${td} font-mono text-[12px]`}>{h.reasonCode}</td>
            <td className={`${td} font-mono text-[12px]`} title={h.actorUserId}>{shortId(h.actorUserId)}</td>
          </tr>
        ))}
      </Table>
      <LoadMore cursor={list.cursor} loadingMore={list.loadingMore} onClick={() => void list.loadMore()} />
    </ListState>
  );
}
