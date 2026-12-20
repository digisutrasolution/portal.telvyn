/**
 * Step 14 slice 8 — synthetic rating / renewal harness skeleton: unit smoke
 * tests (no database, no Redis; the unit lane pins unresolvable sentinels).
 */
import { describe, expect, it } from "vitest";
import { endOrder, generateCalls, seededRandom, type GeneratorInput } from "./call-generator";
import { DESIGN_FLOOR_MIN_RENEWALS_PER_SCENARIO, REQUIRED_SCENARIOS, evaluate, type PassThresholds } from "./evaluator";
import { INVARIANTS, summarizeLatencies, type InvariantCheck, type LatencySummary, type MetricRecord, type RunRecord } from "./measurements";
import { runFraudHoldBaseline, type FraudHoldDriver } from "./runner";
import { SCENARIOS, assertExecutable, buildMatrix, type MatrixBaseParameters } from "./scenario-matrix";
import { NotImplementedInSkeleton, renewalDriverStub, usageReservationDriverStub } from "./stubs";
import { HarnessRefusal, Q10_SYNTHETIC_CANDIDATE_WINDOWS_SECONDS, SYNTHETIC_TEST_VALUES_ONLY, synthetic } from "./synthetic";

const GEN: GeneratorInput = {
  seed: 1405,
  count: 8,
  accounts: 1,
  duration: { kind: "heavyTail", minSeconds: synthetic(10), alpha: synthetic(1.2) },
  meanInterArrivalSeconds: synthetic(2),
  endActionWeights: { SETTLE: 2, RELEASE: 1, EXPIRE: 1 },
};

const BASE: MatrixBaseParameters = {
  leadSeconds: "DERIVE_FROM_M1_M6",
  safetyMarginSeconds: synthetic(1),
  concurrencyLevels: [synthetic(2), synthetic(4)],
  maxCallDurationSeconds: synthetic(1000),
  exposureLimitUnits: synthetic(10),
  repetitions: 1,
};

/** Synthetic thresholds for exercising the evaluator — test inputs only. */
const THRESHOLDS: PassThresholds = {
  safetyMarginSeconds: synthetic(1),
  allowedRetries: 1,
  maxFalseTeardownRate: 0.5,
  maxKillSwitchPropagationMs: 1000,
  maxDrainMs: 1000,
  maxRecoveryMs: 1000,
  minRenewalsPerScenario: 100_000,
  minRepetitions: 3,
};

function run(over: Partial<RunRecord> = {}): RunRecord {
  return {
    classification: SYNTHETIC_TEST_VALUES_ONLY,
    mode: "synthetic",
    commitSha: "ed204c7",
    environment: "unit-synthetic",
    scenario: "S0_FRAUD_HOLD_BASELINE",
    windowSeconds: Q10_SYNTHETIC_CANDIDATE_WINDOWS_SECONDS[0],
    repetition: 1,
    renewals: 100_000,
    metrics: [],
    invariants: [{ invariant: "I3", phase: "quiescence", violations: 0, evidence: "EXECUTED" }],
    rawResultFiles: ["synthetic.json"],
    evidence: "EXECUTED",
    ...over,
  };
}

describe("synthetic labelling", () => {
  it("the Q10 candidates are exactly 15/30/60/120/300 s, each labelled SYNTHETIC_TEST_VALUES_ONLY", () => {
    expect(Q10_SYNTHETIC_CANDIDATE_WINDOWS_SECONDS.map((w) => w.value)).toEqual([15, 30, 60, 120, 300]);
    for (const w of Q10_SYNTHETIC_CANDIDATE_WINDOWS_SECONDS) expect(w.label).toBe(SYNTHETIC_TEST_VALUES_ONLY);
    expect(Object.isFrozen(Q10_SYNTHETIC_CANDIDATE_WINDOWS_SECONDS)).toBe(true);
  });
});

describe("call generator", () => {
  it("is deterministic for a seed and differs across seeds", () => {
    expect(generateCalls(GEN)).toEqual(generateCalls(GEN));
    expect(generateCalls({ ...GEN, seed: 1406 })).not.toEqual(generateCalls(GEN));
    expect(seededRandom(7)()).toBe(seededRandom(7)());
  });
  it("refuses unlabelled parameters", () => {
    expect(() => generateCalls({ ...GEN, meanInterArrivalSeconds: 2 as never })).toThrow(HarnessRefusal);
    expect(() => generateCalls({ ...GEN, duration: { kind: "fixed", seconds: 60 as never } })).toThrow(HarnessRefusal);
  });
  it("orders call ends deterministically", () => {
    const calls = generateCalls(GEN);
    expect(endOrder(calls).map((c) => c.index)).toEqual(endOrder([...calls].reverse()).map((c) => c.index));
  });
});

describe("scenario matrix", () => {
  it("mirrors §8.3 (items 1–9) plus the S0 baseline; only S0 is executable today", () => {
    expect(SCENARIOS.map((s) => s.source).filter((s) => s.startsWith("§8.3"))).toHaveLength(9);
    expect(SCENARIOS.filter((s) => s.executableToday).map((s) => s.id)).toEqual(["S0_FRAUD_HOLD_BASELINE"]);
  });
  it("builds one cell per synthetic candidate × scenario, and refuses unlabelled windows or parameters", () => {
    expect(buildMatrix(Q10_SYNTHETIC_CANDIDATE_WINDOWS_SECONDS, BASE)).toHaveLength(5 * SCENARIOS.length);
    expect(() => buildMatrix([60 as never], BASE)).toThrow(HarnessRefusal);
    expect(() => buildMatrix([synthetic(60)], { ...BASE, safetyMarginSeconds: 1 as never })).toThrow(HarnessRefusal);
    expect(() => buildMatrix([], BASE)).toThrow(HarnessRefusal);
  });
  it("refuses to execute scenarios that need unbuilt slices", () => {
    expect(() => assertExecutable({ scenario: SCENARIOS.find((s) => s.id === "S1_STEADY_STATE")! })).toThrow(/slice 5, slice 6/);
  });
});

describe("stubs", () => {
  it("renewal and UsageReservation drivers throw 'not implemented (slice 5/6)'", async () => {
    await expect(renewalDriverStub.renew("k", 1)).rejects.toThrow(NotImplementedInSkeleton);
    await expect(usageReservationDriverStub.reserve("k")).rejects.toThrow("not implemented (slice 5/6)");
    await expect(usageReservationDriverStub.settle("k")).rejects.toThrow("not implemented (slice 5/6)");
  });
});

describe("baseline runner (in-memory driver)", () => {
  function fakeDriver(): FraudHoldDriver {
    let conc = 0;
    const live = new Set<string>();
    const end = async (k: string, out: string) => {
      if (live.delete(k)) conc--;
      return out;
    };
    return {
      admit: async (c) => {
        live.add(c.callKey);
        conc++;
        return "ALLOW";
      },
      settle: (c) => end(c.callKey, "HTTP_204"),
      release: (c) => end(c.callKey, "HTTP_204"),
      expire: (c) => end(c.callKey, "EXPIRED"),
      audit: async () => ({ concurrentGauge: conc, slotOwningActiveHolds: live.size }),
    };
  }
  it("runs a tiny synthetic scenario deterministically with I3 clean", async () => {
    const s0 = SCENARIOS[0];
    const a = await runFraudHoldBaseline(s0, generateCalls(GEN), fakeDriver());
    const b = await runFraudHoldBaseline(s0, generateCalls(GEN), fakeDriver());
    expect(a.outcomes).toEqual(b.outcomes);
    expect(a.outcomes.at(-1)).toBe("AUDIT_I3:quiescence:0/0");
    expect(a.invariants.every((c) => c.violations === 0)).toBe(true);
    await expect(runFraudHoldBaseline(SCENARIOS[1], [], fakeDriver())).rejects.toThrow(HarnessRefusal);
  });
});

/** Synthetic latency summary (ms) with a given p99.9 — test data only. */
const lat = (p999: number): LatencySummary => ({ count: 100_000, p50: p999 / 4, p95: p999 / 2, p99: p999 / 2, p999, max: p999 });
const clean = (): InvariantCheck[] => INVARIANTS.map((invariant): InvariantCheck => ({ invariant, phase: "quiescence", violations: 0, evidence: "EXECUTED" }));
const m = (metric: MetricRecord["metric"], value: MetricRecord["value"]): MetricRecord => ({ metric, value, evidence: "EXECUTED" });

/** A complete synthetic evidence set: every §8.3 scenario × 3 repetitions × 100,000 renewals, all metrics, all invariants clean. */
function completeRuns(): RunRecord[] {
  const out: RunRecord[] = [];
  for (const scenario of REQUIRED_SCENARIOS) {
    for (let repetition = 1; repetition <= 3; repetition++) {
      const metrics: MetricRecord[] = [m("M1", lat(200)), m("M6", lat(300))];
      if (scenario === "S1_STEADY_STATE" || scenario === "S2_HOT_ACCOUNT") metrics.push(m("M4", 0));
      if (scenario === "S2_HOT_ACCOUNT") metrics.push(m("M2", 5), m("M3", 1000));
      if (scenario === "S6_KILL_SWITCH") metrics.push(m("M7", 100));
      if (scenario === "S7_DRAIN_ROLLBACK") metrics.push(m("M8", 100));
      if (scenario === "S4_FAULTS" || scenario === "S5_CONTROL_PLANE_OUTAGE") metrics.push(m("M9", 100));
      out.push(run({ scenario, repetition, renewals: 100_000, metrics, invariants: clean() }));
    }
  }
  return out;
}

describe("pass-criteria evaluator", () => {
  it("rejects missing or partial thresholds", () => {
    expect(() => evaluate({ mode: "synthetic", runs: [run()], thresholds: undefined, leadSeconds: "DERIVE_FROM_M1_M6" })).toThrow(/thresholds are required/);
    const { maxDrainMs: _omit, ...partial } = THRESHOLDS;
    expect(() => evaluate({ mode: "synthetic", runs: [run()], thresholds: partial as PassThresholds, leadSeconds: "DERIVE_FROM_M1_M6" })).toThrow(/maxDrainMs/);
    expect(() => evaluate({ mode: "synthetic", runs: [run()], thresholds: { ...THRESHOLDS, safetyMarginSeconds: 1 as never }, leadSeconds: "DERIVE_FROM_M1_M6" })).toThrow(HarnessRefusal);
  });
  it("refuses production mode", () => {
    expect(() => evaluate({ mode: "production", runs: [run()], thresholds: THRESHOLDS, leadSeconds: "DERIVE_FROM_M1_M6" })).toThrow(/synthetic mode only/);
  });
  it("refuses any attempt to label results as accepted windows", () => {
    const labelled = { ...run(), acceptedWindow: synthetic(60) } as RunRecord;
    expect(() => evaluate({ mode: "synthetic", runs: [labelled], thresholds: THRESHOLDS, leadSeconds: "DERIVE_FROM_M1_M6" })).toThrow(/accepted/);
    expect(() => evaluate({ mode: "synthetic", runs: [run({ environment: "accepted window 60 s" })], thresholds: THRESHOLDS, leadSeconds: "DERIVE_FROM_M1_M6" })).toThrow(/accepted/);
    expect(() => evaluate({ mode: "synthetic", runs: [run({ classification: "ACCEPTED" as never })], thresholds: THRESHOLDS, leadSeconds: "DERIVE_FROM_M1_M6" })).toThrow(HarnessRefusal);
  });
  it("AGENT-12 L-3: refuses accepted / approved / final / production keys and words in thresholds and runs", () => {
    const ev = (runs: RunRecord[], thresholds: PassThresholds) => () => evaluate({ mode: "synthetic", runs, thresholds, leadSeconds: "DERIVE_FROM_M1_M6" });
    expect(ev([run()], { ...THRESHOLDS, approvedBy: "owner" } as PassThresholds)).toThrow(/approved/);
    expect(ev([run()], { ...THRESHOLDS, finalWindowSeconds: synthetic(60) } as PassThresholds)).toThrow(/final/i);
    expect(ev([run()], { ...THRESHOLDS, productionMargin: synthetic(1) } as PassThresholds)).toThrow(/production/i);
    expect(ev([{ ...run(), acceptedWindows: [synthetic(60)] } as RunRecord], THRESHOLDS)).toThrow(/accepted/i);
    expect(ev([run({ environment: "final window" })], THRESHOLDS)).toThrow(/final/);
    expect(ev([run({ environment: "approved candidate" })], THRESHOLDS)).toThrow(/approved/);
  });
  it("AGENT-12 M-1: refuses NaN, negative, fractional and infinite invariant / auditor counts", () => {
    const withCounts = (...violations: number[]) =>
      run({ invariants: violations.map((v, i): InvariantCheck => ({ invariant: i % 2 ? "I4" : "I3", phase: i % 2 ? "quiescence" : "continuous", violations: v, evidence: "EXECUTED" })) });
    for (const bad of [withCounts(Number.NaN), withCounts(-1), withCounts(1, -1), withCounts(Number.POSITIVE_INFINITY), withCounts(0.5)]) {
      expect(() => evaluate({ mode: "synthetic", runs: [bad], thresholds: THRESHOLDS, leadSeconds: "DERIVE_FROM_M1_M6" })).toThrow(/finite integer ≥ 0/);
    }
    expect(() => evaluate({ mode: "synthetic", runs: [run({ renewals: Number.NaN })], thresholds: THRESHOLDS, leadSeconds: "DERIVE_FROM_M1_M6" })).toThrow(HarnessRefusal);
  });
  it("AGENT-12 M-2: refuses thresholds below the §8.5 design floor (100,000 renewals × 3 repetitions)", () => {
    for (const t of [
      { ...THRESHOLDS, minRenewalsPerScenario: 0 },
      { ...THRESHOLDS, minRenewalsPerScenario: DESIGN_FLOOR_MIN_RENEWALS_PER_SCENARIO - 1 },
      { ...THRESHOLDS, minRepetitions: 0 },
      { ...THRESHOLDS, minRepetitions: 2 },
    ]) {
      expect(() => evaluate({ mode: "synthetic", runs: completeRuns(), thresholds: t, leadSeconds: synthetic(2) })).toThrow(/design floor/);
    }
  });
  it("AGENT-12 M-2: a missing §8.3 scenario is INCOMPLETE, never a pass, and never yields an accepted window", () => {
    expect(REQUIRED_SCENARIOS).toHaveLength(9);
    const runs = completeRuns().filter((r) => r.scenario !== "S9_SWEEPER_RACE");
    const e = evaluate({ mode: "synthetic", runs, thresholds: THRESHOLDS, leadSeconds: synthetic(2) });
    expect(e.verdict).toBe("INCOMPLETE");
    expect(e.criteria.find((c) => c.criterion === 7)).toMatchObject({ status: "NOT_EVALUATED", detail: expect.stringContaining("S9_SWEEPER_RACE") });
    expect(e.acceptedWindow).toBeNull();
    expect(e.classification).toBe(SYNTHETIC_TEST_VALUES_ONLY);
  });
  it("AGENT-12 L-4: a complete synthetic evidence set reaches SYNTHETIC_PASS (still no accepted window)", () => {
    const e = evaluate({ mode: "synthetic", runs: completeRuns(), thresholds: THRESHOLDS, leadSeconds: synthetic(2) });
    expect(e.criteria.map((c) => c.status)).toEqual(Array(8).fill("PASS"));
    expect(e.verdict).toBe("SYNTHETIC_PASS");
    expect(e.acceptedWindow).toBeNull();
    expect(e.classification).toBe(SYNTHETIC_TEST_VALUES_ONLY);
  });
  it("AGENT-12 L-4: pins criterion 2, L ≥ p99.9(M1) × (1 + retries) + p99.9(M6) + margin", () => {
    // (200 ms × 2 + 300 ms) / 1000 + 1 s = 1.7 s
    const at = (lead: number, allowedRetries = 1) =>
      evaluate({ mode: "synthetic", runs: completeRuns(), thresholds: { ...THRESHOLDS, allowedRetries }, leadSeconds: synthetic(lead) });
    expect(at(2).derivedMinimumLeadSeconds).toBeCloseTo(1.7, 9);
    expect(at(1.6).criteria[1].status).toBe("FAIL");
    expect(at(1.6).verdict).toBe("SYNTHETIC_FAIL");
    expect(at(1.75).criteria[1].status).toBe("PASS");
    // (200 × 3 + 300) / 1000 + 1 = 1.9 s
    expect(at(2, 2).derivedMinimumLeadSeconds).toBeCloseTo(1.9, 9);
    expect(at(1.8, 2).criteria[1].status).toBe("FAIL");
    // Derive mode reports the minimum without gating.
    const d = evaluate({ mode: "synthetic", runs: completeRuns(), thresholds: THRESHOLDS, leadSeconds: "DERIVE_FROM_M1_M6" });
    expect(d.criteria[1].status).toBe("NOT_EVALUATED");
    expect(d.verdict).toBe("INCOMPLETE");
  });
  it("fails a run with an invariant violation", () => {
    const bad = run({ invariants: [{ invariant: "I3", phase: "quiescence", violations: 1, evidence: "EXECUTED" }] });
    expect(evaluate({ mode: "synthetic", runs: [bad], thresholds: THRESHOLDS, leadSeconds: "DERIVE_FROM_M1_M6" }).verdict).toBe("SYNTHETIC_FAIL");
  });
  it("summarizes latencies by nearest rank", () => {
    expect(summarizeLatencies([])).toBeNull();
    expect(summarizeLatencies([3, 1, 2, 4])).toEqual({ count: 4, p50: 2, p95: 4, p99: 4, p999: 4, max: 4 });
  });
});
