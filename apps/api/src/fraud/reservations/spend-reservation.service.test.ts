import { describe, it, expect, vi } from "vitest";
import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { Prisma, type SpendReservation } from "@prisma/client";
import { ReserveFailedError, SpendReservationService, secondsUntilEndOfUtcDay, secondsUntilEndOfUtcMonth, spendGaugeKey, utcWindowId } from "./spend-reservation.service";
import type { PrismaService } from "@/infra/prisma.service";
import type { RedisService } from "@/infra/redis.service";
import type { TenantContext } from "@/authz/tenant-context";

const ctx = { tenantId: "t1" } as TenantContext;

function row(over: Partial<SpendReservation> = {}): SpendReservation {
  return {
    id: "r1",
    tenantId: "t1",
    idempotencyKey: "k1",
    amountMicros: 5000n,
    settledMicros: null,
    currency: "USD",
    requestFingerprint: null,
    admittedAt: null,
    status: "ACTIVE",
    correlationId: null,
    expiresAt: new Date("2026-11-23T12:05:00.000Z"),
    settledAt: null,
    releasedAt: null,
    createdAt: new Date("2026-11-23T12:00:00.000Z"),
    updatedAt: new Date("2026-11-23T12:00:00.000Z"),
    ...over,
  };
}

interface Fakes {
  scopedFindFirst?: ReturnType<typeof vi.fn>;
  scopedCreate?: ReturnType<typeof vi.fn>;
  baseUpdate?: ReturnType<typeof vi.fn>;
  findMany?: ReturnType<typeof vi.fn>;
  updateMany?: ReturnType<typeof vi.fn>;
  baseFindFirst?: ReturnType<typeof vi.fn>;
  queryRaw?: ReturnType<typeof vi.fn>;
  mget?: ReturnType<typeof vi.fn>;
  evalFn?: ReturnType<typeof vi.fn>;
}
function makeService(f: Fakes = {}) {
  const prisma = {
    $queryRaw: f.queryRaw ?? vi.fn().mockResolvedValue([{ id: "r1" }]),
    scoped: { spendReservation: { findFirst: f.scopedFindFirst ?? vi.fn(), create: f.scopedCreate ?? vi.fn() } },
    spendReservation: {
      update: f.baseUpdate ?? vi.fn(),
      findMany: f.findMany ?? vi.fn(),
      updateMany: f.updateMany ?? vi.fn(),
      findFirst: f.baseFindFirst ?? vi.fn().mockResolvedValue({ status: "SETTLED" }),
    },
  } as unknown as PrismaService;
  const redis = { client: { mget: f.mget ?? vi.fn(), eval: f.evalFn ?? vi.fn() } } as unknown as RedisService;
  return new SpendReservationService(prisma, redis);
}

describe("SpendReservationService.readReserved", () => {
  it("returns reserved micros per period for ONE currency's gauges, defaulting missing keys to 0", async () => {
    const mget = vi.fn().mockResolvedValue(["5000", null]);
    const svc = makeService({ mget });
    expect(await svc.readReserved("t1", "EUR", new Date("2026-12-15T10:00:00.000Z"))).toEqual({ DAILY: 5000, MONTHLY: 0 });
    expect(mget).toHaveBeenCalledWith("fraud:spend:t1:EUR:DAILY:20261215", "fraud:spend:t1:EUR:MONTHLY:202612");
  });
  it("fails closed (ServiceUnavailable) when Redis is unreachable", async () => {
    const svc = makeService({ mget: vi.fn().mockRejectedValue(new Error("down")) });
    await expect(svc.readReserved("t1", "USD")).rejects.toThrow(ServiceUnavailableException);
  });
  it("never returns a negative reserved total", async () => {
    const svc = makeService({ mget: vi.fn().mockResolvedValue(["-100", "0"]) });
    expect(await svc.readReserved("t1", "USD")).toEqual({ DAILY: 0, MONTHLY: 0 });
  });
});

describe("SpendReservationService.reserve", () => {
  it("raises BOTH of the currency's window gauges in one atomic script, then creates the hold", async () => {
    const create = vi.fn().mockResolvedValue(row({ currency: "EUR" }));
    const evalFn = vi.fn().mockResolvedValue(1);
    const svc = makeService({ scopedFindFirst: vi.fn().mockResolvedValue(null), scopedCreate: create, evalFn });
    const v = await svc.reserve(ctx, { idempotencyKey: "k1", amountMicros: 5000, currency: "EUR", requestFingerprint: "a".repeat(64), ttlSeconds: 300 });
    expect(v.created).toBe(true);
    expect(v.reservation.amountMicros).toBe(5000);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ currency: "EUR", requestFingerprint: "a".repeat(64) }) }));
    expect(evalFn).toHaveBeenCalledOnce();
    const createdAt = (create.mock.calls[0][0] as { data: { createdAt: Date } }).data.createdAt;
    expect(createdAt).toBeInstanceOf(Date); // the counted-at instant is recorded on the hold (F-S13-RR-01)
    expect(evalFn.mock.calls[0].slice(1, 4)).toEqual([2, spendGaugeKey("t1", "EUR", "DAILY", createdAt), spendGaugeKey("t1", "EUR", "MONTHLY", createdAt)]);
    expect(evalFn.mock.invocationCallOrder[0]).toBeLessThan(create.mock.invocationCallOrder[0]);
  });

  it("never defaults a currency: a hold without one is stored with null and raises no gauge (F-BC-08)", async () => {
    const create = vi.fn().mockResolvedValue(row({ currency: null }));
    const evalFn = vi.fn();
    const svc = makeService({ scopedFindFirst: vi.fn().mockResolvedValue(null), scopedCreate: create, evalFn });
    const v = await svc.reserve(ctx, { idempotencyKey: "k1", amountMicros: 5000, currency: null, requestFingerprint: "f".repeat(64), ttlSeconds: 300 });
    expect(v.reservation.currency).toBeNull();
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ currency: null }) }));
    expect(evalFn).not.toHaveBeenCalled();
  });

  it("is idempotent — an existing hold for the key is returned without a second create or gauge bump", async () => {
    const create = vi.fn();
    const evalFn = vi.fn();
    const svc = makeService({ scopedFindFirst: vi.fn().mockResolvedValue(row({ amountMicros: 7000n })), scopedCreate: create, evalFn });
    const v = await svc.reserve(ctx, { idempotencyKey: "k1", amountMicros: 5000, currency: "USD", requestFingerprint: "f".repeat(64), ttlSeconds: 300 });
    expect(v.created).toBe(false);
    expect(v.reservation.amountMicros).toBe(7000);
    expect(create).not.toHaveBeenCalled();
    expect(evalFn).not.toHaveBeenCalled();
  });

  it("fails closed with nothing counted when the row id cannot be allocated", async () => {
    const evalFn = vi.fn();
    const svc = makeService({ scopedFindFirst: vi.fn().mockResolvedValue(null), queryRaw: vi.fn().mockRejectedValue(new Error("db down")), evalFn });
    await expect(svc.reserve(ctx, { idempotencyKey: "k1", amountMicros: 5000, currency: "USD", requestFingerprint: "f".repeat(64), ttlSeconds: 300 })).rejects.toThrow(
      ReserveFailedError,
    );
    expect(evalFn).not.toHaveBeenCalled();
  });

  it("fails closed with nothing created when the gauge cannot be raised", async () => {
    const create = vi.fn();
    const svc = makeService({ scopedFindFirst: vi.fn().mockResolvedValue(null), scopedCreate: create, evalFn: vi.fn().mockRejectedValue(new Error("down")) });
    await expect(svc.reserve(ctx, { idempotencyKey: "k1", amountMicros: 5000, currency: "USD", requestFingerprint: "f".repeat(64), ttlSeconds: 300 })).rejects.toThrow(ReserveFailedError);
    expect(create).not.toHaveBeenCalled();
  });

  it("a P2002 loser lowers its own increment and returns the winner's hold (created: false)", async () => {
    const err = new Prisma.PrismaClientKnownRequestError("dup", { code: "P2002", clientVersion: "6" });
    const findFirst = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(row({ amountMicros: 9000n }));
    const evalFn = vi.fn().mockResolvedValue(0);
    const svc = makeService({ scopedFindFirst: findFirst, scopedCreate: vi.fn().mockRejectedValue(err), evalFn });
    const v = await svc.reserve(ctx, { idempotencyKey: "k1", amountMicros: 5000, currency: "USD", requestFingerprint: "f".repeat(64), ttlSeconds: 300 });
    expect(v.created).toBe(false);
    expect(v.reservation.amountMicros).toBe(9000);
    expect(evalFn).toHaveBeenCalledTimes(3); // 1 atomic raise + 2 window lowers of our own 5000
    expect(evalFn.mock.calls[1][3]).toBe("5000");
  });

  it("an ambiguous create (our pre-allocated row absent on re-read) lowers its own increment and fails closed", async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const evalFn = vi.fn().mockResolvedValue(0);
    const svc = makeService({ scopedFindFirst: findFirst, baseFindFirst: vi.fn().mockResolvedValue(null), scopedCreate: vi.fn().mockRejectedValue(new Error("connection reset")), evalFn });
    await expect(svc.reserve(ctx, { idempotencyKey: "k1", amountMicros: 5000, currency: "USD", requestFingerprint: "f".repeat(64), ttlSeconds: 300 })).rejects.toThrow(
      ReserveFailedError,
    );
    expect(evalFn).toHaveBeenCalledTimes(3);
  });

  it("an ambiguous create that DID commit retires OUR row (by its pre-allocated id) with a guarded release and lowers spend once", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const evalFn = vi.fn().mockResolvedValue(0);
    const svc = makeService({
      scopedFindFirst: vi.fn().mockResolvedValue(null),
      baseFindFirst: vi.fn().mockResolvedValue({ id: "r1" }),
      scopedCreate: vi.fn().mockRejectedValue(new Error("connection reset")),
      updateMany,
      evalFn,
    });
    await expect(svc.reserve(ctx, { idempotencyKey: "k1", amountMicros: 5000, currency: "USD", requestFingerprint: "f".repeat(64), ttlSeconds: 300 })).rejects.toThrow(
      ReserveFailedError,
    );
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "r1", tenantId: "t1", status: "ACTIVE", admittedAt: null }, data: expect.objectContaining({ status: "RELEASED" }) }),
    );
    expect(evalFn).toHaveBeenCalledTimes(3);
  });

  it("an ambiguous create whose row someone else already finalized does not lower spend again", async () => {
    const evalFn = vi.fn().mockResolvedValue(0);
    const svc = makeService({ scopedFindFirst: vi.fn().mockResolvedValue(null), baseFindFirst: vi.fn().mockResolvedValue({ id: "r1" }), scopedCreate: vi.fn().mockRejectedValue(new Error("reset")), updateMany: vi.fn().mockResolvedValue({ count: 0 }), evalFn });
    await expect(svc.reserve(ctx, { idempotencyKey: "k1", amountMicros: 5000, currency: "USD", requestFingerprint: "f".repeat(64), ttlSeconds: 300 })).rejects.toThrow(
      ReserveFailedError,
    );
    expect(evalFn).toHaveBeenCalledOnce(); // only the raise
  });
});

describe("SpendReservationService.settle / release — single guarded transition (F-BC-06)", () => {
  const FP = "a".repeat(64);
  it("settle of an ADMITTED hold transitions it (guarded), records the cost, lowers spend once, and returns the slot", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const evalFn = vi.fn().mockResolvedValue(0);
    const svc = makeService({ scopedFindFirst: vi.fn().mockResolvedValue(row({ requestFingerprint: FP, admittedAt: new Date() })), updateMany, evalFn });
    expect(await svc.settle(ctx, "k1", 4200)).toEqual({ outcome: "SETTLED", returnsSlot: true });
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "r1", tenantId: "t1", status: "ACTIVE" }),
        data: expect.objectContaining({ status: "SETTLED", settledMicros: 4200n }),
      }),
    );
    expect(evalFn).toHaveBeenCalledTimes(2);
    // Lowered in the windows of the hold's recorded createdAt (2026-11-23), not today's (F-S13-RR-01).
    expect(evalFn.mock.calls.map((c) => c[2])).toEqual(["fraud:spend:t1:USD:DAILY:20261123", "fraud:spend:t1:USD:MONTHLY:202611"]);
  });

  it("releasing an UN-ADMITTED hold transitions it and lowers spend, but returns no slot", async () => {
    const updateMany = vi.fn().mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    const svc = makeService({ scopedFindFirst: vi.fn().mockResolvedValue(row({ requestFingerprint: FP })), updateMany, evalFn: vi.fn().mockResolvedValue(0) });
    expect(await svc.release(ctx, "k1")).toEqual({ outcome: "RELEASED", returnsSlot: false });
  });

  it("retries when an admit lands between the two guarded attempts", async () => {
    const updateMany = vi.fn().mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    const svc = makeService({
      scopedFindFirst: vi.fn().mockResolvedValue(row({ requestFingerprint: FP })),
      updateMany,
      baseFindFirst: vi.fn().mockResolvedValue({ status: "ACTIVE" }),
      evalFn: vi.fn().mockResolvedValue(0),
    });
    expect(await svc.release(ctx, "k1")).toEqual({ outcome: "RELEASED", returnsSlot: true });
  });

  it("a legacy hold (no fingerprint) owns its slot and is returned to the legacy per-tenant gauge key", async () => {
    const evalFn = vi.fn().mockResolvedValue(0);
    const svc = makeService({ scopedFindFirst: vi.fn().mockResolvedValue(row()), updateMany: vi.fn().mockResolvedValue({ count: 1 }), evalFn });
    expect(await svc.release(ctx, "k1")).toEqual({ outcome: "RELEASED", returnsSlot: true });
    expect(evalFn.mock.calls.map((c) => c[2])).toEqual(["fraud:spend:t1:DAILY", "fraud:spend:t1:MONTHLY"]);
  });

  it("settle that loses the race (both guards matched nothing) reports ALREADY_* and lowers nothing", async () => {
    const evalFn = vi.fn();
    const findFirst = vi.fn().mockResolvedValueOnce(row()).mockResolvedValueOnce(row({ status: "RELEASED" }));
    const svc = makeService({ scopedFindFirst: findFirst, updateMany: vi.fn().mockResolvedValue({ count: 0 }), baseFindFirst: vi.fn().mockResolvedValue({ status: "RELEASED" }), evalFn });
    expect(await svc.settle(ctx, "k1", 100)).toEqual({ outcome: "ALREADY_RELEASED", returnsSlot: false });
    expect(evalFn).not.toHaveBeenCalled();
  });

  it("a settle retry with the same cost is ALREADY_SETTLED; with a different cost it is 409 call_key_reused", async () => {
    const settled = row({ status: "SETTLED", settledMicros: 100n });
    const same = makeService({ scopedFindFirst: vi.fn().mockResolvedValue(settled), updateMany: vi.fn().mockResolvedValue({ count: 0 }) });
    expect((await same.settle(ctx, "k1", 100)).outcome).toBe("ALREADY_SETTLED");
    const diff = makeService({ scopedFindFirst: vi.fn().mockResolvedValue(settled), updateMany: vi.fn().mockResolvedValue({ count: 0 }) });
    await expect(diff.settle(ctx, "k1", 999)).rejects.toThrow(ConflictException);
  });

  it("settle after the sweeper expired the hold is ALREADY_EXPIRED", async () => {
    const svc = makeService({
      scopedFindFirst: vi.fn().mockResolvedValue(row({ status: "EXPIRED" })),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      baseFindFirst: vi.fn().mockResolvedValue({ status: "EXPIRED" }),
    });
    expect((await svc.settle(ctx, "k1", 1)).outcome).toBe("ALREADY_EXPIRED");
  });

  it("release of an absent hold is NO_HOLD and touches nothing", async () => {
    const updateMany = vi.fn();
    const svc = makeService({ scopedFindFirst: vi.fn().mockResolvedValue(null), updateMany });
    expect(await svc.release(ctx, "missing")).toEqual({ outcome: "NO_HOLD", returnsSlot: false });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("releasing a currency-less hold lowers no spend gauge (it was never counted)", async () => {
    const evalFn = vi.fn();
    const svc = makeService({ scopedFindFirst: vi.fn().mockResolvedValue(row({ currency: null, requestFingerprint: FP })), updateMany: vi.fn().mockResolvedValue({ count: 1 }), evalFn });
    expect((await svc.release(ctx, "k1")).outcome).toBe("RELEASED");
    expect(evalFn).not.toHaveBeenCalled();
  });

  it("a gauge error on release is swallowed (the transition already happened)", async () => {
    const svc = makeService({
      scopedFindFirst: vi.fn().mockResolvedValue(row()),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      evalFn: vi.fn().mockRejectedValue(new Error("down")),
    });
    await expect(svc.release(ctx, "k1")).resolves.toMatchObject({ outcome: "RELEASED" });
  });
});

describe("SpendReservationService.admit", () => {
  it("admits only an ACTIVE, not-yet-admitted hold of the tenant", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const svc = makeService({ updateMany });
    expect(await svc.admit(ctx, "r1")).toBe(true);
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "r1", tenantId: "t1", status: "ACTIVE", admittedAt: null } }));
  });
  it("reports false when the hold was finalized first", async () => {
    const svc = makeService({ updateMany: vi.fn().mockResolvedValue({ count: 0 }) });
    expect(await svc.admit(ctx, "r1")).toBe(false);
  });
});

describe("SpendReservationService.expireDue", () => {
  it("expires overdue ACTIVE holds across tenants and returns each one's gauge hold", async () => {
    const findMany = vi.fn().mockResolvedValue([row({ id: "a", tenantId: "t1", amountMicros: 1000n }), row({ id: "b", tenantId: "t2", amountMicros: 2000n })]);
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const evalFn = vi.fn().mockResolvedValue(0);
    const svc = makeService({ findMany, updateMany, evalFn });
    expect(await svc.expireDue(new Date())).toEqual(["t1", "t2"]); // one tenantId per expired hold
    expect(evalFn).toHaveBeenCalledTimes(4); // 2 rows × 2 periods
  });

  it("returns a slot only for expired holds that owned one (admitted / legacy), never for an un-admitted hold", async () => {
    const findMany = vi.fn().mockResolvedValue([row({ id: "adm", tenantId: "t1", requestFingerprint: "a".repeat(64), admittedAt: new Date() }), row({ id: "pend", tenantId: "t2", requestFingerprint: "b".repeat(64) })]);
    const updateMany = vi.fn().mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    const svc = makeService({ findMany, updateMany, evalFn: vi.fn().mockResolvedValue(0) });
    expect(await svc.expireDue(new Date())).toEqual(["t1"]);
  });

  it("lowers no gauge for an expired currency-less hold", async () => {
    const evalFn = vi.fn();
    const svc = makeService({ findMany: vi.fn().mockResolvedValue([row({ currency: null })]), updateMany: vi.fn().mockResolvedValue({ count: 1 }), evalFn });
    expect(await svc.expireDue(new Date())).toEqual(["t1"]);
    expect(evalFn).not.toHaveBeenCalled();
  });

  it("does not count (or refund) a hold a concurrent settle already claimed", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 0 });
    const evalFn = vi.fn();
    const svc = makeService({ findMany: vi.fn().mockResolvedValue([row()]), updateMany, evalFn });
    expect(await svc.expireDue(new Date())).toEqual([]);
    expect(evalFn).not.toHaveBeenCalled();
  });
});

describe("SpendReservationService.expireDue — atomic expiry re-check (Step 14 slice 1)", () => {
  const NOW = new Date("2026-11-23T12:10:00.000Z");

  it("guards BOTH transition attempts with status = ACTIVE AND expiresAt <= now in the update itself", async () => {
    const updateMany = vi.fn().mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    const svc = makeService({ findMany: vi.fn().mockResolvedValue([row({ requestFingerprint: "a".repeat(64) })]), updateMany, evalFn: vi.fn().mockResolvedValue(0) });
    await svc.expireDue(NOW);
    expect(updateMany).toHaveBeenCalledTimes(2);
    for (const [arg] of updateMany.mock.calls) {
      expect(arg.where).toMatchObject({ id: "r1", tenantId: "t1", status: "ACTIVE", expiresAt: { lte: NOW } });
      expect(arg.data).toEqual({ status: "EXPIRED" });
    }
  });

  it("a hold whose expiry moved past now after the select is NOT expired, returns no slot and lowers no gauge", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 0 });
    const evalFn = vi.fn();
    const baseFindFirst = vi.fn().mockResolvedValue({ status: "ACTIVE", expiresAt: new Date("2026-11-23T18:00:00.000Z") });
    const svc = makeService({ findMany: vi.fn().mockResolvedValue([row({ admittedAt: new Date() })]), updateMany, baseFindFirst, evalFn });
    expect(await svc.expireDue(NOW)).toEqual([]);
    expect(evalFn).not.toHaveBeenCalled();
    expect(updateMany).toHaveBeenCalledTimes(2); // no retry loop: the hold is simply no longer due
  });

  it("a still-due hold that an admit raced between the two attempts is retried and expired once", async () => {
    const updateMany = vi.fn().mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    const evalFn = vi.fn().mockResolvedValue(0);
    const baseFindFirst = vi.fn().mockResolvedValue({ status: "ACTIVE", expiresAt: new Date("2026-11-23T12:05:00.000Z") });
    const svc = makeService({ findMany: vi.fn().mockResolvedValue([row({ requestFingerprint: "a".repeat(64) })]), updateMany, baseFindFirst, evalFn });
    expect(await svc.expireDue(NOW)).toEqual(["t1"]);
    expect(evalFn).toHaveBeenCalledTimes(2); // released once (2 periods)
  });

  it("settle and release carry no expiry guard (a caller may finalize an overdue hold)", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const svc = makeService({ scopedFindFirst: vi.fn().mockResolvedValue(row()), updateMany, evalFn: vi.fn().mockResolvedValue(0) });
    await svc.settle(ctx, "k1", 100);
    await svc.release(ctx, "k1");
    for (const [arg] of updateMany.mock.calls) expect(arg.where).not.toHaveProperty("expiresAt");
  });
});

describe("window ids and gauge keys (UTC, F-S13-RR-01)", () => {
  it("stamps DAILY with yyyymmdd and MONTHLY with yyyymm of the UTC instant", () => {
    expect(utcWindowId("DAILY", new Date("2026-12-15T23:59:59.999Z"))).toBe("20261215");
    expect(utcWindowId("DAILY", new Date("2026-12-16T00:00:00.000Z"))).toBe("20261216");
    expect(utcWindowId("MONTHLY", new Date("2026-12-31T23:59:59.999Z"))).toBe("202612");
    expect(utcWindowId("MONTHLY", new Date("2027-01-01T00:00:00.000Z"))).toBe("202701");
  });
  it("uses UTC, not the host's local time zone", () => {
    // 2026-12-16T02:00+05:30 is still 2026-12-15 in UTC.
    expect(utcWindowId("DAILY", new Date("2026-12-16T02:00:00.000+05:30"))).toBe("20261215");
  });
  it("builds the per-tenant, per-currency, per-window key", () => {
    expect(spendGaugeKey("t1", "EUR", "DAILY", new Date("2026-02-03T04:05:06.000Z"))).toBe("fraud:spend:t1:EUR:DAILY:20260203");
    expect(spendGaugeKey("t1", "EUR", "MONTHLY", new Date("2026-02-03T04:05:06.000Z"))).toBe("fraud:spend:t1:EUR:MONTHLY:202602");
  });
});

describe("window-remaining helpers (UTC)", () => {
  it("counts whole seconds to the next UTC midnight", () => {
    expect(secondsUntilEndOfUtcDay(new Date("2026-11-23T23:00:00.000Z"))).toBe(3600);
  });
  it("counts whole seconds to the first instant of the next UTC month", () => {
    expect(secondsUntilEndOfUtcMonth(new Date("2026-11-30T23:00:00.000Z"))).toBe(3600);
  });
  it("never returns less than one second", () => {
    expect(secondsUntilEndOfUtcDay(new Date("2026-11-23T23:59:59.900Z"))).toBeGreaterThanOrEqual(1);
  });
});
