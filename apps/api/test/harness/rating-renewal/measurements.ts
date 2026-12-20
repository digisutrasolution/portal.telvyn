/**
 * Measurement record types (RESERVATION-RENEWAL-DESIGN.md §8.4, plus M10 from
 * §13). Records carry an evidence label; a record is never "accepted" — it is
 * synthetic evidence for a later owner decision.
 */
import type { ScenarioId } from "./scenario-matrix";
import type { Synthetic, SyntheticLabel } from "./synthetic";

export type MetricId = "M1" | "M2" | "M3" | "M4" | "M5" | "M6" | "M7" | "M8" | "M9" | "M10";

export const METRICS: Readonly<Record<MetricId, string>> = Object.freeze({
  M1: "Renewal round-trip latency p50 / p95 / p99 / p99.9 / max",
  M2: "BillingAccount lock wait and transaction time; 40001 / 40P01 retry counts",
  M3: "Renewal throughput at which M1 p99.9 stays within the budget",
  M4: "False-teardown rate",
  M5: "Overshoot: talk time beyond the funded cap; billed amount beyond the cumulative hold",
  M6: "Edge cap-to-BYE teardown latency distribution",
  M7: "Kill-switch propagation: activation → last renewal granted / last call ended",
  M8: "Drain duration (§5A D2 → D3) under load",
  M9: "Recovery: restoration → gauges match holds",
  M10: "Per-instance resources (CPU, memory, event-loop delay, pools, Redis ops, PG connections, WAL, locks)",
});

export type InvariantId = "I1" | "I2" | "I3" | "I4" | "I5" | "I6" | "I7" | "I8";
export const INVARIANTS: readonly InvariantId[] = ["I1", "I2", "I3", "I4", "I5", "I6", "I7", "I8"];

/** Global evidence labels (CLAUDE.md §8). */
export type EvidenceLabel = "EXECUTED" | "OBSERVED" | "SOURCE-INSPECTED" | "INFERRED" | "NOT RUN" | "DEFERRED";

export interface LatencySummary {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  p999: number;
  max: number;
}

export interface MetricRecord {
  metric: MetricId;
  /** Latency distributions (ms) for M1 / M6; a scalar for rates, durations and counts. */
  value: LatencySummary | number | null;
  evidence: EvidenceLabel;
}

export interface InvariantCheck {
  invariant: InvariantId;
  phase: "continuous" | "quiescence";
  violations: number;
  evidence: EvidenceLabel;
}

/** One lifecycle operation observed against the existing fraud hold (scenario S0). */
export interface HoldLifecycleSample {
  callKey: string;
  op: "ADMIT" | "SETTLE" | "RELEASE" | "EXPIRE";
  /** Deterministic outcome (decision / FinalizeOutcome-derived status). */
  outcome: string;
  latencyMs: number;
}

/** One scenario repetition. `classification` is fixed: results are synthetic evidence, never accepted values. */
export interface RunRecord {
  classification: SyntheticLabel;
  mode: "synthetic";
  commitSha: string;
  environment: string;
  scenario: ScenarioId;
  windowSeconds: Synthetic<number>;
  repetition: number;
  /** Renewal count (§8.5 criterion 7 statistical floor). */
  renewals: number;
  metrics: readonly MetricRecord[];
  invariants: readonly InvariantCheck[];
  rawResultFiles: readonly string[];
  evidence: EvidenceLabel;
}

/** Nearest-rank percentile summary. Empty input → null (nothing measured). */
export function summarizeLatencies(samplesMs: readonly number[]): LatencySummary | null {
  if (samplesMs.length === 0) return null;
  const s = [...samplesMs].sort((a, b) => a - b);
  const at = (q: number): number => s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))];
  return { count: s.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), p999: at(0.999), max: s[s.length - 1] };
}
