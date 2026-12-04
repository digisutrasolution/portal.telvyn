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
| 7 | SBOM completeness (both images, transitive deps, base OS packages) | source SBOM only | `sbom.ps1 -Image …` (Trivy image = OS packages + node_modules, transitive) | source: EXECUTED (319/731); images: see §SBOM |
| 8 | Health checks | PASS (targets) | unchanged; compiled paths | SOURCE-INSPECTED |
| 9 | Startup: fail-fast on missing env; migrations not run by the app | PASS by design | EXECUTED locally on compiled `dist`: api refuses (`DATABASE_URL, REDIS_URL, JWT_ACCESS_SECRET, APP_ENCRYPTION_KEY`), authn refuses (`AUTHN_DATABASE_URL, MFA_ENCRYPTION_KEY, ATTESTATION_SIGNING_KEY, ATTESTATION_KEY_ID, API_CALLER_PUBLIC_KEY`), finance refuses (`FINANCE_DATABASE_URL, API_CALLER_PUBLIC_KEY`), each exit 1, names only; finance with an authn secret present → "refusing to start, secrets of another service are present: MFA_ENCRYPTION_KEY". The image ships no prisma CLI or migrations, so it **cannot** migrate. | EXECUTED (host Node 24, compiled dist); in-container see §Smoke |
| 10 | Image vulnerability scan | not run | Trivy image scan per image | see §Scan |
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

Further attempts and results are appended to `docs/deploy/README.md` §Evidence.
