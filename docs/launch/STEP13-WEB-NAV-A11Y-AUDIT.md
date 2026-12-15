# Step 13 / Priority 6 — web navigation, permission and accessibility audit

Branch `fix/s13-web-nav-audit` from `main` `81a0ec6` (Next.js 16, ADR-0034 Accepted). Scope: `apps/web/`
only. No migration, no schema change, no OpenAPI contract change, no dependency or lockfile change, no
new feature, no financial or telecom workflow change. Nothing deployed. Shared files (CHANGELOG,
PROJECT_STATE, UI_UX) are **not** edited here; the proposed text is in §6.

Evidence labels: EXECUTED (run here, result shown), OBSERVED (seen in a browser or screenshot),
SOURCE-INSPECTED (read in code), INFERRED, NOT RUN. Local verification was **NOT RUN**: this worktree has
no `node_modules`, and the host has under 1 GB of headroom, so no install, typecheck, unit run, build,
Playwright or server ran locally. Typecheck, lint, unit, build and browser acceptance (Playwright + axe)
run in GitHub Actions on the PR. The results are in the PR, not here.

Reference decisions: ADR-0015 (typed client), ADR-0016 (login gate), ADR-0017 (permission-aware nav +
route gate), ADR-0018 (NOC reads), ADR-0019 (NOC mutations), ADR-0034 (Next.js 16).

## 1. How gating works (SOURCE-INSPECTED)

- One nav source: `apps/web/src/lib/nav.ts:45-66` (`NAV_ITEMS`, each item has an optional
  `permission` and `platform` flag).
- One visibility filter: `apps/web/src/components/shell/use-visible-nav.ts:13-17`. The sidebar and
  the mobile sheet (`nav-list.tsx:25`) and the command palette (`command-palette.tsx:31`) all use it,
  so these surfaces cannot drift apart.
- One route gate: `apps/web/src/components/shell/route-guard.tsx:32-42`, mounted once around `<main>`
  (`app-shell.tsx:30-31`). It resolves sub-paths by prefix (`nav.ts:69-74`), so
  `/infrastructure/[id]`, `/infrastructure/nodes` and `/infrastructure/regions` inherit the
  Infrastructure gate.
- The API is the authority: every module endpoint carries `@RequirePermissions` (and `PlatformGuard`
  where platform-only). The web gate is UX only (ADR-0017 §4).

## 2. Route × permission × nav entry × API permission

| Route | Page (file) | Nav entry (`nav.ts`) | Web gate | API endpoints used → API permission (controller:line) | Match |
|---|---|---|---|---|---|
| `/` | `app/page.tsx` → `ModuleGate` "Ships in Phase 16" | Operations `:46` | none (always visible) | none | ✔ honest placeholder |
| `/numbers` | `app/numbers/page.tsx` → `NumbersView` | Numbers `:47` | `did.read` | `GET /v1/telecom/dids[/:id]` → `did.read` (`dids.controller.ts:41,47`); create/update/delete → `did.manage` (`:53,72,93`); web actions gated `did.manage` (`numbers-view.tsx:81`, `number-detail-drawer.tsx:72`) | ✔ (see F-05 for pickers) |
| `/porting` | `app/porting/page.tsx` → `ModuleGate` "Ships in Phase 9" | Porting `:48` | `did.read` | none (no porting API) | ✔ honest placeholder (F-07 copy) |
| `/carriers` | `CarriersView` | Carriers `:50` | `carrier.read` | list/get → `carrier.read` (`carriers.controller.ts:52,58`); health events/check → `telecom.health.read` (`:72,84`), web `carriers-view.tsx:65`; create/update/delete → `carrier.create/update/delete` (`:100,119,143`), web `carriers-view.tsx:64`, `carrier-detail-drawer.tsx:57-58` | ✔ |
| `/sip-trunks` | `SipTrunksView` | SIP trunks `:52` | `sip_trunk.read` | read → `sip_trunk.read` (`sip-trunks.controller.ts:48,54`); create/update/delete → `sip_trunk.create/update/delete` (`:60,84,109`), web `sip-trunks-view.tsx:68`, `sip-trunk-detail-drawer.tsx:59-60` | ✔ |
| `/routing` | `RoutingView` | Routing `:54` | `routing.read` | read → `routing.read` (`routing.controller.ts:48,54`); writes → `routing.manage` (`:60,79,100`), web `routing-view.tsx:63`, `routing-detail-drawer.tsx:79` | ✔ |
| `/lcr` | `LcrView` | LCR `:56` | `routing.read` | read → `routing.read` (`lcr.controller.ts:49,55`); writes → `routing.manage` (`:61,80,101`), web `lcr-view.tsx:57`, `lcr-detail-drawer.tsx:90` | ✔ |
| `/billing` | `BillingView` | Billing `:57` | `billing.balance.read` | tenant: `GET /v1/billing-balances`, `/billing-accounts/:id/{balance,ledger-entries,statement}` → `billing.balance.read` (`financial-balance.controller.ts:35-69`); platform (`isPlatform`, `billing-view.tsx:34-35`): `/v1/platform/...` + `ledger-balances` → `PlatformGuard` + `billing.balance.read` (`:86-137`) | ✔ |
| `/reconciliation` | `ReconciliationView` | Reconciliation `:59` | `billing.recon.read` + platform | all reads → `PlatformGuard` + `billing.recon.read` (`bank-reconciliation.controller.ts:67-172`); writes are maker-checker inside the finance service; web propose/approve/import gated `billing.recon.propose/approve/import` (`import-panel.tsx:34`, `matching-panel.tsx:81,102`, `exceptions-panel.tsx:49,91`, `overview-panel.tsx:87,110`) | ✔ |
| `/cdrs` | `ModuleGate` "Ships in Phase 14" | CDRs `:62` | `cdr.read` | none (no CDR API) | ✔ honest placeholder |
| `/infrastructure` | `EnginesView` | Infrastructure `:64` | `telecom.read` + platform | `GET /v1/telecom/engines` → `PlatformGuard` + `telecom.read` (`engines.controller.ts:49,185`) | ✔ |
| `/infrastructure/[id]` | `EngineDetailView` | (Infrastructure, by prefix) | `telecom.read` + platform | `GET /engines/:id` → `telecom.read` (`:191`); `GET /:id/status`, `/:id/health-events`, `/:id/config-versions` → **`telecom.health.read`** (`:68,105,113`); health check → `telecom.health.read` (`:87`); sync/rollback → `telecom.manage` (`:127,146`), web `engine-actions.tsx:79-81` | **✘ → fixed (F-01)** |
| `/infrastructure/nodes` | `NodesView` | (Infrastructure sub-tab) | `telecom.read` + platform | list → `telecom.read` (`nodes.controller.ts:96`); health events/check → `telecom.health.read` (`:115,128`), web `nodes-view.tsx:32`; credential → `telecom.manage` (`:67,89`), web `nodes-view.tsx:33` | ✔ |
| `/infrastructure/regions` | `RegionsView` | (Infrastructure sub-tab) | `telecom.read` + platform | `GET /v1/telecom/regions` → `PlatformGuard` + `telecom.read` (`regions.controller.ts:17,25`) | ✔ |
| `/admin` | `MembersView` | Admin `:65` | `member.read` | `GET /v1/members` → `member.read` (`authz.controller.ts:88`); `PUT /members/:id/roles` → `member.manage` (`:94`); the role picker's `GET /v1/roles` → **`role.read`** (`:115`) | **✘ → fixed (F-02)** |
| `/account` | `MfaSettings` | user menu → `/account` (`user-menu.tsx:46-47`) | none (any signed-in member) | `/v1/auth/mfa/*` (authenticated, no module permission) | ✔ |
| `/reset-password`, `/verify-email` | auth screens | none (public paths, `public-paths.ts`) | public | `@Public` auth endpoints (`auth.controller.ts:171,188`) | ✔ |

Every implemented module route is reachable from permission-aware navigation (sidebar, mobile sheet,
palette), and every nav entry leads to a route. Account is reached from the user menu, and the two
public auth routes are reached from emailed links. No route is orphaned. No nav entry leads to a 404.
(SOURCE-INSPECTED)

API capabilities with **no** web surface (not a defect; recorded so nobody reads silence as coverage):
fraud events/policies/kill switch (`/v1/fraud/*`), prepaid funding requests
(`/v1/billing/funding-requests`), billing-account provisioning and lifecycle, financial governance
(`/v1/platform/financial-permission-*`), financial audit events, tenant settings, custom roles and the
tenant audit log. None of these is linked or advertised in the UI. (SOURCE-INSPECTED)

## 3. Honesty checks: unimplemented operations, unsupported figures (SOURCE-INSPECTED)

- Unshipped modules (Operations, Porting, CDRs) render the one shared `ModuleGate`
  (`components/shell/module-gate.tsx`). There is no fake data and no working-looking action.
- Billing never shows an unsupported figure as zero. "Available to spend" is always `NotYet` with the
  server's reason (`billing-view.tsx:185`). An unreported funded balance is `NotYet` (`:183`). An
  unreported pending-funding figure shows "—" plus the reason (`:192`). Activity is offered only for a
  reported balance (`:199`).
- Shell telemetry is honest. Health shows "No telemetry" (`health-indicator.tsx:14-31`), notifications
  show an empty state, the region menu says that more regions arrive with the market rollout, and the
  tenant menu says a session is bound to one tenant.
- Engine stub adapters show "Stub (honest UNKNOWN)", and sync on a stub is described as a no-op in its
  confirmation (`engine-actions.tsx:38`).
- **Exception (F-03, fixed):** the global search and the palette advertised "Search numbers, pages,
  actions…", but the palette has no number data source.

## 4. Shared-component reuse

| Concern | Shared piece | Status |
|---|---|---|
| Shell, nav, breadcrumbs, palette | `app-shell`, `nav-list`, `use-visible-nav`, `breadcrumbs`, `command-palette` | ✔ single source (`nav.ts`) |
| Route gate | `RouteGuard` | ✔ one mount point |
| Unshipped modules | `ModuleGate` | ✔ used by all 3 placeholders |
| Dialogs and confirmations | `ui/dialog` (Radix) | ✔ every dialog/confirm uses it; no `window.confirm` |
| Filters and search | `telecom/list-filters` (`ListFilters`) | ✔ carriers, SIP trunks, routing, LCR, numbers, billing |
| Wide tables | `ui/scroll-region` (`ScrollRegion`) | **✘ 9 views hand-rolled `div.overflow-x-auto` → fixed (F-04)** |
| Form fields | `ui/field`, `ui/input`, `ui/button` | ✔ |
| Status and badges | `ui/status`, `ui/badge` (token tones) | ✔ |
| Theme and brand tokens | `globals.css` tokens, `next-themes` | ✔ no hard-coded palette colours. The only literal white is the MFA QR code (`mfa-settings.tsx:97-104`), which is intentional for scannability |
| Loading / empty / error states | per view | ⚠ duplicated markup (F-08) |
| Pagination ("Load more") | per view; `reconciliation/shared.tsx` `usePagedList`/`LoadMore` | ⚠ duplicated (F-08) |
| Table component | none; `reconciliation/shared.tsx` `Table` is module-local | ⚠ (F-08) |

## 5. Findings

| ID | Severity | Finding (evidence) | Status |
|---|---|---|---|
| F-01 | Medium | **Engine detail needed a key that its route gate did not check.** The `/infrastructure/[id]` route is gated on `telecom.read`, but the page always fetched `/:id/status`, `/:id/health-events` and `/:id/config-versions`, which the API gates on `telecom.health.read` (`engines.controller.ts:68,105,113`). A member with `telecom.read` but not `telecom.health.read` (possible with a custom role; every system role holds both) saw only an error, with no identity at all. The history components' comments wrongly claimed the route was `telecom.health.read`-gated. | **Fixed.** `engine-detail-view.tsx`: identity always loads, and the status cards plus both histories render only with `telecom.health.read`. Otherwise an honest note appears and no refused request is sent. Status has its own loading/error/retry. Comments corrected in `engine-health-history.tsx` and `engine-config-history.tsx`. Tests: `engine-detail-view.test.tsx` (new no-health case, new engine-error case, existing cases moved to an explicit health-capable session). |
| F-02 | Low | **"Manage roles" shown without the permission its dialog needs.** The button was gated on `member.manage` only (`members-view.tsx:35`), but the dialog's role picker calls `GET /v1/roles`, which needs `role.read` (`authz.controller.ts:115`). A custom role with `member.manage` but no `role.read` opened a dialog that could only fail. | **Fixed.** Gated on `member.manage && role.read`. Test: `members-view.test.tsx` "hides Manage roles with member.manage but without role.read". |
| F-03 | Low | **The UI advertised an unimplemented operation.** The search button (`search-button.tsx:21`) and the palette input said "Search numbers, pages, actions…", and the empty state said "Number search connects with the DID module (Phase 9)". The DID module shipped, but the palette has no number source, so the copy promised a search that does not exist. | **Fixed.** The copy is now "Search pages and actions…" and the empty state is "No matching pages or actions.". Test: `label-in-name.test.tsx` updated. |
| F-04 | Low (a11y, WCAG 2.1.1) | **Tables bypassed the shared keyboard-scrollable container.** Nine views wrapped wide tables in a bare `div.relative.overflow-x-auto` instead of `ScrollRegion` (members, carriers, LCR, engines, nodes, regions, numbers, routing, SIP trunks). Where rows have no focusable cell (regions; members without `member.manage`), a keyboard user cannot scroll the overflow at 375 px (axe `scrollable-region-focusable`; these screens are not in the axe lane yet). | **Fixed.** All nine now use `ScrollRegion` with a unique name ("… table", so it does not duplicate the section landmark's name). Tests: `regions-view.test.tsx` and `members-view.test.tsx` assert the named, focusable region. |
| F-05 | Low | **The DID form fires pickers the session cannot read.** `number-form.tsx:66-70,122-125` loads carriers, trunks, routing profiles and regions unconditionally. Regions are `PlatformGuard` + `telecom.read`, so for every tenant (non-platform) member with `did.manage` the Region picker always shows an API error. This degradation is documented (UI_UX "if a picker's list can't load … its error shows"). | Deferred. It needs a product decision on whether tenants may set a region at all, which is a DID-contract question and not a web-only fix. |
| F-06 | Low (docs drift) | **ADR-0017's mapping table is stale.** It still lists Billing → `wallet.read` and CDRs → `wallet.read (provisional)`, but the code (`nav.ts:57,62`) uses `billing.balance.read` (ADR-0027) and `cdr.read`. Reconciliation and Infrastructure are recorded only in later ADRs/UI_UX. | Deferred. An Accepted ADR is not edited silently; it needs an owner-approved addendum. |
| F-07 | Info | **The Porting placeholder says "Ships in Phase 9 … arrives with the DID module"**, but Numbers (the DID module) has shipped without porting. The text is honest (nothing works or looks like it works), but it is dated. | Deferred. Phase assignment is a roadmap decision. |
| F-08 | Low (consistency) | **Duplicated state and table markup.** The inline error banner (`rounded-lg border border-danger bg-danger-soft …`) and the empty-state card are repeated in about 10 views, while billing uses `ReadFailureNotice` and `Loading` (`billing/billing-states.tsx`) and reconciliation has its own `ListState`/`Table`/`LoadMore`/`usePagedList`. Reconciliation imports `NotYet` from the billing module (`reconciliation-view.tsx:5`). | Deferred. Extracting shared `ui/` state components touches every view and is a refactor, not a defect fix. |
| F-09 | Info | **The nav has 12 top-level items (Infrastructure and Reconciliation are platform-only), but UI_UX §Navigation says "≤7 top-level items".** A typical tenant member sees up to 10. | Deferred. This is an information-architecture decision (grouping telecom config under one entry). |
| F-10 | Info | **Reconciliation has double padding.** The page adds `p-4 sm:p-6` (`reconciliation-view.tsx:59`) inside `<main>`, which already pads `p-4 md:p-6`, so at 375 px the content is 32 px narrower than other modules. | Deferred. The layout is covered by the browser-acceptance lane; change it together with that lane's baselines. |

No finding involves a missing **server** check. Every API route used by the web re-checks its
permission (and `PlatformGuard` where platform-only), so F-01 and F-02 were UX defects (a refused
request shown as an error), not authorization gaps. (SOURCE-INSPECTED)

## 6. Proposed text for shared docs (not edited here)

**docs/CHANGELOG.md** (Unreleased → Fixed):

> - web: engine detail (`/infrastructure/[id]`) now loads health, connectivity, configuration status and
>   the health/config histories only when the session holds `telecom.health.read` (the key the API
>   requires). Otherwise it shows the engine identity and an honest note instead of a failed page.
>   "Manage roles" now also requires `role.read`, which its role picker needs. The global search copy
>   no longer promises number search ("Search pages and actions…"). Nine wide tables now use the shared
>   keyboard-scrollable `ScrollRegion` (WCAG 2.1.1). Audit: `docs/launch/STEP13-WEB-NAV-A11Y-AUDIT.md`.
>   No API, contract, schema or dependency change.

**docs/UI_UX.md** (append under the permission-aware nav section):

> Step 13 nav/permission audit (2026-12-15, `docs/launch/STEP13-WEB-NAV-A11Y-AUDIT.md`): every module
> route is reachable from the single permission-aware nav, and every nav gate matches the API's read
> permission. Rule reaffirmed: **a control or section that calls an endpoint is gated on that
> endpoint's permission, not only on the route's.** Engine detail gates its status and history on
> `telecom.health.read`, and "Manage roles" on `member.manage` + `role.read`. Wide tables always use
> `ScrollRegion` with a unique "… table" name. The command palette advertises only pages and actions
> until a number data source is wired.

**docs/PROJECT_STATE.md** (Step 13 progress):

> Step 13 / P6 web nav-permission-a11y audit: PR (branch `fix/s13-web-nav-audit`) fixes F-01 (engine
> detail health gating), F-02 (Manage roles needs `role.read`), F-03 (search copy) and F-04
> (ScrollRegion on 9 tables). Deferred: F-05 (DID region picker for tenants), F-06 (ADR-0017 table
> addendum, owner), F-07 (Porting phase copy), F-08 (shared state/table components), F-09 (≤7 nav items
> IA), F-10 (reconciliation double padding). Not deployed.
