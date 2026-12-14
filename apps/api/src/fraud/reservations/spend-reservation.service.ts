import { ConflictException, Injectable, ServiceUnavailableException } from "@nestjs/common";
import { Prisma, type Currency, type SpendLimitPeriod, type SpendReservation } from "@prisma/client";
import { PrismaService } from "@/infra/prisma.service";
import { RedisService } from "@/infra/redis.service";
import type { TenantContext } from "@/authz/tenant-context";

/**
 * Spend-reservation ledger (Phase 12R-6, ADR-0021) — holds a call's estimated
 * cost against a tenant's DAILY/MONTHLY spend caps while the call is in flight,
 * so a burst of concurrent authorizations cannot each pass a period cap and
 * collectively blow through it. The durable `SpendReservation` rows are the
 * source of truth (audit, idempotency, settle/release/expire lifecycle); a
 * Redis per-period micros gauge is the hot total the decision reads, kept
 * reconcilable from the rows.
 *
 * **Fail-closed read**: `readReserved` throws on a Redis outage so the decision
 * denies rather than evaluating a period cap against an unknown reserved total.
 * The write side mirrors the velocity service: `reserve` fails closed (undoing
 * the durable hold if the gauge cannot be raised); `settle`/`release`/`expire`
 * adjust the gauge best-effort (a stuck gauge self-heals on the window roll).
 *
 * NOTE: nothing places a reservation at call time yet — the engine-wired
 * call-authorization path that reserves on authorize and settles/releases on
 * call end is a later slice (12R-8), and the TTL sweeper (`expireDue`) is wired
 * to a job later. This slice builds and tests the mechanism and wires the READ
 * into the decision so the period-spend check and its fail-closed behaviour are
 * real. Settled actuals fold into the billing ledger (Phase 13); until then a
 * period cap reflects in-flight reservations only.
 */

/*
 * Wave 2 remediation:
 * - F-BC-06: `settle` / `release` transition a hold with a status-guarded
 *   `updateMany(... status = 'ACTIVE')`, exactly like `expireDue`, so concurrent
 *   settle + release + expire transition it — and return its spend gauge —
 *   exactly once. Each reports a `FinalizeOutcome` so the caller returns the
 *   concurrent-call gauge only when its own request performed the transition
 *   (F-BC-05).
 * - F-BC-08: the hot gauge is kept per CURRENCY (`fraud:spend:{tenant}:{cur}:{period}`)
 *   and a hold carries the currency of the tenant's spend limits; a hold without
 *   a currency (no spend limit determined one) is counted against no gauge.
 */

/** Periods that accumulate reserved spend over a window (PER_CALL is not one). */
const RESERVE_PERIODS = ["DAILY", "MONTHLY"] as const satisfies readonly SpendLimitPeriod[];
type ReservePeriod = (typeof RESERVE_PERIODS)[number];

/** INCRBY then set the window TTL only when the key has none yet (first hit). */
const INCR_LUA =
  "local v = redis.call('incrby', KEYS[1], ARGV[1]); if redis.call('ttl', KEYS[1]) < 0 then redis.call('expire', KEYS[1], ARGV[2]) end; return v";
/** DECRBY with a floor at zero so a double-release never drives the gauge negative. */
const DECR_LUA =
  "local v = redis.call('decrby', KEYS[1], ARGV[1]); if tonumber(v) < 0 then redis.call('set', KEYS[1], 0); return 0 end; return v";

export interface ReserveInput {
  /** Dedupes retries of the same call-authorization attempt (one hold per key). */
  idempotencyKey: string;
  /** Estimated cost of this call in integer micros. */
  amountMicros: number;
  /** The tenant's spend-limit currency, or null when none determined one (F-BC-08). Never defaulted. */
  currency: Currency | null;
  /** SHA-256 hex of the canonical authorize request (F-BC-07). */
  requestFingerprint?: string | null;
  /** Ties the hold to the call attempt. */
  correlationId?: string;
  /** How long the hold stays ACTIVE before the sweeper returns it. */
  ttlSeconds: number;
}

export interface SpendReservationView {
  id: string;
  idempotencyKey: string;
  amountMicros: number;
  settledMicros: number | null;
  currency: Currency | null;
  requestFingerprint: string | null;
  /** When the authorizing request passed every cap (null while in flight). */
  admittedAt: Date | null;
  status: SpendReservation["status"];
  correlationId: string | null;
  expiresAt: Date;
  createdAt: Date;
}

/** `reserve` result: the hold, and whether THIS request created it (false = an existing / race-winning hold). */
export interface ReserveResult {
  reservation: SpendReservationView;
  created: boolean;
}

/**
 * How a settle / release ended. SETTLED / RELEASED: this request moved the hold
 * out of ACTIVE and returned its spend gauge. ALREADY_*: an earlier request (or
 * the TTL sweeper) did — nothing was returned again. NO_HOLD: the key never
 * obtained a hold (e.g. admission timed out) — nothing to return.
 */
export type FinalizeOutcome = "SETTLED" | "RELEASED" | "ALREADY_SETTLED" | "ALREADY_RELEASED" | "ALREADY_EXPIRED" | "NO_HOLD";

/** True when the outcome means this request performed the ACTIVE → final transition. */
export function transitioned(outcome: FinalizeOutcome): boolean {
  return outcome === "SETTLED" || outcome === "RELEASED";
}

@Injectable()
export class SpendReservationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  private key(tenantId: string, currency: Currency, period: ReservePeriod): string {
    return `fraud:spend:${tenantId}:${currency}:${period}`;
  }

  /**
   * Current reserved micros per window period, for holds in `currency` only
   * (F-BC-08: caps are compared within one currency, never across). Fail-closed:
   * throws ServiceUnavailable if Redis cannot be read, so the decision denies
   * rather than evaluating a period cap against an unknown reserved total.
   */
  async readReserved(tenantId: string, currency: Currency): Promise<Partial<Record<SpendLimitPeriod, number>>> {
    try {
      const [daily, monthly] = await this.redis.client.mget(this.key(tenantId, currency, "DAILY"), this.key(tenantId, currency, "MONTHLY"));
      return { DAILY: toMicros(daily), MONTHLY: toMicros(monthly) };
    } catch {
      throw new ServiceUnavailableException("spend reservation ledger unavailable");
    }
  }

  /** The active tenant's reservation for this key, or null — the enforcing hook's idempotency lookup. */
  async find(_ctx: TenantContext, idempotencyKey: string): Promise<SpendReservationView | null> {
    const row = await this.prisma.scoped.spendReservation.findFirst({ where: { idempotencyKey } });
    return row ? this.view(row) : null;
  }

  /**
   * Hold `amountMicros` for the active tenant. Idempotent on `idempotencyKey`:
   * an existing hold for the key is returned unchanged with `created: false`
   * (never double-counted) — the caller must then take NO further side effect
   * for it. Fail-closed: if the hot gauge cannot be raised, the durable hold is
   * undone (RELEASED) and the call denies.
   */
  async reserve(ctx: TenantContext, input: ReserveInput): Promise<ReserveResult> {
    const existing = await this.prisma.scoped.spendReservation.findFirst({ where: { idempotencyKey: input.idempotencyKey } });
    if (existing) return { reservation: this.view(existing), created: false };

    let row: SpendReservation;
    try {
      row = await this.prisma.scoped.spendReservation.create({
        data: {
          tenantId: ctx.tenantId, // server-derived; scoped client re-asserts it
          idempotencyKey: input.idempotencyKey,
          amountMicros: BigInt(input.amountMicros),
          currency: input.currency,
          requestFingerprint: input.requestFingerprint ?? null,
          correlationId: input.correlationId ?? null,
          expiresAt: new Date(Date.now() + input.ttlSeconds * 1000),
        },
      });
    } catch (e) {
      // Lost a race for the same key — return the winner's hold (idempotent).
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        const won = await this.prisma.scoped.spendReservation.findFirst({ where: { idempotencyKey: input.idempotencyKey } });
        if (won) return { reservation: this.view(won), created: false };
      }
      throw e;
    }

    if (input.currency !== null) {
      const currency = input.currency;
      try {
        const now = new Date();
        await this.redis.client.eval(INCR_LUA, 1, this.key(ctx.tenantId, currency, "DAILY"), String(input.amountMicros), String(secondsUntilEndOfUtcDay(now)));
        await this.redis.client.eval(INCR_LUA, 1, this.key(ctx.tenantId, currency, "MONTHLY"), String(input.amountMicros), String(secondsUntilEndOfUtcMonth(now)));
      } catch {
        // Gauge unreachable — undo the durable hold so it is not counted twice on retry.
        await this.prisma.spendReservation
          .updateMany({ where: { id: row.id, tenantId: ctx.tenantId, status: "ACTIVE" }, data: { status: "RELEASED", releasedAt: new Date() } })
          .catch(() => undefined);
        throw new ServiceUnavailableException("spend reservation ledger unavailable");
      }
    }
    return { reservation: this.view(row), created: true };
  }

  /**
   * Mark a hold admitted once its authorizing request passed every cap. Returns
   * false when the hold is no longer ACTIVE (a concurrent abandon / complete /
   * expiry finalized it first — and returned its resources), in which case the
   * authorizing request must deny.
   */
  async admit(ctx: TenantContext, reservationId: string): Promise<boolean> {
    const res = await this.prisma.spendReservation.updateMany({
      where: { id: reservationId, tenantId: ctx.tenantId, status: "ACTIVE", admittedAt: null },
      data: { admittedAt: new Date() },
    });
    return res.count === 1;
  }

  /**
   * Record the actual cost of a completed call and return its hold from the
   * gauge — only if THIS request moves it out of ACTIVE (status-guarded, F-BC-06).
   * Idempotent: a retry with the same actual cost reports ALREADY_SETTLED; a
   * retry with a DIFFERENT actual cost is 409 CALL_KEY_REUSED (the settled value
   * is immutable).
   */
  async settle(ctx: TenantContext, idempotencyKey: string, settledMicros: number): Promise<FinalizeOutcome> {
    const row = await this.prisma.scoped.spendReservation.findFirst({ where: { idempotencyKey } });
    if (!row) return "NO_HOLD";
    const res = await this.prisma.spendReservation.updateMany({
      where: { id: row.id, tenantId: ctx.tenantId, status: "ACTIVE" },
      data: { status: "SETTLED", settledMicros: BigInt(settledMicros), settledAt: new Date() },
    });
    if (res.count === 1) {
      await this.releaseGauge(row.tenantId, row.currency, row.amountMicros);
      return "SETTLED";
    }
    const final = await this.prisma.scoped.spendReservation.findFirst({ where: { id: row.id } });
    if (final?.status === "SETTLED" && final.settledMicros !== null && final.settledMicros !== BigInt(settledMicros)) {
      throw new ConflictException({ message: "this call key was already settled with a different actual cost", code: "CALL_KEY_REUSED" });
    }
    return alreadyOutcome(final?.status);
  }

  /**
   * Return a hold whose call was never placed / failed / cancelled — only if
   * THIS request moves it out of ACTIVE (status-guarded, F-BC-06). Idempotent.
   */
  async release(ctx: TenantContext, idempotencyKey: string): Promise<FinalizeOutcome> {
    const row = await this.prisma.scoped.spendReservation.findFirst({ where: { idempotencyKey } });
    if (!row) return "NO_HOLD";
    const res = await this.prisma.spendReservation.updateMany({
      where: { id: row.id, tenantId: ctx.tenantId, status: "ACTIVE" },
      data: { status: "RELEASED", releasedAt: new Date() },
    });
    if (res.count === 1) {
      await this.releaseGauge(row.tenantId, row.currency, row.amountMicros);
      return "RELEASED";
    }
    const final = await this.prisma.scoped.spendReservation.findFirst({ where: { id: row.id } });
    return alreadyOutcome(final?.status);
  }

  /**
   * TTL sweeper — a SYSTEM (cross-tenant) job: mark ACTIVE holds past their TTL
   * as EXPIRED and return each one's SPEND gauge hold. Uses the base (unscoped)
   * client because it spans tenants. Returns the tenantId of every reservation it
   * expired (one entry per hold — a tenant with several overdue holds appears
   * several times), so the caller can also return the matching concurrent-call
   * gauge hold (the FraudSweeperService does, 12R-9).
   */
  async expireDue(now: Date = new Date(), batch = 500): Promise<string[]> {
    const due = await this.prisma.spendReservation.findMany({
      where: { status: "ACTIVE", expiresAt: { lte: now } },
      take: batch,
    });
    const expiredTenantIds: string[] = [];
    for (const row of due) {
      const res = await this.prisma.spendReservation.updateMany({
        where: { id: row.id, status: "ACTIVE" }, // guard against a concurrent settle/release
        data: { status: "EXPIRED" },
      });
      if (res.count === 1) {
        expiredTenantIds.push(row.tenantId);
        await this.releaseGauge(row.tenantId, row.currency, row.amountMicros);
      }
    }
    return expiredTenantIds;
  }

  /** Lower the hot gauge for a returned hold across every window. Best-effort. A hold without a currency was never counted. */
  private async releaseGauge(tenantId: string, currency: Currency | null, amountMicros: bigint): Promise<void> {
    if (currency === null) return;
    try {
      await Promise.all(
        RESERVE_PERIODS.map((p) => this.redis.client.eval(DECR_LUA, 1, this.key(tenantId, currency, p), String(amountMicros))),
      );
    } catch {
      /* best-effort — a stuck gauge self-heals on the window roll or a reconcile. */
    }
  }

  private view(r: SpendReservation): SpendReservationView {
    return {
      id: r.id,
      idempotencyKey: r.idempotencyKey,
      amountMicros: Number(r.amountMicros), // bounded ≤1e15 → JSON-safe
      settledMicros: r.settledMicros === null ? null : Number(r.settledMicros),
      currency: r.currency,
      requestFingerprint: r.requestFingerprint,
      admittedAt: r.admittedAt,
      status: r.status,
      correlationId: r.correlationId,
      expiresAt: r.expiresAt,
      createdAt: r.createdAt,
    };
  }
}

/** The outcome for a hold that a different request (or the sweeper) already finalized. */
function alreadyOutcome(status: SpendReservation["status"] | undefined): FinalizeOutcome {
  if (status === "SETTLED") return "ALREADY_SETTLED";
  if (status === "RELEASED") return "ALREADY_RELEASED";
  if (status === "EXPIRED") return "ALREADY_EXPIRED";
  // Unreachable: the guarded update only misses a row that is no longer ACTIVE.
  // Report it as already finalized — never as a transition — so nothing is released.
  return "ALREADY_RELEASED";
}

function toMicros(raw: string | null): number {
  const n = Number(raw ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Whole seconds until the next UTC midnight (≥1). */
export function secondsUntilEndOfUtcDay(now: Date): number {
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0);
  return Math.max(1, Math.ceil((end - now.getTime()) / 1000));
}
/** Whole seconds until the first instant of the next UTC month (≥1). */
export function secondsUntilEndOfUtcMonth(now: Date): number {
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0);
  return Math.max(1, Math.ceil((end - now.getTime()) / 1000));
}
