import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpendReservation } from "@prisma/client";
import { SpendReservationService } from "./spend-reservation.service";
import type { PrismaService } from "@/infra/prisma.service";
import type { RedisService } from "@/infra/redis.service";
import type { TenantContext } from "@/authz/tenant-context";

/*
 * F-S13-RR-01 — the spend gauge must be lowered in the window(s) a hold was
 * COUNTED in, never in whatever window is current when the hold is finalized.
 *
 * These tests drive the real SpendReservationService against two in-memory
 * fakes under a fake clock:
 *  - a Redis fake with per-key TTL (driven by Date.now()) that models the two
 *    gauge scripts: the 2-key script INCRBYs both keys and sets the TTL on first
 *    hit; the 1-key script DECRBYs with a floor at zero. When the script guards
 *    on EXISTS, a missing key is left absent (as Redis would) — otherwise DECRBY
 *    creates it, exactly as Redis does.
 *  - a Prisma fake holding SpendReservation rows, honouring the status-guarded
 *    updateMany predicates the service relies on (F-BC-06).
 */

type Entry = { value: number; expiresAt: number | null };

class FakeRedis {
  readonly store = new Map<string, Entry>();

  private live(key: string): Entry | undefined {
    const e = this.store.get(key);
    if (e && e.expiresAt !== null && e.expiresAt <= Date.now()) {
      this.store.delete(key);
      return undefined;
    }
    return e;
  }

  get(key: string): number | null {
    const e = this.live(key);
    return e ? e.value : null;
  }

  ttlSeconds(key: string): number {
    const e = this.live(key);
    if (!e) return -2;
    if (e.expiresAt === null) return -1;
    return Math.ceil((e.expiresAt - Date.now()) / 1000);
  }

  keys(): string[] {
    return [...this.store.keys()].filter((k) => this.live(k) !== undefined);
  }

  readonly client = {
    mget: vi.fn(async (...keys: string[]) => keys.map((k) => (this.get(k) === null ? null : String(this.get(k))))),
    eval: vi.fn(async (script: string, numKeys: number, ...rest: string[]) => {
      const keys = rest.slice(0, numKeys);
      const argv = rest.slice(numKeys);
      if (numKeys === 2) {
        keys.forEach((k, i) => {
          const e = this.live(k) ?? { value: 0, expiresAt: null };
          e.value += Number(argv[0]);
          if (e.expiresAt === null) e.expiresAt = Date.now() + Number(argv[i + 1]) * 1000;
          this.store.set(k, e);
        });
        return 1;
      }
      const k = keys[0];
      const existing = this.live(k);
      if (!existing && /exists/.test(script)) return 0;
      const e = existing ?? { value: 0, expiresAt: null };
      e.value -= Number(argv[0]);
      if (e.value < 0) {
        // The pre-fix script used SET (drops the TTL); the fixed one INCRBYs back (keeps it).
        e.value = 0;
        if (/'set'/.test(script)) e.expiresAt = null;
      }
      this.store.set(k, e);
      return e.value;
    }),
  };
}

type Where = Record<string, unknown> & { OR?: Where[] };

function matches(r: SpendReservation, where: Where): boolean {
  for (const [k, v] of Object.entries(where)) {
    if (k === "OR") {
      if (!(v as Where[]).some((w) => matches(r, w))) return false;
      continue;
    }
    if (k === "expiresAt") {
      if (!(r.expiresAt.getTime() <= (v as { lte: Date }).lte.getTime())) return false;
      continue;
    }
    const actual = (r as unknown as Record<string, unknown>)[k];
    if (v !== null && typeof v === "object" && "not" in (v as object)) {
      if (actual === (v as { not: unknown }).not) return false;
      continue;
    }
    if (actual !== v) return false;
  }
  return true;
}

class FakePrisma {
  readonly rows = new Map<string, SpendReservation>();
  private seq = 0;

  private readonly model = {
    findFirst: vi.fn(async ({ where }: { where: Where }) => [...this.rows.values()].find((r) => matches(r, where)) ?? null),
    findMany: vi.fn(async ({ where, take }: { where: Where; take: number }) => [...this.rows.values()].filter((r) => matches(r, where)).slice(0, take)),
    updateMany: vi.fn(async ({ where, data }: { where: Where; data: Partial<SpendReservation> }) => {
      const hit = [...this.rows.values()].filter((r) => matches(r, where));
      for (const r of hit) this.rows.set(r.id, { ...r, ...data });
      return { count: hit.length };
    }),
    create: vi.fn(async ({ data }: { data: Partial<SpendReservation> & { id: string; tenantId: string; idempotencyKey: string } }) => {
      const now = new Date();
      const r: SpendReservation = {
        settledMicros: null,
        currency: null,
        requestFingerprint: null,
        admittedAt: null,
        status: "ACTIVE",
        correlationId: null,
        settledAt: null,
        releasedAt: null,
        createdAt: now, // DB default when the caller does not set it
        updatedAt: now,
        amountMicros: 0n,
        expiresAt: now,
        ...data,
      } as SpendReservation;
      this.rows.set(r.id, r);
      return r;
    }),
  };

  readonly client = {
    $queryRaw: vi.fn(async () => [{ id: `r${++this.seq}` }]),
    scoped: { spendReservation: this.model },
    spendReservation: this.model,
  };
}

const T = "t1";
const ctx = { tenantId: T } as TenantContext;
const FP = "f".repeat(64);

function setup() {
  const redis = new FakeRedis();
  const prisma = new FakePrisma();
  const svc = new SpendReservationService(prisma.client as unknown as PrismaService, redis as unknown as RedisService);
  return { redis, prisma, svc };
}

async function hold(svc: SpendReservationService, key: string, amountMicros: number, ttlSeconds = 6 * 3600) {
  const r = await svc.reserve(ctx, { idempotencyKey: key, amountMicros, currency: "USD", requestFingerprint: FP, ttlSeconds });
  expect(r.created).toBe(true);
  expect(await svc.admit(ctx, r.reservation.id)).toBe(true);
  return r.reservation;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("F-S13-RR-01: spend gauge release lands in the window the hold was counted in", () => {
  it("UTC midnight: a hold reserved on day D and released on D+1 does not under-count D+1", async () => {
    const { svc } = setup();
    vi.setSystemTime(new Date("2026-12-15T23:59:00.000Z"));
    await hold(svc, "old", 5000);
    vi.setSystemTime(new Date("2026-12-16T00:01:00.000Z"));
    await hold(svc, "new", 3000);
    expect((await svc.readReserved(T, "USD")).DAILY).toBe(3000);

    expect((await svc.release(ctx, "old")).outcome).toBe("RELEASED");

    // D+1 still carries exactly the D+1 hold: the old hold was never counted here.
    expect((await svc.readReserved(T, "USD")).DAILY).toBe(3000);
    // Same month: the MONTHLY window counted both and now carries only the live one.
    expect((await svc.readReserved(T, "USD")).MONTHLY).toBe(3000);
  });

  it("UTC month boundary: settle after the roll lowers the OLD month, not the new one", async () => {
    const { svc } = setup();
    vi.setSystemTime(new Date("2026-12-31T23:58:00.000Z"));
    await hold(svc, "dec", 7000);
    vi.setSystemTime(new Date("2027-01-01T00:02:00.000Z"));
    await hold(svc, "jan", 2000);

    expect((await svc.settle(ctx, "dec", 6500)).outcome).toBe("SETTLED");

    const now = await svc.readReserved(T, "USD");
    expect(now.DAILY).toBe(2000);
    expect(now.MONTHLY).toBe(2000);
  });

  it("mid-month day roll: release lowers the old DAILY (expired) and the shared MONTHLY window", async () => {
    const { svc } = setup();
    vi.setSystemTime(new Date("2026-12-15T23:59:30.000Z"));
    await hold(svc, "a", 4000);
    vi.setSystemTime(new Date("2026-12-16T00:00:30.000Z"));
    await hold(svc, "b", 1000);
    expect(await svc.readReserved(T, "USD")).toEqual({ DAILY: 1000, MONTHLY: 5000 });

    await svc.release(ctx, "a");
    expect(await svc.readReserved(T, "USD")).toEqual({ DAILY: 1000, MONTHLY: 1000 });
  });

  it("within one window the release still lowers the gauge (no regression)", async () => {
    const { svc } = setup();
    vi.setSystemTime(new Date("2026-12-15T10:00:00.000Z"));
    await hold(svc, "a", 4000);
    await hold(svc, "b", 1000);
    await svc.release(ctx, "a");
    expect(await svc.readReserved(T, "USD")).toEqual({ DAILY: 1000, MONTHLY: 1000 });
  });

  it("duplicate release / settle retries after the roll lower nothing a second time", async () => {
    const { svc } = setup();
    vi.setSystemTime(new Date("2026-12-15T23:59:00.000Z"));
    await hold(svc, "old", 5000);
    await hold(svc, "same-day", 500);
    vi.setSystemTime(new Date("2026-12-16T00:01:00.000Z"));
    await hold(svc, "new", 3000);

    expect((await svc.settle(ctx, "old", 4000)).outcome).toBe("SETTLED");
    expect((await svc.settle(ctx, "old", 4000)).outcome).toBe("ALREADY_SETTLED"); // lost-response retry
    expect((await svc.release(ctx, "old")).outcome).toBe("ALREADY_SETTLED");

    expect(await svc.readReserved(T, "USD")).toEqual({ DAILY: 3000, MONTHLY: 3500 });
  });

  it("concurrent release vs sweeper after the roll: exactly one finalizer lowers, and only the counted windows", async () => {
    const { svc } = setup();
    vi.setSystemTime(new Date("2026-12-15T23:00:00.000Z"));
    await hold(svc, "old", 5000, 3600); // expires 2026-12-16T00:00Z
    vi.setSystemTime(new Date("2026-12-16T00:30:00.000Z"));
    await hold(svc, "new", 3000);

    const [rel, swept] = await Promise.all([svc.release(ctx, "old"), svc.expireDue(new Date())]);
    const releasedBy = (rel.outcome === "RELEASED" ? 1 : 0) + swept.length;
    expect(releasedBy).toBe(1);

    expect(await svc.readReserved(T, "USD")).toEqual({ DAILY: 3000, MONTHLY: 3000 });
  });

  it("sweeper expiring a hold after the roll lowers its own windows, not the current day", async () => {
    const { svc } = setup();
    vi.setSystemTime(new Date("2026-12-15T22:00:00.000Z"));
    await hold(svc, "old", 5000, 3 * 3600);
    vi.setSystemTime(new Date("2026-12-16T01:30:00.000Z"));
    await hold(svc, "new", 3000);

    expect(await svc.expireDue(new Date())).toEqual([T]);
    expect(await svc.readReserved(T, "USD")).toEqual({ DAILY: 3000, MONTHLY: 3000 });
  });

  it("releasing into an expired window key leaves no key behind (no TTL-less garbage)", async () => {
    const { svc, redis } = setup();
    vi.setSystemTime(new Date("2026-12-15T23:59:00.000Z"));
    await hold(svc, "old", 5000);
    vi.setSystemTime(new Date("2026-12-16T02:00:00.000Z")); // past the window's end + grace
    await svc.release(ctx, "old");

    // The expired DAILY window key is not recreated; every key that remains carries a TTL.
    for (const k of redis.keys()) expect(redis.ttlSeconds(k)).toBeGreaterThan(0);
    expect(redis.keys().some((k) => k.includes(":DAILY"))).toBe(false);
  });

  it("an ambiguous create that straddles midnight lowers its own (pre-midnight) increment, not the new day", async () => {
    const { svc, prisma } = setup();
    vi.setSystemTime(new Date("2026-12-16T00:00:30.000Z"));
    await hold(svc, "new", 3000);
    vi.setSystemTime(new Date("2026-12-15T23:59:59.900Z")); // a second instance whose reserve starts just before 00:00
    prisma.client.scoped.spendReservation.create.mockImplementationOnce(async () => {
      vi.setSystemTime(new Date("2026-12-16T00:00:01.000Z"));
      throw new Error("connection reset"); // never committed
    });
    await expect(svc.reserve(ctx, { idempotencyKey: "amb", amountMicros: 5000, currency: "USD", requestFingerprint: FP, ttlSeconds: 60 })).rejects.toThrow();
    expect(await svc.readReserved(T, "USD")).toEqual({ DAILY: 3000, MONTHLY: 3000 });
  });

  it("the post-commit check can read the windows a hold was counted in (readReserved at its createdAt)", async () => {
    const { svc } = setup();
    vi.setSystemTime(new Date("2026-12-15T23:59:59.000Z"));
    const h = await hold(svc, "a", 4000);
    vi.setSystemTime(new Date("2026-12-16T00:00:01.000Z"));
    expect((await svc.readReserved(T, "USD", h.createdAt)).DAILY).toBe(4000);
    expect((await svc.readReserved(T, "USD")).DAILY).toBe(0);
  });

  it("the floor at zero keeps the window key's TTL", async () => {
    const { svc, redis } = setup();
    vi.setSystemTime(new Date("2026-12-15T10:00:00.000Z"));
    await hold(svc, "a", 1000);
    const dailyKey = redis.keys().find((k) => k.includes(":DAILY"))!;
    // Simulate a drifted (under-stated) gauge, then release: floored at 0, TTL intact.
    redis.store.get(dailyKey)!.value = 10;
    await svc.release(ctx, "a");
    expect(redis.get(dailyKey)).toBe(0);
    expect(redis.ttlSeconds(dailyKey)).toBeGreaterThan(0);
  });
});

/*
 * Step 14 slice 1 (RESERVATION-RENEWAL-DESIGN §5.4, ADR-0033 Q12): the sweeper's
 * EXPIRED transition re-checks `expiresAt <= now` in the guarded update itself.
 * The select → update gap is reproduced by mutating the stored row right after
 * the sweeper's select returned (the returned rows stay stale, as a real
 * read-then-write would see them).
 */
describe("Step 14 slice 1: sweeper expiry re-check is atomic with the transition", () => {
  type FindMany = (args: { where: Where; take: number }) => Promise<SpendReservation[]>;
  function afterSelect(prisma: FakePrisma, hook: () => Promise<void> | void): void {
    const model = prisma.client.spendReservation;
    const original = model.findMany.getMockImplementation() as FindMany;
    model.findMany.mockImplementationOnce(async (args: { where: Where; take: number }) => {
      const rows = await original(args);
      await hook();
      return rows;
    });
  }

  it("expiry moved between select and update → not expired, gauge unchanged", async () => {
    const { svc, prisma } = setup();
    vi.setSystemTime(new Date("2026-12-15T10:00:00.000Z"));
    const h = await hold(svc, "moved", 5000, 60);
    vi.setSystemTime(new Date("2026-12-15T10:05:00.000Z")); // past the 60 s TTL
    afterSelect(prisma, () => {
      const r = prisma.rows.get(h.id)!;
      prisma.rows.set(h.id, { ...r, expiresAt: new Date("2026-12-15T11:00:00.000Z") }); // moved after selection
    });

    expect(await svc.expireDue(new Date())).toEqual([]);
    expect(prisma.rows.get(h.id)!.status).toBe("ACTIVE");
    expect(await svc.readReserved(T, "USD")).toEqual({ DAILY: 5000, MONTHLY: 5000 });
    // Two guarded attempts and one re-read; no retry loop on a hold that is simply no longer due.
    expect(prisma.client.spendReservation.updateMany.mock.calls.filter(([a]) => a.data.status === "EXPIRED")).toHaveLength(2);
  });

  it("finalized between select and update → the sweeper does not expire it or lower its gauge again", async () => {
    const { svc, prisma } = setup();
    vi.setSystemTime(new Date("2026-12-15T10:00:00.000Z"));
    await hold(svc, "live", 3000);
    const h = await hold(svc, "fin", 5000, 60);
    vi.setSystemTime(new Date("2026-12-15T10:05:00.000Z"));
    afterSelect(prisma, async () => {
      expect((await svc.settle(ctx, "fin", 4000)).outcome).toBe("SETTLED"); // lowers its 5000 once
    });

    expect(await svc.expireDue(new Date())).toEqual([]);
    expect(prisma.rows.get(h.id)!.status).toBe("SETTLED");
    expect(await svc.readReserved(T, "USD")).toEqual({ DAILY: 3000, MONTHLY: 3000 });
  });

  it("a genuinely expired hold is expired once and its gauge released once, even when the sweeper runs twice", async () => {
    const { svc, prisma } = setup();
    vi.setSystemTime(new Date("2026-12-15T10:00:00.000Z"));
    await hold(svc, "live", 3000);
    const h = await hold(svc, "due", 5000, 60);
    vi.setSystemTime(new Date("2026-12-15T10:05:00.000Z"));

    expect(await svc.expireDue(new Date())).toEqual([T]);
    expect(await svc.expireDue(new Date())).toEqual([]); // idempotent: nothing left to expire
    expect(prisma.rows.get(h.id)!.status).toBe("EXPIRED");
    // The live hold's 3000 is intact: a second release of the 5000 would floor the gauge at 0.
    expect(await svc.readReserved(T, "USD")).toEqual({ DAILY: 3000, MONTHLY: 3000 });
  });

  it("two overlapping sweeps that selected the same due hold expire it exactly once", async () => {
    const { svc } = setup();
    vi.setSystemTime(new Date("2026-12-15T10:00:00.000Z"));
    await hold(svc, "live", 3000);
    await hold(svc, "due", 5000, 60);
    vi.setSystemTime(new Date("2026-12-15T10:05:00.000Z"));

    const [a, b] = await Promise.all([svc.expireDue(new Date()), svc.expireDue(new Date())]);
    expect(a.length + b.length).toBe(1);
    expect(await svc.readReserved(T, "USD")).toEqual({ DAILY: 3000, MONTHLY: 3000 });
  });
});
