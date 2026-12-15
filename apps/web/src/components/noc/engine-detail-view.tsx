"use client";

import * as React from "react";
import Link from "next/link";
import { ChevronLeft } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Status } from "@/components/ui/status";
import { Button } from "@/components/ui/button";
import type { Engine, EngineHealth, EngineStatus } from "@/lib/contracts";
import { getEngine, getEngineStatus } from "@/lib/telecom/telecom-actions";
import { useResource } from "@/lib/use-resource";
import { useSession } from "@/lib/session/session-context";
import { EngineActions } from "./engine-actions";
import { EngineHealthHistory } from "./engine-health-history";
import { EngineConfigHistory } from "./engine-config-history";

type Tone = "ok" | "info" | "warn" | "danger" | "frozen" | "neutral";

const HEALTH_TONE: Record<EngineHealth["status"], Tone> = {
  HEALTHY: "ok",
  DEGRADED: "warn",
  UNHEALTHY: "danger",
  UNKNOWN: "neutral",
  DISABLED: "neutral",
};
const STATUS_TONE: Record<Engine["status"], Tone> = { ACTIVE: "ok", SUSPENDED: "warn", DISABLED: "neutral" };
const CONN_TONE: Record<EngineStatus["connection"]["state"], Tone> = {
  REACHABLE: "ok",
  UNVERIFIED: "info",
  UNCONFIGURED: "neutral",
  DISABLED: "neutral",
  BLOCKED: "danger",
  UNREACHABLE: "danger",
};
const SYNC_TONE: Record<"NOOP" | "APPLIED" | "PENDING_RECONCILIATION" | "FAILED", Tone> = {
  NOOP: "neutral",
  APPLIED: "ok",
  PENDING_RECONCILIATION: "warn",
  FAILED: "danger",
};

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-line bg-surface p-4">
      <h2 className="mb-3 text-[11px] font-semibold uppercase tracking-wide text-muted">{title}</h2>
      <dl className="space-y-2 text-[13px]">{children}</dl>
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <dt className="text-muted">{label}</dt>
      <dd className="text-ink">{children}</dd>
    </div>
  );
}

/**
 * Read-only engine detail (ADR-0018): identity from GET /v1/telecom/engines/:id
 * (`telecom.read`, the route gate) plus — only when the session holds
 * `telecom.health.read`, the key the API requires for /:id/status,
 * /:id/health-events and /:id/config-versions — honest health, connection
 * reachability, config-version posture, desired-config summary and the two
 * history timelines. Without that key the page says so instead of firing reads
 * the API is certain to refuse (STEP13-WEB-NAV-A11Y-AUDIT F-01). UX gating only;
 * the API re-checks every request.
 */
export function EngineDetailView({ engineId }: { engineId: string }) {
  const { hasPermission } = useSession();
  const canReadHealth = hasPermission("telecom.health.read");
  const loadEngine = React.useCallback((s: AbortSignal) => getEngine(engineId, s), [engineId]);
  const engine = useResource<Engine>(loadEngine);
  // Re-keys the status section so it refetches after an engine action.
  const [statusKey, setStatusKey] = React.useState(0);

  return (
    <section aria-labelledby="engine-heading" className="mx-auto max-w-3xl">
      <Link
        href="/infrastructure"
        className="mb-3 inline-flex items-center gap-1 text-[12px] text-muted hover:text-ink"
      >
        <ChevronLeft aria-hidden className="size-4" strokeWidth={1.5} /> Engines
      </Link>

      {/* Only the first load replaces the page: a reload after an engine action keeps
          the page (and EngineActions' result message) mounted while fresh data loads. */}
      {engine.loading && !engine.data ? (
        <p className="text-[13px] text-muted">Loading engine…</p>
      ) : engine.error ? (
        <div className="rounded-lg border border-danger bg-danger-soft px-4 py-3 text-[13px] text-danger" role="alert">
          {engine.error}
          <Button variant="secondary" size="sm" className="ml-3" onClick={engine.reload}>
            Retry
          </Button>
        </div>
      ) : engine.data ? (
        <>
          <header className="mb-4 flex flex-wrap items-center gap-2">
            <h1 id="engine-heading" className="font-display text-[19px] font-semibold text-ink">
              {engine.data.name}
            </h1>
            <Badge tone="info">{engine.data.type}</Badge>
            <Badge tone="neutral">{engine.data.environment}</Badge>
            <Badge tone={STATUS_TONE[engine.data.status]}>{engine.data.status}</Badge>
          </header>

          {canReadHealth ? (
            <EngineStatusCards key={statusKey} engineId={engineId} />
          ) : (
            <p className="rounded-lg border border-line bg-surface px-4 py-3 text-[13px] text-ink-2">
              Health, connectivity and configuration status need the <span className="font-data">telecom.health.read</span> permission.
              Ask a workspace administrator if you need access.
            </p>
          )}

          <EngineActions
            engineId={engineId}
            engineName={engine.data.name}
            onChanged={() => {
              engine.reload();
              setStatusKey((k) => k + 1);
            }}
          />

          {canReadHealth && (
            <>
              <EngineHealthHistory engineId={engineId} />
              <EngineConfigHistory engineId={engineId} />
            </>
          )}
        </>
      ) : null}
    </section>
  );
}

/** Live status cards from GET /v1/telecom/engines/:id/status (`telecom.health.read`). */
function EngineStatusCards({ engineId }: { engineId: string }) {
  const loadStatus = React.useCallback((s: AbortSignal) => getEngineStatus(engineId, s), [engineId]);
  const status = useResource<EngineStatus>(loadStatus);

  if (status.loading) return <p className="text-[13px] text-muted">Loading engine status…</p>;
  if (status.error) {
    return (
      <div className="rounded-lg border border-danger bg-danger-soft px-4 py-3 text-[13px] text-danger" role="alert">
        {status.error}
        <Button variant="secondary" size="sm" className="ml-3" onClick={status.reload}>
          Retry
        </Button>
      </div>
    );
  }
  if (!status.data) return null;
  const data = status.data;

  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Card title="Health">
        <Row label="Status">
          <Status tone={HEALTH_TONE[data.health.status]} label={data.health.status} />
        </Row>
        {data.health.latencyMs !== undefined && (
          <Row label="Latency"><span className="font-num">{data.health.latencyMs} ms</span></Row>
        )}
        {data.health.detail && <Row label="Detail">{data.health.detail}</Row>}
        <Row label="Adapter">{data.implemented ? "Implemented" : "Stub (honest UNKNOWN)"}</Row>
      </Card>

      <Card title="Connectivity">
        <Row label="State">
          <Status tone={CONN_TONE[data.connection.state]} label={data.connection.state} />
        </Row>
        <Row label="Endpoint">{data.connection.endpointConfigured ? "Configured" : "Not configured"}</Row>
        {data.connection.detail && <Row label="Detail">{data.connection.detail}</Row>}
      </Card>

      <Card title="Configuration version">
        <Row label="Desired"><span className="font-num">{data.version.desiredVersion ?? "—"}</span></Row>
        <Row label="Applied"><span className="font-num">{data.version.appliedVersion ?? "—"}</span></Row>
        <Row label="Sync state">
          {data.version.syncState ? <Badge tone={SYNC_TONE[data.version.syncState]}>{data.version.syncState}</Badge> : "—"}
        </Row>
        <Row label="Snapshots"><span className="font-num">{data.version.versions}</span></Row>
      </Card>

      <Card title="Desired config">
        <Row label="Version"><span className="font-num">{data.desired.version}</span></Row>
        {Object.entries(data.desired.summary).map(([kind, count]) => (
          <Row key={kind} label={kind.charAt(0).toUpperCase() + kind.slice(1)}>
            <span className="font-num">{count}</span>
          </Row>
        ))}
      </Card>
    </div>
  );
}
