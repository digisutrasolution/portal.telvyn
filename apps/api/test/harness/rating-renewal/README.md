# Synthetic rating / renewal harness — SKELETON (Step 14 slice 8)

Skeleton of the harness described in `docs/telecom/RESERVATION-RENEWAL-DESIGN.md` §8 and §13.
**Synthetic values only.** ADR-0033 Q10: the candidate windows 15 / 30 / 60 / 120 / 300 s are
TEST VALUES ONLY, not accepted windows. Q11: maximum duration and exposure limits are synthetic,
isolated tests only. The §13 benchmark is **NOT RUN**.

| File | Role |
|---|---|
| `synthetic.ts` | `Synthetic<T>` label `SYNTHETIC_TEST_VALUES_ONLY`; unlabelled numbers are refused; Q10 candidate set |
| `call-generator.ts` | Deterministic seeded call generator (§8.2): fixed / exponential / heavy-tail durations |
| `scenario-matrix.ts` | §8.3 scenarios 1–9 plus S0 baseline; every window, lead, margin and limit is a required input |
| `measurements.ts` | §8.4 metric M1–M10 and invariant I1–I8 record types; run records with evidence labels |
| `evaluator.ts` | §8.5 pass-criteria form. Thresholds are inputs with no defaults; refuses non-synthetic mode and "accepted" labels; `acceptedWindow` is always `null` |
| `runner.ts` | Executes only S0: the existing fraud `SpendReservation` admit / settle / release / expire path (fixed TTL) through a supplied driver, with the I3 auditor |
| `fraud-hold-http-driver.ts` | S0 driver over the public fraud API and the existing sweeper; constructs no clients |
| `stubs.ts` | Renewal (slice 6) and UsageReservation (slice 5) drivers: throw `not implemented (slice 5/6)`; never executed |

## Where it runs

- `rating-harness.unit.test.ts` (this folder) runs in the normal unit lane (`pnpm --filter @telvyn/api test`).
- `apps/api/test/rating-harness.e2e.test.ts` runs in the normal guarded E2E lane (`test:e2e`), behind the
  existing target guard, markers and run lease. It drives 2 × 6 synthetic calls and is light.
- No new lane, script, database target or required check. Scenarios S1–S9 are not executable until
  their slices exist; the full §8 benchmark needs the isolated §8.1 environment (not provisioned).
