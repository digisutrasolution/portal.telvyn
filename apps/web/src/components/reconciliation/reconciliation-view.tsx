"use client";

import * as React from "react";
import { useSession } from "@/lib/session/session-context";
import { NotYet } from "@/components/billing/billing-states";
import { OverviewPanel } from "./overview-panel";
import { ImportPanel } from "./import-panel";
import { MatchingPanel } from "./matching-panel";
import { ExceptionsPanel } from "./exceptions-panel";
import { HistoryPanel } from "./history-panel";
import { StepUpDialog, type StepUpRequest } from "./step-up-dialog";
import { Notice } from "./shared";

const TABS = [
  { id: "overview", label: "Overview" },
  { id: "import", label: "Import" },
  { id: "matching", label: "Matching" },
  { id: "exceptions", label: "Exceptions" },
  { id: "history", label: "History" },
] as const;
type TabId = (typeof TABS)[number]["id"];

/**
 * Bank reconciliation (Phase 13-3E; ADR-0028). PLATFORM only, gated to the governed
 * `billing.recon.read` key by the shell RouteGuard; the API and the database re-check
 * every read and write. Reconciliation is evidence work: it never creates, reverses
 * or changes a ledger posting or a balance.
 */
export function ReconciliationView() {
  const { isPlatform } = useSession();
  const [tab, setTab] = React.useState<TabId>("overview");
  const [reloadKey, setReloadKey] = React.useState(0);
  const [stepUp, setStepUp] = React.useState<StepUpRequest | null>(null);
  const [done, setDone] = React.useState<string | null>(null);
  const tabRefs = React.useRef<Record<string, HTMLButtonElement | null>>({});

  if (!isPlatform) return <NotYet reason="Bank reconciliation is available to the platform finance team only." />;

  const changed = () => setReloadKey((n) => n + 1);
  const askStepUp = (r: StepUpRequest) => {
    setDone(null);
    setStepUp(r);
  };

  function onKey(e: React.KeyboardEvent) {
    const i = TABS.findIndex((t) => t.id === tab);
    let next = -1;
    if (e.key === "ArrowRight") next = (i + 1) % TABS.length;
    else if (e.key === "ArrowLeft") next = (i - 1 + TABS.length) % TABS.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = TABS.length - 1;
    if (next < 0) return;
    e.preventDefault();
    setTab(TABS[next].id);
    tabRefs.current[TABS[next].id]?.focus();
  }

  return (
    <div className="mx-auto w-full max-w-[1200px] space-y-4 p-4 sm:p-6">
      <header>
        <h1 className="text-[18px] font-semibold text-ink">Bank reconciliation</h1>
        <p className="text-[13px] text-ink-2">Match bank-statement receipts to approved, ledger-posted funding. Every match and resolution needs a second person; nothing here changes a balance.</p>
      </header>

      {/* The border lives outside the scrolling tab strip: an underline pulled over it (-mb-px)
          inside an overflow-x container would make the strip scroll vertically. */}
      <div className="border-b border-line">
      <div role="tablist" aria-label="Reconciliation" className="relative flex gap-1 overflow-x-auto overflow-y-hidden" onKeyDown={onKey}>
        {TABS.map((t) => (
          <button
            key={t.id}
            ref={(el) => { tabRefs.current[t.id] = el; }}
            type="button"
            role="tab"
            id={`recon-tab-${t.id}`}
            aria-selected={tab === t.id}
            // Only the selected tab's panel is rendered, so only it is referenced.
            aria-controls={tab === t.id ? `recon-panel-${t.id}` : undefined}
            tabIndex={tab === t.id ? 0 : -1}
            onClick={() => setTab(t.id)}
            className={`whitespace-nowrap border-b-2 px-3 py-1.5 text-[13px] font-medium ${tab === t.id ? "border-accent text-ink" : "border-transparent text-muted hover:text-ink-2"}`}
          >
            {t.label}
          </button>
        ))}
      </div>
      </div>

      <Notice message={done} />

      <div role="tabpanel" id={`recon-panel-${tab}`} aria-labelledby={`recon-tab-${tab}`} tabIndex={0} className="outline-none">
        {tab === "overview" && <OverviewPanel reloadKey={reloadKey} askStepUp={askStepUp} />}
        {tab === "import" && <ImportPanel reloadKey={reloadKey} onChanged={changed} />}
        {tab === "matching" && <MatchingPanel reloadKey={reloadKey} askStepUp={askStepUp} onChanged={changed} />}
        {tab === "exceptions" && <ExceptionsPanel reloadKey={reloadKey} askStepUp={askStepUp} onChanged={changed} />}
        {tab === "history" && <HistoryPanel />}
      </div>

      <StepUpDialog
        request={stepUp}
        onClose={() => setStepUp(null)}
        onDone={() => {
          setDone(`${stepUp?.title ?? "Request"} — recorded.`);
          setStepUp(null);
          changed();
        }}
      />
    </div>
  );
}
