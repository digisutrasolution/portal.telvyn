# WS-D — frontend corrections (launch Wave 1, 2026-12-04)

Branch `fix/ws-d-session-restore-shell` from `main` `f32a378`, merged with `main` `6e6a12e` (C0). No migration,
no schema change, no dependency change; one additive contract field (`MeContext.tenantName`, under lease). Nothing deployed. Shared files (CHANGELOG, PROJECT_STATE,
UI_UX, OpenAPI contract, package.json / lockfile) are **not** edited here — they are leased to other
workstreams; the proposed text is at the end of this file.

Evidence labels: EXECUTED (run here, result shown), OBSERVED (seen in a browser or screenshot),
SOURCE-INSPECTED (read in code), INFERRED, NOT RUN.

## 1. AUTH-REFRESH-001 — a page reload signed the user out

**Cause (SOURCE-INSPECTED).** The contract declares `POST /v1/auth/refresh` with
`requestBody.required: false`; browser (cookie) clients send no body. Since Express 5, `req.body` is
`undefined` for a bodiless request, and `@Body(new ZodPipe(RefreshDto))` parsed `undefined` against
`z.object(...)` → 400 → the session bootstrap classified it as "not signed in".

A second, independent cause of sign-outs (SOURCE-INSPECTED, INFERRED for production): the refresh
token rotates on every use and a replayed token revokes the whole session (reuse detection). React
StrictMode runs the bootstrap effect twice in development, and the effect's cleanup aborted the
first exchange — two exchanges could present the same cookie, or an exchange aborted after the server
rotated the token could drop the new `Set-Cookie`, leaving a consumed token for the next reload.

**Fix.**
- API (`apps/api/src/auth/dto.ts`): `RefreshDto` normalises an absent body to `{}` before validation.
  A present body is still validated strictly (`null`, arrays, strings, short/long tokens → 400). This
  makes the implementation match the existing contract — no contract change. Coordinated with WS-E:
  its `CsrfOriginMiddleware` already allows a bodiless refresh from the web origin; CSRF, rotation
  and reuse detection are untouched.
- Web (`apps/web/src/lib/session/session-context.tsx`): single-flight refresh exchange shared by
  concurrent bootstraps and not bound to the caller's `AbortSignal` (a caller that aborts only stops
  waiting; the exchange completes and stores the access token).

**Tests.** `dto.test.ts` (5, EXECUTED, pass); session loader (+3: shared in-flight exchange, aborted
caller, fresh exchange after settle; EXECUTED, pass); `apps/api/test/auth.e2e.test.ts` +3 E2E
(cookie-only refresh restores the session and rotates the cookie, replay of the consumed cookie →
401, invalid present body → 400, no cookie → 401) — **EXECUTED** on profile ws-e (heavy slot
`30c24b9165`): `auth.e2e` 15/15. The in-browser reload check is **NOT RUN** (owner item; see
`WS-D-PLAYWRIGHT-LANE.md`).

## 2. SHELL-TENANT-001 — static "Telvyn Platform" label for every tenant

**Cause (SOURCE-INSPECTED).** `TenantSelector` read a hard-coded tenant list from
`lib/shell-config.ts`.

**Fix.** The selector reads the server-derived session context (`GET /v1/me/context`): "Platform /
Reseller / Customer workspace" with the tenant id in the menu; it follows a re-bootstrapped session
and no longer shows a fake switch list (a session is bound to one tenant; the API has no switch
operation). The static tenant list is removed from `shell-config.ts`.

**Tenant name (contract lease `2c46473bfd`, granted to ws-d, released after this change).** Additive
required `tenantName` on `MeContext` (`GET /v1/me/context`); `TenancyService.memberContext` reads the
name of the server-derived tenant (`ctx.tenantId`, ADR-0004 — never the request) in parallel with the
roles; web types regenerated with `gen:contracts` (only the new field changes). The shell label is the
tenant's name (falls back to the workspace type if the name is blank); the menu shows name, type and
id. Tests: `tenant-selector.test.tsx` (5, EXECUTED), `tenancy.service.test.ts` (2, EXECUTED), test
fixtures gained `tenantName`; `authz.e2e.test.ts` asserts the name — **EXECUTED** on ws-e, 15/15. The
in-browser label check for PLATFORM and CUSTOMER members is **NOT RUN** (owner item).

## 3. SHELL-MOBILE-OVERFLOW-001 — the shell was wider than a 375 px viewport

**Cause (SOURCE-INSPECTED; consistent with screenshot 27 of the 13-3E evidence, which shows a whole
blank viewport to the right — OBSERVED).** Tailwind's `sr-only` is `position: absolute`. Inside a
horizontal table scroller that is not itself positioned, the visually hidden spans (e.g. the
"Actions" header of the last column, hidden reasons in cells) are positioned against the initial
containing block at their static x-offset inside the wide table. They escape the scroller's
clipping and extend the document's scrollable width — on exactly the pages with wide tables that use
`sr-only` cells (Reconciliation, Billing).

**Fix.** Every `overflow-x-auto` wrapper (16 in the app) and the reconciliation tab strip are
`relative`, so they contain and clip their absolutely positioned descendants. Also: the Billing
platform tenant filter (fixed 300 px input + button in one row, 368 px) now flexes; the transaction
detail dialog wraps long ids and scrolls its legs table; the email-verification banner wraps long
addresses. A static regression guard (`horizontal-overflow.test.ts`) fails on any horizontal scroller
that is not positioned.

**Verification.** jsdom has no layout: the guard is EXECUTED (pass); a real 375 px browser check is
**NOT RUN** (owner item: the owner signs in in the browser pane, or the Playwright lane in
`WS-D-PLAYWRIGHT-LANE.md` once its dependency lease exists).

## 4. Receiving-account selector

**Delivered.** The statement-import account `<select>` is replaced by an accessible WAI-ARIA 1.2
combobox (`account-combobox.tsx`): type to filter by label, currency or last-4 hint; ArrowUp/Down,
Enter, Escape; polite live count; at most 50 rendered options with a "refine the search" hint; an
explicit note when the 200-row bound of the list read is reached. Tests: 6 (EXECUTED, pass).

**Not delivered — needs a decision.** Server-side search and keyset paging need a new SECURITY
DEFINER read function (the list is `billing.bank_recon_accounts_read(user, tenant)`, bounded at 200,
no search or cursor) — i.e. a migration with governed grants and a drift rule, plus contract and API
changes. WS-D has no migration slot. Decision request queued (`da1ba25784`).

## 5. Automated accessibility checks for the 13-3D / 13-3E screens

**Tooling evaluation (SOURCE-INSPECTED).** `apps/web` has vitest + jsdom + Testing Library; no
axe-core and no Playwright anywhere in the workspace. Adding `axe-core` needs `apps/web/package.json`
and `pnpm-lock.yaml`, both leased to WS-E (lease requests `9f5180b827`, `d3aba52aba` queued).

**Delivered (interim, dependency-free).** `apps/web/src/test/a11y.ts` — structural checks on Testing
Library's accessible-name engine: control names, image alt, duplicate ids, dangling ARIA / `<label
for>` references (with axe's collapsed-disclosure exemption), table caption + header cells, heading
order, tab/panel wiring, positive tabindex, invalid fields without a described error. Self-tested
(6 cases). Applied to: every Reconciliation tab, the step-up dialog, Billing platform view, account
history + transaction detail dialog, invalid-period form, statement tab.

**Found and fixed.** Unselected tabs referenced tab panels that are not rendered (`aria-controls` to
a missing id) in Reconciliation and Account activity; now only the selected tab carries
`aria-controls`.

**Not covered.** Colour contrast, target size, reflow and focus visibility need a browser (axe in
Playwright or the browser pane); no screen-reader test was performed.

## Test evidence (2026-12-04, this branch)

| Check | Result | Label |
|---|---|---|
| Web unit (`vitest run`, 46 files) | 308 passed / 0 failed (main `f32a378`: 284) | EXECUTED |
| API unit (`vitest run --config vitest.config.ts`, 71 files; after merging `6e6a12e`) | 1007 passed / 0 failed | EXECUTED |
| Web typecheck / lint | 0 errors / 0 errors | EXECUTED |
| API typecheck / lint | 0 errors / 0 errors | EXECUTED |
| `next build` (via `heavy-job.ps1`, `NEXT_DIST_DIR=.next-ws-d`) | exit 0, 20 routes (at `83ea7d7`; not re-run after the tenantName change) | EXECUTED |
| ws-e environment checks before the E2E run (drift, privileges, 47 migrations, marker) | all OK | EXECUTED |
| Focused API E2E on ws-e via `heavy-job.ps1` (log `evidence\heavy\ws-d\20261204T145911Z-stdout.log`) | 3 files, 75/75: `auth.e2e` 15 (incl. 3 new cookie-refresh cases), `authz.e2e` 15 (incl. `tenantName`), `financial-permission-governance.e2e` 45 | EXECUTED |
| Full API E2E regression | — | NOT RUN (only the suites touching the changed API code were run) |
| Browser acceptance (reload keeps session, 375 px shell, tenant label) | — | NOT RUN (owner item: needs a signed-in browser; credentials are not typed by an assistant) |
| axe-core | — | NOT RUN (dependency lease; design in `WS-D-PLAYWRIGHT-LANE.md`) |

## Proposed text for shared files (apply only under lease)

- `docs/CHANGELOG.md` (Fixed / Changed): "WS-D (launch Wave 1): a page reload restores the session — the
  API accepts the bodiless cookie refresh the contract already allowed, and the web runs one
  non-abortable refresh exchange at a time (AUTH-REFRESH-001); the shell shows the active tenant's name
  from the new `MeContext.tenantName` field of `GET /v1/me/context` instead of a static platform label
  (SHELL-TENANT-001; additive contract change); wide tables no longer widen the page at 375 px —
  horizontal scrollers contain their visually hidden cells (SHELL-MOBILE-OVERFLOW-001); searchable
  receiving-account picker on statement import; automated structural accessibility checks for the
  Billing and Reconciliation screens. API E2E on profile ws-e 75/75 (auth, authz, financial-permission
  governance). Browser acceptance and axe-core pending (Playwright lane proposed). No schema or
  dependency change; nothing deployed."
- `docs/API.md` (lease requested), section "Identity & authorization context": add after the paragraph
  "All fields derive from the server-built tenant context …": "Fields: `userId`, `tenantId`, `tenantName`
  (display name of the active tenant, added by WS-D for the shell's tenant indicator — SHELL-TENANT-001),
  `tenantType`, `roles`, `permissions` (expanded, sorted)."
- `docs/PROJECT_STATE.md` open gates:
  - AUTH-REFRESH-001 → fixed on the WS-D branch; API E2E EXECUTED (ws-e); in-browser reload NOT RUN
    (owner item).
  - SHELL-TENANT-001 → fixed (tenant name via `MeContext.tenantName`); in-browser label check NOT RUN.
  - SHELL-MOBILE-OVERFLOW-001 → root cause found and fixed (`sr-only` escaping unpositioned horizontal
    scrollers); 375 px browser check NOT RUN.
  - New RECON-ACCT-PAGE-001 → server-side receiving-account search and keyset paging; assigned to WS-A
    after RECON-OWNER-001 (controller decision on `da1ba25784`); WS-D consumes the endpoint later.
  - axe / screen-reader gate → structural checks in place (`apps/web/src/test/a11y.ts`); axe-core via the
    proposed Playwright lane (WEB-E2E-001, owner decisions in `WS-D-PLAYWRIGHT-LANE.md` §8); no
    screen-reader test.
- `docs/UI_UX.md`:
  - Layout rule: every horizontal scroller (`overflow-x-auto`) is `relative`, so absolutely positioned
    `sr-only` content cannot widen the page (guarded by `horizontal-overflow.test.ts`).
  - Pattern: searchable combobox for long entity lists (`account-combobox.tsx`, WAI-ARIA 1.2 combobox +
    listbox), with an explicit note when a bounded list is truncated.
  - Tabs: only the selected tab carries `aria-controls` (unrendered panels are not referenced).
  - Shell: the tenant indicator shows the session's tenant name; no tenant switching (sessions are bound
    to one tenant).
  - Accessibility testing: `src/test/a11y.ts` covers names, references, table structure, heading order,
    tab wiring, tabindex and field errors; it does not cover contrast, target size, reflow or focus
    visibility (browser / axe only).
