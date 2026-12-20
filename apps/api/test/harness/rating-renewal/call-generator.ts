/**
 * Deterministic synthetic call generator (RESERVATION-RENEWAL-DESIGN.md §8.2
 * "Call-length generator"). Same seed + same model → byte-identical plan.
 * Durations are synthetic test inputs, never accepted call durations.
 */
import { HarnessRefusal, assertSynthetic, type Synthetic } from "./synthetic";

/** mulberry32: small, fast, deterministic 32-bit PRNG. Returns floats in [0, 1). */
export function seededRandom(seed: number): () => number {
  if (!Number.isInteger(seed)) throw new HarnessRefusal("seed must be an integer");
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** §8.2 duration distributions: fixed, exponential, heavy tail (Pareto, may exceed the current 6 h fraud hold). */
export type DurationModel =
  | { kind: "fixed"; seconds: Synthetic<number> }
  | { kind: "exponential"; meanSeconds: Synthetic<number> }
  | { kind: "heavyTail"; minSeconds: Synthetic<number>; alpha: Synthetic<number> };

/** How a generated call ends in the baseline (existing fraud hold) scenario. */
export type EndAction = "SETTLE" | "RELEASE" | "EXPIRE";

export interface GeneratorInput {
  seed: number;
  count: number;
  /** Number of synthetic accounts the calls spread over (1 = hot account, §8.3 item 2). */
  accounts: number;
  duration: DurationModel;
  /** Mean synthetic inter-arrival gap. */
  meanInterArrivalSeconds: Synthetic<number>;
  /** Relative weights of each end action; all must be finite and ≥ 0, sum > 0. */
  endActionWeights: Readonly<Record<EndAction, number>>;
}

export interface SyntheticCall {
  index: number;
  /** Deterministic idempotency key (fraud `callKey`). */
  callKey: string;
  account: number;
  startOffsetSeconds: number;
  durationSeconds: number;
  endAction: EndAction;
}

const END_ACTIONS: readonly EndAction[] = ["SETTLE", "RELEASE", "EXPIRE"];
const round3 = (n: number): number => Math.round(n * 1000) / 1000;

function drawDuration(rand: () => number, m: DurationModel): number {
  switch (m.kind) {
    case "fixed":
      assertSynthetic("duration.seconds", m.seconds);
      return m.seconds.value;
    case "exponential":
      assertSynthetic("duration.meanSeconds", m.meanSeconds);
      return -Math.log(1 - rand()) * m.meanSeconds.value;
    case "heavyTail":
      assertSynthetic("duration.minSeconds", m.minSeconds);
      assertSynthetic("duration.alpha", m.alpha);
      if (m.alpha.value <= 0) throw new HarnessRefusal("duration.alpha must be > 0");
      return m.minSeconds.value / Math.pow(1 - rand(), 1 / m.alpha.value);
  }
}

export function generateCalls(input: GeneratorInput): SyntheticCall[] {
  if (!Number.isInteger(input.count) || input.count < 0) throw new HarnessRefusal("count must be a non-negative integer");
  if (!Number.isInteger(input.accounts) || input.accounts < 1) throw new HarnessRefusal("accounts must be a positive integer");
  assertSynthetic("meanInterArrivalSeconds", input.meanInterArrivalSeconds);
  const weights = END_ACTIONS.map((a) => input.endActionWeights[a]);
  if (weights.some((w) => !Number.isFinite(w) || w < 0)) throw new HarnessRefusal("endActionWeights must be finite and non-negative");
  const total = weights.reduce((s, w) => s + w, 0);
  if (total <= 0) throw new HarnessRefusal("endActionWeights must not all be zero");

  const rand = seededRandom(input.seed);
  const calls: SyntheticCall[] = [];
  let t = 0;
  for (let i = 0; i < input.count; i++) {
    t += -Math.log(1 - rand()) * input.meanInterArrivalSeconds.value;
    const durationSeconds = drawDuration(rand, input.duration);
    let pick = rand() * total;
    let endAction: EndAction = END_ACTIONS[END_ACTIONS.length - 1];
    for (let k = 0; k < END_ACTIONS.length; k++) {
      if (pick < weights[k]) {
        endAction = END_ACTIONS[k];
        break;
      }
      pick -= weights[k];
    }
    calls.push({
      index: i,
      callKey: `rrh-${input.seed}-${i}`,
      account: Math.floor(rand() * input.accounts),
      startOffsetSeconds: round3(t),
      durationSeconds: round3(durationSeconds),
      endAction,
    });
  }
  return calls;
}

/** Order in which generated calls end: by start + duration, ties by index (deterministic). */
export function endOrder(calls: readonly SyntheticCall[]): SyntheticCall[] {
  return [...calls].sort((a, b) => a.startOffsetSeconds + a.durationSeconds - (b.startOffsetSeconds + b.durationSeconds) || a.index - b.index);
}
