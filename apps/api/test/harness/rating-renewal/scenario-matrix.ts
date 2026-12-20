/**
 * Scenario matrix (RESERVATION-RENEWAL-DESIGN.md §8.3). Every window, lead,
 * margin, concurrency level and limit is a required SYNTHETIC input — there are
 * no defaults. Scenarios that need renewal / UsageReservation (slices 5 / 6) or
 * other unbuilt slices are defined but not executable; only S0 (the existing
 * fraud SpendReservation lifecycle with its fixed TTL) runs today.
 */
import { HarnessRefusal, assertSynthetic, type Synthetic } from "./synthetic";

export type ScenarioId =
  | "S0_FRAUD_HOLD_BASELINE"
  | "S1_STEADY_STATE"
  | "S2_HOT_ACCOUNT"
  | "S3_EXHAUSTION"
  | "S4_FAULTS"
  | "S5_CONTROL_PLANE_OUTAGE"
  | "S6_KILL_SWITCH"
  | "S7_DRAIN_ROLLBACK"
  | "S8_WINDOW_BOUNDARY"
  | "S9_SWEEPER_RACE";

/** Design slices (§12) a scenario depends on before it can execute. */
export type SliceRef = "slice 1" | "slice 2" | "slice 4" | "slice 5" | "slice 6" | "slice 7" | "slice 9";

export interface ScenarioDefinition {
  id: ScenarioId;
  source: string;
  title: string;
  requires: readonly SliceRef[];
  executableToday: boolean;
}

export const SCENARIOS: readonly ScenarioDefinition[] = Object.freeze([
  { id: "S0_FRAUD_HOLD_BASELINE", source: "harness baseline (not in §8.3)", title: "Existing fraud SpendReservation admit / settle / release / expire, fixed TTL", requires: [], executableToday: true },
  { id: "S1_STEADY_STATE", source: "§8.3 item 1", title: "Steady state at several concurrency levels across many accounts", requires: ["slice 5", "slice 6"], executableToday: false },
  { id: "S2_HOT_ACCOUNT", source: "§8.3 item 2", title: "Hot account: all calls on one billing account", requires: ["slice 5", "slice 6"], executableToday: false },
  { id: "S3_EXHAUSTION", source: "§8.3 item 3", title: "Balance exhaustion (prepaid) and headroom exhaustion (postpaid) mid-call", requires: ["slice 4", "slice 5", "slice 6"], executableToday: false },
  { id: "S4_FAULTS", source: "§8.3 item 4", title: "Each §8.2 fault alone, then combined", requires: ["slice 5", "slice 6"], executableToday: false },
  { id: "S5_CONTROL_PLANE_OUTAGE", source: "§8.3 item 5", title: "Control-plane outage < W − L, ≈ W, > W", requires: ["slice 5", "slice 6"], executableToday: false },
  { id: "S6_KILL_SWITCH", source: "§8.3 item 6", title: "Kill switch GLOBAL and TENANT under load", requires: ["slice 6", "slice 7"], executableToday: false },
  { id: "S7_DRAIN_ROLLBACK", source: "§8.3 item 7", title: "§5A drain and §7A rollback rehearsal under load", requires: ["slice 6", "slice 9"], executableToday: false },
  { id: "S8_WINDOW_BOUNDARY", source: "§8.3 item 8", title: "Midnight-UTC and month-boundary crossing with renewals", requires: ["slice 5", "slice 6"], executableToday: false },
  { id: "S9_SWEEPER_RACE", source: "§8.3 item 9", title: "Sweeper racing renewals at expiry boundaries", requires: ["slice 1", "slice 2", "slice 6"], executableToday: false },
] satisfies ScenarioDefinition[]);

/** Lead time is either a synthetic input or derived per run from measured M1 / M6 (§8.5 criterion 2, §13). */
export type LeadTime = Synthetic<number> | "DERIVE_FROM_M1_M6";

/** Parameters shared by every cell; all synthetic, all required. */
export interface MatrixBaseParameters {
  leadSeconds: LeadTime;
  safetyMarginSeconds: Synthetic<number>;
  /** Low / expected peak / 2× peak etc. — synthetic concurrency levels. */
  concurrencyLevels: readonly Synthetic<number>[];
  /** Q11: synthetic maximum call duration (isolated tests only). */
  maxCallDurationSeconds: Synthetic<number>;
  /** Q11: synthetic exposure limit in abstract units — no currency, no money. */
  exposureLimitUnits: Synthetic<number>;
  repetitions: number;
}

export interface MatrixCell extends MatrixBaseParameters {
  scenario: ScenarioDefinition;
  windowSeconds: Synthetic<number>;
}

function validateBase(p: MatrixBaseParameters): void {
  if (p.leadSeconds !== "DERIVE_FROM_M1_M6") assertSynthetic("leadSeconds", p.leadSeconds);
  assertSynthetic("safetyMarginSeconds", p.safetyMarginSeconds);
  assertSynthetic("maxCallDurationSeconds", p.maxCallDurationSeconds);
  assertSynthetic("exposureLimitUnits", p.exposureLimitUnits);
  if (!Array.isArray(p.concurrencyLevels) || p.concurrencyLevels.length === 0) throw new HarnessRefusal("concurrencyLevels must be a non-empty list");
  p.concurrencyLevels.forEach((c, i) => assertSynthetic(`concurrencyLevels[${i}]`, c));
  if (!Number.isInteger(p.repetitions) || p.repetitions < 1) throw new HarnessRefusal("repetitions must be a positive integer");
}

/** One cell per (candidate window × scenario). Candidates must each be labelled synthetic. */
export function buildMatrix(candidateWindows: readonly Synthetic<number>[], base: MatrixBaseParameters, scenarios: readonly ScenarioDefinition[] = SCENARIOS): MatrixCell[] {
  if (!Array.isArray(candidateWindows) || candidateWindows.length === 0) throw new HarnessRefusal("at least one synthetic candidate window is required");
  candidateWindows.forEach((w, i) => assertSynthetic(`candidateWindows[${i}]`, w));
  validateBase(base);
  const cells: MatrixCell[] = [];
  for (const windowSeconds of candidateWindows) for (const scenario of scenarios) cells.push({ ...base, scenario, windowSeconds });
  return cells;
}

/** Refuses to execute a cell whose scenario depends on unbuilt slices. */
export function assertExecutable(cell: Pick<MatrixCell, "scenario">): void {
  if (!cell.scenario.executableToday) {
    throw new HarnessRefusal(`${cell.scenario.id} is not executable yet: requires ${cell.scenario.requires.join(", ")}`);
  }
}
