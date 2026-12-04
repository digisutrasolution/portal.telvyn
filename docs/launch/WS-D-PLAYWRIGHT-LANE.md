# WS-D — browser acceptance lane (Playwright) — DESIGN, not implemented

Status: **PROPOSED** (WS-D, 2026-12-04). No dependency is added by this document. Implementation waits for
the `apps/web/package.json` + `pnpm-lock.yaml` leases (queued behind WS-E, queue `9f5180b827`,
`d3aba52aba`) and an owner decision on the items in §8.

## 1. Why

Three acceptance checks for the WS-D branch need a signed-in browser and are **NOT RUN**: a reload keeps the
session (AUTH-REFRESH-001), no horizontal overflow at 375 px on Reconciliation and Billing
(SHELL-MOBILE-OVERFLOW-001), and the shell's tenant label for PLATFORM and CUSTOMER members
(SHELL-TENANT-001). An assistant may use the browser pane only read-only (AUTO-001) and does not type
credentials, so these checks must be automated: a test runner signs in with synthetic fixture users it
created itself, on a disposable workstream environment, behind the same target guard as the API E2E lane.
The same lane also gives the axe-core checks (colour contrast, target size, reflow) that jsdom cannot do.

## 2. Scope

| Spec | Proves | Gate today |
|---|---|---|
| `session-restore.spec.ts` | sign in → `page.reload()` → still authenticated (no sign-in form), one `POST /v1/auth/refresh` returning 200; a second reload also works (rotated cookie stored); two tabs reloading at once stay signed in | AUTH-REFRESH-001 |
| `shell-overflow.spec.ts` | at 375×812 on `/billing` (platform + customer) and every `/reconciliation` tab: `documentElement.scrollWidth <= clientWidth` (evaluated by the test runner inside its own browser, not by an assistant) and a full-page screenshot as evidence | SHELL-MOBILE-OVERFLOW-001 |
| `tenant-label.spec.ts` | the tenant button's accessible name is `Tenant: <tenant name>` for a PLATFORM member and a CUSTOMER member; a CUSTOMER member never sees the platform's name | SHELL-TENANT-001 |
| `a11y.spec.ts` | `@axe-core/playwright` (WCAG 2.2 A/AA tags) on Billing (platform, customer, statement, transaction dialog) and every Reconciliation tab + step-up dialog, light and dark theme; zero violations, or an explicit, reviewed allow-list entry per rule | axe gate for 13-3D / 13-3E |

Out of scope: visual regression baselines, cross-browser (Chromium only first), performance timing.

## 3. Layout

- New workspace package `apps/web-e2e` (own `package.json`, so the web app's runtime dependencies stay
  unchanged): `playwright.config.ts`, `global-setup.ts`, `fixtures/`, `specs/`.
- Dev dependencies (lease + owner approval): `@playwright/test` and `@axe-core/playwright`, pinned exactly.
  Browser: Chromium only, installed with `pnpm exec playwright install chromium` into a cache path outside
  the repository (one download of roughly 150–200 MB — needs the owner's OK, §8).
- `pnpm-workspace.yaml` already globs `apps/*`; the lockfile gains the new package's entries only.

## 4. Target guard (INC-DB-001B parity — never weaker than the API lane)

- `global-setup.ts` imports the API lane's guard modules (`apps/api/test/e2e-target-guard.ts`,
  `e2e-run-lease.ts`) instead of re-implementing them: Gate A on the environment (profile mandatory,
  protected ports 5432–5434 / 6379–6381 refused, retired profiles refused), Gate B on a live connection
  (database identity, `telvyn.e2e_instance` marker, Redis marker, migration set), then the exclusive run
  lease for the whole browser run. Any failure aborts before a server starts.
- Profiles: the existing ones only (`ws-a`, `ws-e`, `verify-clean`, `local-verify`, `ci-ephemeral`); no
  host/port/database override; secrets read from the gitignored `.env.<profile>` and never printed.
- The wrapper `scripts/test/web-e2e-local.ps1 -Profile ws-e` (new, mirrors `e2e-local.ps1`) sets the
  profile and URLs, then runs the lane. It is a heavy job: only via `heavy-job.ps1 -Kind full-e2e`
  (estimate §7).

## 5. Servers and data

- Playwright `webServer` starts the three API processes as in production (ADR-0025): `api` on
  127.0.0.1:3311 (`API_PORT`), `authn` on 3312 (`AUTHN_PORT`) and `finance`, each with its own database
  identity from the profile's env file — not the in-process test topology
  (`TELVYN_INPROCESS_SERVICES=1`), which exists for the Vitest harness only. The web runs as a production
  build (`next build` with `NEXT_DIST_DIR=.next-web-e2e`, then `next start`) on 127.0.0.1:3211 with
  `NEXT_PUBLIC_API_URL=http://127.0.0.1:3311`; the API's `WEB_ORIGIN=http://127.0.0.1:3211`, so WS-E's CSRF
  origin check is exercised for real. Playwright stops all servers at the end; `reuseExistingServer: false`.
  (Open point for implementation: whether starting three processes fits the memory budget, or a documented
  two-process variant is needed — measure before deciding.)
- Fixture users are created by the lane itself through the API package's fixture helpers
  (`fixture-db.ts`, `financial-permission-fixture.ts`, `step-up-attestation-fixture.ts`, `billing-fixtures.ts`)
  with run-scoped e-mail suffix `@<runId>.e2e.telvyn.test`; passwords are random per run and live only in
  memory; TOTP secrets come from the fixture (otplib) for the MFA-gated recon screens. Teardown deletes
  exactly the run-owned rows (`ownedUserWhere()`, `ownedTenantIds()`), as the API lane does. No migration,
  no schema change, no seed edits.
- Sign-in uses the real login form (`getByLabel('Email')`, `getByLabel('Password')` — the labels the
  existing `login-screen` tests already rely on); the storage state is
  kept per spec, never written to the repository.

## 6. Evidence and CI

- Output: `playwright-report/` + screenshots under `D:\Claude Dev\portal.telvyn-evidence\<workstream>\web-e2e\<runId>\`
  (outside the repository); the JSON reporter feeds the queue entry with real counts.
- CI proposal (separate lease on `.github/workflows/ci.yml`): a `web-e2e` job on the existing ephemeral
  Postgres/Redis services with profile `ci-ephemeral`, Chromium cached, runs after `api-e2e`; required
  status only after two green runs on `main`.

## 7. Resource estimate (workstation)

Chromium ≈ 300–400 MB, Next production server ≈ 250 MB, three API processes ≈ 450 MB (all INFERRED, to be
measured), `next build` peak ≈ 1.2 GB (run
first, alone). Estimate for `heavy-job.ps1`: **`-EstimateMB 2000`**, build step separately at 1500.
One worker (`workers: 1`, `fullyParallel: false`) — the run lease is exclusive anyway.

## 8. Decisions needed (owner / controller)

1. Approve the two dev dependencies and the Chromium download (size and source: the Playwright CDN).
2. New workspace package `apps/web-e2e` vs. tests inside `apps/web` (recommended: separate package).
3. Whether `a11y.spec.ts` blocks merges immediately or starts as report-only for one cycle.
4. Lease on `.github/workflows/ci.yml` for the CI job (after WS-F's pending CI lease).

## 9. Until then

The checks stay recorded as **NOT RUN**. The interim alternative is the owner signing in in the browser
pane, after which WS-D performs the three checks read-only (navigate, read_page, screenshots; no page
scripts), with the 375 px check judged from screenshots and the accessibility tree rather than measured.
