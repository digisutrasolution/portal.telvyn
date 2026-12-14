import { describe, it, expect, vi } from "vitest";
import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { Prisma, type SpendReservation } from "@prisma/client";
import { SpendReservationService, secondsUntilEndOfUtcDay, secondsUntilEndOfUtcMonth } from "./spend-reservation.service";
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
  mget?: ReturnType<typeof vi.fn>;
  evalFn?: ReturnType<typeof vi.fn>;
}
function makeService(f: Fakes = {}) {
  const prisma = {
    scoped: { spendReservation: { findFirst: f.scopedFindFirst ?? vi.fn(), create: f.scopedCreate ?? vi.fn() } },
    spendReservation: { update: f.baseUpdate ?? vi.fn(), findMany: f.findMany ?? vi.fn(), updateMany: f.updateMany ?? vi.fn() },
  } as unknown as PrismaService;
  const redis = { client: { mget: f.mget ?? vi.fn(), eval: f.evalFn ?? vi.fn() } } as unknown as RedisService;
  return new SpendReservationService(prisma, redis);
}

describe("SpendReservationService.readReserved", () => {
  it("returns reserved micros per period for ONE currency's gauges, defaulting missing keys to 0", async () => {
    const mget = vi.fn().mockResolvedValue(["5000", null]);
    const svc = makeService({ mget });
    expect(await svc.readReserved("t1", "EUR")).toEqual({ DAILY: 5000, MONTHLY: 0 });
    expect(mget).toHaveBeenCalledWith("fraud:spend:t1:EUR:DAILY", "fraud:spend:t1:EUR:MONTHLY");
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
  it("creates a durable hold in the given currency and raises both of that currency's window gauges", async () => {
    const create = vi.fn().mockResolvedValue(row({ currency: "EUR" }));
    const evalFn = vi.fn().mockResolvedValue(5000);
    const svc = makeService({ scopedFindFirst: vi.fn().mockResolvedValue(null), scopedCreate: create, evalFn });
    const v = await svc.reserve(ctx, { idempotencyKey: "k1", amountMicros: 5000, currency: "EUR", requestFingerprint: "a".repeat(64), ttlSeconds: 300 });
    expect(v.created).toBe(true);
    expect(v.reservation.amountMicros).toBe(5000);
    expect(v.reservation.status).toBe("ACTIVE");
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ currency: "EUR", requestFingerprint: "a".repeat(64) }) }));
    expect(evalFn).toHaveBeenCalledTimes(2); // DAILY + MONTHLY
    expect(evalFn.mock.calls.map((c) => c[2])).toEqual(["fraud:spend:t1:EUR:DAILY", "fraud:spend:t1:EUR:MONTHLY"]);
  });

  it("never defaults a currency: a hold without one is stored with null and raises no gauge (F-BC-08)", async () => {
    const create = vi.fn().mockResolvedValue(row({ currency: null }));
    const evalFn = vi.fn();
    const svc = makeService({ scopedFindFirst: vi.fn().mockResolvedValue(null), scopedCreate: create, evalFn });
    const v = await svc.reserve(ctx, { idempotencyKey: "k1", amountMicros: 5000, currency: null, ttlSeconds: 300 });
    expect(v.reservation.currency).toBeNull();
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ currency: null }) }));
    expect(evalFn).not.toHaveBeenCalled();
  });

  it("is idempotent — an existing hold for the key is returned without a second create or gauge bump", async () => {
    const create = vi.fn();
    const evalFn = vi.fn();
    const svc = makeService({ scopedFindFirst: vi.fn().mockResolvedValue(row({ amountMicros: 7000n })), scopedCreate: create, evalFn });
    const v = await svc.reserve(ctx, { idempotencyKey: "k1", amountMicros: 5000, currency: "USD", ttlSeconds: 300 });
    expect(v.created).toBe(false);
    expect(v.reservation.amountMicros).toBe(7000);
    expect(create).not.toHaveBeenCalled();
    expect(evalFn).not.toHaveBeenCalled();
  });

  it("fails closed — undoes the hold (guarded RELEASED) and throws when the gauge cannot be raised", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const svc = makeService({
      scopedFindFirst: vi.fn().mockResolvedValue(null),
      scopedCreate: vi.fn().mockResolvedValue(row()),
      updateMany,
      evalFn: vi.fn().mockRejectedValue(new Error("down")),
    });
    await expect(svc.reserve(ctx, { idempotencyKey: "k1", amountMicros: 5000, currency: "USD", ttlSeconds: 300 })).rejects.toThrow(ServiceUnavailableException);
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ status: "ACTIVE", tenantId: "t1" }), data: expect.objectContaining({ status: "RELEASED" }) }),
    );
  });

  it("returns the winner's hold when it loses a unique-key race (P2002)", async () => {
    const err = new Prisma.PrismaClientKnownRequestError("dup", { code: "P2002", clientVersion: "6" });
    const findFirst = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(row({ amountMicros: 9000n }));
    const svc = makeService({ scopedFindFirst: findFirst, scopedCreate: vi.fn().mockRejectedValue(err), evalFn: vi.fn() });
    const v = await svc.reserve(ctx, { idempotencyKey: "k1", amountMicros: 5000, currency: "USD", ttlSeconds: 300 });
    expect(v.created).toBe(false); // the loser must take no further side effect
    expect(v.reservation.amountMicros).toBe(9000);
  });
});

describe("SpendReservationService.settle / release — single guarded transition (F-BC-06)", () => {
  it("settle transitions an ACTIVE hold with a status guard, records the cost, lowers the gauge once", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const evalFn = vi.fn().mockResolvedValue(0);
    const svc = makeService({ scopedFindFirst: vi.fn().mockResolvedValue(row()), updateMany, evalFn });
    expect(await svc.settle(ctx, "k1", 4200)).toBe("SETTLED");
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "r1", tenantId: "t1", status: "ACTIVE" }),
        data: expect.objectContaining({ status: "SETTLED", settledMicros: 4200n }),
      }),
    );
    expect(evalFn).toHaveBeenCalledTimes(2);
  });

  it("settle that loses the race (guard matched nothing) reports ALREADY_* and lowers no gauge", async () => {
    const evalFn = vi.fn();
    const findFirst = vi.fn().mockResolvedValueOnce(row()).mockResolvedValueOnce(row({ status: "RELEASED" }));
    const svc = makeService({ scopedFindFirst: findFirst, updateMany: vi.fn().mockResolvedValue({ count: 0 }), evalFn });
    expect(await svc.settle(ctx, "k1", 100)).toBe("ALREADY_RELEASED");
    expect(evalFn).not.toHaveBeenCalled();
  });

  it("a settle retry with the same cost is ALREADY_SETTLED; with a different cost it is 409 CALL_KEY_REUSED", async () => {
    const settled = row({ status: "SETTLED", settledMicros: 100n });
    const same = makeService({ scopedFindFirst: vi.fn().mockResolvedValue(settled), updateMany: vi.fn().mockResolvedValue({ count: 0 }) });
    expect(await same.settle(ctx, "k1", 100)).toBe("ALREADY_SETTLED");
    const diff = makeService({ scopedFindFirst: vi.fn().mockResolvedValue(settled), updateMany: vi.fn().mockResolvedValue({ count: 0 }) });
    await expect(diff.settle(ctx, "k1", 999)).rejects.toThrow(ConflictException);
  });

  it("settle after the sweeper expired the hold is ALREADY_EXPIRED", async () => {
    const svc = makeService({ scopedFindFirst: vi.fn().mockResolvedValue(row({ status: "EXPIRED" })), updateMany: vi.fn().mockResolvedValue({ count: 0 }) });
    expect(await svc.settle(ctx, "k1", 1)).toBe("ALREADY_EXPIRED");
  });

  it("release transitions an ACTIVE hold with a status guard and lowers the gauge once", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const evalFn = vi.fn().mockResolvedValue(0);
    const svc = makeService({ scopedFindFirst: vi.fn().mockResolvedValue(row()), updateMany, evalFn });
    expect(await svc.release(ctx, "k1")).toBe("RELEASED");
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ status: "ACTIVE" }), data: expect.objectContaining({ status: "RELEASED" }) }),
    );
    expect(evalFn).toHaveBeenCalledTimes(2);
  });

  it("release of an absent hold is NO_HOLD and touches nothing", async () => {
    const updateMany = vi.fn();
    const svc = makeService({ scopedFindFirst: vi.fn().mockResolvedValue(null), updateMany });
    expect(await svc.release(ctx, "missing")).toBe("NO_HOLD");
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("releasing a currency-less hold transitions it but lowers no gauge (it was never counted)", async () => {
    const evalFn = vi.fn();
    const svc = makeService({ scopedFindFirst: vi.fn().mockResolvedValue(row({ currency: null })), updateMany: vi.fn().mockResolvedValue({ count: 1 }), evalFn });
    expect(await svc.release(ctx, "k1")).toBe("RELEASED");
    expect(evalFn).not.toHaveBeenCalled();
  });

  it("a gauge error on release is swallowed (the transition already happened)", async () => {
    const svc = makeService({
      scopedFindFirst: vi.fn().mockResolvedValue(row()),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      evalFn: vi.fn().mockRejectedValue(new Error("down")),
    });
    await expect(svc.release(ctx, "k1")).resolves.toBe("RELEASED");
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
