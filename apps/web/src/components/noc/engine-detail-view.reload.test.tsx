import { describe, expect, it, vi } from "vitest";
import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Engine } from "@/lib/contracts";

vi.mock("@/lib/telecom/telecom-actions", () => ({
  getEngine: vi.fn(),
  getEngineStatus: vi.fn(),
  listEngineHealthEvents: vi.fn(),
  listEngineConfigVersions: vi.fn(),
}));
vi.mock("next/link", () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }));
// Stand-in for EngineActions that keeps its own result message in local state, like
// the real component, so the test can tell whether it was unmounted by the reload.
vi.mock("./engine-actions", () => ({
  EngineActions: ({ onChanged }: { onChanged: () => void }) => {
    const [result, setResult] = React.useState<string | null>(null);
    return (
      <div>
        <button
          type="button"
          onClick={() => {
            setResult("Health probe: OK");
            onChanged();
          }}
        >
          Run action
        </button>
        {result && <p role="status">{result}</p>}
      </div>
    );
  },
}));

import { getEngine } from "@/lib/telecom/telecom-actions";
import { SessionProvider, type SessionLoader } from "@/lib/session/session-context";
import { EngineDetailView } from "./engine-detail-view";

const readOnlyLoader: SessionLoader = async () => ({
  userId: "u",
  tenantId: "t",
  tenantName: "Test tenant",
  tenantType: "PLATFORM",
  roles: [],
  permissions: ["telecom.read"],
});

function engine(name: string): Engine {
  return {
    id: "eng-1",
    name,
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

describe("EngineDetailView reload after an engine action", () => {
  it("keeps the page and the action result mounted while the engine reloads", async () => {
    let resolveReload: (e: Engine) => void = () => undefined;
    vi.mocked(getEngine)
      .mockResolvedValueOnce(engine("kamailio-vps"))
      .mockImplementationOnce(() => new Promise<Engine>((r) => { resolveReload = r; }));

    render(
      <SessionProvider loader={readOnlyLoader}>
        <EngineDetailView engineId="eng-1" />
      </SessionProvider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Run action" }));

    // Reload in flight: no full-page loading state, result message still shown.
    await waitFor(() => expect(getEngine).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("Loading engine…")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Health probe: OK");
    expect(screen.getByRole("heading", { name: "kamailio-vps" })).toBeInTheDocument();

    resolveReload(engine("kamailio-vps-renamed"));
    expect(await screen.findByRole("heading", { name: "kamailio-vps-renamed" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Health probe: OK");
  });
});
