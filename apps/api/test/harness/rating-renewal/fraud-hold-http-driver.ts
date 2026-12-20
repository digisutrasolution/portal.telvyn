/**
 * FraudHoldDriver over the existing public fraud API (`/v1/fraud/authorize`,
 * `/complete`, `/abandon`) and the existing FraudSweeperService. Every client
 * is injected by the guarded E2E file; this module constructs none. No cost is
 * sent: authorize carries no estimate and complete reports 0 micros, so the
 * harness introduces no money value.
 */
import request from "supertest";
import type { PrismaClient } from "@prisma/client";
import type { FraudHoldDriver } from "./runner";

export interface FraudHoldHttpDeps {
  http: Parameters<typeof request>[0];
  token: string;
  tenantId: string;
  /** Guarded fixture client (test/fixture-db.ts). */
  prisma: PrismaClient;
  /** `fraud:conc:{tenant}` gauge reader on the guarded Redis. */
  readConcurrentGauge: (tenantId: string) => Promise<number>;
  /** Runs the existing TTL sweeper once (FraudSweeperService.sweep); it reports how many holds it expired. */
  sweep: () => Promise<{ expiredReservations: number }>;
  destination: string;
}

const AUTHORIZE = "/v1/fraud/authorize";
/** Upper bound on sweeper passes for one expiry (each pass expires at most one batch). */
const MAX_SWEEPS = 20;

export function fraudHoldHttpDriver(d: FraudHoldHttpDeps): FraudHoldDriver {
  const auth = { Authorization: `Bearer ${d.token}` };
  return {
    async admit(call) {
      const res = await request(d.http).post(AUTHORIZE).set(auth).send({ callKey: call.callKey, destination: d.destination });
      return res.status === 200 ? String(res.body.decision) : `HTTP_${res.status}`;
    },
    async settle(call) {
      const res = await request(d.http).post(`${AUTHORIZE}/complete`).set(auth).send({ callKey: call.callKey, actualCostMicros: 0 });
      return `HTTP_${res.status}`;
    },
    async release(call) {
      const res = await request(d.http).post(`${AUTHORIZE}/abandon`).set(auth).send({ callKey: call.callKey });
      return `HTTP_${res.status}`;
    },
    async expire(call) {
      // Move only this tenant's hold past its TTL (the existing E2E pattern), then sweep.
      await d.prisma.spendReservation.updateMany({
        where: { tenantId: d.tenantId, idempotencyKey: call.callKey, status: "ACTIVE" },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      // The sweeper is global and batched: overdue holds left by other files can fill a batch.
      // Sweep until THIS hold leaves ACTIVE or a sweep expires nothing (bounded), then read THIS hold.
      const status = async () =>
        (await d.prisma.spendReservation.findFirst({ where: { tenantId: d.tenantId, idempotencyKey: call.callKey }, select: { status: true } }))?.status ?? "NO_HOLD";
      for (let i = 0; i < MAX_SWEEPS && (await status()) === "ACTIVE"; i++) {
        if ((await d.sweep()).expiredReservations === 0 && (await status()) === "ACTIVE") break;
      }
      return status();
    },
    async audit() {
      const [concurrentGauge, slotOwningActiveHolds] = await Promise.all([
        d.readConcurrentGauge(d.tenantId),
        d.prisma.spendReservation.count({ where: { tenantId: d.tenantId, status: "ACTIVE", OR: [{ admittedAt: { not: null } }, { requestFingerprint: null }] } }),
      ]);
      return { concurrentGauge, slotOwningActiveHolds };
    },
  };
}
