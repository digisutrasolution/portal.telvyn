/**
 * Synthetic-value labelling for the rating / renewal harness (Step 14 slice 8,
 * RESERVATION-RENEWAL-DESIGN.md §8 / §13).
 *
 * Every window, margin, limit and duration the harness consumes is wrapped in
 * `Synthetic<T>`: a value that carries the SYNTHETIC_TEST_VALUES_ONLY label. A
 * bare number is refused (`assertSynthetic`). Nothing in this directory is an
 * accepted production value — ADR-0033 Q10: "synthetic benchmark candidates of
 * 15, 30, 60, 120 and 300 s are TEST VALUES ONLY, not accepted windows"; Q11:
 * "use synthetic limits in isolated tests".
 */

export const SYNTHETIC_TEST_VALUES_ONLY = "SYNTHETIC_TEST_VALUES_ONLY" as const;
export type SyntheticLabel = typeof SYNTHETIC_TEST_VALUES_ONLY;

export interface Synthetic<T> {
  readonly value: T;
  readonly label: SyntheticLabel;
}

/** Thrown whenever the harness is asked to do something outside synthetic, isolated testing. */
export class HarnessRefusal extends Error {
  constructor(message: string) {
    super(`rating-renewal harness refused: ${message}`);
    this.name = "HarnessRefusal";
  }
}

export function synthetic<T>(value: T): Synthetic<T> {
  return Object.freeze({ value, label: SYNTHETIC_TEST_VALUES_ONLY });
}

export function isSynthetic(v: unknown): v is Synthetic<unknown> {
  return typeof v === "object" && v !== null && (v as { label?: unknown }).label === SYNTHETIC_TEST_VALUES_ONLY && "value" in v;
}

/** Refuses a value that is not explicitly labelled synthetic, or a non-finite / negative number. */
export function assertSynthetic(name: string, v: unknown): asserts v is Synthetic<number> {
  if (!isSynthetic(v)) throw new HarnessRefusal(`${name} must be labelled ${SYNTHETIC_TEST_VALUES_ONLY}`);
  if (typeof v.value !== "number" || !Number.isFinite(v.value) || v.value < 0) {
    throw new HarnessRefusal(`${name} must be a finite, non-negative synthetic number`);
  }
}

/**
 * ADR-0033 Q10 synthetic benchmark candidate windows, in seconds. TEST VALUES
 * ONLY — not accepted windows; no result computed from them becomes a
 * production value without a separate owner decision.
 */
export const Q10_SYNTHETIC_CANDIDATE_WINDOWS_SECONDS: readonly Synthetic<number>[] = Object.freeze(
  [15, 30, 60, 120, 300].map((s) => synthetic(s)),
);
