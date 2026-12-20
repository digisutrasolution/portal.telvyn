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
 * - F-BC-06: `settle` / `release` / `expireDue` transition a hold with a
 *   status-guarded `updateMany(... status = 'ACTIVE')`, so concurrent settle +
 *   release + expire transition it — and return its spend gauge — exactly once.
 *   Each reports a `FinalizeOutcome` plus whether the hold was ADMITTED: the
 *   concurrent-call slot belongs to an admitted hold (before admission it is
 *   still owned by the authorizing request), so the caller returns the slot only
 *   for a transition of an admitted hold (F-BC-05).
 * - The spend gauge is raised (both windows, one atomic script) BEFORE the hold
 *   row is created and lowered again by a request that does not end up owning a
 *   row, so a row never exists whose spend was not counted.
 * - F-BC-08: the hot gauge is kept per CURRENCY and a hold carries the currency
 *   of the tenant's spend limits; a hold without a currency (no spend limit
 *   determined one) is counted against no gauge.
 *
 * F-S13-RR-01 (Step 13): the gauge key is stamped with its UTC window
 * (`fraud:spend:{tenant}:{cur}:DAILY:{yyyymmdd}` / `:MONTHLY:{yyyymm}`). `reserve`
 * takes ONE instant, raises the keys of that instant's windows, and writes the
 * same instant as the hold's `createdAt`; every finalizer (settle / release /
 * expire / reserve's own compensation) lowers the keys derived from that
 * recorded instant — never "now". A hold reserved before 00:00 UTC (or before
 * the 1st) and finalized after it therefore lowers the window that counted it,
 * not the new window that never did. A window key lives until its window ends
 * plus a short grace; lowering it after that is a no-op (the key is not
 * recreated), and the zero floor keeps the key's TTL.
 */

/** Periods that accumulate reserved spend over a window (PER_CALL is not one). */
const RESERVE_PERIODS = ["DAILY", "MONTHLY"] as const satisfies readonly SpendLimitPeriod[];
export type ReservePeriod = (typeof RESERVE_PERIODS)[number];

/**
 * How long a window-stamped gauge key outlives its window. Nothing reads a past
 * window's key for a NEW decision (reads are keyed by the current window), so
 * the grace only lets a commit that straddles the roll still read — and a hold
 * finalized shortly after the roll still lower — the window it was counted in.
 * After the grace the key is gone and lowering it is a no-op (F-S13-RR-01).
 */
const WINDOW_KEY_GRACE_SECONDS = 3600;

/** Both windows in ONE script (atomic): INCRBY each, setting its TTL on first hit. KEYS = [daily, monthly]; ARGV = [amount, dailyTtl, monthlyTtl]. */
const INCR2_LUA =
  "for i = 1, 2 do local v = redis.call('incrby', KEYS[i], ARGV[1]); if redis.call('ttl', KEYS[i]) < 0 then redis.call('expire', KEYS[i], ARGV[i + 1]) end end; return 1";
/**
 * DECRBY a window key, never below zero. A key that no longer exists (its window
 * ended and the TTL removed it) is left absent: recreating it would leave a
 * TTL-less key nothing ever reads. The floor is applied with INCRBY (not SET),
 * so the key keeps its window TTL.
 */
const DECR_LUA =
  "if redis.call('exists', KEYS[1]) == 0 then return 0 end; local v = redis.call('decrby', KEYS[1], ARGV[1]); if v < 0 then redis.call('incrby', KEYS[1], -v); return 0 end; return v";

export interface ReserveInput {
  /** Dedupes retries of the same call-authorization attempt (one hold per key). */
  idempotencyKey: string;
  /** Estimated cost of this call in integer micros. */
  amountMicros: number;
  /** The tenant's spend-limit currency, or null when none determined one (F-BC-08). Never defaulted. */
  currency: Currency | null;
  /** SHA-256 hex of the canonical authorize request (F-BC-07). Required: a row without one is treated as a pre-Wave-2 legacy hold. */
  requestFingerprint: string;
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

/** A finalization result: the outcome, and whether THIS request transitioned an ADMITTED hold (it then owns returning the slot). */
export interface Finalization {
  outcome: FinalizeOutcome;
  /** True only when this request moved an admitted hold out of ACTIVE — the caller must return its concurrent slot. */
  returnsSlot: boolean;
}

/** True when the outcome means this request performed the ACTIVE → final transition. */
export function transitioned(outcome: FinalizeOutcome): boolean {
  return outcome === "SETTLED" || outcome === "RELEASED";
}

/** Thrown by `reserve` when the hold could not be placed. Nothing remains counted for this request. */
export class ReserveFailedError extends ServiceUnavailableException {
  constructor() {
    super("spend reservation ledger unavailable");
  }
}

/** Rows whose concurrent slot is owned by the hold: admitted ones, and legacy rows (no fingerprint; pre-Wave-2 authorizations took the slot at once). */
const SLOT_OWNING: Prisma.SpendReservationWhereInput = { OR: [{ admittedAt: { not: null } }, { requestFingerprint: null }] };
const NOT_SLOT_OWNING: Prisma.SpendReservationWhereInput = { admittedAt: null, requestFingerprint: { not: null } };

@Injectable()
export class SpendReservationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  /**
   * Current reserved micros per window period, for holds in `currency` only
   * (F-BC-08: caps are compared within one currency, never across), in the UTC
   * windows containing `at` (default: now). Fail-closed: throws
   * ServiceUnavailable if Redis cannot be read, so the decision denies rather
   * than evaluating a period cap against an unknown reserved total.
   */
  async readReserved(tenantId: string, currency: Currency, at: Date = new Date()): Promise<Partial<Record<SpendLimitPeriod, number>>> {
    try {
      const [daily, monthly] = await this.redis.client.mget(spendGaugeKey(tenantId, currency, "DAILY", at), spendGaugeKey(tenantId, currency, "MONTHLY", at));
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
   * for it.
   *
   * Order: raise the spend gauge (atomic, both windows) → create the row. A
   * request that does not end up owning the row lowers its own increment again,
   * so a row never exists whose spend was not counted. Fail-closed: any failure
   * throws `ReserveFailedError` (→ 503) with nothing left counted for this request.
   */
  async reserve(ctx: TenantContext, input: ReserveInput): Promise<ReserveResult> {
    const existing = await this.prisma.scoped.spendReservation.findFirst({ where: { idempotencyKey: input.idempotencyKey } });
    if (existing) return { reservation: this.view(existing), created: false };

    const amount = BigInt(input.amountMicros);
    // The ONE instant this hold is counted at: it selects the gauge windows raised
    // below and is stored as the row's createdAt, from which every finalizer
    // derives the same windows to lower (F-S13-RR-01).
    const countedAt = new Date();
    // Allocate the row id first (as the financial audit writer does) so an ambiguous
    // create can later be resolved against THIS request's row only.
    let id: string;
    try {
      const ids = await this.prisma.$queryRaw<Array<{ id: string }>>`SELECT uuidv7()::text AS id`;
      id = ids[0].id;
    } catch {
      throw new ReserveFailedError(); // nothing counted, nothing created
    }
    if (input.currency !== null) {
      try {
        await this.redis.client.eval(
          INCR2_LUA,
          2,
          spendGaugeKey(ctx.tenantId, input.currency, "DAILY", countedAt),
          spendGaugeKey(ctx.tenantId, input.currency, "MONTHLY", countedAt),
          String(input.amountMicros),
          String(secondsUntilEndOfUtcDay(countedAt) + WINDOW_KEY_GRACE_SECONDS),
          String(secondsUntilEndOfUtcMonth(countedAt) + WINDOW_KEY_GRACE_SECONDS),
        );
      } catch {
        throw new ReserveFailedError(); // nothing counted, nothing created
      }
    }

    try {
      const row = await this.prisma.scoped.spendReservation.create({
        data: {
          id,
          tenantId: ctx.tenantId, // server-derived; scoped client re-asserts it
          idempotencyKey: input.idempotencyKey,
          amountMicros: amount,
          currency: input.currency,
          requestFingerprint: input.requestFingerprint,
          correlationId: input.correlationId ?? null,
          expiresAt: new Date(Date.now() + input.ttlSeconds * 1000),
          createdAt: countedAt, // the gauge windows this hold was counted in (F-S13-RR-01)
        },
      });
      return { reservation: this.view(row), created: true };
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        // Lost a race for the same key — the winner's row carries the winner's increment.
        await this.releaseGauge(ctx.tenantId, input.currency, amount, false, countedAt);
        const won = await this.prisma.scoped.spendReservation.findFirst({ where: { idempotencyKey: input.idempotencyKey } });
        if (won) return { reservation: this.view(won), created: false };
        throw new ReserveFailedError();
      }
      // Ambiguous failure: the INSERT may have committed. If OUR row (by its
      // pre-allocated id) exists, retire it with a guarded transition — that settles
      // our increment against it. Otherwise our increment is orphaned: lower it.
      await this.retireAmbiguous(ctx, id, input.currency, amount, countedAt).catch(() => undefined);
      throw new ReserveFailedError();
    }
  }

  /** See `reserve`: resolve an ambiguous create of row `id` without leaving spend counted for a row nobody owns. */
  private async retireAmbiguous(ctx: TenantContext, id: string, currency: Currency | null, amount: bigint, countedAt: Date): Promise<void> {
    const row = await this.prisma.spendReservation.findFirst({ where: { id, tenantId: ctx.tenantId }, select: { id: true } });
    if (!row) {
      await this.releaseGauge(ctx.tenantId, currency, amount, false, countedAt); // never committed
      return;
    }
    // Our row committed. Nobody else can have admitted it (only its creator admits),
    // but guard anyway; a concurrent finalizer that won already lowered its spend once.
    const res = await this.prisma.spendReservation.updateMany({
      where: { id, tenantId: ctx.tenantId, status: "ACTIVE", admittedAt: null },
      data: { status: "RELEASED", releasedAt: new Date() },
    });
    if (res.count === 1) await this.releaseGauge(ctx.tenantId, currency, amount, false, countedAt);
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
   * Move an ACTIVE hold to `data.status` with a status guard. Two guarded
   * attempts distinguish an admitted (slot-owning) hold from an un-admitted one
   * without a read-then-write race; a concurrent `admit` between them is retried.
   *
   * `dueAt` (expiry only, Step 14 slice 1): the guard also requires
   * `expiresAt <= dueAt` IN THE SAME UPDATE statement, so a hold whose expiry
   * was moved past `dueAt` after the sweeper selected it is not expired (and its
   * gauge is not returned). PostgreSQL re-evaluates the WHERE clause against the
   * latest committed row version when it waits on a concurrent writer, so the
   * check cannot be bypassed by an update that commits between select and update.
   */
  private async transition(
    ctx: TenantContext,
    id: string,
    data: Prisma.SpendReservationUpdateManyMutationInput,
    dueAt?: Date,
  ): Promise<{ transitioned: boolean; admitted: boolean }> {
    const due: Prisma.SpendReservationWhereInput = dueAt ? { expiresAt: { lte: dueAt } } : {};
    for (let attempt = 0; attempt < 3; attempt++) {
      const a = await this.prisma.spendReservation.updateMany({ where: { id, tenantId: ctx.tenantId, status: "ACTIVE", ...due, ...SLOT_OWNING }, data });
      if (a.count === 1) return { transitioned: true, admitted: true };
      const b = await this.prisma.spendReservation.updateMany({ where: { id, tenantId: ctx.tenantId, status: "ACTIVE", ...due, ...NOT_SLOT_OWNING }, data });
      if (b.count === 1) return { transitioned: true, admitted: false };
      // Base client + explicit tenant: also used by the cross-tenant sweeper (no request context).
      const now = await this.prisma.spendReservation.findFirst({ where: { id, tenantId: ctx.tenantId }, select: { status: true, expiresAt: true } });
      if (now?.status !== "ACTIVE") return { transitioned: false, admitted: false };
      // Still ACTIVE but no longer due (its expiry moved after it was selected): leave it.
      if (dueAt && now.expiresAt.getTime() > dueAt.getTime()) return { transitioned: false, admitted: false };
      // Still ACTIVE (and still due): an admit landed between the two attempts — try again.
    }
    return { transitioned: false, admitted: false };
  }

  /**
   * Record the actual cost of a completed call and return its spend hold — only
   * if THIS request moves it out of ACTIVE (status-guarded, F-BC-06). Idempotent:
   * a retry with the same actual cost reports ALREADY_SETTLED; a retry with a
   * DIFFERENT actual cost is 409 `call_key_reused` (the settled value is immutable).
   */
  async settle(ctx: TenantContext, idempotencyKey: string, settledMicros: number): Promise<Finalization> {
    const row = await this.prisma.scoped.spendReservation.findFirst({ where: { idempotencyKey } });
    if (!row) return { outcome: "NO_HOLD", returnsSlot: false };
    const t = await this.transition(ctx, row.id, { status: "SETTLED", settledMicros: BigInt(settledMicros), settledAt: new Date() });
    if (t.transitioned) {
      await this.releaseGauge(row.tenantId, row.currency, row.amountMicros, row.requestFingerprint === null, row.createdAt);
      return { outcome: "SETTLED", returnsSlot: t.admitted };
    }
    const final = await this.prisma.scoped.spendReservation.findFirst({ where: { id: row.id } });
    if (final?.status === "SETTLED" && final.settledMicros !== null && final.settledMicros !== BigInt(settledMicros)) {
      throw new ConflictException({ message: "this call key was already settled with a different actual cost", code: "call_key_reused" });
    }
    return { outcome: alreadyOutcome(final?.status), returnsSlot: false };
  }

  /**
   * Return a hold whose call was never placed / failed / cancelled — only if
   * THIS request moves it out of ACTIVE (status-guarded, F-BC-06). Idempotent.
   */
  async release(ctx: TenantContext, idempotencyKey: string): Promise<Finalization> {
    const row = await this.prisma.scoped.spendReservation.findFirst({ where: { idempotencyKey } });
    if (!row) return { outcome: "NO_HOLD", returnsSlot: false };
    const t = await this.transition(ctx, row.id, { status: "RELEASED", releasedAt: new Date() });
    if (t.transitioned) {
      await this.releaseGauge(row.tenantId, row.currency, row.amountMicros, row.requestFingerprint === null, row.createdAt);
      return { outcome: "RELEASED", returnsSlot: t.admitted };
    }
    const final = await this.prisma.scoped.spendReservation.findFirst({ where: { id: row.id } });
    return { outcome: alreadyOutcome(final?.status), returnsSlot: false };
  }

  /**
   * TTL sweeper — a SYSTEM (cross-tenant) job: mark ACTIVE holds past their TTL
   * as EXPIRED and return each one's SPEND gauge hold. Uses the base (unscoped)
   * client because it spans tenants. Returns the tenantId of every expired hold
   * that OWNED a concurrent slot (admitted, or legacy) — one entry per hold — so
   * the caller returns exactly those slots (the FraudSweeperService does, 12R-9).
   * An un-admitted hold's slot (if any was taken before a crash) is not known to
   * exist, so it is not returned: a fail-safe over-count.
   *
   * Step 14 slice 1 (RESERVATION-RENEWAL-DESIGN §5.4): the EXPIRED transition is
   * guarded by `status = 'ACTIVE' AND expiresAt <= now` in one UPDATE, so a hold
   * finalized, or whose expiry moved past `now`, between the select and the
   * update is skipped — expired at most once, its gauge returned at most once.
   */
  async expireDue(now: Date = new Date(), batch = 500): Promise<string[]> {
    const due = await this.prisma.spendReservation.findMany({
      where: { status: "ACTIVE", expiresAt: { lte: now } },
      take: batch,
    });
    const expiredTenantIds: string[] = [];
    for (const row of due) {
      // Guarded vs concurrent settle / release AND re-checks expiry atomically (slice 1).
      const t = await this.transition({ tenantId: row.tenantId } as TenantContext, row.id, { status: "EXPIRED" }, now);
      if (t.transitioned) {
        if (t.admitted) expiredTenantIds.push(row.tenantId);
        await this.releaseGauge(row.tenantId, row.currency, row.amountMicros, row.requestFingerprint === null, row.createdAt);
      }
    }
    return expiredTenantIds;
  }

  /**
   * Lower the hot gauge for a returned hold in each window it was COUNTED in —
   * the windows containing `countedAt` (the hold's recorded createdAt), never
   * the current ones (F-S13-RR-01). Best-effort. A hold without a currency was
   * never counted. A LEGACY hold (created before the per-currency gauges,
   * recognisable by its missing fingerprint) was counted in the old per-tenant
   * key, so it is returned there.
   */
  private async releaseGauge(tenantId: string, currency: Currency | null, amountMicros: bigint, legacy: boolean, countedAt: Date): Promise<void> {
    if (currency === null) return;
    try {
      await Promise.all(
        RESERVE_PERIODS.map((p) =>
          this.redis.client.eval(DECR_LUA, 1, legacy ? `fraud:spend:${tenantId}:${p}` : spendGaugeKey(tenantId, currency, p, countedAt), String(amountMicros)),
        ),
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

/** The UTC window id containing `at`: `yyyymmdd` for DAILY, `yyyymm` for MONTHLY. */
export function utcWindowId(period: ReservePeriod, at: Date): string {
  const y = String(at.getUTCFullYear()).padStart(4, "0");
  const m = String(at.getUTCMonth() + 1).padStart(2, "0");
  return period === "DAILY" ? `${y}${m}${String(at.getUTCDate()).padStart(2, "0")}` : `${y}${m}`;
}

/** The hot reserved-spend gauge key of one tenant, currency, period and the UTC window containing `at` (F-BC-08, F-S13-RR-01). */
export function spendGaugeKey(tenantId: string, currency: Currency, period: ReservePeriod, at: Date): string {
  return `fraud:spend:${tenantId}:${currency}:${period}:${utcWindowId(period, at)}`;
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
