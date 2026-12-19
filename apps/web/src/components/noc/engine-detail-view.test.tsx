import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import type { Engine, EngineStatus } from "@/lib/contracts";
import { ApiError } from "@/lib/api/problem";

vi.mock("@/lib/telecom/telecom-actions", () => ({ getEngine: vi.fn(), getEngineStatus: vi.fn(), listEngineHealthEvents: vi.fn(), listEngineConfigVersions: vi.fn() }));
vi.mock("next/link", () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }));

import { getEngine, getEngineStatus, listEngineHealthEvents, listEngineConfigVersions } from "@/lib/telecom/telecom-actions";
import { SessionProvider, type SessionLoader } from "@/lib/session/session-context";
import { EngineDetailView } from "./engine-detail-view";

// telecom.read + telecom.health.read (no telecom.manage): the status cards and
// history sections load; EngineActions shows only "Check health", which is never
// clicked here. Action behavior lives in engine-actions.test.tsx.
function loaderWith(permissions: string[]): SessionLoader {
  return async () => ({
    userId: "u",
    tenantId: "t",
    tenantName: "Test tenant",
    tenantType: "PLATFORM",
    roles: [],
    permissions,
  });
}
const healthLoader = loaderWith(["telecom.read", "telecom.health.read"]);
const readOnlyLoader = loaderWith(["telecom.read"]);

function renderDetail(loader: SessionLoader = healthLoader) {
  return render(
    <SessionProvider loader={loader}>
      <EngineDetailView engineId="eng-1" />
    </SessionProvider>,
  );
}

function engine(): Engine {
  return {
    id: "eng-1",
    name: "kamailio-vps",
    type: "KAMAILIO",
    provider: null,
    version: "6.1.5",
    endpoint: null,
    credentialId: null,
    environment: "PRODUCTION",
    status: "ACTIVE",
    regionId: null,
    capabilities: [],
    softwareCapabilities: { health: true, routing: true, registration: false, activeCalls: false, originate: false, configuration: true },
    implemented: false,
    health: { status: "UNKNOWN" },
    createdAt: "2026-11-18T00:00:00.000Z",
    updatedAt: "2026-11-18T00:00:00.000Z",
  };
}

function status(): EngineStatus {
  return {
    engineId: "eng-1",
    provider: "KAMAILIO",
    implemented: false,
    capabilities: { health: true, routing: true, registration: false, activeCalls: false, originate: false, configuration: true },
    health: { status: "UNKNOWN", detail: "no live probe" },
    correlationId: "cid-1",
    checkedAt: "2026-11-18T00:00:00.000Z",
    connection: { state: "UNCONFIGURED", endpointConfigured: false },
    version: { desiredVersion: null, appliedVersion: null, syncState: null, versions: 0 },
    desired: { version: "abc1234", summary: { carriers: 0, trunks: 2, dids: 5, routes: 1 } },
  };
}

afterEach(() => vi.clearAllMocks());

// The embedded health-history + config-history sections load independently; default
// them to empty so these read-detail tests stay focused (their own behavior lives in
// their own test files).
beforeEach(() => {
  vi.mocked(listEngineHealthEvents).mockResolvedValue({ items: [], nextCursor: null });
  vi.mocked(listEngineConfigVersions).mockResolvedValue({ items: [], nextCursor: null });
});

describe("EngineDetailView", () => {
  it("renders identity, health, connection, version and desired summary", async () => {
    vi.mocked(getEngine).mockResolvedValue(engine());
    vi.mocked(getEngineStatus).mockResolvedValue(status());
    renderDetail();

    expect(await screen.findByRole("heading", { name: "kamailio-vps" })).toBeInTheDocument();
    // health + connection states render (the status section loads independently)
    expect(await screen.findByText("UNCONFIGURED")).toBeInTheDocument();
    expect(screen.getAllByText("UNKNOWN").length).toBeGreaterThan(0);
    // desired summary counts (trunks=2, dids=5)
    expect(screen.getByText("Trunks")).toBeInTheDocument();
    expect(screen.getByText("abc1234")).toBeInTheDocument();
  });

  it("surfaces an error from either request", async () => {
    vi.mocked(getEngine).mockResolvedValue(engine());
    vi.mocked(getEngineStatus).mockRejectedValue(new ApiError({ title: "Engine not found", status: 404 }));
    renderDetail();
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Engine not found"));
  });

  it("surfaces an engine read error with a retry", async () => {
    vi.mocked(getEngine).mockRejectedValue(new ApiError({ title: "Engine not found", status: 404 }));
    vi.mocked(getEngineStatus).mockResolvedValue(status());
    renderDetail();
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Engine not found"));
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  // STEP13-WEB-NAV-A11Y-AUDIT F-01: the route gate is telecom.read, but the API
  // requires telecom.health.read for status / health-events / config-versions.
  it("without telecom.health.read shows identity and an honest note, and never calls the health reads", async () => {
    vi.mocked(getEngine).mockResolvedValue(engine());
    vi.mocked(getEngineStatus).mockResolvedValue(status());
    renderDetail(readOnlyLoader);

    expect(await screen.findByRole("heading", { name: "kamailio-vps" })).toBeInTheDocument();
    expect(screen.getByText(/need the/)).toHaveTextContent("telecom.health.read");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText("UNCONFIGURED")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Check health" })).not.toBeInTheDocument();
    expect(getEngineStatus).not.toHaveBeenCalled();
    expect(listEngineHealthEvents).not.toHaveBeenCalled();
    expect(listEngineConfigVersions).not.toHaveBeenCalled();
  });
});
