# Image self-review (controller Step 5) — WS-F

> Review of `d89ddde` and the follow-up commit on `feat/ws-f-production-architecture` against the
> controller checklist. **Images are NOT accepted** until real builds and smoke tests pass (controller
> rule). Labels: EXECUTED, OBSERVED, SOURCE-INSPECTED, INFERRED, NOT RUN.

| # | Criterion | Finding at `d89ddde` | Now | Evidence |
|---|---|---|---|---|
| 1 | Non-root runtime, numeric UID | `USER node` (name, not number) | `USER 1000:1000` in API and web runtime stages; compose `user: "1000:1000"` | SOURCE-INSPECTED |
| 2 | Read-only root FS where possible | documented for compose only | API: no runtime writes (no swc transform cache any more — the register hook wrote one); web: no image optimizer (`images.unoptimized`), dynamic pages; both intended for `--read-only` + `tmpfs /tmp` | SOURCE-INSPECTED; container check see §Smoke |
| 3 | Compiled production entrypoints (no ts-node/tsx/swc at runtime) | **FAIL** — `node -r @swc-node/register src/*.ts` | `node dist/main.js`, `dist/authn/main.js`, `dist/finance/main.js`; compiled by `scripts/deploy/compile-api.cjs` | EXECUTED locally: `COMPILE_API_OK files=185`; parity 185/185 byte-identical with the runtime hook |
| 4 | Image contents: no secrets, no `.env`, no tests, no dev deps, no source maps | **FAIL** — full dev tree (vitest, typescript, prisma CLI, swc) and TS sources shipped | runtime = `/app/{package.json, pnpm-workspace.yaml, pnpm-lock.yaml, node_modules (prod), apps/api/{package.json, node_modules, dist}}`; no `src`, no tests, no migrations, no seed, no prisma CLI; build fails closed on dev packages / source maps / missing engine | SOURCE-INSPECTED; final-layer listing see §Layer contents |
| 5 | Dependency isolation (prod-only) | **FAIL** | `pnpm install --frozen-lockfile --prod` stage (`pnpm deploy` rejected: pnpm 9 ignores the workspace lockfile there) | SOURCE-INSPECTED; prod-deps stage built (OBSERVED, heavy-job log `20261204T131155Z`) |
| 6 | Secret isolation (nothing baked; runtime-injected only) | PASS | unchanged: `.dockerignore` / `Dockerfile.dockerignore` exclude `.env*`, `.secrets/`, `.git/`; no ARG/ENV credential; `<NAME>_FILE` injection | SOURCE-INSPECTED; Trivy secret scan of images see §Scan |
| 7 | SBOM completeness (both images, transitive deps, base OS packages) | source SBOM only | `sbom.ps1 -Image …` (Trivy image = OS packages + node_modules, transitive) | API images EXECUTED (241 each); web image see README |
| 8 | Health checks | PASS (targets) | unchanged; compiled paths | SOURCE-INSPECTED |
| 9 | Startup: fail-fast on missing env; migrations not run by the app | PASS by design | EXECUTED locally on compiled `dist`: api refuses (`DATABASE_URL, REDIS_URL, JWT_ACCESS_SECRET, APP_ENCRYPTION_KEY`), authn refuses (`AUTHN_DATABASE_URL, MFA_ENCRYPTION_KEY, ATTESTATION_SIGNING_KEY, ATTESTATION_KEY_ID, API_CALLER_PUBLIC_KEY`), finance refuses (`FINANCE_DATABASE_URL, API_CALLER_PUBLIC_KEY`), each exit 1, names only; finance with an authn secret present → "refusing to start, secrets of another service are present: MFA_ENCRYPTION_KEY". The image ships no prisma CLI or migrations, so it **cannot** migrate. | EXECUTED (host Node 24, compiled dist); in-container see §Smoke |
| 10 | Image vulnerability scan | not run | Trivy image scan per image; OS fixes applied in runtime stage | EXECUTED — see §Scan (R2 blocked on WS-E lockfile) |
| 11 | Deployment / rollback safety | PASS (design) | `STAGING_AND_RELEASE.md` §3.3, `BACKUP_RECOVERY.md` §4: app rollback ≠ DB recovery; never auto-reverse; never restore over newer financial transactions | SOURCE-INSPECTED |
| 12 | Trusted proxy boundary (F-07) | absent | `TRUSTED_PROXY.md` (boundary + config contract proposed to WS-E) — docs alone do not close F-07 | SOURCE-INSPECTED |
| 13 | Pre-existing defect: no libssl for Prisma | found | `os-base` installs `openssl` + `ca-certificates`; the libssl warning no longer appears in the build log | OBSERVED (`20261204T122458Z` warned; `20261204T131155Z` did not) |

## Build attempts (heavy-job, honest estimate 1,500 MB)

| Log id (UTC) | Free MB at start | Outcome |
|---|---|---|
| 20261204T122458Z | 1,824 | STOPPED_MEMORY at 120 MB (first design; surfaced the libssl defect) |
| refused 2026-12-04 ~12:27Z | 792 | REFUSED_MEMORY |
| 20261204T131155Z | 2,789 | STOPPED_MEMORY at 453 MB; `prod-deps` stage completed and cached (two parallel installs) |
| refused 2026-12-04 ~13:14Z | 1,367 | REFUSED_MEMORY |
| 20261204T131533Z | 1,627 | STOPPED_MEMORY at 575 MB while exporting an intermediate stage; `deps` cached |
| refused ~13:35Z | 710 | REFUSED_MEMORY; heavy-slot request `6ce32ee665` queued |
| 20261204T140305Z | 1,727 | **build ran; FAILED by the WS-F guard** (`DEV_DEPENDENCY_IN_RUNTIME_TREE`: `prisma@6.19.3`, `typescript@5.9.3`). Cause: the frozen lockfile resolves both as optional peers of `@prisma/client` (`autoInstallPeers`), so `--prod` installs them. `--no-optional` rejected (it would also drop `@nestjs/platform-express`, an optional peer of `@nestjs/core` loaded at run time). Fix: `scripts/deploy/prune-runtime.cjs` — reachability prune that skips only those two links. `COMPILE_API_OK files=185` inside the build (EXECUTED); Prisma client generated into the production tree (EXECUTED). |
| 20261204T140928Z | 1,697 | **API build SUCCEEDED** (all three targets): `COMPILE_API_OK files=185`, `PRUNE_OK kept=146 removed=34 dangling_links_removed=36`, all fail-closed guards passed. Tagging defect in my own heavy-job command (PowerShell read `$t:ws` as a scoped variable → all three tagged `telvyn--f-local`); corrected by a cached rebuild `20261204T141213Z` |
| 20261204T141436Z | 1,349 | rebuild with runtime-stage `apt-get upgrade` (OS security fixes) — SUCCEEDED; digests below |
| 20261204T144732Z (web) | 2,654 | **web: STOPPED_MEMORY** (exit 77) at 14:48:28Z during the deps `pnpm install`; free 857 → 465 MB |
| 20261204T153931Z (web) | 2,589 | **web: STOPPED_MEMORY** (exit 77) at 15:40:28Z inside `next build` ("Creating an optimized production build"); free fell to 483 MB |

Web image: **NOT COMPLETED** (loop window ~14:45Z–15:41Z, floor 2,600 MB, estimate 2,500 MB not
lowered, max free seen 2,669 MB). No other process was stopped. Further attempts: at most one per
controller-scheduled window.

## Built images (EXECUTED 2026-12-04, local only, not pushed)

| Image | Image id | Size |
|---|---|---|
| `telvyn-api:ws-f-local` | `sha256:8f26d27d70b8a0e6…ee7` | 548 MB |
| `telvyn-authn:ws-f-local` | `sha256:41f9e38cb7b35b0f…058f` | 548 MB |
| `telvyn-finance:ws-f-local` | `sha256:0879cc8f0f8836e2…16a3` | 548 MB |

The three targets share every layer except their config (CMD / EXPOSE / HEALTHCHECK).

## Layer contents (EXECUTED, `image-smoke.ps1` static checks, identical for the three images)

- `/app`: `apps/`, `node_modules/`, `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`
- `/app/apps/api`: `dist/` (185 `.js` files), `node_modules/` (links), `package.json`
- pnpm store entries: 148 (production closure after prune); dev packages: **0**
  (`@swc*`, `typescript@`, `prisma@`, `vitest@`, `tsx@`, `supertest@`, `esbuild@`)
- TypeScript sources 0, tests 0, source maps 0, `.env*` files 0, migrations 0, `npm` absent
- Prisma query engine `libquery_engine-debian-openssl-3.0.x.so.node`: present (1)

## Smoke (EXECUTED, `scripts/deploy/image-smoke.ps1`, run `c8b5bb` on the final images)

**31 PASS / 0 FAIL** (`evidence\ws-f\20261204-image-smoke-v2.txt`; first run on the pre-upgrade
images `bc7cf2`: 31 / 0):
- uid:gid `1000:1000` for all three; running processes uid 1000; `/app` not writable;
- empty environment → exit 1 naming only variables: api `APP_ENCRYPTION_KEY, DATABASE_URL,
  JWT_ACCESS_SECRET, REDIS_URL`; authn `API_CALLER_PUBLIC_KEY, ATTESTATION_KEY_ID,
  ATTESTATION_SIGNING_KEY, AUTHN_DATABASE_URL, MFA_ENCRYPTION_KEY`; finance `API_CALLER_PUBLIC_KEY,
  FINANCE_DATABASE_URL`;
- on an internal Docker network (no published port) with throwaway `postgres:18-alpine` (empty DB) and
  `redis:7-alpine`, throwaway keys: finance, authn, api reach `healthy` under `--read-only`,
  `tmpfs /tmp`, `--cap-drop ALL`, `no-new-privileges`, `--init`; api `GET /healthz` 200;
  authn and finance `GET /readyz` 200 (a real `SELECT 1` through the Prisma engine — **confirms the
  OpenSSL fix**). Cleanup verified: 0 containers, 0 networks left (one network leaked in run
  `bc7cf2` was removed by hand and the cleanup made retrying).
- Not covered (honest): no Telvyn schema/migrations, so no business route or financial path was
  exercised; that is the job of the E2E lanes, not of an image smoke.

## Scan (EXECUTED, Trivy 0.76.2, DB 2026-12-02, `--skip-db-update`)

| Image | CRITICAL | HIGH | MEDIUM | LOW | UNKNOWN | fixable C/H | secrets |
|---|---:|---:|---:|---:|---:|---|---:|
| api / authn / finance before OS upgrade | 2 | 43 | 123 | 100 | 11 | 1 / 11 | 0 |
| api / authn / finance **final** | 2 | 37 | 118 | 100 | 11 | **1 / 5** | 0 |

Remaining **fixable** HIGH/CRITICAL are all npm packages in the lockfile, owned by WS-E's in-range
remediation under its lockfile lease (F-03/F-05): `proxy-addr` 2.0.7 → 2.0.8 (CRITICAL
CVE-2026-90711), `body-parser` 2.3.0 → 2.4.0, `multer` 2.2.0 → 2.3.0/2.5.0 (4 HIGH). Release gate
R2 ("no fixable CRITICAL") therefore **fails today** and passes only after WS-E's lockfile change
merges and the images are rebuilt. Unfixed OS findings (e.g. `zlib1g` CVE-2023-45853, util-linux
family) have no Debian fix; tracked by the monthly rebuild rule.

## SBOM (EXECUTED, `scripts/deploy/sbom.ps1`)

Per API image: 241 components = 1 operating system + 91 Debian packages + 149 npm packages
(transitive, production closure). Source: 319 runtime / 731 with dev. Files and SHA256SUMS:
`evidence\ws-f\20261204-sbom-images\`.

## Cross-check: fixable findings vs WS-E remediation (EXECUTED 2026-12-04 15:07Z)

Source: `git show 659478d:pnpm-lock.yaml` (`feat/ws-e-security-baseline`, not yet merged) compared with
`origin/main` (`f32a378`), which these images were built from.

| Package | In images (main) | WS-E `659478d` | Findings covered |
|---|---|---|---|
| `proxy-addr` | 2.0.7 | 2.0.8 | CVE-2026-90711 (CRITICAL) |
| `body-parser` | 2.3.0 | 2.4.0 | CVE-2026-111181 (HIGH) |
| `multer` | 2.2.0 | 2.5.0 | CVE-2026-77037, CVE-2026-77078, CVE-2026-82333, CVE-2026-113872 (HIGH) |

All **6 of 6** fixable HIGH/CRITICAL findings are fixed by WS-E's lockfile; **none is uncovered**, so no
new finding was queued. (WS-E also moves `qs` 6.15.3 → 6.17.1 and `next` 15.5.24 → 15.5.29; `next` is
in the web image only.) This is a lockfile comparison, not a scan: R2 stays **failed** and the images
stay **not accepted** until WS-E merges, main is merged into this branch (no rebase / force-push), all
four images are rebuilt through heavy-job, and smoke, Trivy and SBOM are re-run on them.

## Step 6 §7 — post-WS-E rebuild (2026-12-08)

`origin/main` `32616444` (PR #53 WS-E + #54 C0.1) merged into this branch as `74ef7bf` (merge commit, no
rebase / force-push; no conflicts). Lockfile now: `proxy-addr` 2.0.8, `body-parser` 2.4.0,
`multer` 2.5.0, `next` 15.5.29.

### Image rebuilds — **NOT COMPLETED** (all four images)

Heavy-job, estimate 1,500 MB (API) not lowered, MinFreeMB 600 not lowered, no other process stopped.
Workstation total memory 16,077 MB.

| Time (UTC) | Heavy-job log | Step | Free MB at start | Outcome |
|---|---|---|---:|---|
| 16:12:37Z | — | finance target | 1,434 | REFUSED_MEMORY (exit 76): 1,434 < 1,500; nothing started |
| 16:14:22Z | `20261208T161422Z` | finance target | 1,653 | STOPPED_MEMORY (exit 77): free fell to 519 MB while `deps` + `prod-deps` installs and the runtime `apt-get upgrade` ran in parallel |
| 16:16:06Z | `20261208T161606Z` | finance target | 1,813 | STOPPED_MEMORY (exit 77): free fell to 500 MB, same stage set |
| 16:27:18Z | `20261208T162718Z` | `deps` stage alone (sequential-stage pass) | 1,649 | STOPPED_MEMORY (exit 77): free fell to 473 MB in the full `pnpm install` |

Max free memory seen 16:12Z–16:28Z: 1,852 MB; 565 MB free / 16,077 MB total after the last stop.
authn and api targets: not attempted (they share the failed `deps` / `prod-deps` stages).
Web image: **not attempted** — its estimate is 2,500 MB and free memory never exceeded 1,852 MB in the
window. Retries stopped per controller rule (no indefinite retry); a heavy-slot request was queued.

Therefore **NOT RUN** for the rebuilt images: tag/digest, smoke, UID / isolation / health, image SBOM,
image Trivy scan, image secret scan. The preliminary 2026-12-04 images and scans are **not** reused
as acceptance evidence. **Images remain NOT accepted.**

### What was executed (light, labelled — not image acceptance evidence)

| Check | Result | Label |
|---|---|---|
| Trivy `fs` (vuln + secret) on the merged tree, production lockfile, DB 2026-12-02 | H=4, M=2, C=0; secrets 0 | EXECUTED |
| The 6 preliminary fixable findings (CVE-2026-90711 `proxy-addr` CRITICAL; CVE-2026-111181 `body-parser`; CVE-2026-77037, -77078, -82333, -113872 `multer`) | **absent** from the merged lockfile scan | EXECUTED (lockfile level; image-level confirmation NOT RUN) |
| Remaining fixable HIGH at lockfile level | `deepmerge-ts` 7.1.5 (CVE-2026-40345) and `effect` 3.21.0 (CVE-2026-121707): only via `@prisma/config` ← `prisma` CLI, an optional peer the API image prunes — absent from the preliminary API image scan and SBOM; `postcss` 8.4.31 (CVE-2026-45623, CVE-2026-73646): dependency of `next` → **may ship in the web image** (unverified). All three versions were already on `main` `f32a378` (not introduced by WS-E). Queued as a finding | EXECUTED (scan) / INFERRED (image reach) |
| Source SBOM (`sbom.ps1`) | 315 runtime / 732 incl. dev components (was 319 / 731) | EXECUTED |
| `scripts/deploy/trivy-diff.cjs` (per-advisory diff tool) | validated on the 2026-12-04 reports: reproduces 2C/43H → 2C/37H, fixable 12 → 6 | EXECUTED |

### Smoke harness change for the merged code (NOT RUN yet)

WS-E's F-07 code makes production api boot fail unless `TRUSTED_PROXY_CIDRS` is declared.
`image-smoke.ps1` now runs api with `TRUSTED_PROXY_CIDRS=none` (direct exposure on the internal smoke
network, per `TRUSTED_PROXY.md`) and adds three boundary checks: api must refuse to start with the
variable absent, blank, or `0.0.0.0/0`.

### To complete (needs a heavy slot with ≥ ~1,600 MB API / ≥ 2,600 MB web sustained free)

Build api, authn, finance, web (one at a time); then per image: tag + digest, `image-smoke.ps1`,
`sbom.ps1 -Image`, Trivy image vuln + secret scan, `trivy-diff.cjs` against
`20261204-image-scan\trivy-<svc>-v2.json` confirming CVE-2026-90711 and the other five are gone.

## Step 7 — serial build and verification (prepared 2026-12-08; NOT RUN, waiting for the controller signal)

Heavy jobs run strictly one at a time (owner-approved order: WS-A full E2E → **WS-F images** → WS-D
Playwright). WS-F starts nothing heavy until the controller signals. On the signal, one heavy-job
admission per image, serially: `telvyn-api`, `telvyn-authn`, `telvyn-finance`, `telvyn-web`
(estimates 1,500 / 1,500 / 1,500 / 2,500 MB; MinFreeMB 600; no threshold change). An exit 76/77 is
recorded with the exit code and free/total memory and the next image proceeds.

Per image (tools committed on this branch):

| Record | Tool |
|---|---|
| source commit, tag (`ws-f-<short HEAD>`), build exit code, duration, free/total memory | heavy-job + `scripts/deploy/build-image.ps1 -Service <svc>` |
| image id (content digest), size, `Config.User`, HEALTHCHECK, runtime `id -u/-g` | `scripts/deploy/verify-image.ps1` |
| secret isolation: no secret-like names baked into the image config; api/authn/finance refuse a foreign secret (ADR-0025) | `verify-image.ps1` |
| fresh image Trivy (vuln + secret): 0 secrets, 0 fixable CRITICAL, the six preliminary advisories **absent at image level**; per-advisory diff vs `20261204-image-scan\trivy-<svc>-v2.json` | `verify-image.ps1` + `trivy-diff.cjs` |
| fresh CycloneDX image SBOM | `verify-image.ps1` |
| smoke incl. the `TRUSTED_PROXY_CIDRS` refusal checks (after api + authn + finance exist; web added when built) | `scripts/deploy/image-smoke.ps1` |

An image is accepted only if every mandatory check passes; the lockfile-level scan above is supporting
evidence only.

### Step 7 run — controller signal 2026-12-08 (EXECUTED; all four images NOT COMPLETED)

Source `6802ab6`, tag `ws-f-6802ab6`; one heavy-job admission per image; summary
`evidence\ws-f\20261208-step7\SUMMARY.txt`. Memory as free / total MB (total 16,077).

| Image | Exit | Duration | Free before → after | Detail |
|---|---:|---:|---|---|
| telvyn-api | **77** STOPPED_MEMORY | 75 s | 2,565 → 621 | heavy log `20261208T175907Z`; admitted at 2,511 MB free, stopped at 422 MB. Progress: `deps` install **completed and is now cached**; stopped while `prod-deps` install and the TypeScript compile (`build 5/9`) ran in parallel |
| telvyn-authn | **76** REFUSED_MEMORY | 2 s | 629 → 668 | 616 < 1,500 estimate; nothing started |
| telvyn-finance | **76** REFUSED_MEMORY | 1 s | 671 → 651 | 626 < 1,500; nothing started |
| telvyn-web | **76** REFUSED_MEMORY | 1 s | 620 → 1,035 | 1,042 < 2,500; nothing started |

NOT RUN (no image exists): digest, size, runtime UID, smoke (incl. `TRUSTED_PROXY_CIDRS` refusals),
image Trivy, image SBOM, secret isolation. **No image accepted.**

Findings from this run (OBSERVED):
- The API build peaked above its 1,500 MB estimate: free memory fell by ~2,100 MB in 75 s while
  BuildKit ran the two pnpm installs and the compile in parallel. An honest estimate for an uncached
  API build is **~2,200 MB** (raising an estimate is not a threshold change).
- Memory does not return after a stopped build within seconds: the Docker Desktop WSL VM (`vmmemWSL`)
  held ~3,620 MB working set after the stop (shared with other projects' containers — not touched).
  The runner's back-to-back admissions were therefore refused within 2 s; the next signal needs a
  recovery wait between images (wait for free ≥ estimate + floor, bounded), still one admission each.
- Because `deps` is now cached, the next API attempt starts from `prod-deps` + compile.

## SEC-IMG-POSTCSS-001 — web image `postcss` 8.4.31 (Step 10, 2026-12-11)

**Finding (EXECUTED, CI run 48130561622, image `telvyn-web:ci-aa9f8e7`):** the only two *fixable* HIGH
findings across the four images are both in `postcss` 8.4.31 at
`app/node_modules/.pnpm/postcss@8.4.31/node_modules/postcss`:

| Advisory | Severity (CVSS 3) | Fixed in | Class |
|---|---|---|---|
| CVE-2026-45623 / GHSA-6g55-p6wh-862q | HIGH (GHSA 7.5, NVD 9.1) | 8.5.12 | `sourceMappingURL` path traversal → file read / existence oracle (CWE-22, CWE-200) |
| CVE-2026-73646 / GHSA-r28c-9q8g-f849 | HIGH (7.5) | 8.5.18 | `.map` path traversal → `sourcesContent` disclosure (CWE-22) |
| CVE-2026-69153 / GHSA-fxqj-rqcc-2cmp | MEDIUM (5.3) | 8.5.23 (advisory now lists `<= 8.5.22`; earlier text said 8.5.19) | same class, `from` unset |
| CVE-2026-41305 / GHSA-qx2v-qp2m-jg93 | MEDIUM (6.1) | 8.5.10 | `</style>` not escaped on re-stringify (XSS) |

- **Dependency path (lockfile, SOURCE-INSPECTED):** `@telvyn/web` → `next@15.5.29` → `postcss: 8.4.31`
  (exact pin). Tailwind's `@tailwindcss/postcss@4.3.3` uses `postcss@8.5.26` (already fixed) and is not in
  the image.
- **Upstream (registry, EXECUTED 2026-12-11):** `next@15.5.29` is the latest 15.x (`backport` tag) and still
  pins 8.4.31; every Next 16 release checked (16.4.6, 16.5.0, 16.5.1) pins `postcss@8.5.23`, which fixes all
  four. **No compatible Next 15 fix exists.**
- **Runtime reachability (SOURCE-INSPECTED, `next@15.5.29`):** every `postcss` import in `next` is under
  `dist/build/**` (webpack CSS pipeline, font loader, css minimizer) or build-only compiled plugins.
  `dist/server`, `dist/lib`, `dist/shared` and `dist/client` reference `postcss` only in a `.d.ts` and in
  `server-external-packages.json`, never as a load. The AMP optimizer (`dist/server/optimize-amp.js`) is the
  one runtime path into `@ampproject/toolbox-optimizer`; the console has no AMP pages (App Router). All four
  advisories need **attacker-controlled CSS** passed to `postcss.process()`. The console's CSS is compiled at
  build time from repository sources only. **Not reachable at run time (INFERRED from source).**
- **Remediation applied (supported config, no override, no major upgrade):** `apps/web/next.config.ts` adds
  `outputFileTracingExcludes` for `postcss` to the standalone build only. The package is no longer copied into
  the runtime image; the build stage still uses Next's pinned version. **Acceptance requires the fresh CI image
  scan (0 fixable HIGH on `telvyn-web`) and a passing web smoke test.** Until those are recorded this is NOT
  verified.
- **Not applied:** a pnpm `overrides` of Next's exact pin (unsupported by Next) and Next 16 (major upgrade).
  A Next 16 upgrade is the durable fix and is proposed to the owner as a separate, bounded slice.
- **Internal engineering vs production release acceptance:** engineering acceptance = fresh scan + smoke on
  the integrated branch. Production release acceptance stays an owner decision on the full image set, which
  also includes the non-fixable Debian 12 OS findings (e.g. `zlib1g` CVE-2023-45853: minizip, not used by the
  runtime; util-linux, ncurses, systemd, perl, gzip, acl HIGH with no Debian fix).

### Durable fix: Next.js 16 (WEB-NEXT16-001, ADR-0034 Accepted 2026-12-14)

- `next` 16.5.1 pins `postcss@8.5.23`, which fixes all four advisories above (EXECUTED registry). The lockfile no
  longer contains `postcss@8.4.31` (SOURCE-INSPECTED `pnpm-lock.yaml` on `main` `960c131`).
- `outputFileTracingExcludes` stays as defence in depth, rekeyed for Next 16 semantics: the route glob `"/**"`
  and `"next-server"` (the production server trace; route globs starting with `/` do not apply to it).
- **Closure criterion — VERIFIED (EXECUTED, image run 49301698020 on the PR #62 head):** the `telvyn-web` SBOM
  (`image-web.cdx.json`, 109 components) shows `next@16.5.1` and no `postcss` component, and the smoke test
  passes (uid 1000, HEALTHCHECK healthy on a read-only filesystem). The run's Trivy report for `telvyn-web` lists
  OS findings of the Debian 12 base only (1 CRITICAL, 8 HIGH). PR #62 merged 2026-12-14 as `960c131`.
- PR #60's merge (`d8f2a21`) dropped this section from `main`; the PR #66 revert (`de58067`) brought it back.

## IMG-BASE-001 — Debian 13 (trixie-slim) base: merged, then reverted (2026-12-14)

- **What happened:**
  - PR #60 (Debian 13 slim evaluation) merged to `main` 2026-12-14T15:34:00Z as `d8f2a21`.
  - That was contrary to the owner's Step 12 closure instruction to hold it and keep Debian 12 as the engineering
    baseline.
  - The owner then decided to revert it; this revert restores the Debian 12 (bookworm-slim) Dockerfiles and image
    docs exactly as they were at `960c131`.
- **Why Debian 13 slim was not kept (EXECUTED, same Trivy DB, from the evaluations):**
  - It removed the zlib CRITICAL and the gzip finding.
  - It added 7 new HIGH findings: util-linux ×4 and libsqlite3 ×3.
  - Each image carried 0 CRITICAL / 46 HIGH, against 1 CRITICAL / 8 HIGH on Debian 12.
- **Still open:**
  - The base-image decision is still the owner's. Draft PR #65 evaluates distroless Debian 13
    (`gcr.io/distroless/nodejs22-debian13:nonroot`): 0 CRITICAL / 0 HIGH in all four images; evaluation only.
  - EXC-OS-001..006 for the Debian 12 findings remain **undecided**; no vulnerability exception is approved.
- **Evidence:** `portal.telvyn-launch/checkpoints/WS-F-DEBIAN13-EVALUATION-2026-12-14.md` and
  `WS-F-MINIMAL-IMAGE-EVALUATION-2026-12-14.md`.

## IMG-DL-001 — Distroless runtime: implementation (2026-12-15) — owner acceptance required

> **Status: IMPLEMENTED on branch `feat/ws-f-distroless-runtime` (draft PR #68), NOT accepted for production.**
> The owner authorized the distroless architecture *direction* for isolated implementation and verification (Step 13,
> Priority 2). Nothing is deployed. No `.trivyignore`, suppression, severity-filter change or exception was added;
> EXC-OS-001..006 remain **undecided** (this change makes their findings absent, it does not approve them). Draft
> PR #65 stays an evaluation and is not merged. Labels: EXECUTED (CI), OBSERVED (registry / tool output),
> SOURCE-INSPECTED, INFERRED, NOT RUN.

### 1. What changed

| File | Change |
|---|---|
| `apps/api/Dockerfile` (targets `api`, `authn`, `finance`), `apps/web/Dockerfile` | Runtime stage `FROM ${RUNTIME_IMAGE}` = distroless Node.js 22 / Debian 13 `nonroot`, pinned by index digest. `ENTRYPOINT []` and `/nodejs/bin` on `PATH`, so `CMD`, compose `command: ["node", …]` and the exec-form HEALTHCHECKs are unchanged. `USER 0:0` for the stage's build steps (root-owned `/app`), `USER 1000:1000` at the end. No `apt-get upgrade`, no package-manager removal (nothing to remove). OCI label `org.opencontainers.image.base.name`. Build stages unchanged except the Node.js release (below). |
| both Dockerfiles | **Node.js parity gate:** `ARG NODE_VERSION=v22.24.0` is asserted in a build stage (`node --version`) and in the runtime stage (exec-form `RUN ["node","-e",…]`, no shell). The build fails closed on any mismatch. |
| `.github/workflows/image-build-scan.yml` | New gated step *Runtime base provenance*: the three ARGs must be identical in both Dockerfiles; `cosign verify` of the pinned digest (keyless, identity `keyless@distroless.iam.gserviceaccount.com`, issuer `https://accounts.google.com`); every built image must carry the pinned base label. Recorded: verified signed SPDX SBOM of the base, and whether the `nonroot` tag still points at the pinned digest. New info step *Scanner coverage* (`scripts/deploy/scan-coverage.cjs`, `trivy rootfs` over the exported api/web filesystems). |
| `scripts/deploy/image-smoke.ps1`, `verify-image.ps1` | Shell-free probes (cherry-picked from the evaluation, `02b3115`) plus new gates: CA bundle parses; system `libssl.so.3`; UTC default + IANA zones; argon2id hash/verify; Prisma engine and system libssl **mapped by the running authn/finance** after a real query; DNS; no EROFS in any log; SIGTERM handled with `--init` **and** with node as PID 1; filesystem-ownership coverage probe. `verify-image`: `--list-all-pkgs`, entrypoint/cmd/base info. |
| `docs/deploy/OPERATIONS_WITHOUT_SHELL.md` (new), `IMAGES.md`, `README.md` | Diagnostics and emergency debugging without a shell; hardening bullets updated. |

### 2. Provenance and digest pinning (OBSERVED 2026-12-15)

| Role | Reference | Index digest | Source of the tag → digest mapping |
|---|---|---|---|
| Runtime (shipped) | `gcr.io/distroless/nodejs22-debian13:nonroot` | `sha256:985b7a195968208e02e7af9713e0941b395b71a0cc861f218991076a73a28533` (amd64 manifest `sha256:c9dc1b97…f684`) | gcr.io registry API `GET /v2/distroless/nodejs22-debian13/tags/list`: tag `nonroot` (also `nonroot-33072e7a…`, `nonroot-4c2aa745…`), uploaded 2026-12-09T21:24Z; config: User 65532, Entrypoint `/nodejs/bin/node`, `SSL_CERT_FILE` set; layers `@trixie//…` + `@nodejs22_amd64//:data` |
| Build stages | `node:22.24.0-bookworm-slim` | `sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070` | Docker Hub registry API `GET /v2/library/node/manifests/22.24.0-bookworm-slim`, `docker-content-digest` header (method cross-checked: it returns main's pinned `be979e55…d6eb` for `22.23.5-bookworm-slim`) |
| Debug sidecar (never shipped) | `gcr.io/distroless/nodejs22-debian13:debug-nonroot` | `sha256:6c7e6c1a147316be9a157ccfbf50c6553bfd99600a1c62a9f2413b955cc4cd4b` | same tags/list, same 2026-12-09 upload batch |
| CI verifier | `gcr.io/projectsigstore/cosign:v2.6.6` | `sha256:c0a27beac000421ab241a3e6e5a26e2abf4a1b33b984303f32712903a120b9d5` | gcr.io tags/list |

- **Signature (EXECUTED, runs 49531729960 and 49532905664):** `cosign verify` of the runtime digest passed with the
  distroless keyless identity; output `base-cosign-verify.json`. The base's attestation is a signed **SPDX SBOM**
  (predicate `https://spdx.dev/Document`), not SLSA provenance — `verify-attestation --type slsaprovenance` reported
  exactly that; `--type spdx` VERIFIED (run 49532905664) and its package list is cross-checked against Trivy (§4).
  No SLSA build provenance is published for the base: provenance rests on the signature + digest pin.
- **Freshness (EXECUTED):** at run time the `nonroot` tag still pointed at the pinned digest (`CURRENT`).
- **Digest pinning is asserted directly (gate):** `NODE_IMAGE` and `RUNTIME_IMAGE` in both Dockerfiles must end in
  `@sha256:<64 hex>`, and the three ARGs must be identical in both files.
- Every built image declares `org.opencontainers.image.base.name` = the pinned reference. This label is
  **informational only** (recorded, a mismatch is a CI warning): it is set from the same build arg as `FROM`, so it
  cannot prove which base was actually used. The controls are the digest pin and the cosign verification.
- The tag-freshness lookup is informational and non-fatal: a registry outage records `UNAVAILABLE` instead of failing
  the required check. The cosign verification stays fatal.

### 3. Results vs the Debian 12 baseline (EXECUTED; same Trivy 0.76.2 DB, updated 2026-12-15T07:15:34Z, in both runs)

Baseline: `main` `81a0ec6` (Debian 12, `node:22.23.5-bookworm-slim`), image workflow run **49531753971** (workflow_dispatch).
Candidate: PR #68, run **49531729960** (merge ref `ad64b73`). Both: build, verify, smoke all PASS.

| Image | Base | Size | uid:gid | Trivy rows C / H / M / L / U | Distinct CVEs | Fixable C/H | Secrets | SBOM components (OS + deb + npm) |
|---|---|---:|---|---|---:|---|---:|---|
| api / authn / finance (each) | Debian 12 | 130 MB | 1000:1000 | 1 / 8 / 101 / 97 / 16 | 125 | 0 / 0 | 0 | 235 (1 + 91 + 143) |
| api / authn / finance (each) | **distroless** | **94 MB** | 1000:1000 | **0 / 0** / 27 / 12 / 2 | 20 | 0 / 0 | 0 | 158 (1 + 14 + 143) |
| web | Debian 12 | 105 MB | 1000:1000 | 1 / 8 / 95 / 89 / 16 | 118 | 0 / 0 | 0 | 109 (1 + 88 + 20) |
| web | **distroless** | **72 MB** | 1000:1000 | **0 / 0** / 27 / 12 / 2 | 20 | 0 / 0 | 0 | 35 (1 + 14 + 20) |

- **Removed HIGH/CRITICAL (all four images):** zlib1g CVE-2023-45853 (CRITICAL, EXC-OS-001), ncurses
  CVE-2025-69720 (EXC-OS-002), libsystemd0/libudev1 CVE-2026-16742 (EXC-OS-003), perl-base CVE-2026-9538 (EXC-OS-004),
  gzip CVE-2026-41992 (EXC-OS-005), libacl1 CVE-2026-54369 (EXC-OS-006).
- **CVE delta:** api/authn/finance remove 106 CVE IDs and add 1 (CVE-2026-115455, MEDIUM, gcc-14 runtime libraries); web
  removes 101 and adds 3 (CVE-2026-115455; CVE-2026-95690 MEDIUM and CVE-2026-121481 LOW in `libssl3t64` — the Debian 12
  web image had no libssl).
- **Remaining distroless findings (identical in all four; none has a fix; reported in full, nothing suppressed):**
  9 MEDIUM — CVE-2026-102010, -114690, -114691, -115455, -125709, -95619 (gcc-14-base / libgcc-s1 / libgomp1 / libstdc++6),
  CVE-2026-145112 and CVE-2026-148716 (libc6), CVE-2026-95690 (libssl3t64); 9 LOW; 2 UNKNOWN.
- The npm package set is **identical** to Debian 12 in every image (143 api / 20 web). The 83 Debian 12 package names
  not present in distroless (`bash`, `dash`, `coreutils`, `apt`, `dpkg`, `perl-base`, `util-linux`, `mount`, `ncurses-*`, `libsystemd0`, `libudev1`,
  `gzip`, `tar`, `login`, `passwd`, `libpam*`, `libacl1`, …; some are renames such as `libssl3` → `libssl3t64`,
  `gcc-12-base` → `gcc-14-base`) leave no files behind: the ownership probe (§4) finds every file outside `/app` owned by
  one of the 14 packages except configuration, dpkg metadata, the CA bundle and the node binary. Full lists:
  `evidence\s13-distroless\COMPARE-deb12-vs-distroless.md`.

### 4. Scanner coverage — is "0 HIGH / CRITICAL" real? (EXECUTED unless labelled)

| Check | Debian 12 | Distroless | Conclusion |
|---|---|---|---|
| Trivy recognises the OS | `debian 12.15`, class `os-pkgs`, type `debian` | `debian 13.8`, class `os-pkgs`, type `debian` (reads distroless `/var/lib/dpkg/status.d`) | OS scan active on both |
| Debian packages detected (Trivy `--list-all-pkgs` = SBOM) | 91 (web 88) | 14 | matches the 14 packages in the base's image history |
| Language packages (`Node.js`, type `node-pkg`) | 143 api / 20 web | 143 api / 20 web, same name@version set | npm coverage unchanged |
| Filesystem ownership probe (smoke, gated): ELF files outside `/app` not owned by a scanned Debian package | not run on Debian 12 | **only `/nodejs/bin/node`** (284 ELF files, 1,298 files; 50 unowned files = config, dpkg metadata, the CA bundle, `/nodejs/LICENSE`, the node binary) | nothing executable escapes the OS scan except the Node.js runtime |
| `trivy rootfs --list-all-pkgs` over the exported filesystem | — | same 14 + 143 / 20; no Node.js runtime package | no analyzer reports the node binary |
| Node.js runtime as an SBOM component | **absent** | **absent** | **known gap on every base** (also on Debian 12 and Debian 13 slim) |
| Vendor-signed SPDX SBOM of the base (cosign-verified attestation) vs Trivy | — | 15 linux/amd64 packages listed by the vendor = the **14 Debian packages Trivy detects** (same names and versions) **+ `nodejs` 22.24.0** (`pkg:generic/nodejs`, from the nodejs.org `linux-x64` tarball) | independent cross-check: Trivy misses nothing the vendor ships except the Node.js runtime |
| Does the node binary use the system OpenSSL? | — | no: a plain `node` process maps no `libssl`/`libcrypto` (`node_maps_ssl=none`); Node's OpenSSL 3.5.10 is statically linked | Node's own OpenSSL is part of the Node.js runtime gap, not covered by the `libssl3t64` scan |

**Conclusion:** the 0 HIGH / CRITICAL is a genuine removal of packages, not lost coverage: Trivy recognises Debian 13,
detects every Debian package that owns a file in the image (14) and the unchanged npm tree; the removed HIGH/CRITICAL
packages are not on the filesystem; and the base vendor's own signed SBOM lists exactly those 14 Debian packages plus
Node.js. The one blind spot — the Node.js runtime binary — is **not new**: it was already
invisible on Debian 12 (`/usr/local/bin/node` from the official tarball is not a dpkg package either). Compensating
control: the Node.js release is pinned and gated (`NODE_VERSION`), and Node.js security releases are tracked by the
refresh cadence (§9). Follow-up NODE-SBOM-001 (the Node.js runtime, with its bundled OpenSSL, as an explicit SBOM
component matched against Node.js security data in CI) is implemented in §12 (2026-12-19).

### 5. Verification table (distroless, run 49531729960 unless noted)

| Item | Result | Label | Evidence |
|---|---|---|---|
| Provenance: digest-pinned bases, cosign signature of the runtime digest | PASS | EXECUTED | `base-provenance.txt`, `base-cosign-verify.json` |
| Node.js parity build ↔ runtime | PASS (`v22.24.0` both; gate in both stages) | EXECUTED | build log `NODE_VERSION_OK v22.24.0 /nodejs/bin/node`; smoke `node=v22.24.0` |
| Node.js parity with **main** | **Differs: main 22.23.5 → 22.24.0** (distroless has no 22.23.5 at the current digest; same major/ABI; `ci.yml` lanes use `node-version: 22`) | OBSERVED | registry; smoke |
| Prisma engine present (`debian-openssl-3.0.x`) | PASS ×3 | EXECUTED | build guard; smoke `prisma_engine=1` |
| Prisma engine **loaded** with system OpenSSL 3 | PASS (authn, finance: `/proc/<pid>/maps` shows `libquery_engine-debian-openssl-3.0.x.so.node`, `/usr/lib/x86_64-linux-gnu/libssl.so.3`, `libcrypto.so.3` after `/readyz` = a real `SELECT 1`) | EXECUTED | `image-smoke.txt` |
| Prisma binary target | No `binaryTargets` / `PRISMA_QUERY_ENGINE_LIBRARY` change needed: the bookworm build stage (OpenSSL 3.0) generates `debian-openssl-3.0.x`; at run time Prisma detects `libssl.so.3` and loads that engine against `libssl3t64` 3.5.10 (same soname, ABI-compatible) | EXECUTED / SOURCE-INSPECTED | smoke; Dockerfile build guard |
| Native deps: argon2 | PASS ×3: argon2id hash + verify in the image (glibc 2.41) | EXECUTED | smoke |
| OpenSSL | system `libssl3t64` 3.5.10 present (`libssl.so.3`, `libcrypto.so.3`) and used by the Prisma engine; Node.js carries its own statically linked OpenSSL 3.5.10 (`process.versions.openssl`; a plain node process maps no system libssl) | EXECUTED | smoke, SBOM |
| CA certificates | PASS: bundle present, 148/148 certificates parse, `SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt` | EXECUTED | smoke |
| TLS `verify-full` to a real PostgreSQL | not exercised (no TLS-enabled database in the smoke) | **NOT RUN** | acceptance condition A5 |
| Time zone / ICU | PASS: default `UTC` (offset 0, no `/etc/localtime`, as before), IANA zones resolve (418; ICU 78.3, tz 2026e); `tzdata` package present | EXECUTED | smoke |
| DNS | PASS: getaddrinfo of the DB service name from inside the api image; Docker DNS service names used by authn/finance/api | EXECUTED | smoke |
| Non-root uid | PASS ×4: `Config.User` `1000:1000`, runtime 1000:1000, `/app` not writable | EXECUTED | verify, smoke |
| Read-only root FS + `/tmp` | PASS ×4: healthy under `--read-only --tmpfs /tmp`, no `EROFS` in any log | EXECUTED | smoke |
| HEALTHCHECK without a shell | PASS ×4: exec-form `node -e fetch(...)`; `healthy` | EXECUTED | smoke |
| Startup / fail-fast | PASS: empty env → exit 1 naming variables only (×3); foreign secret refused (×3); TRUSTED_PROXY absent/blank/`0.0.0.0/0` refused | EXECUTED | verify, smoke |
| Signals: exec form, PID 1, SIGTERM | PASS: with `--init` exit 143 in 0.1 s ×4; **node as PID 1 (no init)** exit 0 in 0.1 s for api/authn/finance (a PID 1 process without a handler would ignore SIGTERM and be SIGKILLed: 137) → the Nest shutdown hooks run; web as PID 1 exits 143 (info) | EXECUTED | smoke |
| Connection draining | Behaviour is application code, unchanged (Nest `app.close()` → HTTP server close, then Prisma/Redis disconnect); signal delivery proven above. In-flight-request draining under load not exercised | INFERRED / NOT RUN | — |
| Secret / network isolation | unchanged: no secret-like baked env; Trivy secret scan 0 ×4; same `<NAME>_FILE` contract; compose topology untouched | EXECUTED / SOURCE-INSPECTED | verify |
| Operational diagnostics without a shell | in-process `node` probes and the ephemeral debug container documented (`OPERATIONS_WITHOUT_SHELL.md`); the probes are the ones the smoke runs | EXECUTED (probes) / NOT RUN (debug sidecar) | smoke |
| Full E2E against the images | no lane runs E2E against images | NOT RUN | — |
| Multi-arch (arm64) | only linux/amd64 built | NOT RUN | — |

### 6. UID decision: keep 1000:1000 (not distroless's 65532)

- **Why:** `docker-compose.isolation.yml` sets `user: "1000:1000"`; secrets are files mounted at `/run/secrets` that the
  deployment creates with mode 0600 for uid 1000 (bind mounts keep host ownership); the runbook (§5 step 1), the
  verify/smoke gates and any orchestrator policy (`runAsUser`) already state 1000. Switching to 65532 would make every
  0600 secret unreadable (fail-closed boot refusal) until all of those change together.
- **Effect:** uid 1000 has **no** `/etc/passwd` entry in distroless (`passwd_uid_entry=absent`). Nothing in the runtime path
  resolves the user (no `os.userInfo()`, no child processes, `HOME` unused); `process.getuid()` works. Volume ownership is
  unchanged versus Debian 12 (there are no writable volumes; `/tmp` is a tmpfs; secrets stay 0600/uid 1000).
- **If 65532 is ever chosen:** change compose `user:`, secret file ownership, runbook §5, the verify/smoke expected uid,
  and any platform `runAsUser` in one change.

### 7. Read-only root FS and writable paths

The services write nothing to the image filesystem (no `EROFS` in any log during start, health checks, readiness queries
and shutdown). `/tmp` is the only writable path, as a tmpfs (distroless ships `/tmp` mode 1777). Next.js does not write its
cache (no `next/image` optimisation, no ISR).

### 8. Operations without a shell

See `OPERATIONS_WITHOUT_SHELL.md`: out-of-container signals, in-process `node` probes (health, DNS, TCP/TLS, memory, loaded
libraries, sockets), and the emergency **ephemeral debug container** using the pinned `debug-nonroot` digest as a sidecar
sharing the PID/network namespaces — never shipped, never tagged `telvyn-*`, production use only under an incident record.

### 9. Refresh / patch cadence (proposed; owner to confirm)

There is no `apt-get upgrade` any more: OS and Node.js fixes arrive **only** by bumping digests.

1. **Weekly** image-update review (owner direction 2026-12-19, A2; supersedes the monthly proposal) and an
   **expedited** update — target within 72 h — after a Debian security advisory for one of the 14 runtime packages
   or a Node.js 22 security release: resolve the current `nonroot` digest (the workflow already reports
   `NEWER_BASE_AVAILABLE`), read its Node.js version, bump `RUNTIME_IMAGE` **and** `NODE_IMAGE`/`NODE_VERSION` to the
   matching release in both Dockerfiles (the parity gate fails the build otherwise), refresh the `debug-nonroot` digest
   in `OPERATIONS_WITHOUT_SHELL.md`.
2. Open a PR; the image workflow must pass (build, provenance signature, verify, smoke, Trivy, SBOM); review the
   per-advisory diff; release through the normal gates (R1–R9) by digest.
3. Node.js 22 reaches end of life on **2027-04-30**: plan the move to `nodejs24-debian13` before then (separate change).
4. Automation (proposed, not implemented here): a scheduled job or Renovate/Dependabot digest updates opening the PR.

### 10. Rollback to the Debian 12 images

- **The Debian 12 rollback digests must exist BEFORE the switch:** build the four Debian 12 images from main's
  Dockerfiles (before this change), push them to the release registry and **record their digests in the release
  record** together with their Trivy report and SBOM. Main's runtime stage runs `apt-get upgrade`, so a later rebuild
  of the same commit produces different packages and a different digest: it is **not reproducible** and cannot stand
  in for the recorded rollback target.
- **Application rollback by digest** (`RUNBOOK_DEPLOY_ROLLBACK.md` §7): re-point each service to the previous Debian 12
  digest recorded in the release record, reverse order `web → api → authn → finance`, same health gate. **No database
  action.** The base change is image-only: same compiled code, same dependency tree, same env/secret contract, same
  uid 1000 and commands. The Node.js release differs (22.24.0 ↔ 22.23.5), which does not affect stored data.
- **Mixed-version:** this change alone is mixed-version safe (no API or admission-contract change). If it ships in the
  same release as a change that is **not** mixed-version safe (e.g. a call-admission change), that release follows
  §5A / §7A (global kill-switch drain) for `api` regardless of the base.
- **Source rollback:** revert the PR (new commit, no force-push); the Debian 12 Dockerfiles at `81a0ec6` are restored
  exactly. A Debian 12 image needs a fresh build to pick up current bookworm security updates.

### 11. Acceptance conditions (owner) and residual risks

Acceptance conditions — all must hold before production use (text as proposed 2026-12-15):
- **A1** Owner accepts distroless Debian 13 as the runtime base (ADR-0031 amendment / new ADR records it).
- **A2** Owner confirms uid 1000:1000 (§6) and the refresh cadence (§9), with a named owner for digest bumps.
- **A3** Owner accepts the Node.js 22.23.5 → 22.24.0 move (or a matching digest is chosen).
- **A4** The final PR head's image workflow is green (build, provenance, verify, smoke, Trivy, SBOM) — see PR #68.
- **A5** Staging rehearsal with these digests: TLS `verify-full` to the managed PostgreSQL, full E2E smoke, rollback to
  the Debian 12 digests rehearsed once. The Debian 12 rollback images are **built once and their digests RECORDED in
  the release record** before the switch (§10: main's `apt-get upgrade` makes a later rebuild non-reproducible), and
  the Docker and Kubernetes debug procedures of `OPERATIONS_WITHOUT_SHELL.md` §4 (NOT RUN) are rehearsed.
- **A6** NODE-SBOM-001 (Node.js runtime visibility) scheduled; EXC-OS-001..006 dispositioned by the owner (they become
  moot if A1 is accepted; no exception is approved by this change).

**Owner decisions recorded 2026-12-19** (source: owner instruction "Step 13 final decision acceptance and integration",
transcribed in `portal.telvyn-launch\checkpoints\STEP13-OWNER-DECISIONS-2026-12-19.md`). These are **conditional**
acceptances. None of them is final operational acceptance, no ADR is Accepted by them (ADR-0031 stays **Proposed**; the
base-image decision is recorded in an ADR only at final acceptance), and PR #68 stays **draft** until every mandatory
condition passes.

| # | Owner decision 2026-12-19 | Status | What is still required |
|---|---|---|---|
| A1 | Distroless Debian 13 accepted as the **target** runtime architecture, **conditional on operational acceptance** | CONDITIONAL | Operational acceptance = A2 human owner named + A4 on the final head + A5 staging rehearsal passed; then the ADR record |
| A2 | uid 1000:1000 accepted **subject to verification**; **weekly** image-update review plus **expedited** security updates (§9); AGENT-11 (images/DevOps agent) prepares and tracks the refreshes | CONDITIONAL — **OPEN** | A **named human owner** must be confirmed before final operational acceptance (an agent cannot be the accountable owner). uid 1000 verification: EXECUTED in CI (§5) and to be re-verified in the A5 staging rehearsal with real secret mounts |
| A3 | Node.js 22.24.0 **conditionally** accepted after confirming upstream provenance, lifecycle, compatibility and security status | CONDITIONAL — provenance evidence in §13 | Owner review of §13; compatibility gaps listed there (the test lanes run 22.23.5; mTLS engine path and DB TLS on 22.24.0 NOT RUN) |
| A4 | Re-run on the **final head** before merge | PENDING (re-run per head) | The image workflow must be green on the head the owner merges; any later push re-opens A4 |
| A5 | Stays **BLOCKED**, **not waived** | BLOCKED | Needs a staging environment (managed PostgreSQL with TLS, real registry, load balancer). No environment exists; procurement is a separate owner authorization |
| A6 | Schedule and complete the SBOM work; EXC-OS-001..006 **NOT** approved automatically | NODE-SBOM-001 IMPLEMENTED (§12, info step); EXC-OS **NOT APPROVED** | EXC-OS-001..006 need an explicit owner disposition (they become moot only if A1 reaches operational acceptance) |

Residual risks: Node.js runtime CVEs are not covered by the image scan on any base (NODE-SBOM-001); no shell means
slower incident diagnosis (mitigated by §8); OS patches depend on the digest-refresh discipline (§9); distroless has no
version tag, so a missed refresh silently ages the base (the workflow's freshness line is the signal); 9 MEDIUM / 9 LOW /
2 UNKNOWN findings without a fix remain under the normal policy; TLS `verify-full`, E2E against images and arm64 are
NOT RUN.

### 12. NODE-SBOM-001 — Node.js runtime SBOM and advisory match (2026-12-19, owner condition A6)

**Gap (§4):** the image scan sees the Debian packages and the npm tree but not the Node.js runtime binary
(`/nodejs/bin/node`, from the official nodejs.org tarball) nor the OpenSSL statically linked into it.

**Implementation (this branch):** `.github/workflows/image-build-scan.yml` step *Node.js runtime SBOM + advisory match
(info, NODE-SBOM-001)* and `scripts/deploy/node-runtime-sbom.cjs` (no dependencies, no network of its own).
1. From each built image (`--network none --read-only --user 1000:1000`, no application code) it records
   `process.versions`, `process.release`, `execPath` and the sha256 of the node binary → `node-runtime-<svc>.json`.
2. It fetches the Node.js project's own data: `https://nodejs.org/dist/index.json` (release date, LTS, `security`
   flag, bundled OpenSSL), `https://raw.githubusercontent.com/nodejs/Release/main/schedule.json` (lifecycle),
   `https://raw.githubusercontent.com/nodejs/security-wg/main/vuln/core/index.json` (advisory ranges) and the release's
   `SHASUMS256.txt`. A failed fetch records `UNAVAILABLE`; nothing is guessed.
3. It writes `node-runtime.cdx.json` (CycloneDX 1.5: `pkg:generic/nodejs@<version>` with the binary sha256 and the
   official tarball digest, and its bundled components — `openssl`, `v8`, `uv`, `zlib`, `brotli`, `nghttp2`, `llhttp`,
   `undici`, `ares`, `icu`, … as reported by the binary) and `NODE-RUNTIME.md` with four verdicts:
   `runtime_parity` (all images one release), `security_release` (`CURRENT` / `NEWER_SECURITY_RELEASE` on the same
   major), `known_advisories` (security-wg entries whose `vulnerable` range matches and `patched` range does not) and
   `lifecycle` (phase and end date). A refresh-needed result raises a workflow **warning**.
4. **Not required and not gating** (`continue-on-error`, outside the final gate): it reports; the weekly review and
   expedited-update cadence (§9) acts on it. Making it a gate is a separate owner decision.

**Validation (EXECUTED locally 2026-12-19, script only, with data fetched the same day):** 22.24.0 → `CURRENT`,
advisories `NONE`, Maintenance LTS until 2027-04-30; 22.23.5 → `NEWER_SECURITY_RELEASE (v22.24.0)`; 22.23.3 →
7 advisories; 20.10.0 → `EOL`, 37 advisories. **Limitation (OBSERVED 2026-12-19):** the security-wg database does not
yet contain the December 2026 security release (its newest entries are the October 2026 release), so the dist-index
`security` flag is the primary signal and both are reported.

**CI (EXECUTED, image run 50511310760, head `b14f618`, job 155856038490 green):** all four images run node
`22.24.0` with OpenSSL `3.5.10` and one identical binary (sha256 `72e21d49…a117e`); `runtime_parity=SAME`;
`security_release=CURRENT`; `known_advisories=NONE`; `lifecycle=Maintenance LTS (Jod) until 2027-04-30`; official
tarball digest recorded; `node-runtime.cdx.json` = nodejs 22.24.0 + 11 bundled components. The binary digest is of the
extracted binary and is not comparable with the tarball digest; the tarball link is proven in §13.

### 13. A3 — Node.js 22.24.0 upstream provenance (retrieved 2026-12-19)

| Fact | Result | Label | Source |
|---|---|---|---|
| Release exists | `v22.24.0`, codename **Jod** (LTS), `security: true`, OpenSSL **3.5.10**, npm 10.9.9, V8 12.4.254.21; dist-index date **2026-12-07** (build date); blog/announcement date **2026-12-09** | OBSERVED | https://nodejs.org/dist/index.json; https://nodejs.org/en/blog/release/v22.24.0 |
| Latest v22 release | 22.24.0 is the newest v22.x at retrieval; previous 22.23.5 (2026-11-11, security) | OBSERVED | https://nodejs.org/dist/index.json |
| Release signature | `SHASUMS256.txt.asc` **Good signature**, EdDSA key `5BE8A3F6C8A5C01D106C0AD820B1A390B168D356` (Antoine du Hamel), signed 2026-12-09 08:22 UTC; key imported from the nodejs/release-keys repository and listed as a releaser in the nodejs/node README; signed content byte-identical to `SHASUMS256.txt` (key trust not web-of-trust certified: `[unknown]`) | EXECUTED (gpg, isolated keyring) | https://nodejs.org/dist/v22.24.0/SHASUMS256.txt.asc; https://github.com/nodejs/release-keys; https://github.com/nodejs/node#release-keys |
| Tarball digest | `node-v22.24.0-linux-x64.tar.gz` sha256 `041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463` | OBSERVED | https://nodejs.org/dist/v22.24.0/SHASUMS256.txt |
| Distroless builds from that tarball | distroless `private/extensions/node.bzl` (commit `6e0856fa`) pins `nodejs22_amd64` = `https://nodejs.org/dist/v22.24.0/node-v22.24.0-linux-x64.tar.gz` with sha256 **`041b90ba…a463` = the official digest** (arm64 `c4316171…ee85` also matches) | OBSERVED | https://github.com/GoogleContainerTools/distroless/blob/6e0856fa61503fea861c0dbd87278c1ccca3a51e/private/extensions/node.bzl |
| Pinned runtime digest holds 22.24.0 | run **49619650892** (head `b19dde8`): runtime-stage gate `NODE_VERSION_OK v22.24.0 /nodejs/bin/node`; smoke `node=v22.24.0` in api/authn/finance/web; `openssl=3.5.10`; `nonroot` tag still `CURRENT` at the pinned `sha256:985b7a19…8533`; vendor SPDX lists `nodejs 22.24.0` (§4) | EXECUTED | run 49619650892 log |
| Build stage holds 22.24.0 | `node:22.24.0-bookworm-slim@sha256:bb1bfa8e…7070`; build-side gate passed in the same run (a mismatch fails the build) | EXECUTED | run 49619650892 |
| Lifecycle | v22 "Jod": LTS from 2024-10-29, **Maintenance LTS** since 2025-10-21, **end of life 2027-04-30** (132 days after retrieval) | OBSERVED | https://raw.githubusercontent.com/nodejs/Release/main/schedule.json |
| Security content | Security release: 15 CVEs in the notable changes — 4 High (CVE-2026-143941, -143942, -143943, -143948), 10 Medium, 1 Low; OpenSSL 3.5.10; undici 6.29.2, llhttp 9.5.0 | OBSERVED | https://nodejs.org/en/blog/release/v22.24.0 |
| Known advisories against 22.24.0 | none in nodejs/security-wg (which does not yet list the December release) | OBSERVED | security-wg vuln/core index.json |
| Compatibility | Same major/ABI as 22.23.5. One semver-minor change (CVE-2026-143947 "tls: harden external sessions with SNI binding"); TLS behaviour hardening: an explicit **empty** `ca` list is its own trust store (CVE-2026-143938), client sessions resumed only under verification (-144277), no resumption for PSK servers without a session-id context (-143937). The only Node.js TLS client in the services is the telecom engine mTLS transport (`engine-http-transport.ts`: explicit non-empty `ca`, `rejectUnauthorized: true`): the changes are stricter, not looser, for it. PostgreSQL TLS goes through the Prisma engine and the system `libssl3t64`, not Node's TLS | SOURCE-INSPECTED / INFERRED | blog; repository |
| Compatibility gaps | Unit, E2E and web lanes in `ci.yml` (`node-version: 22`) ran on **22.23.5** (runner tool cache, run 49619650725), not 22.24.0; only the image smoke ran on 22.24.0. The engine mTLS path and DB `verify-full` on 22.24.0 are **NOT RUN** (A5) | OBSERVED / NOT RUN | run 49619650725 |

**Verdict (for the owner's A3 review):** the release is genuine (signed by a listed releaser, digests match, the
distroless build fetched the official tarball with the official digest), it is the newest v22 security release and in
Maintenance LTS until 2027-04-30. Not verified: the full test suite on 22.24.0 and TLS behaviour against a real managed
PostgreSQL / engine endpoint. Lifecycle consequence: the Node.js 24 migration (§9 item 3) must land before 2027-04-30.
