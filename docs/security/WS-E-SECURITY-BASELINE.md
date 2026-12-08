# WS-E security baseline — Phase 1 report (launch Wave 1)

> **Step 5 update (2026-12-04):** F-01, F-03, F-05 and F-07 were acted on — see
> [`WS-E-STEP5-REMEDIATION.md`](WS-E-STEP5-REMEDIATION.md). Counts below are the Phase 1 baseline.

- **Date:** 2026-12-04 · **Branch:** `feat/ws-e-security-baseline` (worktree `D:\Claude Dev\portal.telvyn-ws-e`)
- **Baseline:** `main` `f32a378` (PR #50), 47 migrations. **No migration, schema, contract or lockfile change.**
- **Scope:** Phase 1 only (no database). Nothing deployed. ADR-0030 is **Proposed**, not accepted.
- Evidence labels per `docs/LAUNCH_CONTROL.md` §8. Raw evidence (outside Git):
  `D:\Claude Dev\portal.telvyn-launch\evidence\ws-e\20261204-advisories\` (`pnpm-audit.json`, `osv.json`,
  `pnpm-install.log`) and `…\20261204-unit\api-unit.log`.

## 1. Advisory inventory

`npx pnpm@9.12.0 audit --json` (EXECUTED): **48 advisories — 5 critical, 20 high, 21 moderate, 2 low** across
20 packages (733 dependencies). OSV-Scanner 2.7.1 on `pnpm-lock.yaml` (EXECUTED): **the same 20 packages /
48 vulnerabilities** — the two sources agree. Dependency chains: computed from the lockfile (SOURCE-INSPECTED).
Reachability: SOURCE-INSPECTED against `apps/api/src/main.ts`, `apps/web/next.config.ts` and usage greps.

| Package @ locked | Sev (max) | Advisories | Pulled by | Runtime? | Reachable today | Fix (in current ranges?) |
|---|---|---|---|---|---|---|
| `next` 15.5.24 | **critical** | GHSA-2464-fhr4-w9xw (image-optimizer RCE w/ SVG), -p3m5-59mp-jv5r (Server Actions DoS), -7qx7-33qx-rqx2 (SVG bypass), -f3mh-rxg3-f5g2 (Edge cookie header), -pc58-hwjq-p385, -4jqv-mc3x-m676, -mcj8-r9mp-w47p (cache poisoning) | `apps/web` direct | web prod | **Potentially**: the self-hosted `/_next/image` optimizer is on by default even though the app never imports `next/image`; no `public/` SVGs today; no Server Actions; no Edge routes; no ISR/SSG of user content. Not deployed. | **15.5.29** (within `^15.3.2`) |
| `body-parser` 2.3.0 | high | GHSA-27r3-jxmh-p828 (DoS: trailing bytes after compressed body) | `express` 5.2.1 | api prod | **Yes** — every JSON route, pre-auth (`inflate` defaults on) | 2.4.0 (within express's `^2.x`); or express 5.3.0 |
| `multer` 2.2.0 | high | 6 (DoS ×4, fd leak, size-limit race) | `@nestjs/platform-express` 11.2.3 (exact pin) | api prod | **No** — no `FileInterceptor`/`UploadedFile` anywhere; statement upload is base64 JSON | `@nestjs/platform-express` **11.2.12** (pins multer 2.5.0, express 5.3.0) |
| `qs` 6.15.3 | moderate | 3 (array-limit bypass, isBuffer DoS, stringify DoS) | `express`, `body-parser` | api prod | **Partly** — Nest registers `urlencoded({extended:true})` globally (qs parse); Express 5 query parser is `simple` (not qs) | 6.17.x (within `^6.14`) |
| `proxy-addr` 2.0.7 | **critical** | GHSA-jqcg-44mw-7w3h (IPv4-mapped IPv6 trust-subnet spoof) | `express` | api prod | **No** — `trust proxy` is never set and `requestContext` reads `req.socket.remoteAddress` | 2.0.8 (within `^2.0.7`) — see F-07 |
| `zod` 3.25.76 | high | GHSA-mrhx-c7xc-m3w5 (memory on oversized constrained collections) | `apps/api` direct | api prod | **Bounded** — express JSON limit 100 kB (1.5 MB on the statement route) caps input size | only in **zod 4.6.6 (major)** — not compatible; track |
| `sharp` 0.35.4 | high | GHSA-wq5f-xc86-pv6w (librsvg) | `next` (optional) | web prod | Same surface as the image optimizer row | 0.35.6 (within next's `^0.35.5` after next 15.5.29) |
| `postcss` 8.4.31 | high | 4 (sourceMappingURL file read ×3, stringify XSS) | `next` (exact pin) | build-time | **No** — processes only our own CSS at build | pinned by `next`; override only (not recommended) |
| `deepmerge-ts` 7.1.5, `effect` 3.21.0 | high | 1 + 1 (stack exhaustion, ReDoS) | `prisma` → `@prisma/config` | CLI / build | **No** — config loading only | prisma upgrade; track |
| `tinypool` 1.1.1 | **critical** | 2 (prototype-pollution → RCE in worker options) | `vitest` 3.2.7 | dev/test | **No** — test runner, no untrusted input | vitest 4 (major) — not compatible |
| `vitest`, `@vitest/mocker` 3.2.7, `vite` 7.3.6 | high | 1 + 2 + 5 | dev | dev/test | **No** — no dev server exposed; tests only | vitest 4.1.12 (major); vite 7.3.7 (in range) |
| `cross-spawn` 7.0.6 | **critical** | 2 (Windows batch / argument injection) | `eslint` | dev | **No** — eslint spawns no attacker-controlled commands | 7.1.x (within `^7.0.6`) |
| `brace-expansion` 1.1.18 / 5.0.9, `minimatch` 10.2.6 | high | 3 + 3 + 2 (ReDoS / recursion DoS) | `eslint`, `typescript-eslint` | dev | **No** — globs from our own config | 1.1.22 / 5.1.x in range; minimatch 11 (major for typescript-estree) |
| `source-map-js` 1.2.1 | high | 1 (DoS) | postcss / tailwind | build | **No** | 1.3.0 (in range) |
| `ws` 8.21.3 | high | 1 (pong DoS) | `jsdom` | dev/test | **No** | 8.23.x (in range) |

**Remediation (compatible, non-breaking):** a lockfile refresh inside existing ranges — `next` 15.5.29,
`@nestjs/common|core|platform-express` 11.2.12 (→ multer 2.5.0, express 5.3.0, body-parser 2.4.0, qs ≥ 6.16.1,
proxy-addr 2.0.8), plus in-range transitive dev updates (cross-spawn, brace-expansion, source-map-js, ws, vite
7.3.7). **NOT APPLIED:** `pnpm-lock.yaml` / `package.json` are shared files; lease requests `bc12fe51da` and
`58e81337a0` were submitted and were **not granted** at the time of this report (`lease.ps1 check` →
`NO_LEASE`). Apply under lease, then run unit + typecheck + lint + full E2E (heavy job) + web build.
**Not compatible without a major upgrade (tracked, not applied):** zod 4, vitest 4 (tinypool, @vitest/mocker),
minimatch 11, postcss inside `next`. All of those except zod are dev/build-only.

## 2. Route coverage (authentication, deny-by-default authorization, input validation)

Full generated table: [`WS-E-ROUTE-COVERAGE.md`](WS-E-ROUTE-COVERAGE.md) — 210 handlers, all classified
(EXECUTED, from decorator metadata). Summary: 132 permissioned, 33 internal, 22 finance-delegated,
11 self-session, 9 public (frozen allowlist), 2 step-up, 1 any-member. 0 unvalidated body/query/param inputs.

**Gap found and fixed — F-01 (medium): `PermissionGuard` failed open.** A route behind `PermissionGuard` with no
`@RequirePermissions` was allowed for every member (`required.length === 0 → return true`), contrary to the
deny-by-default rule in CLAUDE.md and ADR-0004. Only `GET /v1/me/context` relied on it (intentionally); any
future handler that forgot the decorator would have been silently open. Fix: the guard now refuses such a route
(403 "Route declares no permission requirement") unless it carries the new explicit
`@AllowAnyMember(reason)`; `GET /v1/me/context` is annotated. Regression protection:
`route-coverage.test.ts` (7 tests) enumerates every route and fails on any unclassified one, any controller
file missing from its list, any unknown permission key, any platform route without `PlatformGuard`, any input
without a validating pipe; mutation-checked (removing the annotation fails 2 tests — EXECUTED).

Observations (no change needed / out of scope):
- 22 financial write routes have no `PermissionGuard` in the API by design: the finance service is the
  authority (ADR-0023/0024). Frozen in the test so a new one needs review.
- `POST /v1/telecom/carriers/:id/health-check` performs an outbound probe under `telecom.health.read` (a read
  permission on a POST). Low; noted as F-09.

## 3. CSRF review of cookie-auth surfaces

Inventory (SOURCE-INSPECTED): the **only** cookie is the refresh token `tv_refresh` (httpOnly,
`SameSite=Strict`, `Secure` via `COOKIE_SECURE`, path `/v1/auth`). Only `POST /v1/auth/refresh` reads it;
`login` / `mfa/verify` / `refresh` set it; `logout` / `logout-all` clear it. Every other protected route
authenticates with an `Authorization: Bearer` header, which a cross-origin page cannot attach (CORS allows only
`WEB_ORIGIN`), so they are not CSRF-exposed.

**F-02 (medium) — login CSRF / same-site forgery on `/v1/auth`.** Nest registers an
`application/x-www-form-urlencoded` parser globally, and CORS does not stop "simple" requests. A cross-site page
can auto-submit a form to `POST /v1/auth/login` with the attacker's credentials; the response's `Set-Cookie`
(a top-level navigation) is stored, so the victim's next silent refresh signs them into the **attacker's**
account (classic login CSRF). `SameSite=Strict` also does not separate sibling hosts of the same registrable
domain (any `*.telvyn.co` page is "same-site" for `refresh`). INFERRED from source; not exploited (no DB in
Phase 1). **Fixed:** `CsrfOriginMiddleware` on every `AuthController` route refuses unsafe requests whose
`Origin` is present and not exactly `WEB_ORIGIN` (403), that a browser marks `Sec-Fetch-Site: cross-site`
(403), or whose body is not JSON (415 — form / multipart / text are exactly the preflight-free types).
Non-browser clients (no `Origin`, no `Sec-Fetch-Site`) and the web app (same `WEB_ORIGIN`, JSON or no body)
are unaffected. 9 unit tests (EXECUTED). E2E confirmation (a form POST to `/v1/auth/login` → 415; foreign
`Origin` → 403; web-app flows green) — **EXECUTED** 2026-12-04 on profile `ws-e` (WS-E-STEP5-REMEDIATION.md §D).

Interaction with WS-D (AUTH-REFRESH-001): the web client sends `POST /v1/auth/refresh` with no body and no
`Content-Type`; under Express 5 `req.body` is then `undefined` and `ZodPipe(RefreshDto)` rejects it (consistent
with the "reload signs out" symptom). This middleware allows bodiless requests, so WS-D's fix is not blocked;
if WS-D makes the body optional, the `Origin` check is what keeps a same-site bodiless forgery out.

## 4. RLS architecture

[`docs/ADR/0030-postgresql-rls-tenant-isolation.md`](../ADR/0030-postgresql-rls-tenant-isolation.md) — **Proposed**.
Notable finding while designing it — **F-04 (low, latent): the staged `apps/api/prisma/rls/enable-rls.sql`
must not be applied as is**: it casts `current_setting('app.tenant_id', true)::uuid`, which raises an error
(instead of matching no rows) once a pooled session has set and reset the GUC (`''::uuid`). It is not applied
anywhere today. ADR-0030 §3 specifies `NULLIF(…, '')`.

## 5. QA reliability notes

**CI-FLAKE S6-D1 ECONNRESET — root cause identified (SOURCE-INSPECTED).** `billing-account-lifecycle.e2e.test.ts`
drives supertest against `app.getHttpServer()` **without** `app.listen()`. supertest then opens and closes a
listener per request; the S6-D1 cases fire 4–5 requests concurrently, and a closing listener can reset an
in-flight connection. This is exactly the S8 flake fixed on 2026-11-30 (CHANGELOG) by listening once on an
ephemeral loopback port. **Fixed** the same way in the S6-D1 file (typecheck + lint EXECUTED; E2E **EXECUTED** 2026-12-04 (25/25 on `ws-e`),
Phase 2). **Latent (F-06):** 13 more E2E files combine `Promise.all` with a non-listening server —
`billing-account-foundation`, `billing-account-provisioning`, `chart-of-accounts-foundation`,
`financial-audit-foundation`, `financial-authorization`, `financial-authz-foundation`,
`financial-permission-governance`, `financial-trust-boundary`, `ledger-foundation`,
`ledger-posting-concurrency`, `ledger-posting`, `prepaid-funding`, `role-escalation` (not all of their
`Promise.all` calls are HTTP). Recommended: a shared `listenOnce(app)` helper in the E2E harness, applied in one
reviewed change (several of these files are in WS-A's area).

Other notes: QA-LEASE-001 unchanged (not touched). Unit lane runs offline in ~80 s; the unit lane needs
`prisma generate` in a fresh worktree (OBSERVED: `Cannot find module '.prisma/client/default'` before it).

## 6. Findings list

| ID | Sev | Title | Status |
|---|---|---|---|
| F-01 | medium | `PermissionGuard` allowed routes with no declared permission (fail-open) | **Fixed** + Step 5 B: explicit `@Public` markers and a global fail-closed `ExplicitAccessGuard`; seven-class route table (see `WS-E-STEP5-REMEDIATION.md`) |
| F-02 | medium | Login CSRF / same-site forgery on cookie-bearing `/v1/auth` (urlencoded parser + simple requests) | **Fixed** in branch (unit + E2E on `ws-e`) |
| F-03 | high (potential) | `next` 15.5.24 image-optimizer RCE / bypass advisories; `/_next/image` enabled by default | **Remediated** (`603789b`): next 15.5.29, sharp 0.35.6; `next build` passed via heavy-job |
| F-04 | low (latent) | `enable-rls.sql` GUC cast errors after reset; never applied | Open — superseded by ADR-0030 design |
| F-05 | high | `body-parser` 2.3.0 compressed-body DoS on every JSON route (pre-auth) | **Remediated** (`603789b`): body-parser 2.4.0 under Nest's pinned express 5.2.1 (also multer 2.5.0, qs 6.17.1, proxy-addr 2.0.8) |
| F-06 | low | 13 E2E files share the S6-D1 ECONNRESET pattern | Open — harness helper proposed |
| F-07 | medium (deploy) — **implemented in Step 5 C** (`TRUSTED_PROXY_CIDRS`, default trust none; not activated) | Behind any reverse proxy every client shares the proxy's socket IP: per-IP login/refresh/reset rate limits collapse into one bucket (global lockout DoS, weaker brute-force limits) and audit IPs lose meaning. `trust proxy` must be set to the exact proxy hop(s) at deploy — and `proxy-addr` ≥ 2.0.8 then matters | **Code done** (Step 5 C, unit-tested); per-environment CIDRs are a WS-F / ADR-0031 deploy setting |
| F-08 | info | zod 3 memory advisory has no 3.x fix; bounded by body limits | Track (zod 4 migration) |
| F-09 | low | `POST /v1/telecom/carriers/:id/health-check` triggers an outbound probe under a read permission | Open — owner/product decision |
| F-10 | info | dev/test-only criticals (tinypool, cross-spawn) not reachable; need vitest 4 / in-range eslint deps | Track / in-range part under lease |

No finding is assessed as an exploitable critical in the current (undeployed) state; F-03 and F-05 must be
closed before any internet exposure.

## 7. Verification summary

| Check | Result | Label |
|---|---|---|
| `pnpm audit` | 48 advisories (5 C / 20 H / 21 M / 2 L) | EXECUTED |
| OSV-Scanner (lockfile) | 20 packages / 48 vulns, matches | EXECUTED |
| API unit lane (`vitest run`) | **998 passed / 0 failed / 0 skipped** (72 files; baseline 976 + 22 new) | EXECUTED |
| API typecheck (`tsc --noEmit`, src + test) | clean | EXECUTED |
| API lint (`eslint src/auth src/authz` + changed E2E file) | clean | EXECUTED |
| Route-coverage mutation check | removing `@AllowAnyMember` → 2 failures | EXECUTED |
| E2E (auth CSRF cases, S6-D1 fix, full regression) | focused 89/89; full 646 passed / 3 skipped | EXECUTED 2026-12-04 (Phase 2, `ws-e`, see STEP5 §D) |
| Web typecheck / tests / build | no web change | NOT RUN |
| Dependency remediation | lease not granted | NOT RUN |
| Trivy / Semgrep / gitleaks | memory-constrained workstation; OSV covers SCA | NOT RUN |
