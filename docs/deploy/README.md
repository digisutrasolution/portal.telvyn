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

## Files changed by WS-F

| File | Change | Behaviour impact |
|---|---|---|
| `apps/api/Dockerfile` | pinned base digest; `os-base` with openssl + CA certs; BuildKit pnpm cache; runtime package managers removed; OCI labels; `authn` / `finance` / `api` targets with healthchecks (`api` stays the default) | image only; application code unchanged; `docker-compose.isolation.yml` unchanged and compatible |
| `apps/web/Dockerfile`, `apps/web/Dockerfile.dockerignore` | new standalone console image | new artifact |
| `apps/web/next.config.ts` | `output: "standalone"` + monorepo tracing root **only when `NEXT_OUTPUT=standalone`** | none when the variable is unset (dev, CI, current builds) |
| `scripts/deploy/sbom.ps1` | CycloneDX SBOM generation (Trivy, offline, read-only) | tooling only |
| `docs/ADR/0031-hosting-options.md`, `docs/deploy/*` | design | docs |
| `docs/DISASTER_RECOVERY.md`, `docs/MONITORING.md` | one pointer line each to the detailed designs | docs |

Shared files **not** edited (controller lease required): `docs/CHANGELOG.md`, `docs/PROJECT_STATE.md`,
`docs/DEVOPS.md` ("Dockerfiles … to fill in" line), `docs/ADR/README.md` (ADR-0031 index row),
`.github/workflows/ci.yml` (images/SBOM job, proposal in `IMAGES.md` §4). Lease requests were
submitted to the launch queue; proposed text is in the WS-F hand-over note.

## Evidence (2026-12-04)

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
