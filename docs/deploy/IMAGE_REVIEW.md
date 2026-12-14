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
- This section was dropped from `main` when PR #60 merged (`d8f2a21`, conflict resolution in `547afc9`); it is
  restored here.

## IMG-BASE-001 evaluation — Debian 13 (trixie) base (2026-12-14, PR #60, evaluation only)

- **Change:** both Dockerfiles pin `node:22.23.5-trixie-slim@sha256:f0960f8d…b9e6` instead of
  `node:22.23.5-bookworm-slim@sha256:be979e55…d6eb`. Same Node.js 22.23.5; no `package.json`, lockfile,
  `next.config` or Prisma `binaryTargets` change; no Trivy ignore or suppression.
- **CI evidence (EXECUTED):** `Image build and scan` run 49291577604 (job 151660112894), tag `ci-2c68698`
  (PR merge commit), Trivy 0.76.2, DB 2026-12-14 07:10Z. Build exit 0 ×4; `VERIFY_OK` ×4; smoke
  `SMOKE_RESULT fails=0` (UID 1000, read-only FS, cap-drop ALL, healthchecks, `/healthz` and both `/readyz`
  200 with the Prisma `debian-openssl-3.0.x` engine on OpenSSL 3.5.10, foreign-secret refusal,
  TRUSTED_PROXY_CIDRS refusals). Sizes: api/authn/finance 130 MB (unchanged), web 113 MB (was 110 MB).
- **OS findings (same Trivy DB for both bases, SBOM re-scan):** the CRITICAL `zlib1g` CVE-2023-45853 and
  HIGH `gzip` CVE-2026-41992 are removed. CVE-2025-69720 (ncurses), CVE-2026-16742 (systemd libs),
  CVE-2026-9538 (perl-base) and CVE-2026-54369 (libacl1) remain. Debian 13 adds 7 HIGH CVEs (39 package
  rows): util-linux CVE-2026-76642/-78408/-78409/-78410 (code not present in bookworm's 2.38) and
  `libsqlite3-0` CVE-2026-119373/-119374/-119379 (new package, pulled in by `liblastlog2-2`). All are
  Debian `<no-dsa>` in trixie; 0 fixable HIGH/CRITICAL. HIGH package rows rise from 8 to 46, distinct
  OS CVEs (all severities) fall from 123 to 91 (api).
- **Full comparison:** launch checkpoint `WS-F-DEBIAN13-EVALUATION-2026-12-14.md`.
