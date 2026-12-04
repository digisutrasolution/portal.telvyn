# WS-E Step 5 — F-03/F-05 dependency remediation, F-01 access review, F-07 trusted proxy

- **Date:** 2026-12-04 · **Branch:** `feat/ws-e-security-baseline` · base `main` `f32a378`
- **Authorization:** owner Step 5 via the launch controller; leases (ws-e, 24 h): `package.json`,
  `apps/api/package.json`, `apps/web/package.json`, `pnpm-lock.yaml`, `apps/api/src/app.module.ts`,
  `docs/ADR/README.md`, `docs/SECURITY.md`, `docs/CHANGELOG.md`, `docs/PROJECT_STATE.md` (all verified with
  `lease.ps1 -Action check` before editing).
- **Not done here (held by the controller):** any DB-backed E2E and the RLS prototype — C0 is not merged.
- Evidence (outside Git): `D:\Claude Dev\portal.telvyn-launch\evidence\ws-e\20261204-remediation\`
  (`pnpm-update*.log`, `pnpm-why.txt`, `lock-delta*.txt`, `pnpm-audit-after.json`, `pnpm-audit-final.json`,
  `osv-after.json`, `osv-final.json`, `api-*.log`, `web-*.log`), heavy-job logs under `evidence\heavy\ws-e\`.

## A. F-03 / F-05 — dependency remediation (commit `603789b`)

Method: `pnpm update` of the named packages **inside their existing ranges** (`--depth Infinity` for
transitive packages), no `overrides`, no major upgrade, no `audit fix --force`. Candidate releases were checked
against the registry first: `next` 15.5.29 is the newest 15.5.x patch; `@nestjs/*` 11.2.12 is the newest
11.2.x. `package.json` floors raised: `next ^15.5.29`, `@nestjs/common|core|platform-express ^11.2.12`
(root `package.json` unchanged). `pnpm install --frozen-lockfile` passes. A first attempt also bumped `express`
to 5.3.0; it was reverted because `@nestjs/platform-express` 11.2.12 pins `express` **5.2.1** exactly, so a
direct 5.3.0 only added a second copy — the lockfile was regenerated cleanly instead.

### Advisories closed — runtime (EXECUTED: resolved versions from `pnpm why -r` after the change)

| Package | Advisory | CVE | Sev | Affected | Patched | Before → resolved now | Production reachability before the fix (SOURCE-INSPECTED) |
|---|---|---|---|---|---|---|---|
| next | GHSA-2464-fhr4-w9xw | — | critical | ≥10.0.0 ≤15.5.27 | ≥15.5.28 | 15.5.24 → **15.5.29** | Image Optimization API (`/_next/image`) is **enabled by default** in the self-hosted server even though the app never imports `next/image` and has no `images` config, no `remotePatterns` and no `public/` directory (so no SVG source today). Reachable endpoint, exploit precondition (an SVG source) absent. |
| next | GHSA-7qx7-33qx-rqx2 | CVE-2026-119347 | moderate | ≥15.0.0 ≤15.5.28 | ≥15.5.29 | → 15.5.29 | Same optimizer endpoint (SVG rejection bypass). |
| next | GHSA-p3m5-59mp-jv5r | CVE-2026-94482 | high | ≥13.0.0 ≤15.5.27 | ≥15.5.28 | → 15.5.29 | Server Actions DoS — **not reachable**: no `"use server"` anywhere in `apps/web/src`. |
| next | GHSA-f3mh-rxg3-f5g2 | CVE-2026-119346 | moderate | ≥15.0.0 ≤15.5.28 | ≥15.5.29 | → 15.5.29 | HttpOnly cookie via Edge-runtime response header — `middleware.ts` runs on Edge, but the web origin sets **no** HttpOnly cookie (the refresh cookie lives on the API origin, path `/v1/auth`). Low. |
| next | GHSA-pc58-hwjq-p385 | CVE-2026-119348 | moderate | ≤15.5.28 | ≥15.5.29 | → 15.5.29 | Cross-client response injection when forwarding fetched responses — **not reachable**: no route handlers (`route.ts`) in `apps/web`. |
| next | GHSA-4jqv-mc3x-m676, GHSA-mcj8-r9mp-w47p | CVE-2026-94543, CVE-2026-94484 | moderate | ≥15.0.0 <15.5.27 | ≥15.5.27 | → 15.5.29 | SSG/ISR cache poisoning — no `revalidate`/ISR/`generateStaticParams`; low. |
| sharp (next optional) | GHSA-wq5f-xc86-pv6w | — | high | <0.35.5 | ≥0.35.5 | 0.35.4 → **0.35.6** | Only through the image optimizer (above). |
| body-parser | GHSA-27r3-jxmh-p828 | CVE-2026-111181 | high | ≥2.0.0 <2.4.0 | ≥2.4.0 | 2.3.0 → **2.4.0** | **Reachable, pre-authentication.** Nest registers `express.json()` and `express.urlencoded()` app-wide (`inflate` on by default) before routing and guards, and `main.ts` adds `json({limit:"1536kb"})` on the statement-upload path; any `POST` with `Content-Encoding: gzip|deflate` to any path — including `/v1/auth/login` — reached the vulnerable inflate path. |
| multer | GHSA-wc9g-mqfw-jrwm, GHSA-qfvm-cv95-jqjf, GHSA-535w-7cp7-47q4, GHSA-q7qp-rjg7-q26m (high); GHSA-3pph-fpjx-jg34 (moderate); GHSA-qvfw-j98x-7q72 (low) | CVE-2026-77078, -77037, -82333, -113872, -88932, -77063 | high | ≤2.4.x | ≥2.5.0 | 2.2.0 → **2.5.0** | **Not reachable**: no `FileInterceptor`/`UploadedFile`; multipart is never parsed (statement upload is base64 JSON). |
| qs | GHSA-x5fp-wj9c-mxmx, GHSA-4mjr-xmp4-gh2g, GHSA-6pq8-jhm2-2vcw | CVE-2026-82562, -82417, -110816 | moderate | ≤6.16.0 | ≥6.16.1 | 6.15.3 → **6.17.1** (single copy; supertest's too) | Partly: `urlencoded({extended:true})` parses with qs pre-auth (now also refused on `/v1/auth` by the CSRF middleware); Express 5's query parser is `simple`, not qs. |
| proxy-addr | GHSA-jqcg-44mw-7w3h | CVE-2026-90711 | critical | ≥1.1.0 <2.0.8 | ≥2.0.8 | 2.0.7 → **2.0.8** | **Not reachable**: `trust proxy` is never set; the app does not use `req.ip`. F-07 below replaces proxy trust with an explicit resolver anyway. |

### Advisories closed — dev / build only (in-range transitive updates)

`cross-spawn` 7.0.6 → **7.1.2** (GHSA-ghv9-86vm-4v8m critical, GHSA-m6qr-m48x-3xhh high; Windows spawn injection — via
eslint, no attacker input); `vite` 7.3.6 → **7.3.8** (5 advisories; dev server / launch-editor — never exposed);
`ws` 8.21.3 → **8.23.1** (jsdom, tests); `brace-expansion` 1.1.18 → **1.1.22**, 5.0.9 → **5.1.2** (eslint globs);
`source-map-js` 1.2.1 → **1.3.0** (build).

### Remaining after remediation (EXECUTED: `pnpm audit` 14 = 2 critical / 5 high / 7 moderate; OSV-Scanner 14 in 8 packages — agree)

| Package @ resolved | Advisories | Why not fixed | Runtime? |
|---|---|---|---|
| zod 3.25.76 | GHSA-mrhx-c7xc-m3w5 (high) | fix only in zod 4.6.6 (major) | **api runtime** — bounded by the 100 kB JSON limit (1.5 MB on one route); track zod 4 migration |
| postcss 8.4.31 | GHSA-6g55-p6wh-862q, GHSA-r28c-9q8g-f849 (high), GHSA-qx2v-qp2m-jg93, GHSA-fxqj-rqcc-2cmp (moderate) | pinned exactly by `next` 15.5.29 | build only (our own CSS) |
| tinypool 1.1.1 | GHSA-5gmw-xhrv-c9v3, GHSA-85c8-ppgw-ccpr (critical) | needs vitest 4 (major) | test runner only |
| vitest / @vitest/mocker 3.2.7 | GHSA-82fw-gwwq-j7x9, GHSA-qxg6-89mg-rqv8 (moderate) | vitest 4 (major) | test only |
| minimatch 10.2.6 | GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4 (moderate) | 11.x is outside typescript-estree's range | lint only |
| effect 3.21.0, deepmerge-ts 7.1.5 | GHSA-7589-6fvf-x4pw, GHSA-ggr8-5vv4-36mx (high) | pinned exactly by `@prisma/config` 6.19.3 (latest 6.x) | Prisma CLI / config only |

Totals: **48 → 14** advisories (critical 5 → 2, high 20 → 5, moderate 21 → 7, low 2 → 0). Every remaining one is
dev/build/CLI-only except zod (bounded, major upgrade required).

Architecture compatibility: same Node engine floors (`next` 15.5.29 requires Node ≥ 18.18 / ≥ 20; repo
requires ≥ 20.11); React 19 peer unchanged; Nest 11 minor-line patch (adds `file-type`/`load-esm` already
present before); Express major unchanged (5.2.1); Prisma untouched. No API, schema or contract change.

## B. F-01 independent review — explicit public marker, seven access classes

Changes (SOURCE-INSPECTED and unit-tested):

- `@Public(reason)` (`apps/api/src/common/public.decorator.ts`) — public is **declared**, never inferred. Applied to
  the 10 unauthenticated handlers (login, MFA verify, refresh, password-reset request/confirm, email-verification
  confirm, node heartbeat, `/healthz` ×2, `/readyz`), each with the reason that protects it instead.
- `ExplicitAccessGuard` (global `APP_GUARD` of the API process, registered in `AuthModule`): refuses a route that has
  **neither** `@Public` **nor** a guard of its own (403 "Route declares no access policy"), and refuses a route that is
  both public and guarded. A forgotten `@UseGuards` can no longer expose a handler.
- `PermissionGuard` fail-closed (Phase 1, F-01): no permission metadata ⇒ 403 unless `@AllowAnyMember(reason)`.
- `route-coverage.test.ts` now also asserts: every unguarded route carries `@Public` and is in the frozen
  allowlist (set-equal); no `@Public` on a guarded route; the private `app.module.ts` `/healthz` is `@Public`; the
  global guard is registered; every route maps to exactly one of the seven classes; no `billing.*` key is reachable
  outside "financially governed".

The table with guard/decorator evidence for every route: [`WS-E-ROUTE-COVERAGE.md`](WS-E-ROUTE-COVERAGE.md).

Test matrix requested by the owner:

| Requirement | Evidence | Label |
|---|---|---|
| Missing permission metadata → denied | `permission.guard.test.ts` (holder of `*` still refused); route-coverage invariant | EXECUTED (unit) |
| Unauthorized callers | `jwt-auth.guard.test.ts`: no header, non-Bearer, forged/expired token, revoked session, refresh cookie not accepted as auth, valid token admitted | EXECUTED (unit) |
| Explicit public markers | `explicit-access.guard.test.ts` (no-marker refused, both refused, method/class level); route-coverage set-equality | EXECUTED (unit) |
| Cross-tenant access | `tenant.guard.test.ts`: tenant from token only, client `tenantId` in body/query/params/headers ignored, non-member tenant refused, suspended membership/tenant/deleted user refused; existing `tenant-scope.test.ts`; existing `authz.e2e` (cross-tenant / IDOR) | EXECUTED (unit); E2E NOT RUN (held) |
| API-key scopes | **Not applicable — no API-key mechanism exists in the repository** (the only match is a log-redaction denylist entry). The nearest machine credential, the node-heartbeat identity, stays `@Public` + in-handler `HeartbeatAuthenticator` + per-node rate limit. | SOURCE-INSPECTED |
| Legitimate auth flows still work (login, refresh, logout, MFA, reset, email) | Unit: CSRF middleware admits the web app's JSON and bodiless requests; all public auth routes are explicitly `@Public`; logout/MFA routes keep `JwtAuthGuard`. Full flows are covered by `auth.e2e` / web E2E | Unit EXECUTED; **E2E NOT RUN** (held until C0 merge) |

## C. F-07 — trusted-proxy boundary (`apps/api/src/common/client-ip.ts`)

- Config `TRUSTED_PROXY_CIDRS` (API env, comma-separated IPv4/IPv6 addresses or CIDRs). **Default empty = trust
  nobody**; `/0`, malformed entries, zone ids and oversize prefixes fail the boot (Zod). Not activated anywhere.
- `requestContext()` — the single source of the client IP for every per-IP rate limit and every audit record —
  now resolves it: socket peer unless the peer is a trusted proxy; then `X-Forwarded-For` is walked right-to-left
  over trusted hops only; the first untrusted address is the client; a malformed hop stops at the last trusted hop;
  at most 20 hops. IPv4-mapped IPv6 is folded to IPv4 (no rule bypass, one bucket per client). Express
  `trust proxy` / `req.ip` are not used.
- Boot: `createApp()` calls `configureTrustedProxies(env.TRUSTED_PROXY_CIDRS)`; an unconfigured module trusts nobody.
- Tests (`client-ip.test.ts`, EXECUTED unit): direct request; spoofed XFF from an untrusted peer (also with proxies
  configured); trusted proxy; client-forged prefix in front of a trusted proxy; multiple hops (joined and array
  headers); IPv6 peer/proxy/client incl. bracketed; `::ffff:` mapped on peer and on hops; malformed hop; all-trusted
  chain; 20-hop cap; config parsing incl. env-schema boot failure; **rate-limit bucket isolation** through the real
  `RateLimitService` (two clients behind a proxy → two buckets; rotating spoofed XFF from one untrusted peer → one
  bucket, throttled at limit+1; IPv4 and mapped IPv6 → one bucket); **audit IP integrity** (unconfigured process
  records the socket peer, not XFF).
- Deployment (WS-F / ADR-0031): set `TRUSTED_PROXY_CIDRS` to the exact load-balancer / edge egress networks of
  each environment; never to a CDN's whole public range unless the origin accepts traffic only from it.

### C.1 Reconciliation with the WS-F contract (`docs/deploy/TRUSTED_PROXY.md`, WS-F branch)

| WS-F proposal | WS-E decision | Implementation |
|---|---|---|
| Variable `TRUST_PROXY_CIDRS` | **Amended**: the name stays `TRUSTED_PROXY_CIDRS` (already implemented, tested and in the shared docs); WS-F renames in its deploy doc | — |
| Unset/empty = trust nothing | Accepted (unchanged) | `parseTrustedProxies("")` |
| Production requires the variable: CIDR list or literal `none`; absent → boot refusal naming it | **Accepted**; blank also refused in production (an empty `TRUSTED_PROXY_CIDRS=` line from an example file must not silently decide) | `assertTrustedProxiesDeclared()` in `parseApiEnv()`; `none` must be the only entry |
| Refuse unparsable, `0.0.0.0/0`, `::/0`, IPv4 wider than /8, IPv6 wider than /32, `true`/keywords/hop counts | **Accepted** | `parseTrustedProxies()` (`MIN_PREFIX`); keywords and numbers fail the IP parse |
| Express `trust proxy` = the list; `requestContext()` uses `req.ip` | **Amended (declined)**: keep the explicit resolver. Same right-to-left semantics as proxy-addr, but it folds `::ffff:` before matching, caps hops at 20, stops at a malformed hop, and keeps the trust decision in one tested function rather than global Express state. Compatible with the edge overwriting XFF with a single entry | `resolveClientIp()` |
| Normalise `::ffff:`; cap at 45 chars | Accepted; the cap is implied: only an `isIP`-valid literal is ever returned | `normaliseIp()` |
| Rate-limit key: IPv4 full, IPv6 /64 | **Accepted** at all six per-IP auth rate limits (login, MFA verify, refresh, reset request/confirm, email verify); audit keeps the full address | `rateLimitIpKey()` in `auth.controller.ts` |

Tests added (EXECUTED unit, `client-ip.test.ts` 21 → 29): /8 and /32 bounds (refused below, accepted at the bound);
`none` alone vs mixed/keywords (`NONE`, `true`, `*`, `1`); production without the variable / blank → `ConfigError`
naming it, `none` or a list → accepted, non-production unaffected, `parseApiEnv` enforces it; `::/0` and `none`
through the env schema; `rateLimitIpKey` (IPv4, mapped, IPv6 spellings, embedded IPv4, unknown); an IPv6 client
rotating interface ids within one /64 → one bucket, throttled at limit+1, audit still records each full address;
two /64s → two buckets. Mutation checks: removing the /8–/32 bound → 1 failure; removing the production check →
1 failure. F-07 closes only after the WS-F staging check (spoofed XFF from outside does not change the recorded IP).

## Verification summary (real counts)

| Check | Result | Label |
|---|---|---|
| `pnpm install --frozen-lockfile` | pass | EXECUTED |
| `pnpm audit` before → after | 48 (5 C / 20 H / 21 M / 2 L) → **14** (2 C / 5 H / 7 M / 0 L) | EXECUTED |
| OSV-Scanner 2.7.1 (lockfile) before → after | 48 vulns / 20 packages → **14 / 8** (agrees) | EXECUTED |
| API typecheck / lint (all of `apps/api`) | clean / clean | EXECUTED |
| API unit lane | **1,048 passed / 0 failed / 0 skipped** (76 files; baseline 976 + 72 new; 1,040 before the WS-F reconciliation); after merging `main` 6e6a12e (C0): **1,072 passed** (C0 adds 24 guard unit tests) | EXECUTED |
| Web typecheck / lint / unit (after the `next` upgrade) | clean / clean / **284 passed / 0 failed** | EXECUTED |
| `next build` (Next.js 15.5.29) via `heavy-job.ps1` (kind `build`, estimate 1,500 MB) | compiled, 20/20 static pages, exit 0 — lock 13:20:57Z → 13:22:02Z | EXECUTED |
| Mutation checks | without `@Public` on the heartbeat → 3 route-coverage failures; without the resolver wiring → 3 client-ip failures | EXECUTED |
| E2E focused (7 files) on profile `ws-e` | **89 passed / 0 failed / 0 skipped** — see §D | EXECUTED |
| E2E full regression on profile `ws-e` | **646 passed / 0 failed / 3 skipped** (48 files: 45 passed, 3 skipped) — see §D | EXECUTED |
| API process boot with the new global guard | every E2E file boots the real app (`createApp()`) with `ExplicitAccessGuard` registered | EXECUTED (via E2E) |

## D. Phase 2 — E2E on profile `ws-e` (2026-12-04, after C0)

Integration: `main` 6e6a12e (C0, PR #51) **merged** into the branch as 9e30887 (not rebased: no history rewrite,
no force-push). Only conflict `docs/PROJECT_STATE.md` (additive on both sides). Environment: `ws-env.ps1 -Workstream
ws-e -Action up` + `checks` — drift 18/18 sections OK, privilege 5/5 OK, 47 migrations, DB marker
`telvyn-launch/ws-e`. The first focused attempt was **refused by Gate B** (`MISSING_REDIS_MARKER`: the Redis
marker did not survive the container restart; the DB marker did). Re-marked through the documented path
(`e2e-local.ps1 -Profile ws-e -Mark`, Gate A first; `E2E_INSTANCE_MARKER_OK`); no guard was bypassed. Two earlier
attempts started no tests (argument binding of `-Files` through `heavy-job.ps1`); they are not counted.

New E2E file `apps/api/test/ws-e-security-baseline.e2e.test.ts` (13 tests, real api + Postgres + Redis):
F-01 public `/healthz` 200; anonymous `/v1/auth/me`, `/v1/me/context`, `/v1/fraud/kill-switch/global` 401;
authenticated-only route 200 and platform-permission route 403 for a user without the permission. F-02 form
login 415; foreign `Origin` 403; `Sec-Fetch-Site: cross-site` 403; web origin + JSON 200; bodiless refresh not
CSRF-refused. F-07 (rate-limit key in Redis **and** `LoginAttempt.ipAddress`): direct caller with spoofed XFF →
`127.0.0.1` and bucket `127.0.0.1`; spoofed XFF from an untrusted peer with proxies configured → ignored;
trusted proxy → forwarded client and its own bucket; client-forged prefix + multiple trusted hops → right-most
untrusted client; IPv6 client → full address audited, bucket `2001:db8:1:2::/64` counted 2 across two interface
ids; `::ffff:` mapped → folded to IPv4, one bucket counted 2. Harness: `LOOPBACK_KEYS` in `test/e2e-run.ts`
gains `0:0:0:0::/64` (the /64 key of `::1`) so run-scoped rate-limit resets still cover IPv6 loopback.

| Run (all via `heavy-job.ps1`, workstream ws-e) | Files | Tests | Log (evidence/heavy/ws-e) | Label |
|---|---|---|---|---|
| Focused: ws-e-security-baseline 13, auth 12, authz 15, role-escalation 10, security-headers 3, billing-account-lifecycle (S6-D1) 25, process-isolation 11 | 7 passed | **89 passed / 0 failed / 0 skipped** | `20261204T144915Z-stdout.log` (sha256 7dede66d4781379c…) | EXECUTED |
| Full regression (free memory 2,529 MB ≥ 2,500 MB floor at start) | 45 passed / 3 skipped (48) | **646 passed / 0 failed / 3 skipped (649)** | `20261204T145044Z-stdout.log` (sha256 5af63734db78b623…) | EXECUTED |

Skipped (unchanged from `main`): `telecom-engine-live`, `telecom-engine-apply-live` (live engines), `e2e-lease-drill`
(local-verify only). 649 = main's 636 + 13 new. No lease loss, no ECONNRESET. stderr holds only the expected
logs of fault-injection tests.

Dependency scan (fresh, lockfile at 9e30887): `pnpm audit` **14** (2 critical / 5 high / 7 moderate) —
tinypool 1.1.1 (GHSA-5gmw-xhrv-c9v3, GHSA-85c8-ppgw-ccpr), zod 3.25.76 (GHSA-mrhx-c7xc-m3w5), effect 3.21.0
(GHSA-7589-6fvf-x4pw), deepmerge-ts 7.1.5 (GHSA-ggr8-5vv4-36mx), postcss 8.4.31 (GHSA-6g55-p6wh-862q,
GHSA-r28c-9q8g-f849, GHSA-qx2v-qp2m-jg93, GHSA-fxqj-rqcc-2cmp), minimatch 10.2.6 (GHSA-g3hv-75wg-m249,
GHSA-c859-jr93-m5j4), vitest / @vitest/mocker 3.2.7 (GHSA-82fw-gwwq-j7x9, GHSA-qxg6-89mg-rqv8). OSV-Scanner 2.7.1:
**13 unique advisories in the same 8 packages** (agrees; audit lists GHSA-82fw twice). Resolved: next 15.5.29,
express 5.2.1, body-parser 2.4.0, qs 6.17.1, proxy-addr 2.0.8, multer 2.5.0, sharp 0.35.6, cross-spawn 7.1.2,
vite 7.3.8, ws 8.23.1, brace-expansion 1.1.22 / 2.1.8 / 5.1.2, source-map-js 1.3.0. JSON outputs:
`evidence/ws-e/pnpm-audit-9e30887.json`, `evidence/ws-e/osv-9e30887.json`.
