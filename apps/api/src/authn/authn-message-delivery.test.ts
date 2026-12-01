import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthnPrismaService } from "@/infra/trust-prisma.service";
import {
  AuthnMessageDeliveryService,
  DEFAULT_DELIVERY_OPTIONS,
  type AuthnMailMessage,
  type AuthnMailTransport,
  type DeliveryLogger,
} from "./authn-message-delivery.service";

class Lines implements DeliveryLogger {
  readonly lines: string[] = [];
  log(m: string) {
    this.lines.push(m);
  }
  warn(m: string) {
    this.lines.push(m);
  }
}

const PENDING: AuthnMailMessage & { id: string; toAddress: string } = {
  id: "018f0000-0000-7000-8000-000000000001",
  messageId: "018f0000-0000-7000-8000-000000000001",
  to: "op@example.invalid",
  toAddress: "op@example.invalid",
  subject: "Telvyn: confirm a funding action",
  body: "Heading\n\nConfirmation code: 12345678\n",
};

/**
 * A fake telvyn_authn client: one pending message, interactive transactions run inline. Like
 * the real query (which excludes the ids that failed in this run), it serves the message once.
 */
function fakeDb(opts: { pending?: boolean; stillEligible?: boolean } = {}) {
  let available = opts.pending !== false;
  let served = false;
  const stamped: string[] = [];
  const tx = {
    $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
      // The post-send eligibility re-check.
      if (strings.join("").includes("SELECT EXISTS")) return [{ ok: opts.stillEligible !== false }];
      if (!available || served) return [];
      served = true;
      return [{ id: PENDING.id, toAddress: PENDING.toAddress, subject: PENDING.subject, body: PENDING.body }];
    }),
    $executeRaw: vi.fn(async () => {
      stamped.push(PENDING.id);
      return 1;
    }),
  };
  const db = {
    $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => {
      const out = await fn(tx);
      if (out === true) available = false; // committed delivery
      return out;
    }),
    $executeRaw: vi.fn(async () => 0),
  };
  return { db: db as unknown as AuthnPrismaService, stamped, tx };
}

const opts = { ...DEFAULT_DELIVERY_OPTIONS, sendTimeoutMs: 50, intervalMs: 0 };

afterEach(() => vi.useRealTimers());

describe("AuthnMessageDeliveryService (TXSIG-DELIVERY-001)", () => {
  it("sends nothing and stamps nothing without a transport (fail closed); warns once at start", async () => {
    const { db, stamped } = fakeDb();
    const log = new Lines();
    const s = new AuthnMessageDeliveryService(db, null, log, opts);
    s.onModuleInit();
    expect(await s.deliverDue()).toEqual({ sent: 0, failed: 0 });
    expect(stamped).toEqual([]);
    expect(log.lines.join("\n")).toContain("DISABLED");
    s.onModuleDestroy();
  });

  it("stamps the message only after the transport accepted it, then stops", async () => {
    const { db, stamped } = fakeDb();
    const sent: AuthnMailMessage[] = [];
    const t: AuthnMailTransport = { name: "unit", send: async (m) => void sent.push(m) };
    const s = new AuthnMessageDeliveryService(db, t, new Lines(), opts);
    expect(await s.deliverDue()).toEqual({ sent: 1, failed: 0 });
    expect(sent).toEqual([{ messageId: PENDING.id, to: PENDING.to, subject: PENDING.subject, body: PENDING.body }]);
    expect(stamped).toEqual([PENDING.id]);
  });

  it("a supersede or email change during the send is detected and logged by id only (the delivery is still recorded)", async () => {
    const { db, stamped } = fakeDb({ stillEligible: false });
    const log = new Lines();
    const t: AuthnMailTransport = { name: "unit", send: async () => undefined };
    const s = new AuthnMessageDeliveryService(db, t, log, opts);
    expect(await s.deliverDue()).toEqual({ sent: 1, failed: 0 });
    expect(stamped).toEqual([PENDING.id]);
    const text = log.lines.join("\n");
    expect(text).toContain(`${PENDING.id} was accepted after its confirmation or recipient changed`);
    expect(text).not.toMatch(/12345678|@|Heading/);
  });

  it("a failing transport leaves the message unstamped, logs only its id — never the code, address or body", async () => {
    const { db, stamped } = fakeDb();
    const log = new Lines();
    const t: AuthnMailTransport = {
      name: "unit",
      send: async () => {
        throw new Error(`relay refused ${PENDING.to} code 12345678`);
      },
    };
    const s = new AuthnMessageDeliveryService(db, t, log, opts);
    expect(await s.deliverDue()).toEqual({ sent: 0, failed: 1 });
    expect(stamped).toEqual([]);
    const text = log.lines.join("\n");
    expect(text).toContain(PENDING.id);
    expect(text).not.toMatch(/12345678|@|relay refused|Heading/);
  });

  it("a stalled transport is aborted at the timeout and the message stays pending", async () => {
    const { db, stamped } = fakeDb();
    let aborted = false;
    const t: AuthnMailTransport = {
      name: "unit",
      send: (_m, signal) =>
        new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            resolve();
          });
        }),
    };
    const s = new AuthnMessageDeliveryService(db, t, new Lines(), opts);
    expect(await s.deliverDue()).toEqual({ sent: 0, failed: 1 });
    expect(aborted).toBe(true);
    expect(stamped).toEqual([]);
  });

  it("no background loop when the interval is 0; tick never throws and never overlaps", async () => {
    vi.useFakeTimers();
    const { db } = fakeDb({ pending: false });
    const s = new AuthnMessageDeliveryService(db, null, new Lines(), opts);
    s.onModuleInit();
    expect(vi.getTimerCount()).toBe(0);
    const failing = { ...db, $executeRaw: vi.fn(async () => Promise.reject(new Error("db down"))) } as unknown as AuthnPrismaService;
    const log = new Lines();
    const f = new AuthnMessageDeliveryService(failing, null, log, opts);
    await expect(Promise.all([f.tick(), f.tick()])).resolves.toEqual([undefined, undefined]);
    // The second, overlapping tick returned immediately: only one sweep ran.
    expect((failing as unknown as { $executeRaw: ReturnType<typeof vi.fn> }).$executeRaw).toHaveBeenCalledTimes(1);
    expect(log.lines.join("\n")).toContain("iteration failed");
    expect(log.lines.join("\n")).not.toContain("db down");
  });
});
