import type { Metadata } from "next";
import { BillingView } from "@/components/billing/billing-view";

export const metadata: Metadata = { title: "Billing" };

/**
 * Billing (Phase 13-3D; ADR-0027): ledger-derived balances, transaction history and
 * on-demand statements. Gated to `billing.balance.read` by the shell RouteGuard
 * (ADR-0017); the API and the database re-check every read.
 */
export default function BillingPage() {
  return <BillingView />;
}
