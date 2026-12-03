import type { Metadata } from "next";
import { ReconciliationView } from "@/components/reconciliation/reconciliation-view";

export const metadata: Metadata = { title: "Reconciliation" };

/**
 * Bank reconciliation (Phase 13-3E; ADR-0028): statement import, matching, exceptions
 * and history. PLATFORM only and gated to `billing.recon.read` by the shell RouteGuard
 * (ADR-0017/0018); the API and the database re-check every call.
 */
export default function ReconciliationPage() {
  return <ReconciliationView />;
}
