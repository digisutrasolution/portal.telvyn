"use client";

import { Building2, ChevronsUpDown } from "lucide-react";
import { useSession } from "@/lib/session/session-context";
import type { MeContext } from "@/lib/contracts";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuItem,
} from "@/components/ui/dropdown-menu";

const TYPE_LABEL: Record<MeContext["tenantType"], string> = {
  PLATFORM: "Platform workspace",
  RESELLER: "Reseller workspace",
  CUSTOMER: "Customer workspace",
};

/** The active tenant as the shell names it — always the server-derived session context. */
export function activeTenantLabel(context: MeContext | null): string | null {
  if (!context) return null;
  return context.tenantName.trim() || TYPE_LABEL[context.tenantType];
}

/**
 * Active tenant indicator (SHELL-TENANT-001).
 *
 * Shows the name of the CURRENT session's tenant as derived by the server
 * (GET /v1/me/context `tenantName`, ADR-0004) — never a static label — so a customer member
 * never sees the platform's name and the label follows a re-bootstrap (sign-out,
 * sign-in as someone else). A session is bound to one tenant; switching tenants is
 * not offered because the API has no switch operation (the menu says so).
 */
export function TenantSelector() {
  const { context } = useSession();
  const label = activeTenantLabel(context);
  if (!context || !label) return null;
  const shortId = context.tenantId.slice(0, 8);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" className="max-w-48 gap-2 px-2.5" aria-label={`Tenant: ${label}`}>
          <Building2 aria-hidden strokeWidth={1.5} />
          <span className="hidden truncate sm:inline">{label}</span>
          <ChevronsUpDown aria-hidden className="size-3.5 text-muted" strokeWidth={1.5} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-64">
        <DropdownMenuLabel>Active tenant</DropdownMenuLabel>
        <div className="px-2.5 pb-1.5 text-[12px]">
          <span className="block text-ink [overflow-wrap:anywhere]">{label}</span>
          <span className="block text-muted">{TYPE_LABEL[context.tenantType]}</span>
          <span className="font-data block text-muted" title={context.tenantId}>
            Tenant id {shortId}…
          </span>
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled>A session is bound to one tenant; sign in again to use another.</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
