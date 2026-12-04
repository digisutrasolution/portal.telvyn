import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { RLS_MODELS, RlsContextError, rlsContextSql } from "./rls-context";
import { withRlsContext, withTenantScope } from "./scoped-prisma";
import { PrismaService } from "./prisma.service";
import { runWithTenantContext, type TenantContext } from "@/authz/tenant-context";
import { TenantScopeError } from "@/authz/tenant-scope";

const T = "0190f5a0-0000-7000-8000-00000000a0a0";
const U = "0190f5a0-0000-7000-8000-0000000000u1".replace("u1", "11");
const CTX = { tenantId: T, userId: U } as TenantContext;

describe("rlsContextSql", () => {
  it("binds tenant and user as parameters of one transaction-local set_config statement", () => {
    const sql = rlsContextSql({ tenantId: T, userId: U });
    expect(sql.sql).toBe("SELECT set_config('app.tenant_id', ?, true), set_config('app.user_id', ?, true)");
    expect(sql.values).toEqual([T, U]);
  });
  it("an absent user is an empty string (NULL in the database via NULLIF)", () => {
    expect(rlsContextSql({ tenantId: T }).values).toEqual([T, ""]);
  });
  it("refuses anything that is not a uuid before it reaches the database", () => {
    for (const bad of ["", "x", `${T}'; RESET ROLE; --`, "00000000-0000-0000-0000-00000000000g"]) {
      expect(() => rlsContextSql({ tenantId: bad })).toThrow(RlsContextError);
    }
    expect(() => rlsContextSql({ tenantId: T, userId: "nope" })).toThrow(RlsContextError);
  });
  it("covers exactly the eight step-1 tables", () => {
    expect([...RLS_MODELS].sort()).toEqual(
      ["DestinationRule", "FraudEvent", "LcrPolicy", "RoutingProfile", "SipTrunk", "SpendLimit", "SpendReservation", "VelocityLimit"],
    );
  });
});

type Hook = (p: { model: string; operation: string; args: unknown; query: (a: unknown) => unknown }) => Promise<unknown>;

/** A fake client: $extends captures the hook; $transaction/$executeRaw record the batch. */
function fakeClient() {
  const batches: unknown[][] = [];
  let hook: Hook | undefined;
  const client = {
    $extends: (cfg: { query: { $allModels: { $allOperations: Hook } } }) => {
      hook = cfg.query.$allModels.$allOperations;
      return {};
    },
    $executeRaw: vi.fn((sql: unknown) => ({ kind: "set_config", sql })),
    $transaction: vi.fn(async (ops: unknown[]) => {
      batches.push(ops);
      return Promise.all(ops.map((o) => ((o as { kind?: string } | undefined)?.kind === "set_config" ? 1 : o)));
    }),
  };
  return { client: client as unknown as PrismaClient, batches, run: (p: Parameters<Hook>[0]) => hook!(p) };
}

describe("scoped client (withTenantScope) + RLS context", () => {
  it("inside a tenant request: [set_config, scoped query] as ONE batch transaction", async () => {
    const f = fakeClient();
    withTenantScope(f.client);
    const query = vi.fn(async (a: unknown) => ({ rows: a }));
    const out = await runWithTenantContext(CTX, () => f.run({ model: "SpendLimit", operation: "findMany", args: {}, query }));
    expect(f.batches).toHaveLength(1);
    expect((f.batches[0]![0] as { kind: string }).kind).toBe("set_config");
    expect(query).toHaveBeenCalledWith({ where: { tenantId: T } }); // app-layer scoping is unchanged
    expect(out).toEqual({ rows: { where: { tenantId: T } } });
  });
  it("relation includes from non-RLS models also carry the context (any scoped model)", async () => {
    const f = fakeClient();
    withTenantScope(f.client);
    await runWithTenantContext(CTX, () => f.run({ model: "Did", operation: "findMany", args: { include: { sipTrunk: true } }, query: vi.fn() }));
    expect(f.batches).toHaveLength(1);
  });
  it("outside a request a tenant-owned model is still refused by the app layer (deny-by-default)", async () => {
    const f = fakeClient();
    withTenantScope(f.client);
    await expect(f.run({ model: "SpendLimit", operation: "findMany", args: {}, query: vi.fn() })).rejects.toThrow(TenantScopeError);
    expect(f.batches).toHaveLength(0);
  });
});

describe("prisma.rls (withRlsContext)", () => {
  it("RLS model inside a request: base semantics (no where rewrite) + context in one batch", async () => {
    const f = fakeClient();
    withRlsContext(f.client);
    const query = vi.fn(async (a: unknown) => a);
    await runWithTenantContext(CTX, () => f.run({ model: "SipTrunk", operation: "update", args: { where: { id: "x" } }, query }));
    expect(query).toHaveBeenCalledWith({ where: { id: "x" } });
    expect(f.batches).toHaveLength(1);
  });
  it("RLS model outside a request: refused (fail closed, no unscoped write)", async () => {
    const f = fakeClient();
    withRlsContext(f.client);
    await expect(f.run({ model: "SipTrunk", operation: "update", args: {}, query: vi.fn() })).rejects.toThrow(TenantScopeError);
  });
  it("non-RLS model: passes straight through", async () => {
    const f = fakeClient();
    withRlsContext(f.client);
    const query = vi.fn(async () => "ok");
    expect(await f.run({ model: "Carrier", operation: "findMany", args: {}, query })).toBe("ok");
    expect(f.batches).toHaveLength(0);
  });
});

describe("PrismaService.withRls (interactive unit of work)", () => {
  function fake() {
    const calls: string[] = [];
    const tx = { $executeRaw: vi.fn(async (sql: { values: unknown[] }) => { calls.push(`set_config:${sql.values.join(",")}`); return 1; }) };
    const self = { $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => { calls.push("begin"); const r = await fn(tx); calls.push("commit"); return r; }) };
    return { self, tx, calls };
  }
  it("sets the context as the FIRST statement of the same transaction, then runs the unit", async () => {
    const f = fake();
    const out = await PrismaService.prototype.withRls.call(f.self as never, { tenantId: T, userId: U }, async () => {
      f.calls.push("work");
      return 42;
    });
    expect(out).toBe(42);
    expect(f.calls).toEqual(["begin", `set_config:${T},${U}`, "work", "commit"]);
  });
  it("refuses an invalid actor before any transaction is opened (fail closed)", () => {
    const f = fake();
    expect(() => PrismaService.prototype.withRls.call(f.self as never, { tenantId: "nope" }, async () => 1)).toThrow(RlsContextError);
    expect(f.self.$transaction).not.toHaveBeenCalled();
  });
  it("an error inside the unit propagates (the transaction, and with it the context, is rolled back)", async () => {
    const f = fake();
    await expect(
      PrismaService.prototype.withRls.call(f.self as never, { tenantId: T }, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(f.calls).toEqual(["begin", `set_config:${T},`]);
  });
});
