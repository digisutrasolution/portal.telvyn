/**
 * Scenario runner. Today it executes only S0 — the existing fraud
 * SpendReservation lifecycle (authorize → admit; complete → settle; abandon →
 * release; TTL sweep → expire) with its current fixed TTL — through a driver
 * the caller supplies. The runner constructs no database or Redis client; the
 * E2E file that supplies the driver owns the guarded clients.
 */
import { endOrder, type SyntheticCall } from "./call-generator";
import type { HoldLifecycleSample, InvariantCheck } from "./measurements";
import { HarnessRefusal } from "./synthetic";
import { assertExecutable, type ScenarioDefinition } from "./scenario-matrix";

/** The existing fraud-hold lifecycle as the harness sees it. Outcomes must be deterministic strings. */
export interface FraudHoldDriver {
  /** Authorize the call (reserve + admit). Returns the decision. */
  admit(call: SyntheticCall): Promise<string>;
  /** Complete the call (settle). Returns a deterministic outcome. */
  settle(call: SyntheticCall): Promise<string>;
  /** Abandon the call (release). */
  release(call: SyntheticCall): Promise<string>;
  /** Drive the hold past its TTL and run the existing sweeper (expire). Returns the hold's final status. */
  expire(call: SyntheticCall): Promise<string>;
  /** I3 auditor: the concurrent-call gauge and the count of slot-owning ACTIVE holds, per tenant under test. */
  audit(): Promise<{ concurrentGauge: number; slotOwningActiveHolds: number }>;
}

export interface BaselineResult {
  /** Deterministic outcome sequence (no timings): equal across runs with the same seed. */
  outcomes: string[];
  samples: HoldLifecycleSample[];
  invariants: InvariantCheck[];
}

export async function runFraudHoldBaseline(
  scenario: ScenarioDefinition,
  calls: readonly SyntheticCall[],
  driver: FraudHoldDriver,
  clock: () => number = () => performance.now(),
): Promise<BaselineResult> {
  assertExecutable({ scenario });
  if (scenario.id !== "S0_FRAUD_HOLD_BASELINE") throw new HarnessRefusal(`runFraudHoldBaseline only runs S0, not ${scenario.id}`);

  const samples: HoldLifecycleSample[] = [];
  const outcomes: string[] = [];
  const invariants: InvariantCheck[] = [];
  const step = async (call: SyntheticCall, op: HoldLifecycleSample["op"], fn: () => Promise<string>): Promise<string> => {
    const t0 = clock();
    const outcome = await fn();
    samples.push({ callKey: call.callKey, op, outcome, latencyMs: clock() - t0 });
    outcomes.push(`${op}:${call.callKey}:${outcome}`);
    return outcome;
  };
  const checkI3 = async (phase: InvariantCheck["phase"]): Promise<void> => {
    const a = await driver.audit();
    outcomes.push(`AUDIT_I3:${phase}:${a.concurrentGauge}/${a.slotOwningActiveHolds}`);
    invariants.push({ invariant: "I3", phase, violations: a.concurrentGauge === a.slotOwningActiveHolds ? 0 : 1, evidence: "EXECUTED" });
  };

  const admitted = new Set<string>();
  for (const call of calls) if ((await step(call, "ADMIT", () => driver.admit(call))) === "ALLOW") admitted.add(call.callKey);
  await checkI3("continuous");

  for (const call of endOrder(calls)) {
    if (!admitted.has(call.callKey)) continue;
    if (call.endAction === "SETTLE") await step(call, "SETTLE", () => driver.settle(call));
    else if (call.endAction === "RELEASE") await step(call, "RELEASE", () => driver.release(call));
    else await step(call, "EXPIRE", () => driver.expire(call));
  }
  await checkI3("quiescence");
  return { outcomes, samples, invariants };
}
