/**
 * Pass-criteria evaluator (RESERVATION-RENEWAL-DESIGN.md §8.5). The FORM is
 * fixed by the design; every THRESHOLD is an input with no default. The
 * evaluator:
 *  - refuses any mode other than "synthetic" (there is no production mode);
 *  - refuses missing / non-finite thresholds;
 *  - refuses any attempt to label a run, a window or a result as accepted;
 *  - never outputs an accepted window (`acceptedWindow` is always null).
 */
import { INVARIANTS, type LatencySummary, type MetricId, type MetricRecord, type RunRecord } from "./measurements";
import { SCENARIOS, type LeadTime, type ScenarioId } from "./scenario-matrix";
import { HarnessRefusal, SYNTHETIC_TEST_VALUES_ONLY, assertSynthetic, type Synthetic, type SyntheticLabel } from "./synthetic";

export interface PassThresholds {
  /** §8.5 criterion 2 safety margin (synthetic seconds). */
  safetyMarginSeconds: Synthetic<number>;
  /** §8.5 criterion 2 allowed retries of one renewal. */
  allowedRetries: number;
  /** §8.5 criterion 3 maximum steady-state false-teardown rate (0..1). */
  maxFalseTeardownRate: number;
  /** §8.5 criterion 5 bounds (ms). */
  maxKillSwitchPropagationMs: number;
  maxDrainMs: number;
  /** §8.5 criterion 6 bound (ms). */
  maxRecoveryMs: number;
  /** §8.5 criterion 7 statistical floor. */
  minRenewalsPerScenario: number;
  minRepetitions: number;
}

/**
 * §8.5 criterion 7 statistical floor as FIXED BY THE DESIGN (form, not an owner
 * value): ≥ 100,000 renewals per scenario so p99.9 rests on ≥ 100 tail samples,
 * repeated ≥ 3 times. Owner thresholds may raise it, never lower it.
 */
export const DESIGN_FLOOR_MIN_RENEWALS_PER_SCENARIO = 100_000;
export const DESIGN_FLOOR_MIN_REPETITIONS = 3;

/** The §8.3 scenarios (items 1–9) that must all be present before any SYNTHETIC_PASS. */
export const REQUIRED_SCENARIOS: readonly ScenarioId[] = SCENARIOS.filter((s) => s.source.startsWith("§8.3")).map((s) => s.id);

const THRESHOLD_KEYS = [
  "allowedRetries",
  "maxFalseTeardownRate",
  "maxKillSwitchPropagationMs",
  "maxDrainMs",
  "maxRecoveryMs",
  "minRenewalsPerScenario",
  "minRepetitions",
] as const satisfies readonly (keyof PassThresholds)[];

export type CriterionStatus = "PASS" | "FAIL" | "NOT_EVALUATED";
export interface CriterionResult {
  criterion: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
  status: CriterionStatus;
  detail: string;
}

export interface EvaluationInput {
  mode: string;
  runs: readonly RunRecord[];
  thresholds: PassThresholds | undefined;
  /** The candidate's lead time; "DERIVE_FROM_M1_M6" reports the derived minimum instead of gating. */
  leadSeconds: LeadTime;
}

export interface Evaluation {
  classification: SyntheticLabel;
  /** Always null: the harness never selects or accepts a window (ADR-0033 Q10). */
  acceptedWindow: null;
  verdict: "SYNTHETIC_PASS" | "SYNTHETIC_FAIL" | "INCOMPLETE";
  criteria: CriterionResult[];
  /** §8.5 criterion 2 right-hand side, seconds, when M1 and M6 were measured. */
  derivedMinimumLeadSeconds: number | null;
}

/** Keys (by prefix) and words that would present a synthetic result or threshold as an accepted / approved / final / production value. */
const ACCEPTED_KEY = /^(approved|accepted|production|final)/i;
const ACCEPTED_TEXT = /\b(approved|accepted|production|final)\b/i;

function refuseAcceptedLabels(v: unknown, path: string, seen: Set<unknown>): void {
  if (v === null || typeof v !== "object") {
    const word = typeof v === "string" ? ACCEPTED_TEXT.exec(v) : null;
    if (word) throw new HarnessRefusal(`${path} labels a synthetic value as "${word[1]}" (accepted / approved / final / production are refused)`);
    return;
  }
  if (seen.has(v)) return;
  seen.add(v);
  for (const [k, child] of Object.entries(v)) {
    if (ACCEPTED_KEY.test(k)) throw new HarnessRefusal(`${path}.${k}: synthetic inputs and results cannot be labelled as accepted / approved / final / production`);
    refuseAcceptedLabels(child, `${path}.${k}`, seen);
  }
}

function requireThresholds(t: PassThresholds | undefined): PassThresholds {
  if (t === undefined || t === null || typeof t !== "object") throw new HarnessRefusal("pass thresholds are required inputs (owner-set); none supplied");
  refuseAcceptedLabels(t, "thresholds", new Set());
  assertSynthetic("thresholds.safetyMarginSeconds", t.safetyMarginSeconds);
  for (const k of THRESHOLD_KEYS) {
    const v = t[k];
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new HarnessRefusal(`threshold ${k} is required and must be a finite, non-negative number`);
  }
  if (!Number.isInteger(t.allowedRetries)) throw new HarnessRefusal("threshold allowedRetries must be an integer");
  if (t.maxFalseTeardownRate > 1) throw new HarnessRefusal("threshold maxFalseTeardownRate must be a rate in 0..1");
  if (!Number.isInteger(t.minRenewalsPerScenario) || t.minRenewalsPerScenario < DESIGN_FLOOR_MIN_RENEWALS_PER_SCENARIO) {
    throw new HarnessRefusal(`threshold minRenewalsPerScenario must be an integer ≥ the §8.5 design floor ${DESIGN_FLOOR_MIN_RENEWALS_PER_SCENARIO}`);
  }
  if (!Number.isInteger(t.minRepetitions) || t.minRepetitions < DESIGN_FLOOR_MIN_REPETITIONS) {
    throw new HarnessRefusal(`threshold minRepetitions must be an integer ≥ the §8.5 design floor ${DESIGN_FLOOR_MIN_REPETITIONS}`);
  }
  return t;
}

/** A count that can be summed safely: a finite integer ≥ 0. NaN, negatives, fractions and Infinity are refused. */
function assertCount(name: string, v: unknown): void {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) throw new HarnessRefusal(`${name} must be a finite integer ≥ 0 (got ${String(v)})`);
}

function metric(run: RunRecord, id: MetricId): MetricRecord | undefined {
  return run.metrics.find((m) => m.metric === id);
}
function latency(run: RunRecord, id: MetricId): LatencySummary | null {
  const v = metric(run, id)?.value;
  return v !== null && typeof v === "object" ? v : null;
}
function scalar(run: RunRecord, id: MetricId): number | null {
  const v = metric(run, id)?.value;
  return typeof v === "number" ? v : null;
}
/** Worst (max) scalar across runs, or null if any run lacks it. */
function worst(runs: readonly RunRecord[], id: MetricId): number | null {
  const vs = runs.map((r) => scalar(r, id));
  return vs.length === 0 || vs.some((v) => v === null) ? null : Math.max(...(vs as number[]));
}

export function evaluate(input: EvaluationInput): Evaluation {
  if (input.mode !== "synthetic") throw new HarnessRefusal(`mode "${String(input.mode)}" is not permitted; the harness runs in synthetic mode only`);
  const t = requireThresholds(input.thresholds);
  // Typed explicitly: Array.isArray on a readonly array would widen the elements to any.
  const runs: readonly RunRecord[] = input.runs ?? [];
  if (runs.length === 0) throw new HarnessRefusal("at least one run record is required");
  refuseAcceptedLabels(runs, "runs", new Set());
  refuseAcceptedLabels(input.leadSeconds, "leadSeconds", new Set());
  for (const [i, r] of runs.entries()) {
    if (r.classification !== SYNTHETIC_TEST_VALUES_ONLY || r.mode !== "synthetic") throw new HarnessRefusal(`runs[${i}] is not classified ${SYNTHETIC_TEST_VALUES_ONLY}`);
    assertSynthetic(`runs[${i}].windowSeconds`, r.windowSeconds);
    assertCount(`runs[${i}].renewals`, r.renewals);
    assertCount(`runs[${i}].repetition`, r.repetition);
    // Every invariant / auditor count (continuous and quiescence) must be summable: a NaN would read as
    // a pass and a negative would cancel a real violation.
    r.invariants.forEach((c, j) => assertCount(`runs[${i}].invariants[${j}].violations (${c.invariant}, ${c.phase})`, c.violations));
  }
  if (input.leadSeconds !== "DERIVE_FROM_M1_M6") assertSynthetic("leadSeconds", input.leadSeconds);

  const criteria: CriterionResult[] = [];

  // 1. Zero invariant violations; every invariant checked in every run.
  const violations = runs.reduce((s, r) => s + r.invariants.reduce((a, c) => a + c.violations, 0), 0);
  const unchecked = INVARIANTS.filter((id) => runs.some((r) => !r.invariants.some((c) => c.invariant === id)));
  criteria.push(
    violations > 0
      ? { criterion: 1, status: "FAIL", detail: `${violations} invariant violation(s)` }
      : unchecked.length > 0
        ? { criterion: 1, status: "NOT_EVALUATED", detail: `not checked in every run: ${unchecked.join(", ")}` }
        : { criterion: 1, status: "PASS", detail: "zero violations of I1–I8" },
  );

  // 2. Lead-time sufficiency: L ≥ p99.9(M1) × (1 + retries) + p99.9(M6) + margin (worst run).
  let derived: number | null = null;
  const m1 = runs.map((r) => latency(r, "M1"));
  const m6 = runs.map((r) => latency(r, "M6"));
  if (m1.every((x) => x) && m6.every((x) => x)) {
    const p1 = Math.max(...m1.map((x) => x!.p999));
    const p6 = Math.max(...m6.map((x) => x!.p999));
    derived = (p1 * (1 + t.allowedRetries) + p6) / 1000 + t.safetyMarginSeconds.value;
    if (input.leadSeconds === "DERIVE_FROM_M1_M6") criteria.push({ criterion: 2, status: "NOT_EVALUATED", detail: `derived minimum L = ${derived} s (synthetic; reported, not gated)` });
    else criteria.push({ criterion: 2, status: input.leadSeconds.value >= derived ? "PASS" : "FAIL", detail: `L = ${input.leadSeconds.value} s vs required ${derived} s` });
  } else criteria.push({ criterion: 2, status: "NOT_EVALUATED", detail: "M1 and M6 not measured in every run" });

  // 3. False teardown (steady-state scenarios only).
  const steady = runs.filter((r) => r.scenario === "S1_STEADY_STATE" || r.scenario === "S2_HOT_ACCOUNT");
  const m4 = steady.length ? worst(steady, "M4") : null;
  criteria.push(m4 === null ? { criterion: 3, status: "NOT_EVALUATED", detail: "no steady-state M4" } : { criterion: 3, status: m4 <= t.maxFalseTeardownRate ? "PASS" : "FAIL", detail: `worst M4 ${m4}` });

  // 4. Hot account: M2 / M3 measured in the hot-account scenario (judged with criterion 2).
  const hot = runs.filter((r) => r.scenario === "S2_HOT_ACCOUNT");
  criteria.push(
    hot.length && hot.every((r) => metric(r, "M2") && metric(r, "M3"))
      ? { criterion: 4, status: criteria[1].status, detail: "hot-account M2/M3 present; judged with criterion 2" }
      : { criterion: 4, status: "NOT_EVALUATED", detail: "no hot-account M2/M3" },
  );

  // 5. Kill switch and drain.
  const m7 = worst(runs.filter((r) => r.scenario === "S6_KILL_SWITCH"), "M7");
  const m8 = worst(runs.filter((r) => r.scenario === "S7_DRAIN_ROLLBACK"), "M8");
  criteria.push(
    m7 === null || m8 === null
      ? { criterion: 5, status: "NOT_EVALUATED", detail: "M7 / M8 not measured" }
      : { criterion: 5, status: m7 <= t.maxKillSwitchPropagationMs && m8 <= t.maxDrainMs ? "PASS" : "FAIL", detail: `M7 ${m7} ms, M8 ${m8} ms` },
  );

  // 6. Recovery: M9 within bound and I3 / I4 clean at quiescence.
  const m9 = worst(runs.filter((r) => r.scenario === "S4_FAULTS" || r.scenario === "S5_CONTROL_PLANE_OUTAGE"), "M9");
  const auditorDirty = runs.some((r) => r.invariants.some((c) => (c.invariant === "I3" || c.invariant === "I4") && c.phase === "quiescence" && c.violations > 0));
  criteria.push(
    m9 === null
      ? { criterion: 6, status: auditorDirty ? "FAIL" : "NOT_EVALUATED", detail: "M9 not measured" }
      : { criterion: 6, status: m9 <= t.maxRecoveryMs && !auditorDirty ? "PASS" : "FAIL", detail: `M9 ${m9} ms; I3/I4 ${auditorDirty ? "dirty" : "clean"}` },
  );

  // 7. Statistical floor, and every §8.3 scenario present (a missing scenario can never pass).
  const byScenario = new Map<string, RunRecord[]>();
  for (const r of runs) byScenario.set(r.scenario, [...(byScenario.get(r.scenario) ?? []), r]);
  const short = [...byScenario.entries()].filter(([, rs]) => rs.length < t.minRepetitions || rs.some((r) => r.renewals < t.minRenewalsPerScenario));
  const missing = REQUIRED_SCENARIOS.filter((id) => !byScenario.has(id));
  criteria.push(
    short.length
      ? { criterion: 7, status: "FAIL", detail: `below floor: ${short.map(([s]) => s).join(", ")}` }
      : missing.length
        ? { criterion: 7, status: "NOT_EVALUATED", detail: `§8.3 scenarios not run: ${missing.join(", ")}` }
        : { criterion: 7, status: "PASS", detail: "every §8.3 scenario present; floor met" },
  );

  // 8. Evidence: every run EXECUTED with a commit SHA and raw result files.
  const weak = runs.filter((r) => r.evidence !== "EXECUTED" || !/^[0-9a-f]{7,40}$/.test(r.commitSha) || r.rawResultFiles.length === 0);
  criteria.push({ criterion: 8, status: weak.length ? "FAIL" : "PASS", detail: weak.length ? `${weak.length} run(s) lack EXECUTED evidence` : "evidence complete" });

  const verdict = criteria.some((c) => c.status === "FAIL") ? "SYNTHETIC_FAIL" : criteria.some((c) => c.status === "NOT_EVALUATED") ? "INCOMPLETE" : "SYNTHETIC_PASS";
  return { classification: SYNTHETIC_TEST_VALUES_ONLY, acceptedWindow: null, verdict, criteria, derivedMinimumLeadSeconds: derived };
}
