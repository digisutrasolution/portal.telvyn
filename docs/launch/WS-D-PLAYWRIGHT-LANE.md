# WS-D — browser acceptance + accessibility lane (Playwright + axe) — IMPLEMENTED

Status: **IMPLEMENTED** on `fix/ws-d-session-restore-shell` (WS-D, STEP 6, owner-approved 2026-12-04).
Supersedes the 2026-12-04 PROPOSED design in this file: the lane runs the API **in-process inside the
guarded Vitest harness** (the E2E harness topology), not three separate API processes, and the tests
live in `apps/web` (no separate workspace package).

## 1. What it proves

Checks that need a signed-in real browser, which jsdom cannot provide: session restore on reload
(AUTH-REFRESH-001), the tenant label (SHELL-TENANT-001), no 375 px overflow
(SHELL-MOBILE-OVERFLOW-001), keyboard operation, accessible forms and dialogs, and axe-core results on the
shell and the 13-3D (Billing) / 13-3E (Reconciliation) screens.

| Spec (`apps/web/e2e/`) | Tests | Proves |
|---|---|---|
| `session.spec.ts` | 4 | reload restores the session (one `POST /v1/auth/refresh` per load, all 200); every refresh rotates the httpOnly cookie; two tabs reloading at once stay signed in; replaying a rotated token → 401 and the session is revoked (the browser is signed out); sign-out revokes server-side (old cookie → 401); sign-out-everywhere revokes the browser's session |
| `tenant.spec.ts` | 3 | tenant button name `Tenant: <tenant name>` for a PLATFORM and a CUSTOMER member; the customer never sees the platform's or another customer's name/account; `/reconciliation` → "Access restricted" for a customer; API: own account 200, other tenant's account 403/404, platform scope 403, reconciliation 403/404 |
| `layout.spec.ts` | 4 | `scrollWidth <= clientWidth` on Billing and all five Reconciliation tabs at 1440 px and 375 px in light and dark (platform); customer Billing + activity + statement at 375 px in both themes; emulated Pixel 7 (touch, mobile UA) incl. the navigation sheet; full-page screenshots |
| `keyboard.spec.ts` | 2 | skip link is the first tab stop and moves focus to `<main>`; Reconciliation and account-activity tabs (one tab stop, arrows/Home/End); theme menu (Enter opens, Escape closes, focus returns); step-up dialog (focus in, trapped, Escape closes, focus returns to the opener); mobile navigation dialog (trap, Escape, focus return) |
| `csp.spec.ts` | 2 | (WEB-NEXT16-001) on the production server, documents carry a nonce CSP (`script-src 'self' 'nonce-…' 'strict-dynamic'`, `connect-src` includes the API origin, no `unsafe-eval`); every `<script>` carries the header nonce; the nonce changes per request; the sign-in page hydrates (`data-theme` set by the nonced next-themes script, form editable) with zero CSP console violations |
| `forms.spec.ts` | 2 | labelled sign-in controls with autocomplete tokens; wrong password → announced error; MFA step moves focus to the code field; wrong code → `aria-invalid` + `aria-describedby` → `role=alert`; recovery with a fresh code; registration form inline validation |
| `a11y.spec.ts` | 6 | axe (`wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`, `wcag22aa`) on 15 screens × 2 themes = 30 scans: sign-in, customer Billing + shell, account activity, statement, account menu, platform Billing, five Reconciliation tabs, registration form, step-up dialog, mobile navigation dialog and Reconciliation overview at 375 px. **Report-only** this cycle (§6.3); summary JSON with violations by impact |

## 2. Topology and target guard (INC-DB-001B parity)

- `apps/api/vitest.web-acceptance.config.ts` uses the **same** `globalSetup` (Gate A pre-connection, Gate B
  post-connection identity + markers + migration set, exclusive run lease), `setupFiles` (worker guard +
  fence) and fork pool as `vitest.e2e.config.ts`; static test `test/web-acceptance-safety.unit.test.ts`.
  It is not part of `test` or `test:e2e` (`*.acceptance.ts`).
- The harness (`test/web-acceptance/web-acceptance.acceptance.ts`) imports the guard first, then
  `web-acceptance-env.ts` (web origin, plain-HTTP cookie on loopback) before any application module; asserts
  ports 3411/3421 are free; boots the API in-process (authn + finance in-process, own DB identities) on
  127.0.0.1:3411 with `WEB_ORIGIN=http://127.0.0.1:3421`.
- Playwright (`apps/web/playwright.config.ts`) **refuses to load** without the harness's manifest and
  evidence dir; it starts `next start` (production build, `NEXT_DIST_DIR=.next-acceptance`) on
  127.0.0.1:3421, Chromium only, one worker, no retries, **no traces / videos / auto-screenshots** (they
  would capture typed test secrets), `reuseExistingServer: false`. One Playwright process per spec file;
  the harness resets only this run's rate-limit windows between files (the MFA limit is 10 per IP per 5 min).
- Profiles: the existing fixed-target ones only. Wrapper `scripts/test/web-acceptance-local.ps1 -Profile
  <p> -OutDir <outside repo>` (same secret handling as `e2e-local.ps1`; builds the web, restores the
  build's `tsconfig.json` / `next-env.d.ts` edits, deletes the dist dir). Heavy job only.

## 3. Data and credentials

- Run-scoped synthetic tenants (`Acceptance Platform|Customer A|Customer B <runId>`) and users
  (`<role>.<hex>@<runId>.e2e.telvyn.test`): random passwords (argon2), fixture TOTP secrets, MFA enabled,
  governed `billing.*` keys through owner fixture assignments; two PREPAID fixture accounts with their
  `customer_funds` ledger accounts. No owner credentials, no cookie import, no MFA bypass.
- The manifest (passwords + TOTP secrets) is written 0600 to an OS temp directory **outside the
  repository** and deleted at teardown, as are the per-user "last TOTP step" files (the server accepts
  each step once per user; the helper waits for the next step).
- Teardown revokes the run's sessions and fixture assignments. Nothing is deleted (append-only financial
  and governance rows); every name carries the run id, so the database stays re-runnable.

## 4. Running it

```powershell
powershell -NoProfile -File "D:\Claude Dev\portal.telvyn-launch-control\scripts\launch\heavy-job.ps1" -Action run -Workstream ws-d -Kind focused-heavy -Label "ws-d web acceptance" -EstimateMB 2000 -Command "powershell -NoProfile -File scripts\test\web-acceptance-local.ps1 -Profile verify-clean -OutDir D:\Claude Dev\portal.telvyn-evidence\ws-d\web-e2e\<stamp>"
```

Before the first run on a restarted environment, re-apply the markers via the guarded path
(`& .\scripts\test\e2e-local.ps1 -Profile verify-clean -Mark`); Redis markers do not survive a restart.
Evidence: `<OutDir>\results\<spec>.json`, `screenshots\`, `axe\summary.json`, `artifacts\` (failure
context only).

### 4.1 In GitHub Actions (`.github/workflows/web-acceptance.yml`)

A separate, **non-required** workflow (`pull_request` and `workflow_dispatch`, `ubuntu-latest`,
`permissions: contents: read`); `ci.yml` and its required job are unchanged. It starts the same ephemeral
PG18 (55432) and Redis (56379) services as `ci.yml` and runs the same steps: target verify, restricted-role
bootstrap, ledger pre/post grants, migrate and seed, runtime grants, drift and privilege checks, and the
`ci-ephemeral` markers. Those run blocks are identical to `ci.yml` apart from comments. Then it builds the
web (`.next-acceptance`), installs Chromium and runs this lane under `TELVYN_E2E_PROFILE=ci-ephemeral`
(Gate A and Gate B).
- Actions are pinned to commit SHAs, and checkout uses `persist-credentials: false`.
- No secrets: `JWT_ACCESS_SECRET` and `APP_ENCRYPTION_KEY` are the `ci.yml` literals, and role passwords
  are generated per run and masked.
- Node 22 in this job only, because `@axe-core/playwright` 4.14 needs >= 22.12.
- The job summary states the axe scans and the critical / serious / moderate / minor counts. It says
  **NOT RUN** when no summary was produced. axe stays report-only.
- Artifact `web-acceptance-<run>-<attempt>`: the evidence directory without `artifacts/`.

The auth surface's CSRF origin middleware (WS-E) accepts the lane through configuration, not by relaxing
the check. The harness sets `WEB_ORIGIN` to the web (`http://127.0.0.1:3421`). Browser calls to the API on
:3411 are same-site and carry a JSON body or none. Playwright API calls send no `Origin`.
`web-acceptance-safety.unit.test.ts` asserts all of this.

## 5. Results (EXECUTED on verify-clean, 47 migrations, Gate A+B passed)

| Run | Commit | Unit (web / API) | Build | session | tenant | layout | keyboard | forms | a11y | axe scans → violations |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `8eee111` | 309 / 1011 | 0 | 0/4 (lane bug) | 3/3 | 2/4 | 0/2 | 0/2 | 1/6 | 2 → 2 serious |
| 2 | `9f42362` | 312 / 1011 | 0 | 0/4 ① | 3/3 | 4/4 | 0/2 | 0/2 ② | 6/6 | 30 → 2 critical, 4 serious |
| 3 | `3d3e43d` | 315 / 1011 | 0 | **4/4** | **3/3** | **4/4** | 0/2 ③ | **2/2** | **6/6** | 30 → **0 critical, 2 serious** (one rule) |
| 4 | `f741bbc` | — | — | NOT RUN: `heavy-job.ps1` REFUSED_MEMORY (free 1008 MB < 2000 MB estimate) | | | | | | |
| 4b | `bd18409` | 317 / 1011 | 0 | 4/4 | 3/3 | 4/4 | 0/2 ④ | 2/2 | 6/6 | **36 → 0** |
| 5 | `e235e2b` | 317 / 1011 | 0 | 4/4 | NOT RUN ⑤ | 4/4 | **2/2** | 2/2 | 6/6 | **36 → 0** |
| 6 | `e235e2b` | 317 / — | — | NOT RUN: STOPPED_MEMORY during the API unit suite (free 508 MB < 600 MB floor), before the lane | | | | | | |

④ The first focus-return fix captured the opener in `onOpenAutoFocus`, after the step-up input's
`autoFocus` had already taken focus; `e235e2b` captures it while the content renders (unit test now has an
`autoFocus` child and fails without the fix). ⑤ `heavy-job.ps1` STOPPED_MEMORY (free 425 MB < 600 MB) during
the last spec file; the harness teardown did not run: its temp manifest and `.next-acceptance` were removed by
hand; run 5's synthetic users' sessions / fixture assignments on verify-clean were NOT revoked (run-scoped,
disposable environment). `tenant.spec.ts` last passed 3/3 at `bd18409` (run 4b); `e235e2b` changes only
`ui/dialog.tsx`.

Product defects found by the lane and fixed (each with a unit test that fails without the fix where jsdom
can express it):

1. ① **Two tabs reloading at once signed the user out** — both presented the same refresh cookie; the second
   exchange is reuse → the session is revoked. Fix: the refresh exchange runs under a same-origin Web Lock
   (`navigator.locks`, `telvyn.auth.refresh`); reuse detection unchanged. Verified in run 3.
2. ② **MFA step lost focus** — React reused the credentials form's DOM, so `autoFocus` never ran. Keyed forms.
   Verified in run 3.
3. ③ **Dialogs opened without a trigger dropped focus on close** (step-up, transaction details): Radix returns
   focus only to a `DialogTrigger`. `DialogContent` now restores the opener (captured at render, `e235e2b`).
   Verified in run 5 (keyboard 2/2).
4. axe `label-content-name-mismatch` (serious, WCAG 2.5.3): brand link and search button. Fixed (run 2).
5. axe `button-name` (critical, 375 px): region selector unnamed below `md`. Fixed (run 3).
6. axe `scrollable-region-focusable` (serious): table scrollers not keyboard-reachable. New
   `ui/ScrollRegion` on the 13-3D/13-3E tables. Fixed (run 3). The same wrapper is still to be applied to
   the other screens' tables (members, carriers, LCR, NOC, numbers, routing, SIP trunks) — follow-up.
7. Billing account-activity tabs had no arrow-key / roving-tabindex support. Fixed (unit + run 3 lane).

Remaining axe finding (run 3): `aria-hidden-focus` (serious, 2 scans × 2 nodes) only while the account
menu was open — modal Radix menus set `aria-hidden` on the rest of the page, leaving the skip link and shell
controls focusable inside an aria-hidden subtree. **Fixed** (controller: engineering fix, not an owner
decision): the shared `ui/DropdownMenu` is non-modal by default (`modal={false}`), which keeps focus entry,
arrow keys, Tab held in the menu, Escape + focus return to the trigger, and outside-click dismissal. Unit
test (fails with the old modal default). The axe spec now scans every shell menu open (account, theme,
tenant, region) and asserts Escape returns focus. Verified: runs 4b and 5, 36 scans, 0 violations.

### Evidence (outside the repository)

| Run | heavy-job log (`D:\Claude Dev\portal.telvyn-launch\evidence\heavy\ws-d\`) | lane output (`D:\Claude Dev\portal.telvyn-evidence\ws-d\web-e2e\`) |
|---|---|---|
| 1 | `20261204T154749Z-stdout.log` | `20261204T154736Z` |
| 2 | `20261204T155549Z-stdout.log` | `20261204T160500Z-run2` |
| 3 | `20261204T160713Z-stdout.log` | `20261204T163000Z-run3` |
| 4 | — (REFUSED_MEMORY, nothing started) | — |
| 4b | `20261207T143659Z-stdout.log` | `20261207T-run4-bd18409` |
| 5 | `20261207T144919Z-stdout.log` | `20261207T-run5-e235e2b` (no `tenant` results) |
| 6 | `20261207T145624Z-stdout.log` (stopped in API unit) | — |

### Stale fixture data from run 5 (verify-clean)

Run 5 was stopped by `heavy-job.ps1` (STOPPED_MEMORY) during `tenant.spec.ts`, so the harness teardown
did not run. Removed by hand on 2026-12-07: the temp manifest directory (synthetic passwords + TOTP
secrets) and `apps/web/.next-acceptance`. **Left in place** (disposable environment, run-scoped names
`Acceptance … <run-5 runId>` / `*@<runId>.e2e.telvyn.test`): the run's synthetic users' sessions (not
revoked) and their owner fixture assignments (not revoked). They grant nothing outside verify-clean and do
not affect other runs (every run seeds its own users). No financial rows were posted by the lane.

### Integration gate (controller, 2026-12-07)

Before WS-D integrates: **one complete green run of all six specs, including `tenant.spec.ts`, at the final
sha**, on verify-clean in a controller-granted heavy slot (after WS-E, WS-A and WS-F). Until then the
results above stand as recorded; nothing marked NOT RUN is claimed.

## 6. Open decisions

1. CI job: **prepared** as the separate workflow in §4.1 (no `ci.yml` change). Whether to make it a
   required check is an owner decision after its first green run in Actions (NOT RUN in Actions yet).
2. Fold `web-acceptance-local.ps1` into `e2e-local.ps1 -Lane web-acceptance` (needs that file's lease).
3. axe: make blocking (zero critical/serious) after one green cycle.
