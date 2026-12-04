import { describe, expect, it } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import type { MeContext } from "@/lib/contracts";
import { SessionProvider, type SessionLoader } from "@/lib/session/session-context";
import { TenantSelector, activeTenantLabel } from "./tenant-selector";

const ctx = (tenantType: MeContext["tenantType"], tenantId: string): MeContext => ({
  userId: "01960000-0000-7000-8000-0000000000a1",
  tenantId,
  tenantType,
  roles: [],
  permissions: [],
});
const CUSTOMER_T = "01960000-0000-7000-8000-00000000c001";
const PLATFORM_T = "01960000-0000-7000-8000-00000000p001";

function renderWith(loader: SessionLoader) {
  return render(
    <SessionProvider loader={loader}>
      <TenantSelector />
    </SessionProvider>,
  );
}

describe("TenantSelector (SHELL-TENANT-001)", () => {
  it("labels from the server-derived session tenant, never a static platform name", async () => {
    renderWith(async () => ctx("CUSTOMER", CUSTOMER_T));
    expect(await screen.findByRole("button", { name: "Tenant: Customer workspace" })).toBeInTheDocument();
    expect(screen.queryByText(/Telvyn Platform/)).toBeNull();
  });

  it("shows the platform workspace for a platform session", async () => {
    renderWith(async () => ctx("PLATFORM", PLATFORM_T));
    expect(await screen.findByRole("button", { name: "Tenant: Platform workspace" })).toBeInTheDocument();
  });

  it("follows a re-bootstrapped session (e.g. sign-in as a member of another tenant)", async () => {
    const view = renderWith(async () => ctx("PLATFORM", PLATFORM_T));
    await screen.findByRole("button", { name: "Tenant: Platform workspace" });
    view.rerender(
      <SessionProvider loader={async () => ctx("CUSTOMER", CUSTOMER_T)}>
        <TenantSelector />
      </SessionProvider>,
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "Tenant: Customer workspace" })).toBeInTheDocument());
  });

  it("renders nothing without a session context", () => {
    renderWith(() => new Promise<MeContext>(() => undefined));
    expect(screen.queryByRole("button")).toBeNull();
    expect(activeTenantLabel(null)).toBeNull();
  });
});
