# SECURITY.md — Telvyn DID Portal PROMAX

> Status taxonomy: see PROJECT_STATE.md (EXISTING / PLANNED / PROPOSED / UNKNOWN).
> Severity scale used by audits: CRITICAL / HIGH / MEDIUM / LOW / INFORMATIONAL.

## Current state — EXISTING

> **Updated 2026-08-29.** The original pre-code audit below (2026-08-26) is
> retained as history. Application code now exists (auth + tenancy + RBAC
> backend, static web shell). Implemented controls and the pre-Phase-12
> hardening are recorded in **"Implemented controls (2026-08-29)"** near the
> end of this document; read that section for what is actually in force today.

This document records: (1) the original defensive audit of repository content,
(2) the severity-classified findings register, (3) the committed control set,
(4) the 30-area security baseline every feature must ship against, and (5) the
**implemented** control set as of the pre-Phase-12 hardening pass.

---

## Defensive security audit — 2026-08-26

### Scope & methodology (OWASP-aligned, non-destructive)

- **Auditable surface today:** the repository's 17 Markdown files. No source
  code, configuration, environment files, CI definitions, or infrastructure
  exist; no system is running anywhere. Nothing was exploited or modified.
- **Performed:** full file inventory; secret scan (API keys, passwords,
  private-key blocks, provider token formats, bearer strings); sensitive-data
  scan (IP addresses, email addresses, connection strings/DSNs); search for
  config/env/certificate files; design review of the documented architecture
  against OWASP Top 10 / ASVS themes and telecom-specific practice (toll
  fraud, porting fraud, carrier credential handling).
- **Not performable (nothing exists):** code review of authn/z, session, JWT,
  CORS/CSRF/XSS/SQLi/SSRF handling, upload handling, webhook verification,
  rate limiting, tenant isolation. These become the standing baseline (§ below)
  and are re-audited when code exists.

### Findings register (prioritized)

| ID | Severity | Finding | Recommended fix (not yet implemented) |
|---|---|---|---|
| SEC-001 | **CRITICAL** (design gate) | **Tenant/customer isolation mechanism undecided** (= DB-002). Constitution mandates data-layer isolation, but app-scoped filtering vs PostgreSQL RLS is unresolved. Every week of feature work done before this decision multiplies retrofit risk; cross-tenant leakage is ranked #3 in the architecture risk register. | Resolve by ADR before the first migration; include automated tests that prove cross-owner queries return nothing. |
| SEC-002 | **HIGH** (design gate) | **Toll-fraud control design is principles-only.** "Spend/velocity/geo limits + balance checks" is locked in the constitution, but there is no concrete specification: no limit model, no default thresholds, no lock-down flow, no alerting rule. Toll fraud is the #1 ranked risk — an implementation gap here is existential, and telecom fraud starts within hours of exposure, not weeks. | Write the toll-fraud control spec (limits model, defaults, kill-switch, alert → RUNBOOK path) as part of the first call-affecting feature's design — that feature does not ship without it. |
| SEC-003 | **HIGH** | **No enforcement vehicle for the security process.** No git repository, no branch protection, no CI — so the constitution's gates (dependency audit, tests, security review in DoD, no red-main merges) are currently unenforceable by tooling. Human discipline is the only control. | `git init` + remote with protected main; CI skeleton (lint/typecheck/test/dependency-audit) as part of the repo scaffold — before feature code, not after. |
| SEC-004 | MEDIUM | **Port-out / LOA anti-hijack process undefined.** Number hijacking via forged port-out is a top telecom attack; only a PROPOSED PIN/approval flow exists, with no decided KYC/verification procedure (markets are UNKNOWN). | Decide port-out authorization flow (PIN + step-up MFA + notification-with-delay PROPOSED) in the porting-module ADR; align KYC to chosen markets. |
| SEC-005 | MEDIUM | **Payment rails undecided → compliance posture unknowable.** PCI scope (cards), AML/KYC + sanctions screening (crypto), and chargeback fraud handling all depend on the rail choice. No payment code exists, so no current exposure — but no compliance program can be scoped either. | Owner decides rails (BILLING.md UNKNOWN #2); document the compliance obligations of the chosen rails in this file before integration. |
| SEC-006 | MEDIUM | **Secret management is unchosen and the env contract doesn't exist yet.** No `.env.example`, no secret-manager decision. Nothing can leak today, but the first line of runnable code will need secrets, and ad-hoc handling at that moment is how credentials end up in git. | Choose the secret store with the hosting ADR; create `.env.example` (placeholders only) in the repo scaffold; add a secret-scan pre-commit/CI hook from day one. |
| SEC-007 | LOW | **Admin-operation safeguards are partially specified.** Step-up MFA on money/provisioning actions is locked, but maker-checker for manual credits and any impersonation feature are PROPOSED/undecided. | Ratify maker-checker for manual ledger credits; if impersonation is ever wanted, it requires its own ADR + full audit trail (already noted in ARCHITECTURE.md §6). |
| SEC-008 | INFORMATIONAL | **Secret & sensitive-data scan: CLEAN.** Zero credentials, private keys, provider tokens, connection strings, IP addresses, or personal emails in the repository. All pattern hits are design vocabulary ("token", "secret manager"). No config/cert/env files present. | Keep it that way: the CI secret-scan gate (SEC-006) makes this a machine-enforced property. |
| SEC-009 | INFORMATIONAL | **No exploitable runtime exists.** SQLi/XSS/CSRF/SSRF/IDOR/session attacks have no target. The 30-area baseline below is the contract that keeps it true as code lands. | Re-run this audit at the end of Phase 1 against real code. |

### Priority order for action

1. SEC-001 — isolation ADR (blocks all schema/feature work)
2. SEC-003 — git + CI enforcement skeleton (blocks safe collaboration)
3. SEC-002 — toll-fraud spec (blocks the first call-affecting feature)
4. SEC-006 — secret store + env contract (blocks the first runnable code)
5. SEC-004 / SEC-005 / SEC-007 — decided with their module ADRs (porting, billing, admin)

---

## Security baseline — the 30 audited areas

Every area below has **status: NOT BUILT** (no code exists). The table is the
per-area contract; a feature touching an area ships with its controls, tested.
OWASP refs: T10 = OWASP Top 10 2021, ASVS = Application Security Verification
Standard v4.

| Area | Required controls (PLANNED unless marked) | Ref |
|---|---|---|
| Authentication | argon2id (tuned, documented params); no password auth bypasses; generic failure messages | T10 A07, ASVS V2 |
| Authorization | Deny-by-default; per-route permission key checks; unguarded route = request fails | T10 A01, ASVS V4 |
| RBAC | Granular permission catalogue in DB; seed-migrated; tests assert route↔permission coverage | ASVS V4 |
| Sessions | Server-side revocable session records (IP/UA); absolute + idle expiry; logout revokes family | ASVS V3 |
| JWT | Short-lived access tokens; strong alg pinned (no `none`/alg confusion); aud/iss validated; clock-skew tolerance defined | ASVS V3 |
| Refresh tokens | Rotation on every use + reuse detection → revoke token family; stored hashed | ASVS V3 |
| MFA | TOTP for all, mandatory for admins; step-up on money/provisioning; ±1 step window; enrollment enforced at first admin login | ASVS V2.8 |
| Passwords | argon2id; min-length + breach-list check (PROPOSED); no composition theatre; rate-limited change/reset flows | ASVS V2.1 |
| API security | Contract-first validation of ALL input (DTO/schema); RFC 7807 errors without stack traces; request-size caps; UUIDs not sequential ids | T10 A03/A04 |
| CORS | Explicit allowlist of portal origins only; no `*` with credentials | ASVS V13 |
| CSRF | Anti-CSRF tokens or SameSite=strict on any cookie-auth surface; state-changing routes never GET | ASVS V4.2 |
| XSS | Framework auto-escaping + CSP (no unsafe-inline goal); output encoding; sanitize any rich-text if ever introduced | T10 A03, ASVS V5 |
| SQL injection | Parameterized queries ONLY; no string-built SQL; ORM raw-query use reviewed case-by-case | T10 A03 |
| SSRF | Outbound allowlist (carrier/payment endpoints); no user-supplied URLs fetched server-side without validation + IP-range denylist (link-local/RFC1918) | T10 A10 |
| File uploads | Only if needed (LOA docs): type/size validation, content sniffing, stored in object storage (never web root), served via signed URLs, AV scan PROPOSED | ASVS V12 |
| Webhooks | Signature verification per provider; replay window + dedupe by event id; no side effects on unverified payloads | ASVS V13 |
| Secrets | Secret manager only; DB stores references; zero secrets in git (machine-enforced scan, SEC-006) | T10 A05 |
| Environment variables | `.env.example` documents every variable with safe placeholders; prod env injected by host/manager, never committed | ASVS V14 |
| Tenant isolation | Data-layer enforcement (mechanism per SEC-001 ADR); cross-owner test suite | T10 A01 |
| IDOR | Ownership check on every single-resource fetch (not just lists); UUID ids | T10 A01 |
| Rate limiting | Per-IP + per-account limits on auth and public endpoints; fail CLOSED if the limiter store is down | ASVS V11 |
| Brute force | Progressive lockout/backoff on login + MFA verify; alerts on credential-stuffing patterns | ASVS V2.2 |
| Audit logs | Append-only; same-transaction as mutation; actor/action/entity/metadata/IP; denials logged; no secrets/PII in logs (redaction rules) | ASVS V7 |
| Payment security | No card data ever stored/relayed (rail-dependent, SEC-005); provider webhooks verified; refunds maker-checker (PROPOSED) | PCI-DSS scope-out |
| Wallet security | Balances derived from ledger; idempotency on every post; no admin set-balance; reconciliation alerting | — |
| SIP security | Only if SIP/RTP ever operated: TLS/SRTP, public-IP hosts outside CDN, fail2ban-class scanning defense, no default credentials, SIP ALG documented off | Telecom practice |
| Toll fraud controls | Concrete spec per SEC-002: spend/velocity/geo limits, balance gates before routing changes, kill-switch, real-time alerts | Telecom practice |
| Carrier credentials | Vaulted, least-privilege per integration; rotation runbook; never in DB rows or logs | ASVS V14 |
| Admin operations | Step-up MFA; audited; maker-checker on manual credits (PROPOSED); no impersonation without dedicated ADR + trail | ASVS V4 |

---

## Process — PLANNED

- Dependency audit + secret scan in CI (SEC-003/SEC-006); lockfiles committed.
- Security review is part of definition-of-done for every feature.
- This audit re-runs at the end of each phase against the real code; findings
  register is append-only (resolved findings get marked, not deleted).
- Incident response procedures live in RUNBOOK.md.

## UNKNOWN

- Compliance obligations (KYC/AML, data protection, PCI applicability) —
  follow from UNKNOWN launch markets and payment rails (SEC-005).
- Secret-manager choice — follows hosting decision (SEC-006).

---

## Phase 2 — Authentication foundation IMPLEMENTED (2026-08-27)

Backend: NestJS API (`apps/api`) + PostgreSQL (Prisma) + Redis, per ADR-0003.
Contract-first: `packages/contracts/openapi/telvyn.v1.yaml` authored first.

### Inspection result (migration analysis)
The only prior "auth" was the frontend shell's typed **null-session seam**
(`shell-config.ts`, `user-menu.tsx`) — no implementation existed, so **nothing
was broken and NO migration was required**. The seam was designed for exactly
this wiring; the web client consumes the new API unchanged in shape.

### Findings closed / advanced

| ID | Prior severity | Now |
|---|---|---|
| SEC-003 | HIGH — no git/CI enforcement vehicle | **Partly closed**: git initialized (Phase 1); env is boundary-validated (Zod, fail-fast); dep set pinned. CI pipeline still to wire (Phase 20 / DEVOPS). |
| SEC-006 | MEDIUM — no secret store / env contract | **Closed for dev**: `.env.example` documents every var; secrets Zod-validated at boot; `.env` gitignored; MFA secrets encrypted at rest (AES-256-GCM). Managed secret store still a prod deploy decision. |
| DB-007 | LOW — UUIDv7 mechanism unpinned | **Closed**: PostgreSQL 18 native `uuidv7()` pinned (ADR-0003). |

### Controls implemented (SECURITY.md baseline → EXISTING)

- **Authentication**: argon2id (m=64MiB,t=3,p=4), opportunistic rehash on login,
  constant-ish-time failure for unknown emails (dummy-hash verify), generic
  "Invalid email or password" (no enumeration).
- **JWT**: HS256 access tokens, 15-min TTL, issuer/audience pinned, `purpose`
  claim separates access vs the 5-min MFA-challenge token.
- **Refresh rotation + reuse detection**: 256-bit opaque tokens stored only as
  SHA-256 digests; every use rotates and marks the prior used; replay of a used
  token → **session revoked + `auth.refresh_reuse_detected` event**; concurrent
  rotation race resolved by a guarded `updateMany` (single winner).
- **Sessions / devices**: server-side `Session` rows (device label, IP, UA,
  lastSeen), list endpoint, per-session revoke, logout, logout-all. Access-token
  guard checks **live-session** on every request → revocation is immediate,
  not deferred to JWT expiry.
- **MFA/2FA**: TOTP (otplib, ±1 window), secret AES-256-GCM encrypted at rest,
  8 single-use recovery codes (hashed), disable requires **step-up** (password
  AND code). **TOTP replay guard (Phase 13-2B S1, BA-15):** each user's last
  accepted time step is stored; a code is accepted only for a later step, so a
  TOTP code works at most once (concurrency-safe conditional update).
- **Password reset / email verification**: 256-bit hashed single-use TTL tokens;
  reset revokes ALL sessions; requests always 202 (no enumeration); messages
  written to `EmailOutbox` seam (no fake sends).
- **Secure cookies**: refresh token in `httpOnly` `SameSite=Strict` cookie
  scoped to `/v1/auth`; `Secure` gated by `COOKIE_SECURE`; non-browser clients
  opt into body transport (`x-token-transport: body`).
- **Rate limiting**: Redis fixed-window per-IP + per-account budgets on login,
  MFA verify, refresh, reset, verification — **fail CLOSED** (503) if Redis is down.
- **Brute force**: progressive account lockout (5→1m, 8→5m, 10→15m, 15→1h),
  reset on success.
- **Audit**: `SecurityEvent` + `LoginAttempt` tables on every auth mutation;
  owner-visible login-history + security-events endpoints.
- **Error handling**: RFC 7807 problem+json filter — no stack traces, unexpected
  errors logged server-side as generic 500.

### Verification
`tsc` clean · 7 unit tests pass (crypto round-trip/tamper, lockout policy) ·
`prisma generate` + schema valid · `tsc -p build` → `dist/main.js` · env
fail-fast verified. The **13-scenario e2e suite** (`test/auth.e2e.test.ts` —
login, no-enumeration, refresh rotation + reuse revocation, sessions/revoke/
logout-all, lockout, full MFA incl. recovery-code single-use, reset+session
revocation, email verification, history/audit) runs against the real
Postgres+Redis data plane; it was **not executed in this environment** (no
container runtime; DB credential access gated here). Run it with the commands
in PROJECT_STATE.md before merge.

### Open (unchanged)
Tenancy isolation (SEC-001/DB-002) still CRITICAL-open — `User.tenantId` is a
reserved nullable column so Phase 3 is additive. RBAC (Phase 4) not yet wired;
current guard authenticates but does not yet check permissions.

---

## Phase 3+4 — Authorization foundation IMPLEMENTED (2026-08-27)

Tenancy + RBAC per ADR-0004. **SEC-001 (CRITICAL) → CLOSED.**

### SEC-001 → CLOSED — tenant isolation, server-enforced
- Active tenant is derived from the session's membership, stamped into the
  access-token `tid` claim, and re-verified against a **live membership** on
  every request (`TenantGuard`). Request body/params/query NEVER supply a
  tenant id for scoping — the "client-supplied tenant id is ignored" e2e case
  asserts a body `tenantId` cannot redirect a write.
- Data-layer choke point: scoped Prisma extension injects the context tenantId
  and **throws on unscoped access** to tenant-owned models (deny-by-default).
- Defense-in-depth (historical plan, superseded — corrected Step 13, 2026-12-15): this line
  originally cited an RLS FORCE migration under `prisma/migrations/rls/`; that directory never
  existed. Current state: **RLS is not active and no RLS migration exists on `main`.** The design is
  ADR-0030 (**Proposed**; amendment A1, NOLOGIN table owner, is owner-approved design direction
  only). The staged `apps/api/prisma/rls/enable-rls.sql` must not be applied (see "RLS" below).
  Production activation is a separate owner decision (ADR-0030 §9 step 4).

### Attack coverage (the five requested), tested
| Attack | Control | Test |
|---|---|---|
| Cross-tenant access | server-derived tenant + scoped reads | e2e: each owner sees only its tenant / member list excludes other tenants |
| IDOR | unique reads wrapped in `AND tenantId` → foreign id 404s | e2e: role-assign & role-delete on another tenant's id → 404, no mutation |
| Privilege escalation | deny-by-default RBAC; custom role cannot grant beyond creator's own grants | e2e: operator can't create roles (403); admin can't grant `wallet.credit` (403); roleless member 403 everywhere |
| Unauthorized API access | JwtAuthGuard on all tenant routes | e2e: no token → 401 |
| Unauthorized UI actions | frontend gates off the same permission set (`me`/context) — server is the authority | server-side enforced; UI gating lands with the admin screens (Phase 6) |

### Controls added to the baseline (→ EXISTING)
- **Authorization**: deny-by-default `@RequirePermissions` + `PermissionGuard`;
  `resource.action` permissions with wildcard grants; route↔permission coverage
  is explicit in the controller.
- **RBAC**: seeded permission catalog + system roles (owner/admin/operator/
  auditor); tenant **custom roles**; permission **groups**; assignment via
  membership.
- **Audit**: `AuditLog` written (scoped) on every authz mutation (tenant update,
  role create/delete, membership role assignment); owner-visible `audit-logs`
  endpoint gated by `audit.read`.
- **IDOR/least privilege**: custom-role creation refuses permissions the creator
  does not itself hold (no escalation), and unknown permission keys (400).

### Verification
`tsc` clean · **26 unit tests** (authorization wildcard/deny logic, tenant-scope
injection + deny-without-context, catalog integrity incl. auditor-has-no-mutate)
· build → dist · web tests still 13/13. The **authz e2e suite**
(`test/authz.e2e.test.ts` — cross-tenant, IDOR, privilege escalation,
unauthorized access, client-tenant-id-ignored, audit) requires the seeded data
plane and was **not run here** (no DB access in this environment); run per
RUNBOOK.md.

### Open
SEC-002 (toll-fraud spec) unchanged — due with Phase 12. SEC-005 (payment
rails) unchanged. RLS: originally recorded as "coded but enablement is a deploy step
(Phase 20)"; corrected Step 13 (2026-12-15): RLS is **not coded on `main`** (no policy, no data
path). Its design is ADR-0030 (Proposed); activation is a separate owner decision, not a deploy step.

---

# Implemented controls (2026-08-29) — pre-Phase-12 hardening

What is actually in force in the code today, verified against the running
system. Supersedes the "NOT BUILT" status of the auth/authz/headers rows in
the 30-area baseline above.

## HTTP security headers

**API (NestJS/Express, JSON-only)** — `helmet` in `apps/api/src/main.ts`,
tuned for an API that renders no HTML:
- `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'` — an API response must never load a resource, so the strictest policy is correct and cannot break anything.
- `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-site`, `Cross-Origin-Opener-Policy: same-origin`, `X-Powered-By` removed.
- `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()`.
- **Verified** on 200, 401 (auth) and 404 responses by `test/security-headers.e2e.test.ts` (3 tests).

**Web (Next.js)** — non-CSP headers in `apps/web/next.config.ts`
(`X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`,
`Permissions-Policy` as above); CSP is per-request in `apps/web/src/proxy.ts`.

## CSP (web)

Nonce-based, **production only**, in `apps/web/src/proxy.ts`. Dev has no CSP, so Next HMR/eval keeps working.
Next.js 16 (ADR-0034) renamed `middleware` to `proxy`; the file was `src/middleware.ts` until WEB-NEXT16-001.
The proxy runs on the **Node.js runtime**; Next 16 does not support Edge for proxy. It uses only Web-standard
globals, so the directives are unchanged. Do not enable `cacheComponents` / PPR: they are incompatible with a
per-request nonce.

**Pinned by tests:**
- `apps/web/src/csp.test.ts` (unit) checks:
  - the directives;
  - a 16-byte nonce that differs per request;
  - no `unsafe-eval` and no script `unsafe-inline`;
  - the nonce is forwarded to the request Next renders with;
  - no CSP in development;
  - the matcher.
- `apps/web/e2e/csp.spec.ts` runs on the production server (`next start`) in the browser acceptance lane and
  checks:
  - the header nonce appears on every `<script>`;
  - the nonce changes per request;
  - `connect-src` includes the API origin;
  - the page hydrates with zero CSP console violations.

- `script-src 'self' 'nonce-<per-request>' 'strict-dynamic'` — **no `unsafe-eval`, no `unsafe-inline` for scripts.** Next.js stamps the nonce onto its hydration/RSC scripts; `next-themes` gets the same nonce via a prop in `layout.tsx` → `app-shell.tsx`.
- `style-src 'self' 'unsafe-inline'` — **technically necessary**: Radix UI writes inline `style` attributes that cannot carry a nonce. Accepted: style-injection is far lower risk than script.
- `default-src 'self'`, `img-src 'self' data:`, `font-src 'self'` (fonts self-hosted via `next/font`), `connect-src 'self'`, `object-src 'none'`, `base-uri 'none'`, `frame-ancestors 'none'`, `frame-src 'none'`, `form-action 'self'`, `worker-src 'self'`, `manifest-src 'self'`, `upgrade-insecure-requests`.
- **Verified against the running production build**: all script tags nonced (11/11), the `next-themes` inline script executed (`data-theme` applied), React hydrated, **zero console CSP violations**.
- **Follow-up (next phase):** when the auth frontend calls the API on another origin, add that origin to `connect-src` in the middleware.

## HSTS

**Production only, at every layer that terminates TLS, but authored to avoid
conflict:**
- API: `helmet` emits `Strict-Transport-Security: max-age=31536000; includeSubDomains` only when `NODE_ENV=production` (off in dev/test — verified by the header test).
- Web: `next.config.ts` emits the same header only when `NODE_ENV=production`.
- **Responsibility & deployment requirement:** the **edge (Cloudflare / reverse proxy) is the canonical HSTS authority** for `portal.telvyn.co`. The app-level HSTS is a defensive fallback for direct-origin traffic; keep `max-age` and `includeSubDomains` consistent across edge and app. `preload` is intentionally OFF until the domain is committed to HTTPS-only (enabling preload is a one-way door). Local HTTP dev is never pinned (prod-gated).

## PostgreSQL RLS — DEFERRED (ADR-0005; redesign ADR-0030 Proposed)

RLS is **not operative**, by explicit decision (**ADR-0005**). The app-layer
scoped Prisma client is the sufficient, tested isolation control at this stage.
Blockers: (1) app runs as the table-owner role, not a dedicated `NOBYPASSRLS`
role; (2) per-transaction `SET LOCAL app.tenant_id` wiring is a real data-layer
refactor under Prisma pooling; (3) system/admin/worker cross-tenant paths are
undesigned (none exist yet). `enable-rls.sql` is the staged artifact; a 5-step
activation plan is in ADR-0005, to revisit before multi-worker / prod launch.
**RLS is defense-in-depth and never replaces application authorization.**

**Current state (Step 13, 2026-12-15).** The paragraph above is the ADR-0005 record and is kept as
history. The redesign is **ADR-0030 (Proposed)**; its blocker status (§1): (1) **resolved for the
runtime** (`telvyn_app` owns nothing and is `NOBYPASSRLS`), while tables are still owned by the LOGIN
deploy role `telvyn_migrator` — amendment A1 (§11, owner-approved design direction, Proposed) moves
them to the NOLOGIN owner `telvyn_schema_owner`; (2) open — the transaction model and trusted
tenant context are ADR-0037 (reserved, draft, `docs/ADR/drafts/RLS-TXN-TENANT-CONTEXT.md`);
(3) designed in ADR-0030 §5 (definer readers, per-tenant workers), not implemented.
`enable-rls.sql` is not applied anywhere and must not be applied (F-04); ADR-0030 §8 retires it when
ADR-0030 is accepted. Scope when implemented: application
query bugs only (ADR-0030 A1.1). Production RLS is not activated anywhere.

### RLS verification lane (Step 13, verification only)

`.github/workflows/rls-verification.yml` (not a required check) applies an A1-shaped policy set for
the 8 telecom/fraud tables to a fresh **ephemeral** GitHub Actions PostgreSQL 18 database only
(`scripts/db/rls-verification/`), behind the additive E2E guard profile `ci-rls` (fixed host, port
55433, database `telvyn_rls_verify`, marker `telvyn-e2e/ci-rls`, server port, all migration checksums,
restricted non-owner `telvyn_fixture`, NOLOGIN owner without members, FORCE on exactly the protected
set, exclusive run lease and worker fence). Every gate session is a real LOGIN over TCP with a per-run
masked password (no superuser `SET ROLE`). The lane scripts refuse any cluster but the
dedicated ephemeral service (its `data_directory`, and no other database present), so a manual
run on a Launch Control or local cluster is refused before any cluster-wide role is created.
**Review M-1 / L-1, EXECUTED** (job `guard-negative`, `scripts/db/rls-verification/guard-negative.sh`,
run 49654907901 / job 152937478180 at `5a4545f`, 154 cases passed, 0 failed, 1 observation), on
throwaway PostgreSQL 18.7 clusters on the GitHub runner only:
- *M-1:* every lane script refused a wrong database (also with a forged marker), a missing or
  foreign marker, a missing lane flag, a non-dedicated `data_directory`, an extra database and a
  non-designated server port (port checked by `ci-rls-mark-instance.sql` only; the other scripts
  refused that case on the missing marker), with roles, memberships, databases, database settings and target
  objects / ACLs / policies / rows identical before and after (43 cases); positive control on the
  dedicated cluster: all 7 scripts succeed. `ci-rls-apply.sql` (migrator login, cannot read
  `data_directory`) refused with the window closed, as `telvyn_app` and as the superuser; the
  migrator login cannot CREATE / ALTER / DROP a role, GRANT a role, CREATE DATABASE or set the
  marker (11 cases). *Follow-up slice (EXECUTED, run 50511649737 at `634668b`, 163 passed / 0 failed / 1 observation):* every lane
  script now also checks the server port; on a dedicated-path cluster on port 5439 with a
  hand-set marker all 6 later scripts refused on that check, state unchanged (6 cases); snapshots
  also cover the probe's own database (review L2). *Residual:* with the window forced open by hand on a non-dedicated cluster
  the apply runs, changing only objects in that database; cluster-wide state is unchanged.
  *Shared bootstraps:* `ci-bootstrap-roles.sql` now refuses a cluster holding any non-`telvyn*`
  database before creating cluster-wide roles (EXECUTED: accepted on a telvyn-only cluster,
  refused on a fresh database and on a re-run once a foreign database existed, 3 cases; no
  caller changed). *Open (proposal):* `trust-roles-bootstrap.sql` has no server-identity guard;
  it runs on long-lived / staging / production databases before a release, so a guard needs an
  owner-approved per-environment identity declaration together with the deploy runbook
  (ADR-0030 §11.9).
  *Update 2026-12-20 (S13 bootstrap-identity slice, PR #80, draft):* both role bootstraps now refuse,
  before any role change, unless the caller is the bootstrap administrator and declares
  `env_identity` (= the database-level marker `telvyn.env_identity`), `server_port`, the other
  databases of the cluster and, for class `env` (staging / production), the recorded
  `system_identifier`; every repository caller and deploy runbook step 4.1 pass it
  (`docs/DEVOPS.md` "Bootstrap server identity"). Executable refusal / positive cases: `guard-negative`
  case I. An interlock against misdirected runs, not a security boundary.
- *L-1:* on a cluster with scram-sha-256 for local and host (0 `trust` rules, asserted before any
  login), login without a password is refused for all 6 LOGIN roles over TCP, the local socket
  and the container loopback, and a wrong password over TCP; the four runtime logins cannot
  `SET ROLE` / `SET SESSION AUTHORIZATION` to the migrator, the owner roles or the superuser,
  cannot grant themselves those roles and cannot `ALTER ROLE` themselves to SUPERUSER / BYPASSRLS;
  the app password does not authenticate the migrator or the superuser (89 cases).
  *Lane service (follow-up slice, EXECUTED, run 50511649737 at `634668b`):* initialised with scram-sha-256 for
  local and host; asserted before any role login: 0 `trust` rules, 0 hba errors, non-loopback
  client; gates 39/39. *OBSERVED:* the stock image-default `pg_hba` has 6 `trust` rules for the
  container's local socket / loopback; on that shape TCP through the port mapping still requires a
  password for every LOGIN role (EXECUTED). Local login on that shape is not attempted
  (GOV-AUTH-001); no-/wrong-password login probes against the lane service itself are NOT RUN
  (its `pg_hba` is asserted).
- *Merged state (PRs #74 `b5996b0` and #78 `c71e2c6`, 2026-12-19):* the workflow has no push trigger, so
  `main` is verified by **manual** `workflow_dispatch` runs, separate from automatic post-merge CI:
  run 50535232794 on `b5996b0` (54 migrations / 54 checksums) and run 50539799909 on `c71e2c6` (55 / 55,
  `RLS_LANE_AUTH_OK trust_rules=0`), both success. This verifies the ephemeral CI database only; RLS is
  not active on `main`'s runtime, in the CI application lanes or in any deployed environment.

The lane proves the
DB-level gates (missing and invalid context, cross-tenant reads/writes, rollback, connection reuse,
worker isolation, platform authorization at membership level only, financial trust-boundary
compatibility). ADR-0030 §5's per-permission platform check is not in the lane; it is required in
the A1 implementation slice. Gate 7.4 (full app E2E with RLS on) and the
HTTP part of 7.5 are **BLOCKED** (no RLS data path on `main`); 7.6 latency is NOT RUN.

## Authentication frontend — INCOMPLETE (next phase)

Not built in this hardening pass by design. The web app is a static shell with
**zero backend calls** and an honest `session.user = null` seam
(`apps/web/src/lib/shell-config.ts`) — **no fake auth, no client-stored
tokens**. Required frontend work (its own phase): login form → API `/v1/auth/login`,
MFA challenge/verify UI, session restoration (silent refresh via the httpOnly
cookie), logout / logout-all, session & device management screens, password
reset + email verification flows, tenant selection (from memberships), and an
RBAC/permission context to gate UI actions (backend enforcement already exists
and remains the source of truth — UI gating is convenience only).

## Security assumptions & deployment requirements

- **TLS terminates at the edge**; the API and web run behind it. HSTS is owned
  at the edge (app fallback only). Set `COOKIE_SECURE=true` in production so the
  refresh cookie carries `Secure`.
- **CORS** is locked to `WEB_ORIGIN`; set it to the real portal origin in prod.
- Secrets come from the environment / a secret manager — never git; `.env` is
  gitignored and untracked. `JWT_ACCESS_SECRET` and `APP_ENCRYPTION_KEY` must be
  strong per-environment values.
- The CSP `connect-src` and (future) WebRTC `Permissions-Policy: microphone`
  must be revisited when the auth frontend and the telecom softphone land.

## Carrier + credential security (Phase 12E, 2026-08-29)

- **Dual-nature isolation (ADR-0008):** carrier scope is server-derived; a
  tenant cannot read/update/delete/enumerate another tenant's carrier (IDOR →
  404) nor mutate a system carrier (403), nor escalate its own carrier's scope
  (client `tenantId`/`scope`/`system` fields are stripped by the Zod DTO —
  mass-assignment safe). e2e-proven.
- **Credential secrecy (ADR-0009):** the encrypted secret (`secretEnc`) is never
  selected into a carrier query (explicit credential `select` omits it) and
  never appears in any response, list, audit metadata, or error. Cross-tenant
  credential attachment → 404; tenant attaching a system credential → 403.
  e2e assertions verify the secret string is absent from responses and audit.
- Decryption is isolated to `revealForAdapter` (adapter boundary only); secrets
  are not cached in Redis or long-lived memory.

## SIP trunk security (Phase 12F, 2026-08-29)

- **Tenant isolation:** trunks are auto-scoped (`TENANT_SCOPED_MODELS`); B cannot
  read/update/delete/enumerate A's trunk (IDOR → 404). e2e-proven.
- **Mass assignment:** client `tenantId`/`scope`/`deletedAt` are stripped by the
  Zod DTO — ownership/scope immutable; no tenant/system escalation.
- **Carrier/credential authorization:** carrier must be caller-accessible;
  credential ownership + SIP_PASSWORD type enforced; secret never returned/logged/
  audited (verified absent in responses + audit).
- **SSRF/CRLF input hardening:** SIP host/URI reject control chars, CRLF/header
  injection, whitespace, and non-`sip(s):` schemes. **12F makes no outbound
  connections**; future probing requires egress allowlisting + private-network/
  DNS-rebinding protection (documented boundary in TELECOM.md).
- **Egress-target hygiene (F-S13-TEL-06, 2026-12-19):** a trunk endpoint is a future SIP-edge egress
  target, so `host` and the `sipUri` host also reject loopback, unspecified, link-local (incl.
  169.254.169.254), multicast and 240/4, IPv4-mapped / -compatible / NAT64 IPv6 in any spelling,
  fec0::/10 and non-canonical numeric IPv4 (decimal / octal / hex / short — reusing the
  `engine-endpoint.ts` SSRF helpers). Names rejected by spelling only (no DNS lookup): any
  single-label name (`redis`, `metadata`), `localhost`, `ip6-localhost`, `ip6-loopback`, and the
  suffixes `.localhost`, `.local` (incl. `.svc.cluster.local`), `.internal`, `.lan`, `.localdomain`,
  `.svc`, `.home.arpa`, plus all-numeric dotted names that are not a canonical IPv4 (`256.1.1.1`).
  `sipUri` also rejects URI headers (`?Route=…`), `maddr` (destination override), percent-encoded
  parameter names, percent-encoded control characters (`%00`–`%1f`, `%7f`), more than one `@`,
  `;` / `?` / a password in the user part, malformed / duplicate parameters, a malformed IPv6
  reference and an out-of-range port. Private RFC 1918 / CGNAT / ULA and TEST-NET ranges are still
  accepted pending an owner decision (F-S13-TEL-09). A public name that RESOLVES to an internal
  address (e.g. wildcard-DNS services such as nip.io, or DNS rebinding) is not caught at config time
  and must be blocked by the edge egress firewall (F-S13-TEL-09). Invariant: the edge resolves
  endpoints only from the verified htable and never re-parses a stored `sipUri`. The edge-control proposal's admission targets are htable
  references only (no free `uri`; E.164 `egressNumber` required for carrier targets).

## DID security (Phase 12G, 2026-08-29)

- **Tenant isolation:** DIDs are auto-scoped (`TENANT_SCOPED_MODELS`); B cannot
  read/update/delete/enumerate A's DID (IDOR → 404). e2e-proven.
- **Mass assignment:** create strips unknown keys (client `tenantId`/`scope`
  ignored → owned by ctx); update DTO is `.strict()` (unknown ownership key →
  400). Number + ownership immutable.
- **Relationship injection:** a DID cannot reference another tenant's carrier/
  trunk/routing-profile, a deleted relation, or an inconsistent carrier/trunk
  pair — all rejected server-side (400). Credentials are never reachable via DID.
- **RBAC:** reuses existing `did.read` (read) + `did.manage` (create/update/
  delete). Operator (no `did.manage`) is denied create (403).

## Routing profile security (Phase 12H, 2026-08-29)

- **Tenant isolation:** profiles auto-scoped; B cannot read/update/delete/
  enumerate A's profile (IDOR → 404). Mass assignment blocked (create strips
  unknowns; update DTO `.strict()`).
- **Destination validation:** typed + per-type validated; **webhook targets are
  SSRF-validated config** (https only, public host — private/loopback/link-local/
  multicast + credentials-in-URL + control chars rejected) and **never fetched**
  in 12H. Foreign carrier/trunk references rejected (400).
- **Bounds:** priority/retry/timeout bounded; schedule timezone IANA-validated;
  no scripting/executable config (declarative only). No runtime requests during
  CRUD.

## Routing policy security (Phase 12I, 2026-08-29)

- **Loop protection:** self-failover rejected (incl. normalized phone numbers);
  `maxAttempts` + retry counts bounded → no unbounded/infinite retry config.
- **Typed failover** validated per type (webhook failover still SSRF-validated;
  never called). Oversized-config bounds (≤100 rules, ≤5 conditions, string/int
  caps). `failoverEnabled` requires ≥1 condition.
- **Atomic optimistic-concurrency updates** (`version` + `expectedVersion` → 409)
  prevent lost-update races; rule replacement is all-or-nothing. Mass-assignment
  unchanged (create strips unknowns, update `.strict()`). No runtime calls in CRUD.

## LCR security (Phase 12J, 2026-08-29)

- **Tenant isolation:** LCR policies auto-scoped; B cannot read/update/delete/
  enumerate A's policy (404); a route cannot reference a foreign carrier/trunk
  (400). Mass assignment blocked (create strips unknowns; update `.strict()`).
- **Cost safety:** integer micro-units (no float/NaN/Infinity), non-negative,
  bounded. No billing/charging performed. No secrets in LCR (carrier/trunk are
  id references; responses assert no `secretEnc`/password).
- **Atomic optimistic-concurrency updates** (`version`/`expectedVersion` → 409);
  route replacement all-or-nothing. Deterministic ordering (no incidental order).
  No runtime network calls in CRUD.

## Engine foundation security (Phase 12K, 2026-09-01)

- **No secret exposure.** The `EngineConfigurationIntent` fed to adapters carries
  credentials only as a `credentialRef` id — never a plaintext secret, encrypted
  blob, or `secretEnc`. Secrets stay in the vault (ADR-0009); nothing in 12K reads
  or persists them. Status/sync responses, audit metadata, and log lines are all
  asserted secret-free (e2e greps responses for `secret|password`).
- **No secret/error leakage in logs or errors.** `EngineService.normalizeError`
  suppresses unknown-error detail (returns a fixed `"engine operation failed"`),
  so engine-internal exception text can never reach a controller or client.
  Structured logs emit only provider/engineId/operation/correlationId/duration/
  outcome/code — no payloads.
- **No SSRF / injection / arbitrary code paths.** Adapters are resolved **only**
  through `EngineRegistryService`'s static type→class map; unsupported providers
  are rejected and tenant-controlled class/module names are impossible (no dynamic
  instantiation). No tenant-supplied engine endpoints/URLs exist — sync targets a
  registered platform engine, not an arbitrary host. No command execution, no
  outbound network calls (adapters are stubs).
- **Bounded resource use.** Every adapter call runs under a timeout guard (default
  5 s, hard cap 30 s) via `Promise.race` — never infinite wait, never unbounded
  retry. A hung probe degrades to honest `UNKNOWN`, not a hang.
- **Honest health + honest failure.** Health is `UNKNOWN` for stubs (never fake
  `HEALTHY`); `sync` returns HTTP 501 `NOT_IMPLEMENTED` rather than fabricating
  success.
- **Platform-only + audited.** Both endpoints sit behind `PlatformGuard` +
  permission gates (`telecom.health.read` / `telecom.manage`); a customer tenant
  is 403 even as owner, unauthenticated is 401. Every sync attempt is audited
  (`telecom.engine.sync_attempted`) with a correlation id.

## Engine runtime integration security (Phase 12L, 2026-09-01)

Phase 12L builds the runtime *integration boundary*. No live SIP/RTP and **no
network egress** occur (the wired connector is the honest `NullEngineConnector`),
but the security controls are real and tested.

- **Canonical SSRF egress policy** (`engine-endpoint.ts`) — the single authority
  for validating a management endpoint before any egress. Requires an explicit
  `http`/`https` scheme, forbids credentials-in-URL and control/CRLF characters,
  and permits only a **public host**: blocks `localhost`/`*.local`/`*.internal`,
  loopback (`127/8`, `::1`), RFC1918 (`10/8`, `172.16/12`, `192.168/16`), CGNAT
  (`100.64/10`), link-local (`169.254/16` incl. **cloud metadata**, `fe80::/10`),
  unique-local (`fc00::/7`), multicast/reserved, `0.0.0.0/8`, **IPv4-mapped &
  NAT64 IPv6**, and **alternate IP representations** (decimal/octal/hex). A
  connect-time `assertResolvedIpAllowed` re-checks the DNS-resolved IP
  (**rebinding defence**). Endpoints are **platform-configured only** (PlatformGuard),
  never tenant input; the policy is enforced both at config time (engine
  create/update → 400) and pre-connect. This is the canonical *egress* policy —
  distinct from the 12H webhook check (a config-time gate for never-called URLs).
- **No command / dialplan / XML injection.** Providers are driven by typed
  operations only (`healthCheck`, `applyConfiguration`, future `reload`) — never
  `execute(userCommand)`, raw ESL/AMI, or user-supplied dialplan/XML/Lua. No shell
  execution; no `exec`/`spawn` on untrusted input.
- **Secret-safe.** The desired-config fingerprint is computed over the secret-free
  `EngineConfigurationIntent` (credentials are `credentialRef` ids); version
  snapshots (`TelecomConfigVersion`), health events, logs, and audit metadata are
  all secret-free (e2e greps responses/audit for `secret|password`). The vault is
  never read into a response.
- **Bounded + fail-closed.** Bounded connect/request/operation timeouts and
  bounded retry/backoff (centralized per provider); the Redis sync mutex
  (`SET NX`) fails closed — Redis down → sync refused (503), never a double-apply.
  Concurrent sync → 409.
- **Honest.** Reachability that is unproven → `UNKNOWN` (never fabricated
  `HEALTHY`); sync → `501 NOT_IMPLEMENTED` (never fake success); `appliedVersion`
  stays `null` because nothing is applied.
- **IDOR/BOLA-safe + audited.** All runtime endpoints are PlatformGuard + permission
  gated (customer 403, unauth 401, nonexistent 404); health-check / sync / rollback
  attempts are audited with correlation ids and secret-free metadata.

## Engine private-network management allowlist (Phase 12M-2, 2026-11-17)

A real engine management plane is reached over a PRIVATE transport (a WireGuard
address behind an mTLS gateway), which the canonical policy above denies by
default. Phase 12M-2 adds a **narrow, explicit allowlist** that authorizes a
specific private IP + port **individually** — it narrows, never widens, egress.

- **Address-only, never a name.** An entry matches on the IP address, so a
  hostname can never be allowlisted — defeating DNS-rebinding to an arbitrary
  address. Forbidden hostnames (`localhost`, `*.internal`, …) stay forbidden
  regardless of the allowlist.
- **No blanket RFC1918.** IPv4 entries must be `/24..32` (a blanket `10/8`,
  `172.16/12`, `192.168/16` is rejected); IPv6 entries must be an exact address
  (`/128`). A port is **mandatory** per entry — an allowlisted host is reachable
  only on its declared port(s).
- **Same allowlist at config AND connect time.** `parseEngineEndpoint` (engine
  create/update) and `assertResolvedIpAllowed` (connect-time, post-DNS) consult
  the same allowlist, so a resolved IP that is private-but-not-allowlisted — or
  allowlisted-but-on-the-wrong-port — is still refused.
- **Platform-only, fail-closed source.** The allowlist comes from the platform
  env `ENGINE_MGMT_ALLOWLIST` (comma-separated `CIDR@port[;port…]`, e.g.
  `10.9.0.1/32@8443`) — never tenant input. Malformed tokens are dropped
  (fail-closed → that endpoint stays blocked). **Unset (the default) = empty
  allowlist = the strict public-only policy, unchanged.** No egress occurs yet;
  the wired connector is still `NullEngineConnector`.

## Real Kamailio management connector (Phase 12M-3, 2026-11-17)

Phase 12M-3 adds the first real engine connector — a **read-only JSONRPC health
probe** (`core.version`) over the private mTLS gateway. It remains **off by
default**; nothing changes until the platform opts in.

- **Default off, env-gated.** `ENGINE_CONNECTOR` unset (or anything other than
  `kamailio`) → `NullEngineConnector` (no egress). `kamailio` → the real connector
  — and even then nothing is contacted until an engine has an allowlisted
  management endpoint AND an `ENGINE_API` credential. Flipping the flag alone
  changes no behavior.
- **Single network seam.** All egress goes through one injectable transport
  (`EngineHttpTransport`); connector logic is unit-tested with a mocked transport
  (no live egress). The real `NodeHttpsEngineTransport` enforces **https + mTLS**
  (client cert presented, server cert verified `rejectUnauthorized: true`), a
  **connect-time rebinding recheck** (the same `assertResolvedIpAllowed` + allowlist,
  per resolved IP + port), **bounded** connect/request timeouts, and a **capped**
  response body.
- **Secret at the boundary only.** The mTLS client cert is a vault `ENGINE_API`
  credential, decrypted solely via `revealForAdapter` inside the connector, never
  cached, logged, or returned. A wrong-type or malformed credential → honest
  `UNKNOWN` (no egress). Proven in tests: the key body never appears in any `detail`.
- **Honest health.** Valid `core.version` → `HEALTHY`; the engine answered but not
  OK (non-2xx / JSONRPC error / no version) → `UNHEALTHY`; unreachable / unverifiable
  → `UNKNOWN` — never a fabricated `HEALTHY`. Transport failures map to a fixed,
  safe vocabulary (`connection refused`, `timed out`, `TLS verification failed`,
  `blocked by egress policy`) — raw provider/TLS text is never surfaced.
- **Scope.** Kamailio is a SIP router (`originate:false`); this connector is
  read-only health introspection. Pushing configuration is a separate later
  concern (no engine↔resource model yet) and is not done here.

## Live management plane validation (Phase 12M-4, 2026-11-17)

The connector was proven end-to-end against a disposable Kamailio 6.1.5 test
engine with the real transport — no mocks — confirming the security envelope
holds on the wire:

- **Private transport, SIP closed.** Management reaches Kamailio only via
  WireGuard (`10.9.0.1`) → nginx **mTLS gateway** (`wg0:8443`, `ssl_verify_client
  on`) → Kamailio JSONRPC on loopback (`127.0.0.1:8000`, source-restricted to
  `127.0.0.1`, path `^/RPC`). SIP/RTP remain closed; the public interface exposes
  only SSH + WireGuard. Kamailio runs a management-only config (no public SIP).
- **mTLS, both directions.** nginx presents a CA-signed server cert (SAN
  `IP:10.9.0.1`, which the connector verifies) and requires a client cert; the
  client cert is the vault `ENGINE_API` credential. The client **private key was
  generated on the control-plane host and never left it** (only its CSR went to
  the VPS CA) — it never transited any chat or the VPS.
- **Allowlisted egress.** The connector reaches the private IP only because
  `ENGINE_MGMT_ALLOWLIST=10.9.0.1/32@8443` authorizes that exact IP+port; the
  connect-time rebinding recheck re-validates the resolved IP. Result: honest
  `HEALTHY` from a real `core.version`.
- **Dev-host caveat (not a product control).** The control-plane host for this
  test is a Windows dev box; a MITM antivirus there (AVG Web/Mail Shield) will
  intercept TLS and present its own cert (`UNABLE_TO_VERIFY_LEAF_SIGNATURE`),
  which the connector correctly REFUSES — the strict `rejectUnauthorized` did its
  job. A production control-plane host has no such interception. See RUNBOOK.md.

## Engine config apply — htable diff-and-apply (Phase 12N-4b, ADR-0013)

The first operation that **changes engine state**. It mutates ONLY the dedicated
`telvyn` in-memory htable via typed JSON-RPC, never config/modules/routing.

- **Scoped to one htable.** The table name is a constant (`telvyn`); no RPC ever
  names another table. Stale-key deletion is restricted to **managed** keys
  (`did:`/`trunk:`/`route:`) — a foreign key in the table is never deleted.
- **Strict validation, no injection.** Keys are namespaced + non-numeric (so
  Kamailio can't reinterpret them as integer indices), length-bounded, control/CRLF
  rejected; values derive ONLY from safe fields (ids, validated E.164, enum, int) —
  never tenant free-text. A malformed desired set is rejected **whole, before any
  egress** (`INVALID_CONFIG`) — never a partial/sanitized push. Entry count is bounded.
- **Typed operations only.** `htable.dump`/`htable.sets`/`htable.delete` — no
  `execute`, no shell, no generated config blob, no arbitrary RPC method from input.
- **Verified or not applied.** After the bounded sets/deletes, a **re-dump** must
  equal the desired set or the result is `APPLY_INCOMPLETE` (never success). A
  **timeout** → `PENDING_RECONCILIATION` (12N-4a), applied version never advanced;
  the idempotent next apply re-diffs and reconciles.
- **Same transport envelope.** Goes through the connector over mTLS (server cert
  verified) + the connect-time rebinding recheck + bounded timeouts; the credential
  is revealed only at the boundary and never logged. Concurrency is still guarded by
  the Redis `SET NX` sync mutex. Audit carries `syncState` + correlation id, no payloads.
- **Off by default.** Production DI stays `NullEngineConnector` (NOT_IMPLEMENTED).
  The real apply engages only with `ENGINE_CONNECTOR=kamailio` + an allowlisted
  endpoint + an `ENGINE_API` credential, and the live mutation is operator-gated.

## Auth frontend security (Phase 12O-2c, 2026-11-18, ADR-0016)

The frontend sign-in flow against the existing `/v1/auth/*` endpoints. The
backend auth model (argon2id, short access token + rotating refresh with reuse
detection, server-revocable sessions, TOTP MFA) is unchanged — this is the
browser side only.

- **No token in JS-readable storage.** The short-lived access token lives only
  in memory (a module closure); it is never written to localStorage /
  sessionStorage / IndexedDB, so an XSS payload cannot exfiltrate it. The
  long-lived rotating refresh token is an httpOnly cookie the browser holds and
  JS cannot read; `credentials:"include"` carries it and we never send
  `x-token-transport: body`, so the refresh token never enters JS.
- **Reload survival via the cookie, not storage.** On load the client exchanges
  the refresh cookie at `/v1/auth/refresh` for a fresh access token. A full-page
  reload clears the in-memory token by design; the cookie re-bootstraps it.
- **Server stays the authority.** The `<AuthBoundary>` gate and the session
  context are UX only (what to render). Every API route keeps its own
  authentication + permission + platform checks; the frontend never makes an
  authorization decision. Permission checks are exact-match over the
  server-expanded set.
- **CSP.** Production `connect-src` is `'self'` plus the API origin, derived from
  `NEXT_PUBLIC_API_URL` so policy and client cannot drift; unset or same-origin
  collapses to `'self'`. No other CSP relaxation; `script-src` stays nonce-locked
  with `'strict-dynamic'`, no `unsafe-eval`.
- **No secrets in logs / URLs.** Credentials and MFA codes are sent only in POST
  bodies over the client; errors surface the RFC 7807 `title`/`detail`, never
  tokens. Sign-out revokes the server session (`/v1/auth/logout`) and clears the
  in-memory token.
- **No backend change.** No API, schema, DI-default, or auth-behavior change;
  production DI stays `NullEngineConnector`.

### Password reset + email verification (Phase 12O-2d, ADR-0016 addendum)

- **No account enumeration.** The reset-request UI always reports the same
  "if an account exists…" outcome (the endpoint is a fixed 202); the frontend
  never branches on existence.
- **Public routes are bare and isolated.** `/reset-password` and `/verify-email`
  render outside the session provider, the gate, and the shell (decided in
  `AppProviders`), so a token link exposes nothing of the authenticated app and
  fires no session calls. They read their one-time token only from the URL and
  send it only in a POST body.
- **Tokens, not sessions.** Reset/verify use short single-purpose tokens; a
  successful reset revokes all of the user's sessions server-side. No password
  or token is logged; errors surface the RFC 7807 title only.
- Server remains the authority on token validity, expiry, and rate limiting
  (login-ip / reset / verify limiters unchanged). No backend change.

### Permission-aware nav + route gating (Phase 12O-2e, ADR-0017)

- **Frontend gating is UX, never authorization.** The nav filter
  (`useVisibleNavItems`) and the route gate (`RouteGuard`) only decide what to
  render, from the session's expanded permission set. Every API route keeps its
  own permission + platform checks, so a hidden link, a hand-typed URL, or a
  tampered client exposes no data — the API refuses the call regardless.
- **Deny-by-default UX.** A module shows only when the session holds its
  permission key (from the server catalog); unknown/missing permission → the
  "Access restricted" state, not the page. The Operations landing is the one
  unguarded route so every member has a home.
- **No secret in the gate.** The gate compares plain permission keys already
  expanded server-side; it never sees roles' internals or any secret. No
  backend/API/schema/DI change.

### NOC read pages — platform gating + safe DTOs (Phase 12O-2f, ADR-0018)

- **Platform-only, UX + server.** The NOC ("Infrastructure") nav item and route
  require the platform tenant (`platform` flag) on top of `telecom.read`; the API
  enforces the same with PlatformGuard on every telecom controller. The frontend
  gate only hides/blocks the view — a non-platform member who hand-types the URL
  gets the API's 403, not data.
- **No secrets in the engine DTO.** The contracted `Engine` shape exposes
  `credentialId` as a vault reference only (never the secret) and `endpoint` as a
  management host reference (never a credential). Health is honest `UNKNOWN` for
  stub adapters — never fabricated.

### NOC mutating actions (Phase 12O-2i, ADR-0019)

- **Gated, confirmed, non-retrying.** The engine actions show per permission
  (Check-health → `telecom.health.read`; Sync/Rollback → `telecom.manage`); the
  server (PlatformGuard + permission) re-checks every call, so a visible button
  never implies authorization. Sync and rollback — state-changing — require a
  confirm dialog. Mutations go through the client, which **never auto-retries**,
  so a failed or ambiguous sync is never silently replayed (double-apply risk).
- **Honest outcomes.** The `501 NOT_IMPLEMENTED` returned by the Null connector
  is shown as the honest result it is, not a fabricated success. No secrets in
  the `SyncOutcome` / `EngineHealthReport` (versions are short fingerprints,
  details are safe reasons). No backend/API/schema/DI change.

## Node heartbeat ingest (Phase 12O-2ba, ADR-0020 slice 2)

The node liveness heartbeat is a **machine** ingest endpoint
(`POST /v1/telecom/nodes/:id/heartbeat`), outside the human auth model. Its
security posture:

- **mTLS-only, via a single seam, fail-closed.** Authentication is the node's
  `NODE_AGENT` mTLS client certificate, resolved by one `HeartbeatAuthenticator`
  abstraction — the inbound analogue of ADR-0011's `EngineConnector`. The seam
  **never** derives identity from a spoofable header or body field. The default
  `NullHeartbeatAuthenticator` produces no identity, so **every beat is rejected
  (401) today** — there is no inbound mTLS terminator in the environment yet (the
  app is a plain-HTTP JSON API behind a TLS-terminating proxy; the only mTLS is the
  OUTBOUND engine gateway). We do not pretend to have verified a certificate we
  never saw. A real terminator (app-terminated TLS socket, or a trusted gateway
  that forwards a verified fingerprint over an isolated path) is a drop-in.
- **Identity-bound (no cross-node forgery).** A verified fingerprint is accepted
  only if it equals the fingerprint stored (non-secret) on the node's `NODE_AGENT`
  credential; a node can report only its own health. No credential / wrong type /
  mismatch → 403. The node is looked up **only after** authentication, so an
  unauthenticated caller gets no node-existence oracle (401 regardless).
- **Rate-limited, fail-closed.** Per-node fixed window (`node-heartbeat` bucket);
  a Redis outage refuses the beat (503), never silently allows it.
- **No privilege, no state transition, no secret.** An accepted beat stamps
  `lastHeartbeatAt` only — it grants nothing and changes no health status (the
  dead-man's-switch evaluator owns transitions, slice 3). The payload is non-secret
  liveness (version/uptime) only.
- **Not in the audit log.** The audit log is an actor/tenant (human) record; a 30s
  machine beat has no honest actor and would firehose the OLTP audit table
  (ADR-0010). Accept/reject go to the structured logger (nodeId + correlation id),
  the same observability path as engine/node health.

## Node health evaluator — dead-man's-switch (Phase 12O-2bb, ADR-0020 slice 3)

The periodic evaluator that turns heartbeats into honest health:

- **Platform-gated action.** `POST /v1/telecom/nodes/health/evaluate` is PLATFORM +
  `telecom.manage`; a non-platform or under-permissioned caller gets 403. It is
  triggered by a platform operator or a dedicated external cron with platform
  credentials — not a public or node-facing endpoint.
- **Multi-instance safe, fail-closed.** A Redis `SET NX` lock ensures only one tick
  evaluates at a time across a horizontally-scaled fleet; if the lock is held or
  Redis is unavailable the tick is **skipped** (never a racing double-write of a
  transition), and the next tick retries. Same fail-closed posture as the engine
  sync lock.
- **Honest, bounded, caps at UNKNOWN.** Only genuine status changes are written, as
  append-only `HealthEvent` rows (the durable record); silence yields `UNKNOWN`,
  never a fabricated `DEGRADED`/`UNHEALTHY`. Idle ticks are logged, not audited; a
  tick that transitioned ≥1 node writes one bounded audit row — a ~90s cadence is
  never allowed to firehose the OLTP audit table (ADR-0010).

## Node-agent credential provisioning (Phase 12O-2bc, ADR-0020)

Attaching a node's heartbeat identity (`POST /v1/telecom/nodes/:id/credential`):

- **Private key never leaves the node.** The admin submits only the node's PUBLIC
  client certificate; the server derives the SHA-256 fingerprint and vaults the
  cert. There is no key generation or private-key handoff — the node keeps its key.
  The fingerprint (the heartbeat matcher) is non-secret and surfaced as the
  credential `hint`; the cert PEM is vaulted and never returned (`Node.credential`
  is a safe reference only).
- **Platform-gated.** PLATFORM + `telecom.manage`; nodes are platform-global, so the
  credential is a system (null-tenant) vault entry. A non-platform/under-permissioned
  caller gets 403.
- **Rotation is clean.** Re-attaching replaces the identity and soft-deletes the
  prior node-agent credential, so a node has exactly one active identity; detach
  soft-deletes it. Audited (`telecom.node.credential_attached` / `_detached`), no
  secret in the audit metadata (only the credentialId + non-secret fingerprint).
- **Closes the gap, not the terminator.** This makes a node's expected fingerprint
  known, so the heartbeat authenticator can bind a verified cert to the node — but
  acceptance still requires a real inbound mTLS terminator (none is deployed yet),
  so the ingest remains fail-closed until then.

## Financial authorization foundation — EXISTING (Phase 13-2B S1, 2026-11-26; merged PR #28)

ADR-0022 Amendment 5 BA-08/BA-15; owner decisions G1–G4. Merged to `main`; NOT deployed.

- **Wildcard exclusion:** a catalog permission flagged `wildcardExcluded` (high-risk financial authority)
  is never covered by `*` or `x.*` in `grantCovers`/`isAuthorized`, and is never materialized by
  `expandGrants` (seed and runtime) — only an explicit grant satisfies it. **No key is flagged in S1**
  (owner decision G3: the first is named in S5), so today's effective permissions are unchanged apart from
  the retired `wallet.credit`.
- **MFA-for-finance:** `TenantGuard` drops wildcard-excluded keys from the effective permission set of a
  user without MFA (fail closed).
- **Assignment fails closed (G4):** creating a custom role, or assigning roles to a member, that would
  confer a wildcard-excluded key is refused (403). The governed path (step-up, no self-assignment,
  same-transaction financial audit) is S2/S5 work.
- **`wallet.credit` retired** (catalog + stored rows); guarded by tests against reintroduction.
- **Server-side step-up (`StepUpService`, inert):** `issue` needs a fresh TOTP code (recovery codes are
  NOT accepted for financial step-up — an S1 implementation choice, **pending owner ratification before S5**; the replay guard applies), an ACTIVE user with MFA, a live session of
  that user whose active tenant is the bound tenant, and an ACTIVE membership in an ACTIVE tenant; it
  records a grant valid **300 s** (G1). `consume` single-uses it in one `UPDATE` that re-checks user,
  session, tenant, purpose, strict expiry, session liveness, user status and MFA, and can run inside the
  caller's transaction. Failures return a generic reason (no detail leak). No controller exposes it; no
  operation requires it yet (first: S5 provisioning).
- **Not in S1:** maker-checker (13-3/13-4 money operations), dual-control thresholds (open), the financial
  audit table and its write (S2), private ledger-context minting (S7), service identities for step-up-free
  flows. **Pre-existing, out of scope at S1:** `setMemberRoles` let any `member.manage` holder assign any
  role in the tenant, including `owner` (`*`). Recorded 2026-11-27 (S2 review) as a blocking gate before S5;
  **resolved by P1 (2026-11-28)** — see "Role-assignment escalation correction (P1)" below.

## Financial audit foundation — MERGED, INERT (Phase 13-2B S2, 2026-11-27; PR #31)

ADR-0022 Amendment 5 BA-14; owner decisions F1–F7. A foundation only — NOT deployed and NOT active commercial billing.

- **Separate from other audit planes:** `FinancialAuditEvent` records financial state changes; `AuditLog`
  (operational events), `SecurityEvent`/`LoginAttempt` (authentication) and the ledger (money history) are
  unchanged. An audit row is never a ledger entry and never commercial authorization.
- **Same transaction, fail closed:** `FinancialAuditWriter.record(tx, actor, event)` holds no database client
  of its own; it refuses a base client (anything exposing `$transaction`), opens no nested transaction, never
  retries and never swallows an error. Audit failure rolls the change back; a later failure rolls the audit
  row back. A rolled-back transaction leaves no audit row — denied-attempt recording (own transaction) is S5 (F2).
- **Attribution:** the actor comes only from the server-derived `TenantContext` (the event input has no actor
  field); human actors only (F3). A non-platform actor can only audit its own tenant (writer + DB FA004); a
  cited step-up grant must be the actor's (FA005); a cross-tenant BillingAccount reference is impossible
  (composite FK).
- **Metadata:** plain objects, ≤ 4096 bytes / ≤ 50 keys (writer and DB). A recursive denylist of sensitive key
  names (password, secret, token, TOTP/OTP/MFA, recovery, credential, CVV/CVC, PAN/card number, connection
  string/DSN/database URL, API/private/access keys) rejects the whole event; errors never echo submitted
  values. Raw step-up evidence is never stored — only the grant id. No free-text reason.
- **Immutability:** runtime SELECT + INSERT only; UPDATE/DELETE/TRUNCATE refused by privilege (42501) and, for
  the owner, by the guard triggers (FA001–FA003). Not claimed against superusers or an owner disabling triggers.
- **Inert:** the operation catalog is empty (F1); only `BillingModule` imports the writer (unit-tested); no
  endpoint, caller, audit read API or financial grant exists.
- **Open:** retention policy for stored IP address / user agent (append-only rows keep them indefinitely);
  idempotency-key format and replay audit suppression (S5); audit read projections (S8).

## Chart of Accounts foundation — IMPLEMENTED, INERT (Phase 13-2B S4, 2026-11-28)

ADR-0022 Amendment 5 BA-10; owner decisions D1–D6. NOT deployed and NOT active commercial billing.

- **No runtime path:** `telvyn_app` cannot execute `billing.ledger_account_open` and holds no LedgerAccount
  privilege (42501, asserted by `ci-privilege-check.sql`); PUBLIC EXECUTE revoked. No endpoint or caller.
- **Definer hardening:** SECURITY DEFINER owned by the NOLOGIN `telvyn_ledger_fn`, fixed `search_path`,
  schema-qualified references, no dynamic SQL (drift-checked). Platform authority is read from the trusted
  session context (`app.is_platform`); caller-supplied tenant and currency are only expectations checked
  against the locked BillingAccount. Not-found and other-tenant accounts share one sanitized error (LA001)
  — no tenant enumeration; messages carry no identifiers.
- **Least privilege:** the function owner gains column-scoped INSERT on LedgerAccount, column SELECT on
  BillingAccount and the lock-only UPDATE(`statusChangedAt`); no table-level INSERT/UPDATE/DELETE. Impact
  on `billing.ledger_post` reviewed: none (its fixed body never uses them).
- **Database-enforced:** same tenant and currency (composite FK), immutable link (LA006), approved
  taxonomy/code/type/normal balance (CHECK + trigger), reserved prefix, uniqueness (index) and RESTRICT
  deletes hold for direct writes by the table owner too. Not claimed against a superuser or an owner who
  disables triggers.
- **Concurrency:** the BillingAccount row lock serializes opens and status changes; E2E proves a waiting
  open sees a committed suspension (LA003) and concurrent duplicates yield exactly one account (LA005).
- **Open before S5:** lock timeout/retry values (S6); the runtime EXECUTE grant, authorization, step-up and
  same-transaction financial audit of the opening (S5).

## Role-assignment escalation correction (P1, 2026-11-28) — IMPLEMENTED

Mandatory pre-S5 prerequisite (owner instruction P1). Possession of `member.manage` / `role.manage` no longer
confers authority to delegate permissions the actor does not hold or to assign a protected role.

- **`PUT /v1/members/:id/roles`** (`TenancyService.setMemberRoles`): one transaction, `SELECT … FOR UPDATE` on
  the tenant row, so every role change of a tenant is serialized (no lost-update / mutual-demotion race). Under
  the lock the actor's effective permissions are **re-derived from the database** (same derivation as
  `TenantGuard`: active membership, active tenant, non-deleted roles, MFA-for-finance) — a demotion that
  committed after the request context was built is honoured. Refused:
  - self-modification (403) — no self-escalation, no self-lockout;
  - a role set conferring any permission the actor does not hold (403) — `admin` cannot assign `owner`;
  - modifying a member who holds any permission the actor does not hold (403) — protected roles: an `admin`
    cannot demote or strip an `owner`;
  - wildcard-excluded financial keys (403, G4/BA-08, unchanged);
  - roles of another tenant or deleted roles (409, unchanged);
  - removing the last ACTIVE `owner` (409).
- **`DELETE /v1/roles/:id`**: deleting a custom role strips its permissions from every holder, so the actor
  must hold everything the role confers (403 otherwise). Creating a custom role already required this.
- **Indirect paths reviewed:** there is no invite / registration / membership-creation path in the API (memberships
  and their roles are created only by `prisma/seed.ts` and operator tooling); custom roles cannot be modified after creation (no update route);
  cross-tenant role ids and membership ids resolve to 409 / 404; system roles are read-only templates.
- **Behaviour change:** the system `admin` role no longer assigns `operator` or `auditor` (they hold
  `wallet.read` / `cdr.read`, which `admin` lacks). Owners can assign any role.
- **Tests:** `test/role-escalation.e2e.test.ts` (10, real Postgres + Redis through HTTP, incl. a concurrent
  mutual owner demotion and a demoted-actor re-derivation); `test/authz.e2e.test.ts` unchanged and green.
- **Not in P1:** the governed assignment path for wildcard-excluded financial permissions (S5,
  `billing.account.provision`).

## Platform BillingAccount provisioning — IMPLEMENTED (Phase 13-2B S5, 2026-11-28; NOT deployed)

Owner decisions O1–O7. Controls, each enforced in the application AND re-checked in the database:

- **Authorization:** PLATFORM tenant + explicit `billing.account.provision` (wildcard-excluded, MFA-only) +
  fresh step-up grant. The controller uses `JwtAuthGuard` + `TenantGuard` only, so refusals reach the
  service and are recorded as DENIED financial audit events; the SECURITY DEFINER function re-verifies
  platform membership, MFA, the explicit role permission and same-transaction grant consumption (BP001–BP004).
- **Step-up (O1):** TOTP only, replay guarded, 300 s, single use, bound to user/session/tenant/purpose,
  rate-limited (10 per 5 min per user), generic 403 on failure, `SecurityEvent` on issue/failure. Recovery
  codes are never a financial step-up factor (account recovery unchanged).
- **Direct-INSERT grant review (material weakness avoided):** the S5 plan's direct `BillingAccount`
  SELECT/INSERT grant for `telvyn_app` would have let any runtime-role code create accounts with arbitrary
  owners, numbers and keys, skipping authority checks, the ledger account and the audit event. It was **not
  granted**. Provisioning goes only through the definer function, and the deferred BP010 constraint refuses a
  commit lacking the ledger account or the ALLOWED audit event.
- **Transaction provenance (P5):** financial writes need a client from `runInTrackedTransaction`
  (module-private WeakSet) and a database probe proving an open transaction block; base, scoped, untracked
  and finished clients are refused.
- **Audit (O6/O7):** typed per-operation schemas; server-derived values; no IP / user agent (DB CHECK);
  runtime holds INSERT only on `FinancialAuditEvent` (no SELECT) — no cross-tenant audit exposure.
- **Honest limits:** a party already holding the runtime database role can still INSERT a `StepUpGrant`
  (S1 G2 grant) and an audit row; the database checks then still require a real MFA-enabled platform member
  with the explicit permission, but the TOTP proof itself is an application-layer control. RLS (ADR-0005)
  remains deferred and a production prerequisite.
- **Open owner decision:** the governed assignment mechanism and delegation authority for
  `billing.account.provision` (no runtime path exists in S5; fixture rows are used by tests only).

## BillingAccount lifecycle transitions — MERGED (Phase 13-2B S6, PR #35, `cd06bb3`, 2026-11-30; NOT deployed)

Owner decisions S6-D1..D4 (ADR-0022 Amendment 6). Controls, each enforced in the application AND re-checked
in the database:

- **Authorization:** PLATFORM tenant + the edge's explicit permission — `billing.account.suspend` for
  ACTIVE↔SUSPENDED, `billing.account.close` for every closure edge. Both are wildcard-excluded (never via
  `*`, `billing.*`, `billing.account.*`) and MFA-only. The database re-checks platform membership, MFA, the
  coarse permission before the lock and the exact edge permission after it (BL001/BL002), so a
  suspend-only holder cannot close. A replay re-checks the original edge's permission.
- **Step-up every time:** a fresh single-use grant for purpose `billing_account.transition`, consumed in
  the same transaction (BL003); a grant for another purpose or session is refused. A mandatory reason code
  from the owner-approved list (2026-11-30); codes are not scoped per edge and **confer no authority** — they
  never relax authorization, step-up, the matrix, the closure checks or any fraud/compliance control.
- **No runtime write path (S6-D2):** the earlier plan's column-level runtime UPDATE on
  `BillingAccount.status` would have let runtime-role code change a status without the matrix, the
  permission, the step-up, the closure checks, the history or the audit. It was **not granted**:
  `telvyn_app` holds no BillingAccount or history privilege and may execute only the definer function.
- **Atomic evidence:** status, append-only history row (BL011, owner included) and ALLOWED financial audit
  event commit together (deferred BL010). Every refusal by an authenticated member, including lock
  exhaustion (ACCOUNT_BUSY), is a DENIED financial audit event in its own transaction.
- **Locking (S6-D1):** ascending-id `FOR UPDATE` via one primitive, `lock_timeout` 2 s, 10 s transaction,
  up to 3 jittered retries on 40001/40P01/55P03 — at most 4 attempts, each its own transaction rolled back
  (grant consumption included) before the next, so a retry never duplicates an audit event or consumes a
  grant — then 503 with exactly one DENIED event (fail closed; E2E-verified). No deadlock-free claim.
- **Honest limits:** as in S5, a party already holding the runtime database role can insert a
  `StepUpGrant`; the database still demands a real MFA-enabled platform member with the explicit
  permission. RLS (ADR-0005) remains deferred and a production prerequisite.
- **Closure scope:** **Zero-balance closure is NOT commercial account-closure readiness.** Before commercial closure is activated, checks for active reservations, open invoices, unsettled usage and every other financial obligation remain mandatory (BA-06), as does the refund-vs-forfeit decision (13-8 / Phase 15).
- **Open owner decisions / tracked gates:** governed assignment / delegation of `billing.account.provision`,
  `billing.account.suspend` and `billing.account.close` (fixture rows in tests only; never assigned to real
  users); refund vs forfeit at closure (13-8 / Phase 15); commercial closure obligations above.

## Restricted financial metadata reads — IMPLEMENTED (Phase 13-2B S8, 2026-11-30; NOT deployed)

ADR-0022 BA-01 / BA-12, Amendment 7. Controls, each enforced in the application AND re-checked in the
database:

- **Permission model:** `billing.account.read`, `billing.lifecycle.read`, `billing.audit.read` — separate
  keys so account visibility never implies lifecycle or audit visibility. All wildcard-excluded (never via
  `*` or any `billing.*` pattern) and MFA-only (effective permissions drop them without MFA). Assigned to
  no system role; fixture custom roles in tests only; never assigned to real users.
- **Tenant visibility matrix:**

  | Caller | Own tenant accounts / lifecycle | Other tenant | Cross-tenant list | Financial audit |
  |---|---|---|---|---|
  | CUSTOMER member + key | yes (no actor ids) | 404 | 403 | 403 |
  | RESELLER member + key | yes, own accounts only | 404 | 403 | 403 |
  | PLATFORM member + key (platform path) | yes | yes, audited | yes, audited | `billing.audit.read` only, audited |
  | Any role without the explicit key (incl. owner `*`) | 403 | 403 | 403 | 403 |

- **Database boundary:** five SECURITY DEFINER read functions (owner `telvyn_ledger_fn`, hardened
  `search_path`, qualified names, no dynamic SQL, PUBLIC revoked; drift-checked) are the runtime's only
  read path; the two INVOKER helpers are owner-only. `telvyn_app` holds no SELECT on any financial table
  (drift + privilege checks + E2E prove 42501). The function owner's audit read is column-level and excludes
  `ipAddress`, `userAgent` and `stepUpGrantId`. **X-R03 closed.**
- **Input / output:** strict DTOs (unknown keys → 400), allowlisted enum / uuid filters, no client sort,
  page size ≤ 100, audit window ≤ 92 days; the database re-validates scope, limit and filters (RD002 /
  RD003). Masked projections (ADR-0022 S8-R5). Cursors carry no authority. Unknown and foreign ids are the
  same 404.
- **Audit privacy:** financial audit reads never return tokens, sessions, TOTP or recovery material, SIP
  credentials, IP addresses, user agents, step-up grant ids, idempotency keys or internal errors. Audit
  history is never modified. Platform reads write an `AuditLog` entry with filter metadata only.
- **No write side effects:** READ ONLY transaction + 5 s statement timeout; E2E proves no financial row
  changes and consistent reads during concurrent S6 transitions.
- **Capacity (follow-up 2026-11-30):** when reads cannot get a connection or transaction slot in time, or hit
  the statement timeout, the API returns 503 (generic message; only the error code is logged) instead of a
  500. Authorization, tenant scope and integrity are unaffected — nothing is read or written on that path,
  and a failed platform read writes no `AuditLog` row. No per-caller rate limit exists on the read routes;
  rate limiting and pool sizing are activation items.
- **Honest limits:** the database re-verifies the *claimed* actor's authority but cannot authenticate the
  caller; code already running as the runtime role could name a real reader (same runtime-trust class as
  the open `StepUpGrant` insertion weakness — S8 does not rely on step-up and adds no grant path). Not a
  new material weakness while no real user holds a read key. RLS (ADR-0005) remains a production
  prerequisite.
- **Register (carried + new):** financial-permission assignment governance (now also the three read
  keys); runtime `StepUpGrant` insertion weakness (OPEN); S8 runtime-trust limit (OPEN, above);
  QA-LEASE-001 (OPEN); SEC-DEP-001 (OPEN, before commercial Beta); production RLS (OPEN); commercial
  closure obligations (OPEN); **LIFECYCLE-POLICY-001** transition-specific reason codes (PROPOSED commercial
  activation gate); Node 20 CI maintenance (OPEN); S2 review register (`BILLING.md`; X-R03 now resolved,
  X-R06 open for S7, M-R02 owner decision).

## Financial trust boundary — S9 findings (OPEN, 2026-11-30)

Proven with rolled-back probes as `telvyn_app` (`test/financial-trust-boundary.e2e.test.ts`); full assessment
and remediation architecture in `FINANCIAL_FOUNDATION_ACCEPTANCE.md` §4.
- **FIN-TRUST-001 (critical for activation):** the runtime role executes `billing.ledger_post` directly, so a
  compromised application or runtime credential can post balanced, single-tenant ledger transactions with no
  permission, MFA, step-up, minted context or audit.
- **FIN-TRUST-002 (high):** the runtime role can INSERT `StepUpGrant` rows and set `consumedAt` — a grant
  without TOTP. Supersedes the "step-up insertion weakness" entry (same finding).
- **FIN-TRUST-003 (high, new):** the runtime role has full DML on `User` (incl. `mfaEnabled`), `Session`,
  `Membership`, `MembershipRole`, `Role`, `RolePermission`, `Permission` — the tables every SECURITY DEFINER
  re-verification reads — and INSERT on `FinancialAuditEvent`. A probe completed a full S6 suspension with
  self-assigned authority, a manufactured grant and a self-written audit event; every commit-time invariant
  passed.
- **Not affected:** ordinary authenticated users (HTTP only; TOTP-backed step-up, server-derived authority).
- **Not mitigations:** WeakSet provenance, TypeScript, ESLint, caller-settable GUCs, DEFINER re-checks, or RLS
  while the runtime can write the tables policies read.
- **Status (S9):** OPEN at S9 closure. **Superseded by the Phase 13-3A remediation below.**

## Financial trust boundary — Phase 13-3A remediation (2026-11-30, ADR-0023; NOT deployed)

- **Identities:** `telvyn_app` (general), `telvyn_authn` (MFA state, recovery codes, TOTP replay guard,
  step-up issuance), `telvyn_finance` (financial functions, grant consumption, financial audit). All
  restricted (no SUPERUSER/CREATEDB/CREATEROLE/BYPASSRLS/REPLICATION, NOINHERIT, no memberships, cannot
  `SET ROLE` to any other role); created by an admin script, privileges by migration, drift-checked.
- **FIN-TRUST-001 — remediated (credential boundary):** `telvyn_app` has no EXECUTE on any financial
  function. `ledger_post` refuses (`LG040`) without an unconsumed `LedgerPostingAuthorization` created by the
  current transaction through the operation-keyed `ledger_context_authorize` (catalogue `FinancialOperation`,
  owner-written, **empty**), matching operation, actor, tenant, currency and ledger accounts; a posting
  cannot commit without an ALLOWED audit event referencing it (`LG041`). `app.*` GUCs are consistency checks
  only, never authentication.
- **FIN-TRUST-002 — remediated:** only `telvyn_authn` can create a grant (privilege + identity guard), after
  TOTP verification under the replay guard; only `telvyn_finance` can consume one. Recovery codes stay
  excluded from step-up. MFA columns and recovery codes are writable only by `telvyn_authn` (`AZ010`/`AZ011`).
- **FIN-TRUST-003 — remediated, fail closed:** guard triggers refuse every non-owner grant of protected
  (`^billing\.`) authority (`AZ001`–`AZ005`); a unit test keeps that set equal to the TypeScript
  wildcard-excluded keys. Non-financial administration and the P1 role-escalation fix are unchanged. No
  runtime assignment path exists until 13-3B (maker-checker).
- **Residual risks (owner-visible, ADR-0023):** RR-1 one API process holds all three credentials and the MFA
  key — a compromised **process** is not contained (register TB-RR-1, decision required before commercial
  activation); RR-2 `telvyn_finance` can consume a genuine operator grant within its life and write audit
  rows; RR-3 `telvyn_authn` can mint grants / change MFA state (TOTP is verified in the application);
  RR-4 `telvyn_app` can still impersonate users for non-financial purposes and re-activate suspended
  memberships; RR-5 RLS still absent (SEC-RLS-001) — **RLS is not claimed to fix any FIN-TRUST finding.**
- **Evidence:** `test/financial-trust-boundary.e2e.test.ts` (S9 probes re-run on all three identities plus
  alternate paths), `ci-privilege-check.sql`, `ledger-drift-check.sql` (`TRUST_BOUNDARY_DRIFT_OK`);
  per-finding record in `FINANCIAL_FOUNDATION_ACCEPTANCE.md` §4A.

- **Step-up expiry is now enforced by the database (SG004)** — migration `20261130210200_step_up_expiry_enforcement`: a guard refuses consuming an expired `StepUpGrant` for every consumer (provisioning BP003, lifecycle BL003, `ledger_context_authorize`, governance FG003), closing a pre-existing S1 gap where a compromised `telvyn_finance` could consume a grant past its 300 s life (found by the 13-3B governance E2E suite, case 11c).
- **Security-review hardening (Phase 13-3B)** — migration `20261130210300_financial_permission_governance_hardening` (additive): step-up expiry measured with `clock_timestamp()` and grants issued after the consuming transaction began refused (SG004, M1); approval and the membership/user/tenant revoke triggers serialise on shared advisory locks (M2); `Tenant.type` is owner-only (AZ012), the effective-authority helper re-checks the policy's tenant types, and a tenant leaving ACTIVE revokes its assignments (`TENANT_INACTIVE`, no restoration) (M3); one revoke grant revokes at most one assignment (L1); the FIXTURE interlock reads the database-level marker (L3); PostgreSQL 18 asserted. The bootstrap script re-checks eligibility in its INSERT and records operator and client (L2). Residuals and GOV-RATE-001: ADR-0024 "Security review".

## Financial permission governance + maker-checker — IMPLEMENTED + VERIFIED (Phase 13-3B, 2026-11-30, ADR-0024; NOT deployed)

Remediates OSF-GOV-001 **with gate evidence** (`FINANCIAL_FOUNDATION_ACCEPTANCE.md` §4B). No financial
permission is assigned to a real user; the production posting catalogue is still empty.
- **Single source of financial authority (G1):** every `billing.*` key is effective **only** through an
  ACTIVE `FinancialPermissionAssignment` of a user who is ACTIVE, not deleted and MFA-enabled, in an
  ACTIVE membership of an ACTIVE tenant. All four evaluators follow this rule: the SQL helper
  `billing.billing_account_actor_has_permission` (read scope, transitions BL002, `ledger_context_authorize`),
  provisioning BP002 (its inline role join is removed), API `TenantGuard` and `TenancyService.authorityOf`
  (shared `membershipAuthority`; they now also ignore soft-deleted and other-tenant roles and require
  `User.status = ACTIVE`). A `billing.*` key on a role, a wildcard, a custom role or a membership-role change
  confers **nothing**; the 13-3A owner-only write guards (AZ001–AZ005) stay in place.
- **Delegation ≠ financial authority (G3):** new wildcard-excluded keys `billing.governance.request`,
  `.approve`, `.revoke`, `.read`. They are **OWNER_ONLY** in `FinancialPermissionPolicy`: the runtime
  workflow cannot mint governors. They are provisioned only by `scripts/db/fin-gov-bootstrap.sql` (G4;
  one assignment per run, asserted database name, owner-approved `change_ref`, ACTIVE MFA PLATFORM
  membership, `kind = BOOTSTRAP`, OWNER event). **Not authorized for production users in 13-3B.**
- **Maker-checker (G5/G7):** request → approve / reject (checker) or cancel (maker) → assignment; each
  action needs its own governance key and a fresh step-up grant for its own purpose
  (`financial_permission.request|approve|reject|cancel|revoke`), bound to the user, tenant **and
  session**, consumed in the same transaction (FG003). Separation of duties: no self-request; checker ≠
  maker ≠ subject (FG020, also CHECKs); no reciprocal approval within 90 days (FG021); the maker is
  re-validated at approval (FG022); a decided or concurrently decided request fails (FG015, row lock);
  no duplicate effective assignment (FG012, partial unique). The checker must present the
  `detailsHash` they reviewed (stale → FG016). Requests expire after 24 h (G6).
- **Revocation:** emergency revocation by one actor holding `billing.governance.revoke` (+ step-up);
  automatic, permanent revocation when a membership or user leaves ACTIVE, is soft-deleted, or disables MFA
  (`MEMBERSHIP_INACTIVE` / `USER_INACTIVE` / `MFA_DISABLED`). Re-activation restores nothing — a new
  governed request is required. This removes the financial impact of RR-4 re-activation.
- **Audit (G8):** `FinancialPermissionEvent` is append-only; a deferred constraint trigger refuses COMMIT of
  any request / assignment state change without its event (FG090). Events never carry TOTP codes,
  credentials, tokens or session secrets (≤ 2 KB structured details). Denied API attempts are recorded as
  DENIED `FinancialAuditEvent`s (`financial_permission.*` operations; no ALLOWED code is catalogued for them).
- **Identities (G10):** new NOLOGIN, unelevated, membership-free owner `telvyn_fin_gov` (created by
  `trust-roles-bootstrap.sql`; SET membership for the migrator only inside the pre/post window). It owns the
  twelve `billing.fin_gov_*` functions, reads identity tables through column grants only (never credential
  columns) and holds nothing on ledger, billing, MFA, step-up issuance, financial audit or role tables.
  `telvyn_finance`: SELECT on the four governance tables + EXECUTE on the six entry points; `telvyn_app`:
  SELECT (`id`, `membershipId`, `permissionKey`, `status`) on assignments only; `telvyn_authn`: none.
- **Recorded defect (corrected before commit):** the function ACL statements of `20261130210000` ran as a
  non-owner and were ignored; the drift check caught it; `20261130210100` re-issues them as the owner with a
  fail-closed assertion. No applied migration or checksum was edited; the intervening state was inert.
- **Residual risks:** **TB-RR-1 unchanged** (one API process holds all three credentials and the MFA key)
  — design `docs/design/TB-RR-1-process-isolation.md` is **PROPOSED, not implemented**, and is
  **mandatory before commercial activation** and before any real assignment (G9). **RR-2 now includes
  governance** (a compromised `telvyn_finance` holding a governor's live grant can act as that governor;
  completing an assignment needs two governors' live grants for two purposes). RR-3, RR-4 (non-financial),
  RR-5 / SEC-RLS-001 unchanged. **UI-GOV-001:** no governance web UI (API only) — a recorded deviation from
  the constitution's definition of done.
- **Evidence:** drift `FIN_GOV_DRIFT_OK` (G-R1..G-R7) and the extended TB-R2 allow-list in
  `ledger-drift-check.sql`; `PRIV_CHECK_GOVERNANCE_OK` in `ci-privilege-check.sql`; unit and E2E suites —
  EXECUTED (verify-clean rebuilt from empty with owner approval, 2026-11-30): 31/31 migrations applied after `trust-roles-bootstrap.sql`, none failed or rolled back; checksums 31/31 byte-exact (no tracked migration modified); 11/11 drift blocks incl. `FIN_GOV_DRIFT_OK` (G-R1..G-R9); `PRIV_CHECK_OK` + `PRIV_CHECK_GOVERNANCE_OK`; API unit 56 files / 769 tests; full guarded E2E (run alone): 4 sequential guarded batches (each with its own run lease and Gate A/B, 31 migrations) covering all 42 files: 39 files passed / 3 skipped, 522 tests passed / 3 skipped — single-process full runs aborted fail-closed on run-lease loss (QA-LEASE-001: the pinned lease connection is transparently re-established after a local TCP reset; guard not weakened); governance suite 39/39 (incl. security-review cases SR-M1, SR-M3a, SR-M3b, SR-L1); web 39 files / 257 tests; typecheck, lint, `prisma validate`, production build green; gitleaks 0 findings (53 changed files). An earlier pre-hardening run (30 migrations) lost its run lease while build/unit ran concurrently and aborted fail-closed (QA-LEASE-001; lease not weakened).

## Trusted ledger-context minting — IMPLEMENTED, INERT (Phase 13-2B S7, 2026-11-30; NOT deployed)

ADR-0022 BA-09, Amendment 8.
- **Boundary:** one production module mints contexts (`FinancialAuthorizationService`); an architecture test
  and an ESLint import rule fail the build otherwise. A plain, spread, cloned or brand-copied object is never
  a context (WeakSet registry, 13-1). Contexts are single-use and, when minted, bound to their transaction,
  BillingAccount, currency and ledger accounts through a module-private map.
- **Authority is server-derived and re-verified:** scope from the session's tenant, permissions from the S1
  effective set (wildcard-excluded keys need explicit assignment and MFA), a step-up grant consumed in the
  same transaction, then the SECURITY DEFINER `billing.ledger_context_authorize` re-checks the claimed actor,
  key, MFA, grant, scope, lifecycle and linked ledger accounts under the account lock. Forged client-side
  claims (permission set, tenant type, foreign session or purpose grants) are refused — E2E-proven through
  the restricted runtime role.
- **Step-up insertion weakness (OPEN, Amendment 8 S7-R8):** the runtime role can INSERT `StepUpGrant` rows
  and set `consumedAt`, so a holder of the runtime credential could fabricate a consumed grant without TOTP;
  the database cannot verify TOTP. S7 does not widen this — that holder can already call
  `billing.ledger_post` directly — but it remains an activation prerequisite needing its own trust-boundary
  design. Not resolved here.
- **Governance:** no new permission; no assignment or delegation path for any financial key.
- **Limit:** in-process provenance does not defend against a compromised runtime; only database privileges,
  structural constraints and future RLS (ADR-0005) do.

## QA-LEASE-001 — E2E run-lease false detection (OPEN, reliability)

- **Evidence (EXECUTED/OBSERVED, `local-verify`, 2026-11-27/28):** 5 full E2E attempts — 3 passed, 2 aborted
  with "exclusive run lease LOST (lock not held by this run)". In 3 probed runs a read-only poll of
  `pg_stat_activity`/`pg_locks` (~2 s interval) saw one lease session per run, and **no sample** in which that
  session existed without its advisory lock; in the failed probed run the same session (same pid and
  backend start) held the lock until the run ended — after the client reported the loss.
- **Assessment:** suggests a **false detection** (the heartbeat query evaluated false although the lock was
  held), most likely by running on a different backend than the lease session. That connection-switch
  hypothesis is **unconfirmed**; sampling gaps of up to ~5 s mean a short-lived second session could have
  been missed, so the root cause is not conclusively established. The guard failed closed both times.
- **Residual risk:** reliability (unattended runs abort); a false-positive *safety* outcome is not shown to be
  impossible and is not claimed so.
- **S6 occurrence (EXECUTED, `verify-clean`, 2026-11-28):** first full E2E attempt 15:41–15:46 aborted with
  the same "lease LOST" message after 17 of 38 files (none failing). Unit tests and a production build ran on
  the same machine in that window; **no evidence links the abort to that load** — the cause is not
  established. Re-run 15:49 (nothing else running): 35 files / 392 tests passed, 3 skipped. Both logs kept
  with SHA-256 sums in `D:\Claude Dev\portal.telvyn-evidence\qa-lease-001\2026-11-28-s6\` (outside the repo).
  Guard not weakened or bypassed; QA-LEASE-001 stays OPEN.
- **Follow-up (separate task, not S4):** diagnostics only — log the heartbeat's backend PID and the observed
  lock-owner PID on every negative result. The lease guard is not weakened or bypassed.

## E2E target safety — MERGED (INC-DB-001B, 2026-11-27; PR #29)

Corrective controls for incident INC-DB-001 (`docs/incidents/INC-DB-001.md`). This is a
safety interlock against configuration mistakes, **not** a security boundary against a
privileged or malicious operator.

- **Unit-only default lane:** `vitest.config.ts` includes only `src/**/*.test.ts` and
  `test/**/*.unit.test.ts`, and excludes every `*.e2e.test.ts`. `test/setup-unit.ts`
  pins `DATABASE_URL` / `REDIS_URL` to unresolvable `.invalid` sentinels, so neither
  Prisma's `.env` auto-load nor `dotenv/config` can supply a real target. `pnpm test`
  is this lane; `pnpm test:e2e` is the only E2E lane.
- **Gate A (pre-connection, pure):** `test/e2e-target-guard.ts` `validateGateA`.
  - Requires `TELVYN_E2E_PROFILE` (`local-verify` | `verify-clean` | `ws-a` | `ws-e` |
    `ci-ephemeral`; no default, no automatic selection; the retired `local-isolated` is refused
    with `RETIRED_PROFILE`). Ports 5432/5433/5434 and 6379/6380/6381 are refused in every
    profile (`PROTECTED_PORT`; 5434/6381 since launch C0, owner decision D9). Each profile pins fixed hosts, ports, database,
    roles and Redis DB; there is no host/port/database override and no wildcard name.
  - `local-verify` (INC-DB-001B-PRE2): `127.0.0.1:5435` / `telvyn_safety_verify`,
    Redis `127.0.0.1:6382` DB 0, marker `telvyn-inc-db-001b-local-verify` — the
    dedicated disposable verification environment (`docs/DEVOPS.md`).
  - Validates `DATABASE_URL`, `E2E_FIXTURE_DATABASE_URL` and `REDIS_URL` for URL
    syntax, protocol, host allowlist, explicit *published* port, database name,
    expected role (`telvyn_app` / `telvyn_migrator`), Redis logical DB, and the
    query parameters allowed. A URL fragment or a repeated query parameter is refused
    (`BAD_QUERY`, review L1).
  - Protected ports 5432/5433/6379/6380 are refused in **every** profile.
  - The retired `TELVYN_E2E_ALLOW_TARGET` is refused outright.
  - `ci-ephemeral` additionally requires `GITHUB_ACTIONS=true` and `CI=true`, and
    still names no protected port.
- **Gate B (post-connection identity, read-only):** `test/e2e-global-setup.ts` runs
  once, before any test file is collected. It checks:
  - `current_database()` and `current_user` on both connections;
  - PostgreSQL ≥ 18;
  - superuser refused;
  - the runtime role has no CREATEROLE / CREATEDB / BYPASSRLS / database CREATE /
    privileged-role membership;
  - both connections reach the same server;
  - every repository migration is applied and none is unfinished;
  - the DB marker `telvyn.e2e_instance` equals the profile marker **as a
    database-level setting** (`pg_db_role_setting`, `setrole = 0`, this database).
    A copy at role, role-in-database or cluster level is refused
    (`MARKER_OVERRIDE`), as is a session value that differs from the database-level
    value, and a database owned by `telvyn_app` / `telvyn_migrator`
    (`MARKER_WRITABLE_BY_TEST_ROLE`). So a test role cannot forge the marker with
    `ALTER ROLE … SET` (review finding M2). A test role that is a **member** of the
    database owner role (any membership, inherited or SET, via `pg_has_role(…, 'MEMBER')`)
    is refused the same way (review N1);
  - the Redis marker key `telvyn:e2e:instance-marker` and the logical DB match.

  The server-side port (`inet_server_port()`, 5432 inside a container) is reported
  but **not** required to equal the published host port. Probe errors are never
  echoed, and no diagnostic prints a credential or raw URL.
- **Exclusive run lease (review finding M1):** `test/e2e-run-lease.ts`. After Gate B
  passes, global setup takes a PostgreSQL session advisory lock
  (`pg_try_advisory_lock`) on a dedicated one-connection client in the verified E2E
  database. A second run against the same instance is refused (`INSTANCE_BUSY`)
  before any test file runs. That protects the state that cannot be run-owned: the
  GLOBAL kill-switch singleton and the loopback rate-limit windows.
  - A heartbeat (1 s, 3 s stall limit) exits the main process non-zero if the lock is
    no longer held by the same backend, so no further test file is scheduled.
  - **Worker execution fence (review N2, INC-DB-001B-PRE2):** every test-worker
    process holds a SHARED advisory lock (class `TELV`, object 2) on its own pinned
    session (`test/e2e-worker-fence.ts`, first `beforeAll` / last `afterAll`), and
    verifies every 1 s that the lease is held by exactly the published lease session
    (backend pid + `backend_start`). On loss, error or stall the worker SIGKILLs
    itself — Vitest 3 replaces `process.exit` in workers with a throwing stub, so
    `process.exit` cannot stop a worker. No test body, hook or cleanup of the
    interrupted file runs afterwards. A worker also terminates if its IPC channel to
    the main process closes. The lane is pinned to `pool: "forks"`.
  - **Drain:** a new run takes the lease, then requires the worker fence to be free
    (exclusive try-lock on object 2) twice, 5 s apart; a live worker of an earlier run
    makes it `INSTANCE_BUSY`. The 5 s grace exceeds a worker's detection bound
    (1 s heartbeat + 3 s stall), so no two runs mutate the instance at the same time.
  - **Bounds (not instantaneous, not atomic across PostgreSQL and Redis):** a
    statement or Redis command already sent may complete; detection is ≤ one
    heartbeat plus one in-flight check; a worker whose event loop is blocked cannot
    react until it yields. Live drills (local-verify) observed 1 write 136 ms after a
    lease cut and 4 writes within 774 ms after a worker-fence cut, then none.
  - Global teardown releases the lock, and PostgreSQL releases it if the run crashes.
  - This is an interlock between cooperating runs, not a defence against an operator.
- **Worker re-check:** every E2E file and `fixture-db.ts` import `test/e2e-guard.ts`
  first. It re-runs Gate A and requires the credential-free fingerprint that Gate B
  verified (Vitest `provide` / `inject`). A file run outside the guarded lane fails
  before any client is constructed.
- **No fallbacks:** all shared-target `??=` lines are removed. `fixture-db.ts` builds
  its client only from the validated `E2E_FIXTURE_DATABASE_URL`, with no
  `DATABASE_URL`, default-client or `.env` fallback.
- **Scoped cleanup (`test/e2e-run.ts`):**
  - Users carry a per-run email domain (`<runId>.e2e.telvyn.test`).
  - Tenants are reached only through run users, or through run-scoped prefixes for
    telecom, region and reservation names.
  - Redis uses cursor `SCAN` only. Rate-limit keys are reset for loopback callers and
    run emails only; fraud counters only for run-owned tenants.
  - A GLOBAL kill switch is deleted only if it was absent before the run and toggled
    by a run user.
  - Never `FLUSHDB`, `FLUSHALL` or `KEYS`, and never disabling triggers.
- **CI:** service ports are published on 55432/56379, and the `ci-ephemeral` markers
  are applied by a dedicated step. The unit and E2E lanes run as separate steps.
- **Tests:**
  - `test/e2e-target-guard.unit.test.ts`: Gate A/B negatives and positives with
    mocks, with no sockets.
  - `test/e2e-run-lease.unit.test.ts`: lease acquire, busy, failure, loss and
    release with a mocked driver.
  - `test/e2e-safety-static.unit.test.ts`: config, scripts and source scan.
  - `test/e2e-cleanup-scope.e2e.test.ts`: legacy-shaped sentinels survive the scoped
    cleanup on the isolated instance.

## Process isolation — IMPLEMENTED + VERIFIED (TB-RR-1, 2026-12-01, ADR-0025; not deployed)

- **Secrets per process (I1/I2):** api: `DATABASE_URL` (`telvyn_app`), `REDIS_URL`, `JWT_ACCESS_SECRET`,
  `APP_ENCRYPTION_KEY` (telecom credentials only), `API_CALLER_SIGNING_KEY`; authn: `AUTHN_DATABASE_URL`,
  `MFA_ENCRYPTION_KEY`, `MFA_LEGACY_DECRYPTION_KEY` (migration window only), `ATTESTATION_SIGNING_KEY`,
  `API_CALLER_PUBLIC_KEY`; finance: `FINANCE_DATABASE_URL`, `ATTESTATION_PUBLIC_KEY(S)`, `API_CALLER_PUBLIC_KEY`.
  Each refuses to start if another process's secret (or its `_FILE`) is present; errors name the variable,
  never the value. `<NAME>` and `<NAME>_FILE` together are refused.
- **Internal calls (I3):** Ed25519 caller assertion per request: pinned key, `iss=api`, `aud`, one `op` per
  route, SHA-256 of the exact body, `jti` single use (bounded per-process cache, fail closed when full), at most
  30 s life, 5 s skew; 16 KiB cap before parsing; strict zod bodies; errors sanitized to `{code}`. Timeouts:
  authn 5 s, finance 15 s (above finance's own lock-retry budget); an upstream 500 stays a generic 500.
  No runtime accepts `MIGRATOR_DATABASE_URL` or `E2E_FIXTURE_DATABASE_URL`.
- **Step-up evidence (I4):** authn verifies TOTP (replay guard + per-user failure limit) and issues a grant bound
  to user, session, tenant, purpose and operation digest, plus a 300 s attestation. Finance verifies the
  attestation with pinned keys (rotation list by `kid`), recomputes the digest from the request it executes,
  and consumes the grant atomically with the operation. Denials before verification are audited with
  `actorVerified: false`.
- **TOTP key (I5):** new secrets `m1:` AES-256-GCM under `MFA_ENCRYPTION_KEY`; legacy ciphertext re-encrypted on
  the next successful proof; without the legacy key it fails closed.
- **TOTP material unreadable to the general runtime (I8, `20261201090200`):** `telvyn_app` holds no SELECT on
  `User.mfaSecretEnc` / `mfaLastTotpStep` (writes were already refused by AZ010). Found in the TB-RR-1 security
  review: before it, a compromised general API could read every TOTP ciphertext and decrypt legacy envelopes
  with its own `APP_ENCRYPTION_KEY`. Production prerequisite: re-encrypt all legacy envelopes and drop
  `MFA_LEGACY_DECRYPTION_KEY` before activation. Since `20261201090300` it also holds no UPDATE on the MFA
  columns or `id` (closes an AZ010 equality oracle on `mfaLastTotpStep`).
- **Governance actor serialization (I13, `20261201090100` + `20261201090300`):** approval / revocation of the
  actor are totally ordered (advisory locks, platform-tenant key first + FOR SHARE + VOLATILE re-read); proved
  with `pg_blocking_pids` evidence (RACE-1..5); the lock order prevents the approve-each-other deadlock.
- **Independent security review (2026-12-01):** fixed — byte-exact operation digest (no Unicode
  normalization), actor lock order, per-column `User` UPDATE, `TELVYN_ENV_FILE` re-check after load, root-owned
  image code; refuted — MFA re-binding keeps financial authority (auto-revocation); documented — ADR-0025 I11
  (relayed code can disable MFA, login-code redirection, per-process jti / limiter state, egress policy).
- **Residual risk:** per-scenario table in ADR-0025 I11 — single-component compromise only; RR-TXSIG-001 (a
  compromised UI / API can relay a user-typed code for one operation of its choosing); RR-2 (compromised
  finance can use a live grant for another operation of the same purpose); RR-3 (compromised authn defeats
  the MFA factor but cannot reach finance alone); RR-4 (non-financial impersonation); RR-5 (no RLS);
  governance reads assertable by a compromised api (confidentiality only). Multi-component and host /
  orchestrator / secret-store administrator compromise defeat the isolation. Test-only `TELVYN_INPROCESS_SERVICES=1` is refused unless
  `NODE_ENV=test`.
- **Local secrets:** `scripts/dev/isolation-secrets.mjs` writes key files (0600) to git-ignored, docker-ignored
  `.secrets/isolation/`; never prints them; never generates database credentials.

## Prepaid manual funding — RR-2 and RR-TXSIG-001 closed for money movement (Phase 13-3C, 2026-12-02, ADR-0026; NOT deployed)

- **RR-2 (DB-verified digest, F8):** every step-up-protected writer recomputes the operation digest from
  its own arguments in PostgreSQL (`billing.operation_digest`, byte-identical to the TypeScript canonical
  form — parity vectors in `prepaid-funding.contract.test.ts`). A compromised financial service can no
  longer spend an operator's live grant on any other operation. ALLOWED `prepaid.funding.*` audit rows are
  written only by the definers (FA006). Residual **RR-2-AUD** (Low): extra ALLOWED rows for the
  pre-existing provisioning / lifecycle operations.
- **RR-TXSIG-001 (out-of-band confirmation, F9):** request and approve need, besides the TOTP, an 8-digit
  code delivered with the database-rendered transaction details (tenant, account, amount, bank reference,
  value date) to the user's email of record. CSPRNG code; only
  `HMAC-SHA256(HKDF-SHA256(MFA_ENCRYPTION_KEY, "telvyn/step-up-confirmation/v1"), id:code)` is stored;
  constant-time compare; 300 s; 5 attempts; a newer confirmation supersedes; 10 per user per 15 min (429).
  Enforced in the database (SG005: the grant insert needs a same-binding confirmation confirmed in the same
  transaction; unique per grant). `telvyn_app` / `telvyn_finance` have no privilege on confirmations or the
  outbox (42501 probes). Changing a user's email revokes every financial assignment (`EMAIL_CHANGED`).
- **Confirmation-required step-up purposes (ADR-0026 F9; Step 13, migration 55
  `20261216000000_funding_correction_nonposting_prereqs`, PR #72 `720cc11`; inert).**
  `billing.step_up_requires_confirmation` is the single database source. It now lists six purposes:
  `prepaid.funding.request` and `prepaid.funding.approve` (public; the existing funding flow), plus four **PROVISIONAL, not
  public** purposes reserved for the future reversal and refund operations: `prepaid.funding.reverse.request`,
  `prepaid.funding.reverse.approve`, `prepaid.refund.request` and `prepaid.refund.approve` (names pending owner
  confirmation of the ADR-0029 V1 naming). A `StepUpGrant` for any of them needs an out-of-band confirmation
  of the same user, session, tenant, purpose and digest, confirmed in the same transaction (SG005). The four
  are not in `STEP_UP_PURPOSES` (`apps/api/src/common/step-up.ts`), so the authentication service refuses to
  start a confirmation or issue a grant for them (`invalid_purpose`). Their core digest schemas
  (`apps/api/src/billing/funding-correction.contract.ts`, imported only by its unit test) exclude the
  D12 reason / evidence fields. No `FinancialOperation` or `Permission` row exists for them, and **no
  reversal or refund capability exists**. Any use is blocked on ADR-0029 acceptance (D11) and TXSIG-DELIVERY-001.
- **Maker-checker** for every amount: two people, two TOTPs, two confirmations; no self-approval (FN020);
  requester re-checked at approval (FN021); concurrent approvals post exactly once (E2E [17]).
- **Remaining (owner-visible):** TXSIG-DELIVERY-001 (no authn-domain sender — fail-closed); a user who
  confirms an operation they did not intend authorizes it; one person's mailbox + relayed TOTP defeats that
  person's confirmation (the second person still needed); RR-3 unchanged; FUND-REV-001 / FUND-RECON-001.
- Independent read-only security review (2026-12-02): no critical / high; F1 confirmation rendering gated
  on funder eligibility (no account details to non-funders), F2 attempt reserved atomically before the
  comparison, F3 code redacted from the outbox on delivery, F4 separator-insensitive bank-reference
  uniqueness — all fixed (`FINANCIAL_FOUNDATION_ACCEPTANCE.md` §4D PF-11). Accepted residuals: two
  user accounts of one person, cross-approval deadlock (fail-safe 503).

### Phase 13-3C-V — funding verification and completion (2026-12-02; not deployed)

Evidence: `FINANCIAL_FOUNDATION_ACCEPTANCE.md` §4E; ADR-0026 F13–F15. Migration
`20261202120000_funding_delivery_lock_order_audit_binding`.

- **Confirmation delivery (TXSIG-DELIVERY-001, PARTIAL).**
  - *Trust domain.* `AuthnMessageDeliveryService` runs only in the authentication service, as
    `telvyn_authn`. `telvyn_app` and `telvyn_finance` have no privilege on the outbox (42501, E2E V2h).
  - *Recipient.* The recipient is re-checked at send time: it must be the actor's current, verified, active
    address. An email change stops delivery (and revokes financial assignments). A change that races the
    send is detected afterwards and logged by id.
  - *Verified email.* Starting a confirmation requires `emailVerifiedAt`. `telvyn_authn` may read that column
    but not change it, nor `email`.
  - *What is sent and when.* The code is generated and MAC'd in the authentication service and stored only
    as a verifier. The plaintext sits only in the pending message body:
    - it is redacted on delivery;
    - it is redacted by the sweep once unusable (expired, superseded, confirmed, recipient changed);
    - the body is purged after 30 days (partial index keeps the sweep bounded).
    A retry never creates a new code; `FOR UPDATE SKIP LOCKED` keeps two workers from sending the same
    message at once.
  - *Failure handling.* A failed or delayed delivery stays pending until 15 s before expiry and is never
    sent late.
  - *No secret in logs.* Logs carry ids and counts only. No code appears in audit, security events, error
    responses or worker logs (E2E V1, V2d).
  - *Transport.* The only accepted transport is `disabled` (fail-closed). A production transport needs owner
    approval (provider, SPF / DKIM / DMARC, a secret held only in the authentication domain).
- **Compromised general API (RR-2 / RR-TXSIG-001, VERIFIED for money movement):** it cannot do any of the
  following (E2E V3a, V3b, V5c, V2h):
  - substitute the amount, account or reference (FN003);
  - present another request's hash (FN012);
  - redirect the email to a verified address of its choosing (residual EMAIL-VERIFY-001 is neutralised for
    funding by the EMAIL_CHANGED revocation);
  - read a pending code;
  - reuse a confirmation;
  - manufacture a grant (42501 / SG005).
- **Not phishing-resistant signing.** Mailbox compromise plus a relayed TOTP defeats one person's step, and a
  person can be talked into reading a code back. Maker-checker still requires a second independent person.
- **DL-1:** funding approvals take tenant, then user advisory locks in one order. Reciprocal funding
  approvals no longer deadlock (E2E V4b). GOV-DL-001: governance vs funding approvals can still deadlock
  (fail-safe 503).
- **FA007 (RR-2-AUD):** ALLOWED provisioning / transition audit rows must match a real change by the same
  actor, for the same tenant, in the same transaction, once (deferred trigger, definer-owned). Residual
  **RR-2-AUD-META** (Low): the financial service still writes those rows' descriptive content and may use
  other ALLOWED operation names.
- Independent read-only security review of 13-3C-V: no critical / high; low findings fixed or recorded
  (§4E).

## Financial balances, history and statements (Phase 13-3D, 2026-12-02, ADR-0027; NOT deployed)

Evidence: `FINANCIAL_FOUNDATION_ACCEPTANCE.md` §4F; E2E `financial-balances.e2e` S1–S10.

- **Authority:** new governed key `billing.balance.read`: wildcard-excluded, MFA-only, in no system role,
  effective only through an ACTIVE `FinancialPermissionAssignment`. `*` holders, owners / admins and
  `billing.account.read` / `wallet.read` holders get 403 (S1). Revocation, a suspended membership and a
  disabled user take effect on the next request (S2).
- **Database re-check:** every read goes through a SECURITY DEFINER function that re-verifies user, MFA,
  membership, tenant and assignment from the passed actor. A forged actor gets RD001 (privilege check). No
  ledger or funding table is readable by `telvyn_app` (S7); there is no unrestricted ledger SELECT.
- **Tenant isolation:** TENANT scope is fixed to the actor's tenant in the database. Another tenant's
  account, transaction or cursor is indistinguishable from an unknown one (S3). There is no reseller subtree visibility (S4).
- **Platform-only data:** clearing accounts, customer-fund totals, pending funding, funding request ids and
  counter legs are returned on PLATFORM scope only, behind `PlatformGuard` (S5). Actor ids, idempotency
  keys, grant ids, fingerprints and correlation ids are never returned.
- **Input:** strict Zod schemas (unknown keys refused), UUID ids and cursors, real calendar dates, period
  bounds, limit 1..100; the database independently refuses a limit outside 1..101 (S6).
- **Audit:** PLATFORM reads write operational audit rows (`billing_balance.*`,
  `platform_ledger_balance.read`) with ids and counts only (S8).
- **Independence:** reads do not call the financial service and take no ledger locks; a finance-service
  outage does not affect them (S9). Pool exhaustion / timeout → 503 (S10).
- **Independent read-only security review of 13-3D:** no critical / high / medium. Fixed: platform
  `entryCount` counted legs (L2, migration 39); the UI hid an inexact display (L3, now prefixed `≈`);
  customer wording on platform statements (I4); ADR wording (I1); drift pin for the cursor form (I2).
- **Residuals:**
  - reads are O(legs of the account); history pages and statements re-aggregate the history up to the
    period end, and platform totals scan every `customer_funds` leg (§4F; checkpoints are a future ADR);
  - only successful PLATFORM reads are audited; refused or 503 reads leave no operational audit row (L1,
    same as S8). TENANT-scope reads are not audited (same as S8);
  - no rate limit on these authenticated reads (existing limits cover authentication, step-up and node
    heartbeats only); cost is bounded per request by the 5 s statement timeout and the pool (OPS-POOL-001);
  - statements are not immutable documents.

## Bank reconciliation and financial exceptions (Phase 13-3E, 2026-12-03, ADR-0028; NOT deployed)

Evidence: `FINANCIAL_FOUNDATION_ACCEPTANCE.md` §4G; E2E `bank-reconciliation.e2e` (A–G) and
`financial-trust-boundary.e2e` (pinned definer sets).

- **No money movement:** reconciliation definers never write a ledger, funding or balance row (R1;
  asserted in migration 40 and in `BANK_RECON_DRIFT_OK`). E2E A1 proves the ledger is unchanged across a
  real maker-checker confirmation.
- **Authority:** four governed PLATFORM-only keys `billing.recon.read|import|propose|approve`
  (wildcard-excluded, MFA-only, in no system role, effective only through an ACTIVE governed assignment).
  CUSTOMER / RESELLER members, `*` holders and owners get 403; the web route is hidden and guarded for
  them (UX only).
- **Process isolation:** writes go API → finance service (signed internal call) → `telvyn_finance` →
  SECURITY DEFINER writers owned by `telvyn_ledger_fn`. `telvyn_app` can execute only the ten readers;
  it cannot touch the tables, writers or helpers (`PRIV_CHECK_BANK_RECON_OK`; trust-boundary pinned
  sets).
- **Maker-checker:** every account registration, match, reopen and exception resolution needs a
  proposer and a different decider, both holding the right key. Self-decision is refused even with both
  keys (`RC020`); in the UI the proposer sees "Awaiting another approver" instead of decision buttons. The decider must confirm the
  exact reviewed details (`expectedDetailsHash`, `v1:<64 hex>`): any change after review is `RC012`
  (stale). A proposer who has lost the key is refused at decision time (`RC021`).
- **Evidence-producer segregation (migration 44):** the user who imported a bank transaction's
  statement, and the user who requested or approved the funding request, can neither propose nor
  confirm a match between them (`RC020`, E2E C8). Without this, one person could approve a funding that
  never arrived, import a matching row and propose it, leaving an honest checker an EXACT candidate.
- **Database-boundary proof (E2E C9, 2026-12-03):** calling the propose / decide definers directly as
  `telvyn_finance` (no API) gives the same refusals: the statement importer `RC020`, a checker whose
  approve assignment was revoked `RC002` (403 through the API); concurrent producer + eligible user attempts
  leave exactly one live match, made by the eligible user. Minimum staffing that follows: four people per
  reconciled funding (ADR-0028 A11; RUNBOOK).
- **Step-up:** each proposal and decision needs a TOTP step-up grant bound to the operation details
  (operation digest), single use, short-lived, issued by the authentication service; the
  grant is consumed in the same transaction as the change. Bank-reconciliation purposes need no out-of-band
  confirmation code (no money moves).
- **Ledger verification:** matching trusts only APPROVED funding whose committed ledger transaction is
  re-verified at proposal and at confirmation (R12, `RC040`).
- **Input:** strict Zod DTOs; the CSV parser refuses non-UTF-8, control and invisible formatting
  characters (bidirectional overrides / isolates, zero-width, word joiner, embedded BOM), multi-line fields,
  formula-leading cells, future or impossible dates, extra columns, more than 2,000 rows or 1 MiB
  (ADR-0028 R3). Only the statement route family accepts a 1,536 KiB JSON body; on the internal link
  only the import / preview operations accept up to 2 MiB.
- **Evidence integrity:** imports and bank transactions are immutable (`RC091`) and never deleted
  (`RC092`); file and row dedup; identity conflicts open exceptions instead of merging.
- **Audit:** ALLOWED `bank_recon.*` rows are written inside the definer and required at commit
  (deferred `RC090`); `FA006` allows them only from the definer owner. DENIED rows come from the
  service's `FinancialAuditDenialRecorder`. Platform reads write operational audit rows
  (`bank_recon.*_read`). No account identifier, description, confirmation code or grant id is put in
  audit metadata; history reads never return `stepUpGrantId` (migration 42), and the history API
  passes only an allow-listed set of scalar `details` keys (the account fingerprint, grant ids and
  digests the definers record are never served).
- **Data minimization:** the full bank account identifier is used only to derive a fingerprint and a
  last-4 hint; it is never stored, logged or returned.
- **Independent security review (2026-12-03, read-only subagent over the 13-3E diff vs `34660f1`):**
  0 critical, 0 high, 2 medium, 4 low, 2 informational. Fixed in this phase: evidence-producer
  segregation of duties (medium → migration 44); history `details` allow-list (low); 23505 on the
  one-open-exception index → 503 `busy` instead of 500 (low); import connection wait 2 s so its 14 s
  budget fits the 15 s finance call (low); CSV currency `Object.hasOwn` and invisible-character
  refusal (info). Verified clean: no ledger / funding / balance write path; TS + DB authorization;
  step-up binding and replay; strict input; no web XSS sink; one live match per side.
- **Residuals:**
  - **RECON-LOCK-001 (medium, availability; owner decision, 13-3F):** an import / preview holds the
    platform tenant's governance advisory lock for the whole transaction (≤ 12 s), so other platform
    finance actions may return 503 `busy` meanwhile; previews need no step-up. The import also opens
    conflict exceptions on existing bank transactions without locking them (low). Fixing either changes
    the 13-3C governance lock protocol.
  - **RECON-RATE-001 (low):** no per-user rate limit on the 1.5 MiB statement routes; the body is parsed
    before the platform check (refusals are audited).
  - **SHELL-MOBILE-OVERFLOW-001 (low, UX; observed 2026-12-03):** in a 375 px browser emulation the app
    shell is wider than the viewport on Reconciliation and Billing (blank area when scrolling right). Not a
    security issue; cause not isolated (browser script execution is not used); may be an emulation artefact.
  - **RECON-OWNER-001 (info):** the reconciliation definers share the owner `telvyn_ledger_fn`, which can
    write ledger / funding rows; R1 is enforced by the migration assertions and the drift check over the
    function source, not by privileges. A dedicated owner role is proposed for 13-3F.
  - RR-2-AUD-META unchanged: the financial service still writes DENIED rows; no new ALLOWED path;
  - reads have no dedicated rate limit (bounded by statement timeouts and the pool, as 13-3D);
  - one-to-one matching only; split or aggregated bank receipts need an exception;
  - production needs real bank evidence and an operational acceptance (ADR-0028 Consequences).
  - all reconciliation evidence so far is synthetic (test CSVs): it is not live bank verification and not
    commercial readiness (ADR-0028 A11).

## WS-E security baseline (launch Wave 1, 2026-12-04; branch `feat/ws-e-security-baseline`; NOT deployed)

Reports: [`security/WS-E-SECURITY-BASELINE.md`](security/WS-E-SECURITY-BASELINE.md) (Phase 1 inventory, CSRF
review, findings F-01..F-10), [`security/WS-E-STEP5-REMEDIATION.md`](security/WS-E-STEP5-REMEDIATION.md)
(advisory-by-advisory remediation evidence, access review, trusted proxy) and the generated
[`security/WS-E-ROUTE-COVERAGE.md`](security/WS-E-ROUTE-COVERAGE.md).

- **Deny-by-default is now enforced, not conventional.** `PermissionGuard` refuses a route without permission
  metadata unless `@AllowAnyMember(reason)` (only `GET /v1/me/context`). Public routes carry an explicit
  `@Public(reason)`; the global `ExplicitAccessGuard` refuses any route with neither a marker nor a guard, or both.
  `route-coverage.test.ts` fails the unit lane on any unclassified route, unknown permission key, platform route
  without `PlatformGuard`, `billing.*` key outside the financially governed class, or unvalidated input.
- **CSRF on the cookie surface.** Only the refresh cookie exists (`/v1/auth`). `CsrfOriginMiddleware` refuses
  unsafe requests with a foreign `Origin`, `Sec-Fetch-Site: cross-site`, or a non-JSON body (closes login CSRF via
  urlencoded form posts). Bearer-authenticated routes are not CSRF-exposed.
- **Client IP / proxies.** `TRUSTED_PROXY_CIDRS` (API env; default empty = trust nobody, `X-Forwarded-For`
  ignored; `/0` refused at boot). With proxies configured, `X-Forwarded-For` is walked right-to-left over trusted
  hops only; IPv4-mapped IPv6 is normalised. Express `trust proxy` is not used. Networks wider than IPv4 /8 or
  IPv6 /32 are refused; `NODE_ENV=production` refuses to boot unless the variable is set to a CIDR list or `none`.
  Per-IP auth rate limits key IPv6 clients by their /64 (audit keeps the full address). Per-environment values
  are a deploy setting (ADR-0031, WS-F, `docs/deploy/TRUSTED_PROXY.md`); nothing is activated.
- **Dependencies.** `pnpm audit` 48 → 14 after an in-range remediation; the 14 remaining are dev/build/CLI-only
  except `zod` 3 (GHSA-mrhx-c7xc-m3w5, bounded by body limits; fix needs zod 4). SEC-DEP-001 remains open for
  those majors.
- **RLS.** ADR-0030 (Proposed) designs data-layer tenant isolation without any unrestricted bypass role. The
  staged `apps/api/prisma/rls/enable-rls.sql` must **not** be applied: its `current_setting(...)::uuid` cast
  errors after a pooled session resets the GUC (F-04). SEC-RLS-001 stays open. Amendment A1 (Step 13,
  owner-approved design direction, Proposed): NOLOGIN table owner, FORCE, non-owner fixtures; scope
  "application query bugs only".
- Verified end-to-end on profile `ws-e` (2026-12-04): CSRF, explicit access policy, trusted-proxy rate-limit
  bucket + audit IP, and S6-D1 (`ws-e-security-baseline.e2e.test.ts`; full regression 646 passed / 3 skipped).
  F-07 still needs WS-F's staging check (spoofed XFF from outside does not change the recorded IP).

## 13-3F WS-A financial hardening (launch Wave 1, 2026-12-08; branch `feat/ws-a-13-3f-financial-hardening`; NOT deployed)

Migrations `20261210000000`…`20261210000500`; design record ADR-0028 A12. This section supersedes the
RECON-OWNER-001, RECON-LOCK-001 and RR-2-AUD-META residual lines in the 13-3E and 13-3C-V sections once the
branch merges.
- **RECON-OWNER-001 — CLOSED.** The 22 reconciliation SECURITY DEFINER functions (21 moved, plus the new
  search reader) are owned by `telvyn_recon_fn`: NOLOGIN, unelevated, no membership, created by
  `trust-roles-bootstrap.sql`. It holds INSERT / UPDATE only on the five reconciliation tables and INSERT on
  `FinancialAuditEvent`, column SELECT only on ledger, funding, billing-account and identity tables, so R1
  ("reconciliation never writes the ledger") is enforced by privileges as well as by the drift check.
  `telvyn_ledger_fn` holds nothing on the reconciliation tables. FA006 is split per owner. Pinned by
  `RECON_OWNER_DRIFT_OK`; no runtime identity can `SET ROLE` to it (privilege check).
- **RR-2-AUD-META — CLOSED for provision / transition / mint.** FA008 (BEFORE INSERT, after FA006): ALLOWED
  rows from `telvyn_finance` only for `billing_account.provision`, `billing_account.transition`,
  `ledger_context.mint` and the reserved `test_only.` namespace. FA009 (deferred, definer owned by
  `telvyn_ledger_fn`): every ALLOWED row of those three operations must equal its same-transaction change
  (permission, reason, before / after, details, the actor's own consumed step-up grant; mint bound to its
  `LedgerPostingAuthorization`). Documented residual: `correlationId` is free text; the mint row's
  `accountStatus` is range-checked, not bound. Pinned by `AUDIT_CONTENT_DRIFT_OK`.
- **RECON-LOCK-001 part 1 — CLOSED.** The import takes the sorted `bank:<id>` item lock of every stored bank
  transaction it opens an `IDENTITY_CONFLICT` exception on (lock order tenant → user → items). E2E F4: while
  the lock is held elsewhere the import fails closed (503 `busy`, nothing stored); after release it imports.
- **EMAIL-VERIFY-001 — CLOSED.** An email change clears `emailVerifiedAt` for every writer and marks the
  user's open VERIFY_EMAIL tokens used (RESET_PASSWORD tokens untouched), so a link sent to the old address
  cannot verify the new one. Only `billing.email_verification_confirm` (SECURITY DEFINER, owner NOLOGIN
  `telvyn_identity_fn` with column-only privileges, EXECUTE `telvyn_app` only, `lock_timeout` 2 s, lock order
  user → token) records a verification: EV001 refuses any other writer, EV002 a malformed token, EV003 an
  unknown / used / expired token or deleted user; the API answers 400. `telvyn_app` has no UPDATE on
  `User.emailVerifiedAt`. E2E V1–V8 and auth replay / unknown-token cases; pinned by `EMAIL_VERIFY_DRIFT_OK`
  and `PRIV_CHECK_EMAIL_VERIFY_OK`.
- **Receiving-account search:** PLATFORM, `billing.recon.read`, through `financial_read_authorize`; the query
  is validated (`isSafeReconText` / `bank_recon_safe_text`, 1–64 characters) and matched with `strpos`, so `%`
  and `_` are not patterns; unauthorized actors are refused (RD001, privilege check), invalid filters RD002.
- **Residuals (OPEN):**
  - **RECON-LOCK-001 part 2 (medium, availability; owner decision):** actor holds still take the platform
    governance locks exclusively, so an import blocks other platform finance actions for its duration.
    Options in ADR-0028 A12; (a) shared-mode actor locks recommended. Not implemented.
  - **RR-2-AUD-TESTOP (low):** `telvyn_finance` may still write ALLOWED `test_only.*` audit rows (used by the
    S2 foundation suite; in no production catalogue). Owner decision: a release gate asserting zero
    `test_only.%` rows in production, or rewrite the suite and remove the exception.
  - **EMAIL-VERIFY-002 (low):** the general API still mints the VERIFY_EMAIL token and queues the email, so a
    compromised general API can verify an address it controls. Closing it moves issuance into the
    authentication-trust process.
  - Unchanged: RECON-RATE-001, GOV-RATE-001.
- **Evidence (EXECUTED 2026-12-08, profile `ws-a`, after merging `main` `3261644`):** drift 21/21, privilege
  6 OK, 53/53 checksums; full guarded E2E 669 passed / 0 failed / 3 skipped (672); API unit 1,080, web 284.

## Server-computed admission estimate (Step 14 slice 4, 2026-12-22; draft PR; NOT deployed)

Owner rules ADR-0033 Q2 ("mandatory server-generated estimates; missing, invalid or stale pricing denies") and
Q14 ("no silent default and no zero-cost fallback"); authorization 2026-12-22 "Authorize, default-off".

- **Default off.** `RATING_ADMISSION_MODE=off` keeps the existing toll-fraud behaviour exactly (a missing
  caller estimate is still held as 0 — the known gap `enforce` closes). `shadow` only records. `enforce`
  holds the server estimate and fails closed on any missing / invalid / undecided pricing input; it never
  holds zero; the caller's `estimatedCostMicros` is accepted but never trusted.
- **No weakening.** Kill switches, destination / geo rules, per-call and period spend caps, velocity and the
  concurrent gauge run unchanged in every mode and before the rating outcome; RBAC (`fraud.call.authorize`),
  tenant derivation and replay protection (F-BC-07) are unchanged. In `enforce` the replay fingerprint (v2)
  binds the normalized destination only (R4) — the amount is server-derived, so binding it adds nothing,
  and a v1 hold is still refused as key reuse (409).
- **Least-privilege read path.** One read-only STABLE SECURITY DEFINER
  `billing.rating_admission_resolve` (owner `telvyn_ledger_fn`, pinned `search_path`, EXECUTE `telvyn_app`
  only). The owner has column-level SELECT on the tariff columns it reads (no maker / checker identity
  columns, no write); `telvyn_app`, `telvyn_authn`, `telvyn_finance` still hold nothing on any tariff table
  (42501, asserted by the migration, `RATING_ADMISSION_DRIFT_OK`, `PRIV_CHECK_RATING_ADMISSION_OK` and E2E).
  The function takes the tenant id from the server-derived tenant context; like every telvyn_app read
  without RLS (ADR-0030 Proposed), isolation rests on the application deriving the tenant, and the
  function returns only the resolved rate facts for that tenant's own account.
- **Bounded observability.** Outcome labels are a fixed enum (no free text, amounts or destinations);
  counter writes are fail-open and never affect admission.
- **Bounded latency, never an outcome change (AGENT-12 Low-1 / Low-2).** The resolver read has a latency
  budget (`RATING_RESOLVE_TIMEOUT_MS`, engineering default 1 000 ms: statement timeout, pool wait and an outer
  cleared-timer ceiling); the outcome counter write is bounded (`RATING_OUTCOME_RECORD_TIMEOUT_MS`, 250 ms) and
  fail-open. A timeout, error or malformed row is `store_unavailable`: DENY in `enforce`, recorded only in
  `shadow`. The call-authorization branch also catches any unexpected error from the rating service, so
  `shadow` stays identical to `off` and `enforce` fails closed.
- **Carried forward (AGENT-12 Low-3):** the definer reuses the shared NOLOGIN owner `telvyn_ledger_fn` and
  takes a tenant id argument bound only by the server-side `TenantContext` (the `billing_account_*` definer
  pattern). Follow-up: a dedicated NOLOGIN `telvyn_rating_fn` and session-context binding when ADR-0030 RLS
  lands.
- **Activation prerequisites for `enforce` (AGENT-12 Info-4 / Info-5; owner):**
  1. destinations without a matching rate and tariffs with a NULL connect fee DENY (fail-closed by design) —
     the owner's tariffs must cover every destination that should be callable;
  2. the estimate window `RATING_ADMISSION_ESTIMATE_WINDOW_SECONDS` needs an owner-approved value (no default);
  3. `/v1/fraud/authorize/preview` still evaluates the caller's estimate, so in `enforce` preview and enforcing
     answers can diverge;
  4. a server estimate in a currency other than the tenant's spend-limit currency may DENY first with a
     fraud spend reason (the spend caps compare the server amount before the rating currency check runs),
     not as `currency_mismatch`; it is denied either way, only the reported reason differs.
- **Residuals:** final rating (TS-10), the billing gate / `UsageReservation` (slice 5), renewal (slice 6)
  and the edge admission path (TS-09) are not built; the preview route still evaluates the caller's estimate.
