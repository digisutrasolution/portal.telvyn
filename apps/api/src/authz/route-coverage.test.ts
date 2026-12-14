import "reflect-metadata";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA, ROUTE_ARGS_METADATA } from "@nestjs/common/constants";
import { RequestMethod } from "@nestjs/common";
import { RouteParamtypes } from "@nestjs/common/enums/route-paramtypes.enum";
import { ALL_PERMISSION_KEYS } from "./permission-catalog";
import { ANY_MEMBER_KEY, PERMISSIONS_KEY } from "./authz.decorators";
import { PUBLIC_ROUTE_KEY } from "@/common/public.decorator";
import { PermissionGuard } from "./permission.guard";
import { PlatformGuard } from "./platform.guard";
import { TenantGuard } from "./tenant.guard";
import { JwtAuthGuard } from "@/auth/jwt-auth.guard";
import { InternalCallerGuard } from "@/common/internal/callee";

/**
 * Route-coverage invariant (WS-E security baseline). Enumerates EVERY Nest route from
 * decorator metadata and classifies it. A route that fits no approved class — e.g. a new
 * handler without authentication, a tenant route without PermissionGuard, a platform route
 * without PlatformGuard, a body/query/param without a validating pipe — fails this test,
 * so coverage gaps are caught at unit level, before any E2E. Changing the frozen lists
 * below is a security-review event (docs/security/WS-E-ROUTE-COVERAGE.md).
 */

// Every controller module in the API, authn and finance processes. The completeness test
// below fails if a source file declares @Controller( and is not listed here.
import * as m0 from "@/auth/auth.controller";
import * as m1 from "@/auth/step-up.controller";
import * as m2 from "@/authn/authn-internal.controller";
import * as m3 from "@/authz/authz.controller";
import * as m4 from "@/billing/bank-reconciliation.controller";
import * as m5 from "@/billing/billing-account-lifecycle.controller";
import * as m6 from "@/billing/billing-account.controller";
import * as m7 from "@/billing/financial-balance.controller";
import * as m8 from "@/billing/financial-permission-governance.controller";
import * as m9 from "@/billing/financial-read.controller";
import * as m10 from "@/billing/prepaid-funding.controller";
import * as m11 from "@/common/internal/callee";
import * as m12 from "@/finance/finance-internal.controller";
import * as m13 from "@/fraud/authorization/authorization.controller";
import * as m14 from "@/fraud/destination-rules.controller";
import * as m15 from "@/fraud/fraud.controller";
import * as m16 from "@/fraud/kill-switch.controller";
import * as m17 from "@/fraud/maintenance/fraud-maintenance.controller";
import * as m18 from "@/fraud/spend-limits.controller";
import * as m19 from "@/fraud/velocity-limits.controller";
import * as m20 from "@/telecom/carriers/carriers.controller";
import * as m21 from "@/telecom/dids/dids.controller";
import * as m22 from "@/telecom/engines/engine-assignments.controller";
import * as m23 from "@/telecom/engines/engines.controller";
import * as m24 from "@/telecom/lcr/lcr.controller";
import * as m25 from "@/telecom/nodes/heartbeat/node-heartbeat.controller";
import * as m26 from "@/telecom/nodes/nodes.controller";
import * as m27 from "@/telecom/regions/regions.controller";
import * as m28 from "@/telecom/routing-profiles/routing.controller";
import * as m29 from "@/telecom/sip-trunks/sip-trunks.controller";

const CONTROLLER_MODULES: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ["auth/auth.controller.ts", m0],
  ["auth/step-up.controller.ts", m1],
  ["authn/authn-internal.controller.ts", m2],
  ["authz/authz.controller.ts", m3],
  ["billing/bank-reconciliation.controller.ts", m4],
  ["billing/billing-account-lifecycle.controller.ts", m5],
  ["billing/billing-account.controller.ts", m6],
  ["billing/financial-balance.controller.ts", m7],
  ["billing/financial-permission-governance.controller.ts", m8],
  ["billing/financial-read.controller.ts", m9],
  ["billing/prepaid-funding.controller.ts", m10],
  ["common/internal/callee.ts", m11],
  ["finance/finance-internal.controller.ts", m12],
  ["fraud/authorization/authorization.controller.ts", m13],
  ["fraud/destination-rules.controller.ts", m14],
  ["fraud/fraud.controller.ts", m15],
  ["fraud/kill-switch.controller.ts", m16],
  ["fraud/maintenance/fraud-maintenance.controller.ts", m17],
  ["fraud/spend-limits.controller.ts", m18],
  ["fraud/velocity-limits.controller.ts", m19],
  ["telecom/carriers/carriers.controller.ts", m20],
  ["telecom/dids/dids.controller.ts", m21],
  ["telecom/engines/engine-assignments.controller.ts", m22],
  ["telecom/engines/engines.controller.ts", m23],
  ["telecom/lcr/lcr.controller.ts", m24],
  ["telecom/nodes/heartbeat/node-heartbeat.controller.ts", m25],
  ["telecom/nodes/nodes.controller.ts", m26],
  ["telecom/regions/regions.controller.ts", m27],
  ["telecom/routing-profiles/routing.controller.ts", m28],
  ["telecom/sip-trunks/sip-trunks.controller.ts", m29],
];
/** Files that declare a controller but are intentionally not enumerated. */
const NOT_ENUMERATED = new Set(["app.module.ts"]); // private trivial GET /healthz (no input, no data)

type Route = {
  key: string; // "VERB /path"
  controller: string;
  handler: string;
  guards: string[];
  permissions: string[];
  anyMember: string | undefined;
  publicReason: string | undefined;
  internalOperation: string | undefined;
  unvalidated: string[];
};

const VERBS: Record<number, string> = {
  [RequestMethod.GET]: "GET",
  [RequestMethod.POST]: "POST",
  [RequestMethod.PUT]: "PUT",
  [RequestMethod.PATCH]: "PATCH",
  [RequestMethod.DELETE]: "DELETE",
  [RequestMethod.ALL]: "ALL",
};

const guardName = (g: unknown): string => (typeof g === "function" ? g.name : String(g));
const joinPath = (...parts: string[]) => "/" + parts.map((p) => p.replace(/^\/+|\/+$/g, "")).filter(Boolean).join("/");

function collectRoutes(): Route[] {
  const routes: Route[] = [];
  const seen = new Set<unknown>();
  for (const [, mod] of CONTROLLER_MODULES) {
    for (const exported of Object.values(mod)) {
      if (typeof exported !== "function" || seen.has(exported)) continue;
      const prefix = Reflect.getMetadata(PATH_METADATA, exported) as string | undefined;
      if (prefix === undefined) continue; // not a controller
      seen.add(exported);
      const cls = exported as new (...args: never[]) => unknown;
      const classGuards = ((Reflect.getMetadata(GUARDS_METADATA, cls) as unknown[]) ?? []).map(guardName);
      for (const name of Object.getOwnPropertyNames(cls.prototype)) {
        if (name === "constructor") continue;
        const fn = (cls.prototype as Record<string, unknown>)[name];
        if (typeof fn !== "function") continue;
        const verb = Reflect.getMetadata(METHOD_METADATA, fn) as number | undefined;
        const path = Reflect.getMetadata(PATH_METADATA, fn) as string | undefined;
        if (verb === undefined || path === undefined) continue;
        const methodGuards = ((Reflect.getMetadata(GUARDS_METADATA, fn) as unknown[]) ?? []).map(guardName);
        const permissions =
          (Reflect.getMetadata(PERMISSIONS_KEY, fn) as string[] | undefined) ??
          (Reflect.getMetadata(PERMISSIONS_KEY, cls) as string[] | undefined) ??
          [];
        const anyMember =
          (Reflect.getMetadata(ANY_MEMBER_KEY, fn) as string | undefined) ??
          (Reflect.getMetadata(ANY_MEMBER_KEY, cls) as string | undefined);
        const publicReason =
          (Reflect.getMetadata(PUBLIC_ROUTE_KEY, fn) as string | undefined) ??
          (Reflect.getMetadata(PUBLIC_ROUTE_KEY, cls) as string | undefined);
        const internalOperation = Reflect.getMetadata("telvyn:internal-operation", fn) as string | undefined;
        const args = (Reflect.getMetadata(ROUTE_ARGS_METADATA, cls, name) ?? {}) as Record<
          string,
          { index: number; data?: unknown; pipes?: unknown[] }
        >;
        const unvalidated: string[] = [];
        for (const [argKey, arg] of Object.entries(args)) {
          const type = Number(argKey.split(":")[0]);
          const needsPipe =
            type === RouteParamtypes.BODY || type === RouteParamtypes.QUERY || (type === RouteParamtypes.PARAM && arg.data !== undefined);
          if (needsPipe && (arg.pipes ?? []).length === 0) unvalidated.push(`${RouteParamtypes[type]}#${arg.index}`);
        }
        routes.push({
          key: `${VERBS[verb] ?? verb} ${joinPath(prefix, path)}`,
          controller: cls.name,
          handler: name,
          guards: [...classGuards, ...methodGuards],
          permissions,
          anyMember,
          publicReason,
          internalOperation,
          unvalidated,
        });
      }
    }
  }
  return routes;
}

/** Unauthenticated by design. Each entry is rate-limited and/or authenticated in-handler. */
const PUBLIC_ROUTES = new Set([
  "GET /healthz", // liveness (API + internal services)
  "GET /readyz", // readiness (internal services)
  "POST /v1/auth/login", // credentials; IP + account rate limits, lockout
  "POST /v1/auth/mfa/verify", // MFA challenge token + TOTP; rate-limited
  "POST /v1/auth/refresh", // refresh cookie / body token; rotation + reuse detection; CSRF middleware
  "POST /v1/auth/password-reset/request", // always 202, rate-limited
  "POST /v1/auth/password-reset/confirm", // single-use hashed token
  "POST /v1/auth/email-verification/confirm", // single-use hashed token
  "POST /v1/telecom/nodes/:id/heartbeat", // node-agent credential (HeartbeatAuthenticator), per-node rate limit
]);

/**
 * Financial writes behind JwtAuthGuard + TenantGuard only: the API forwards an asserted
 * actor to the finance service, which is the authorization authority (ADR-0023/0024/0026/
 * 0028 — governed permission, MFA, step-up, maker-checker). Frozen: adding one is a review.
 */
const FINANCE_DELEGATED_ROUTES = new Set([
  "POST /v1/platform/bank-reconciliation/receiving-accounts",
  "POST /v1/platform/bank-reconciliation/receiving-accounts/:id/decision",
  "POST /v1/platform/bank-reconciliation/imports/preview",
  "POST /v1/platform/bank-reconciliation/imports",
  "POST /v1/platform/bank-reconciliation/matches",
  "POST /v1/platform/bank-reconciliation/matches/:id/decision",
  "POST /v1/platform/bank-reconciliation/matches/:id/reopen",
  "POST /v1/platform/bank-reconciliation/matches/:id/reopen-decision",
  "POST /v1/platform/bank-reconciliation/exceptions",
  "POST /v1/platform/bank-reconciliation/exceptions/:id/resolution",
  "POST /v1/platform/bank-reconciliation/exceptions/:id/decision",
  "POST /v1/platform/billing-accounts/:id/transitions",
  "POST /v1/platform/billing-accounts",
  "POST /v1/platform/financial-permission-requests",
  "POST /v1/platform/financial-permission-requests/:id/approve",
  "POST /v1/platform/financial-permission-requests/:id/reject",
  "POST /v1/platform/financial-permission-requests/:id/cancel",
  "POST /v1/platform/financial-permission-assignments/:id/revoke",
  "POST /v1/billing/funding-requests",
  "POST /v1/billing/funding-requests/:id/approve",
  "POST /v1/billing/funding-requests/:id/reject",
  "POST /v1/billing/funding-requests/:id/cancel",
]);

/** Platform-operator surfaces: every permissioned route here must also carry PlatformGuard. */
const PLATFORM_PREFIXES = ["/v1/platform/", "/v1/telecom/engines", "/v1/telecom/nodes", "/v1/telecom/regions", "/v1/fraud/kill-switch/global", "/v1/fraud/maintenance"];

type Classification = "public" | "internal" | "self-session" | "step-up" | "finance-delegated" | "permissioned" | "any-member";

function classify(r: Route): Classification | string {
  const path = r.key.slice(r.key.indexOf(" ") + 1);
  const g = r.guards;
  if (r.publicReason !== undefined && g.length > 0) return "@Public on a guarded route";
  if (g.length === 0) {
    if (r.publicReason === undefined) return "UNGUARDED route without an explicit @Public marker";
    return PUBLIC_ROUTES.has(r.key) ? "public" : "@Public route not in the frozen public allowlist";
  }
  if (g.includes(InternalCallerGuard.name)) {
    if (g.length !== 1) return "internal route mixes guards";
    return r.internalOperation ? "internal" : "internal route without @InternalOperation";
  }
  if (g[0] !== JwtAuthGuard.name) return "first guard is not JwtAuthGuard";
  if (g.length === 1) return r.controller === "AuthController" ? "self-session" : "JwtAuthGuard-only route outside AuthController";
  if (g[1] !== TenantGuard.name) return "second guard is not TenantGuard";
  if (!g.includes(PermissionGuard.name)) {
    if (r.controller === "StepUpController" && g.length === 2) return "step-up";
    if (FINANCE_DELEGATED_ROUTES.has(r.key) && g.length === 2) return "finance-delegated";
    return "tenant route without PermissionGuard";
  }
  if (g[g.length - 1] !== PermissionGuard.name) return "PermissionGuard is not the last guard";
  if (PLATFORM_PREFIXES.some((p) => path.startsWith(p)) && !g.includes(PlatformGuard.name)) {
    return "platform route without PlatformGuard";
  }
  if (r.permissions.length > 0) {
    const unknown = r.permissions.filter((p) => !ALL_PERMISSION_KEYS.includes(p));
    return unknown.length ? `unknown permission key(s): ${unknown.join(", ")}` : "permissioned";
  }
  return r.anyMember ? "any-member" : "PermissionGuard route without @RequirePermissions / @AllowAnyMember";
}

/**
 * The controller's seven access classes (Step 5 B). One primary class per route:
 * - public: explicit @Public, no guard (frozen allowlist)
 * - internal service: InternalCallerGuard (signed service-to-service assertion, ADR-0025)
 * - authenticated-only: JwtAuthGuard only — the caller's own session/identity
 * - tenant-scoped: JwtAuthGuard + TenantGuard (live membership) without a permission — own context / own step-up
 * - permission-protected: + PermissionGuard with a catalog permission (tenant data, scoped client)
 * - platform-only: + PlatformGuard (PLATFORM tenant only) + permission
 * - financially governed: a governed billing.* key (ADR-0024: ACTIVE assignment + MFA) or a write
 *   delegated to the finance service (governed permission, step-up, maker-checker)
 */
type AccessClass =
  | "public"
  | "internal service"
  | "authenticated-only"
  | "tenant-scoped"
  | "permission-protected"
  | "platform-only"
  | "financially governed";

function accessClass(r: Route): AccessClass {
  switch (classify(r)) {
    case "public":
      return "public";
    case "internal":
      return "internal service";
    case "self-session":
      return "authenticated-only";
    case "step-up":
    case "any-member":
      return "tenant-scoped";
    case "finance-delegated":
      return "financially governed";
    case "permissioned":
      if (r.permissions.some((p) => p.startsWith("billing."))) return "financially governed";
      return r.guards.includes(PlatformGuard.name) ? "platform-only" : "permission-protected";
    default:
      throw new Error(`unclassified route ${r.key}`);
  }
}

describe("route coverage (authn + deny-by-default authz + input validation)", () => {
  const routes = collectRoutes();

  it("enumerates every source file that declares a controller", () => {
    const root = join(__dirname, "..");
    const declared: string[] = [];
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (f.endsWith(".ts") && !f.endsWith(".test.ts") && readFileSync(p, "utf8").includes("@Controller(")) {
          declared.push(relative(root, p).split(sep).join("/"));
        }
      }
    };
    walk(root);
    const listed = new Set(CONTROLLER_MODULES.map(([f]) => f));
    expect(declared.filter((f) => !listed.has(f) && !NOT_ENUMERATED.has(f)).sort()).toEqual([]);
  });

  it("discovers the full route surface", () => {
    // 210 discoverable handlers at the WS-E baseline (main f32a378; app.module.ts keeps its
    // trivial /healthz controller private). A large drop means discovery broke.
    expect(routes.length).toBeGreaterThanOrEqual(200);
  });

  it("every route fits an approved authentication/authorization class", () => {
    const violations = routes
      .map((r) => ({ r, c: classify(r) }))
      .filter(({ c }) => !["public", "internal", "self-session", "step-up", "finance-delegated", "permissioned", "any-member"].includes(c))
      .map(({ r, c }) => `${r.key} (${r.controller}.${r.handler}): ${c}`);
    expect(violations).toEqual([]);
  });

  it("every body, query and named path parameter passes through a validating pipe", () => {
    const violations = routes.filter((r) => r.unvalidated.length > 0).map((r) => `${r.key}: ${r.unvalidated.join(", ")}`);
    expect(violations).toEqual([]);
  });

  it("the frozen allowlists name only routes that still exist", () => {
    const keys = new Set(routes.map((r) => r.key));
    expect([...PUBLIC_ROUTES].filter((k) => !keys.has(k))).toEqual([]);
    expect([...FINANCE_DELEGATED_ROUTES].filter((k) => !keys.has(k))).toEqual([]);
  });

  it("only the self-scoped bootstrap context opts out of a permission", () => {
    expect(routes.filter((r) => classify(r) === "any-member").map((r) => r.key)).toEqual(["GET /v1/me/context"]);
  });

  it("the non-importable app.module.ts health controller is explicitly @Public", () => {
    // app.module.ts cannot be imported in the unit lane (AuthModule reads the env when decorated),
    // so its private GET /healthz is checked at source level; ExplicitAccessGuard enforces it at runtime.
    const src = readFileSync(join(__dirname, "..", "app.module.ts"), "utf8");
    expect(src).toMatch(/@Get\("healthz"\)\s*@Public\("[^"]{10,}"\)\s*health\(\)/);
  });

  it("ExplicitAccessGuard is registered as a global APP_GUARD of the API process", () => {
    const src = readFileSync(join(__dirname, "..", "auth", "auth.module.ts"), "utf8");
    expect(src).toMatch(/\{\s*provide:\s*APP_GUARD,\s*useClass:\s*ExplicitAccessGuard\s*\}/);
    expect(readFileSync(join(__dirname, "..", "app.module.ts"), "utf8")).toMatch(/AuthModule/);
  });

  it("every unguarded route is explicitly @Public, and only those", () => {
    const unguarded = routes.filter((r) => r.guards.length === 0);
    expect(unguarded.filter((r) => r.publicReason === undefined).map((r) => r.key)).toEqual([]);
    expect(routes.filter((r) => r.publicReason !== undefined && r.guards.length > 0).map((r) => r.key)).toEqual([]);
    expect(new Set(unguarded.map((r) => r.key))).toEqual(PUBLIC_ROUTES);
  });

  it("every route maps to exactly one of the seven access classes", () => {
    const counts: Record<string, number> = {};
    for (const r of routes) counts[accessClass(r)] = (counts[accessClass(r)] ?? 0) + 1;
    expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(routes.length);
    // Financial keys are never reachable through a non-financial class.
    const leaked = routes.filter((r) => r.permissions.some((p) => p.startsWith("billing.")) && accessClass(r) !== "financially governed");
    expect(leaked.map((r) => r.key)).toEqual([]);
  });

  it("state-changing routes are never GET", () => {
    // A GET handler must not be one of the classes that mutate; spot-check by naming convention.
    const suspicious = routes.filter(
      (r) => r.key.startsWith("GET ") && /^(create|update|delete|remove|approve|reject|cancel|revoke|activate|deactivate|assign|sync)/i.test(r.handler),
    );
    expect(suspicious.map((r) => r.key)).toEqual([]);
  });
});
