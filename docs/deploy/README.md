# docs/deploy — provider-neutral production architecture (WS-F)

> Status: **PROPOSED** — launch Wave 1, workstream WS-F, branch `feat/ws-f-production-architecture`
> (from `main` `f32a378`). Nothing deployed, no provider selected, no account, no spending, no
> credential. ADR-0031 is **Proposed, not accepted**.

| Document | Content |
|---|---|
| [`../ADR/0031-hosting-options.md`](../ADR/0031-hosting-options.md) | Hosting options (managed vs self-run PostgreSQL, container platforms, separate public-IP SIP edge per D2), criteria, cost ranges, owner decisions OD-H1…OD-H7 |
| [`IMAGES.md`](IMAGES.md) | Hardened images (api / authn / finance targets, web standalone), build commands, SBOM, CI job proposal |
| [`STAGING_AND_RELEASE.md`](STAGING_AND_RELEASE.md) | Staging definition, release gates R1–R9, forward-only migration policy, application rollback vs database recovery |
| [`BACKUP_RECOVERY.md`](BACKUP_RECOVERY.md) | RPO/RTO proposal, PITR, ledger-safe recovery (side instance + forward-fix + reconciliation), restore drills |
| [`MONITORING_ALERTING.md`](MONITORING_ALERTING.md) | Signals, SLO proposal, alert severities, instrumentation gaps |
| [`TRUSTED_PROXY.md`](TRUSTED_PROXY.md) | F-07 deployment boundary: trusted hop, CIDRs, `X-Forwarded-For` overwrite, IPv6, multi-hop; config contract proposed to WS-E |
| [`IMAGE_REVIEW.md`](IMAGE_REVIEW.md) | Controller Step 5 self-review of the images with evidence labels; §IMG-DL-001 distroless runtime |
| [`OPERATIONS_WITHOUT_SHELL.md`](OPERATIONS_WITHOUT_SHELL.md) | Diagnostics and emergency debugging for the shell-less (distroless) images: in-process `node` probes, ephemeral debug container, rules |
| [`RUNBOOK_DEPLOY_ROLLBACK.md`](RUNBOOK_DEPLOY_ROLLBACK.md) | DRAFT operator procedure: release record, pre-flight, migration window, rollout order, application rollback, forward-fix, database recovery hand-off; platform bindings after ADR-0031 |

## Files changed by WS-F

| File | Change | Behaviour impact |
|---|---|---|
| `apps/api/Dockerfile` | pinned base digest; `os-base` with openssl + CA certs; BuildKit pnpm cache; **ahead-of-time compiled `dist/` entrypoints; production-only dependency tree** (`--prod --frozen-lockfile`); runtime package managers removed; numeric `USER 1000:1000`; OCI labels; `authn` / `finance` / `api` targets with healthchecks (`api` stays the default) | image only; compiled output is byte-identical to the runtime register hook (185/185 files) |
| `scripts/deploy/compile-api.cjs` | AOT compile with `@swc-node/register`'s own option derivation; fails closed on `@/` leftovers, absolute paths, source maps, non-production imports | build tooling |
| `scripts/deploy/image-smoke.ps1` | disposable smoke test (UID, contents, fail-fast, healthchecks on an internal network with throwaway Postgres/Redis; no published port) | test tooling |
| `docker-compose.isolation.yml` | commands → `node dist/…/main.js`; `user: "1000:1000"` | follows the image change |
| `apps/web/Dockerfile`, `apps/web/Dockerfile.dockerignore` | new standalone console image | new artifact |
| `apps/web/next.config.ts` | `output: "standalone"` + monorepo tracing root **only when `NEXT_OUTPUT=standalone`**; `images: { unoptimized: true }` (WS-E F-03 interim — no `next/image` is used) | standalone: none when unset; image optimizer endpoint disabled (unused) |
| `.github/workflows/image-build-scan.yml` (branch `ci/ws-f-image-build-scan`) | separate workflow, `pull_request` + `workflow_dispatch` only, `contents: read`, ubuntu-latest, pinned actions; builds the four images serially, verifies each (`verify-image.ps1`), smoke (`image-smoke.ps1`), uploads Trivy/SBOM/diff/smoke evidence as an artifact; no push, no deploy, no secrets; `ci.yml` untouched | CI only |
| `scripts/deploy/ci-build-one.ps1`, `scripts/deploy/trivy-docker.sh`, `docs/deploy/scan-baseline/` | CI build wrapper (records exit/duration/id/size); pinned Trivy 0.76.2 image by digest; trimmed 2026-12-04 preliminary scans for the per-advisory diff | CI only |
| `scripts/deploy/sbom.ps1` | CycloneDX SBOM generation (Trivy, offline, read-only) | tooling only |
| `docs/ADR/0031-hosting-options.md`, `docs/deploy/*` | design | docs |
| `docs/DISASTER_RECOVERY.md`, `docs/MONITORING.md` | one pointer line each to the detailed designs | docs |

Shared files **not** edited (controller lease required): `docs/CHANGELOG.md`, `docs/PROJECT_STATE.md`,
`docs/DEVOPS.md` ("Dockerfiles … to fill in" line), `docs/ADR/README.md` (ADR-0031 index row),
`.github/workflows/ci.yml` (images/SBOM job, proposal in `IMAGES.md` §4). Lease requests were
submitted to the launch queue; proposed text is in the WS-F hand-over note.

## Evidence — Step 5 (2026-12-04, supersedes the first table where they differ)

Full detail: [`IMAGE_REVIEW.md`](IMAGE_REVIEW.md).

| Check | Result | Label |
|---|---|---|
| API images api / authn / finance built (heavy-job `20261204T140928Z`, `…141213Z`, `…141436Z`) | built; guards passed; 548 MB each | EXECUTED |
| AOT compile parity vs runtime register hook | 185/185 byte-identical | EXECUTED |
| Image smoke (`image-smoke.ps1`) | 31 PASS / 0 FAIL (UID 1000, contents, fail-fast, healthy + `/readyz` 200 on read-only FS) | EXECUTED |
| Trivy image scan | final: 2 C / 37 H; fixable 1 C / 5 H — all npm (`proxy-addr`, `body-parser`, `multer`) pending WS-E lockfile lease; 0 secrets | EXECUTED |
| Image SBOMs | 241 components each (91 deb + 149 npm + OS) | EXECUTED |
| Web image (`apps/web/Dockerfile`, `next build` standalone) | **NOT COMPLETED** — two heavy-job attempts, both STOPPED_MEMORY (exit 77): `20261204T144732Z` (stopped 14:48:28Z during the deps install, free fell to 465 MB) and `20261204T153931Z` (stopped 15:40:28Z in `next build`, free fell to 483 MB). Memory-gated loop window ~14:45Z–15:41Z, floor 2,600 MB, estimate 2,500 MB (not lowered); max free seen 2,669 MB. No web smoke / scan / SBOM. Next: one attempt per controller-scheduled window | EXECUTED (incomplete) / NOT RUN |

**Status (owner, Step 6):** the API smoke (31/0) and the 241-component SBOMs are **PRELIMINARY** evidence; production image acceptance waits for the post-WS-E-merge rebuild of all four images with fresh smoke, Trivy (per-advisory diff, CVE-2026-90711 gone), SBOM and secret scan.

## Evidence — Step 6 §7 post-WS-E rebuild (2026-12-08)

Merged `main` `32616444` as `74ef7bf`. **All four image rebuilds NOT COMPLETED** (memory: 1 refusal exit 76,
3 stops exit 77; max free 1,852 / 16,077 MB; web not attempted). Lockfile-level Trivy: the 6 preliminary
fixable findings are absent; 4 pre-existing HIGH remain at lockfile level (`postcss` via `next`;
`deepmerge-ts`, `effect` via the pruned `prisma` CLI). Images **NOT accepted**. Detail:
[`IMAGE_REVIEW.md`](IMAGE_REVIEW.md) §Step 6 §7.

## Evidence (2026-12-04, first pass)

| Check | Result | Label |
|---|---|---|
| Base image digest lookup (`docker buildx imagetools inspect`, registry read, no pull) | `node:22.23.5-bookworm-slim` → `sha256:be979e5523c7…d6eb`, `NODE_VERSION=22.23.5` | EXECUTED |
| `trivy config` on both Dockerfiles | 0 misconfigurations each | EXECUTED |
| `scripts/deploy/sbom.ps1` (source) | 2 SBOMs: 319 runtime / 731 incl. dev components; SHA256SUMS written | EXECUTED |
| API image build, attempt 1 (heavy-job, estimate 1,500 MB, free 1,824 MB at start) | **STOPPED_MEMORY** (exit 77) after ~35 s: free memory fell to 120 MB (shared workstation); the wrapper stopped only its own child. Reached `pnpm install` (429 packages) and surfaced the Prisma/OpenSSL defect fixed in this branch | EXECUTED (incomplete) |
| API image build, attempt 2 | **REFUSED_MEMORY**: 792 MB free < 1,500 MB estimate; nothing started | EXECUTED (refused) |
| authn / finance target builds, web image build (`next build`), image SBOMs, container smoke run | not attempted after the refusals (each needs ≥ the API build's memory) | **NOT RUN** — workstation memory |
| `apps/web` typecheck / lint of the `next.config.ts` change | worktree has no `node_modules`; an install is itself memory-heavy | **NOT RUN** |

Heavy-job logs: `D:\Claude Dev\portal.telvyn-launch\evidence\heavy\ws-f\`; SBOM and Trivy outputs:
`D:\Claude Dev\portal.telvyn-launch\evidence\ws-f\`.

**Before integration** the controller (or WS-F on a free slot) must run, through the heavy-job gate:
the three API target builds, the web build with an `https://…invalid` API origin, `sbom.ps1 -Image …`
on all four images, a `docker-compose.isolation.yml` boot against a non-protected data plane (readyz
green for authn and finance — this verifies the OpenSSL fix), and the web typecheck.

## Open items raised by WS-F

IMG-PRUNE-001 (devDependencies in the API runtime), WEB-ENV-001 (web image per environment),
MON-METRICS-001, MON-LOG-001, MON-DRIFT-001, REL-FREEZE-001, DR-DRILL-001; plus the pre-existing
ADR-0025 production prerequisites (mTLS, egress policy, `pg_hba` role binding, per-role connection
limits, shared jti/limiter store for > 1 replica).
