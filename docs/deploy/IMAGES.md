# Container images and SBOM — Telvyn DID Portal PROMAX

> Status: **PROPOSED / IMPLEMENTED in branch `feat/ws-f-production-architecture` (WS-F)**, not deployed.
> No registry, no signing key, no CI change exists yet. Companion to ADR-0031 (Proposed).

## 1. Images

| Image | Dockerfile | Target | Process / identity | Port | Health |
|---|---|---|---|---|---|
| `telvyn-api` | `apps/api/Dockerfile` | `api` (default) | general API, `telvyn_app` | 3311 | `GET /healthz` |
| `telvyn-authn` | `apps/api/Dockerfile` | `authn` | authentication service, `telvyn_authn` | 3312 | `GET /readyz` (DB ping on its own identity) |
| `telvyn-finance` | `apps/api/Dockerfile` | `finance` | financial service, `telvyn_finance` | 3313 | `GET /readyz` |
| `telvyn-web` | `apps/web/Dockerfile` | `runtime` (default) | Next.js 16 standalone console (ADR-0034), no credential | 3211 | `GET /` (any non-5xx, redirects not followed) |

ADR-0025 I10 specifies **one image, three processes**. The three API targets are built from the same
stages, so their layers (code + dependencies) are byte-identical; only the default `CMD`, `EXPOSE` and
`HEALTHCHECK` differ. A deployment may use either the three tagged targets or one image with an
explicit command per service (as `docker-compose.isolation.yml` does — it builds the default `api`
target and overrides the command, so it is unchanged).

### Hardening (SOURCE-INSPECTED in the Dockerfiles)

- **Pinned bases (IMG-DL-001, branch `feat/ws-f-distroless-runtime`, NOT accepted for production):**
  runtime `gcr.io/distroless/nodejs22-debian13:nonroot@sha256:985b7a19…8533` (no shell, no package
  manager; cosign signature verified in CI); build stages `node:22.24.0-bookworm-slim@sha256:bb1bfa8e…7070`;
  `NODE_VERSION=v22.24.0` enforced in both. Bump the three ARGs together in both Dockerfiles; refresh
  cadence, provenance and rollback to the Debian 12 runtime (`node:22.23.5-bookworm-slim@sha256:be979e55…d6eb`,
  main before this change): `IMAGE_REVIEW.md` §IMG-DL-001. Operations without a shell:
  `OPERATIONS_WITHOUT_SHELL.md`.
- **Multi-stage:** dependency install and `prisma generate` happen in build stages; the pnpm store is a
  BuildKit cache mount, never an image layer.
- **Non-root:** `USER 1000:1000` (numeric UID/GID; kept on distroless for contract continuity, where it has
  no passwd entry — distroless's own `nonroot` is 65532); application files are root-owned and not writable by the
  runtime user. Run with a read-only root filesystem, `tmpfs /tmp`, `cap_drop: ALL`,
  `no-new-privileges` (as in `docker-compose.isolation.yml`).
- **No secrets baked in:** `.dockerignore` (API) and `apps/web/Dockerfile.dockerignore` (web) exclude
  `.env*`, `.secrets/`, `.git/`; no `ARG`/`ENV` carries a credential. API secrets arrive as
  `<NAME>_FILE=/run/secrets/…` and each process refuses another process's secret
  (`src/config/service-secrets.ts`).
- **No package manager, no shell** in the runtime (distroless: no apt, dpkg, npm, npx, corepack, yarn, sh).
- **OpenSSL + CA certificates:** the distroless runtime ships `libssl3t64` and `ca-certificates`
  (`SSL_CERT_FILE` set); the Debian 12 **build** base still installs `openssl` + `ca-certificates` so
  `prisma generate` selects the `debian-openssl-3.0.x` engine. History: `bookworm-slim` has no libssl, and the Prisma
  query engine needs libssl3 (without it Prisma falls back to the `openssl-1.1.x` engine, which cannot
  load on bookworm — OBSERVED in the WS-F build log, 2026-12-04; this affected the pre-WS-F Dockerfile
  too). CA certificates are needed for `sslmode=verify-full` to a remote PostgreSQL.
- **Healthchecks** per target; `STOPSIGNAL SIGTERM`; Nest shutdown hooks close the HTTP server and the
  Prisma pool. Run with an init (`docker run --init` / `init: true` / platform equivalent).
- **OCI labels:** `org.opencontainers.image.revision` from `--build-arg GIT_SHA`.
- **Bind host:** `authn` / `finance` default to `127.0.0.1` in the application (fail closed); the
  deployment sets `AUTHN_BIND_HOST` / `FINANCE_BIND_HOST` explicitly on their internal network only.

### Web image specifics

- `apps/web/next.config.ts` emits `output: "standalone"` **only** when `NEXT_OUTPUT=standalone` (set in
  the Dockerfile). `next dev`, `next build` and CI are unchanged.
- `NEXT_PUBLIC_API_URL` is a required build argument (must be `https://…`; the build fails otherwise).
  It is inlined into the browser bundle and the CSP `connect-src`, so **one web image is built per
  environment** from the same commit. **WEB-ENV-001 (open):** move public runtime configuration to
  request time so a single web image can be promoted from staging to production like the API images.

## 2. Build commands (repository root)

Image builds are heavy jobs. On the shared workstation they run **only** through the heavy-job gate:

```powershell
powershell -File "D:\Claude Dev\portal.telvyn-launch-control\scripts\launch\heavy-job.ps1" -Action run -Workstream ws-f -Kind build -Label "ws-f API image" -EstimateMB 1500 -Command "Set-Location 'D:\Claude Dev\portal.telvyn-ws-f'; docker build -f apps/api/Dockerfile --target api -t telvyn-api:local --build-arg GIT_SHA=$(git rev-parse HEAD) ."
```

Plain commands (CI or a dedicated build host):

```bash
SHA=$(git rev-parse HEAD)
docker build -f apps/api/Dockerfile --target api     --build-arg GIT_SHA=$SHA -t telvyn-api:$SHA .
docker build -f apps/api/Dockerfile --target authn   --build-arg GIT_SHA=$SHA -t telvyn-authn:$SHA .
docker build -f apps/api/Dockerfile --target finance --build-arg GIT_SHA=$SHA -t telvyn-finance:$SHA .
docker build -f apps/web/Dockerfile --build-arg GIT_SHA=$SHA \
  --build-arg NEXT_PUBLIC_API_URL=https://api.staging.example.invalid -t telvyn-web:$SHA-staging .
```

(`api.staging.example.invalid` is deliberately unresolvable: the real staging origin does not exist
until a host is chosen — ADR-0031.)

Deployments reference images **by digest** (`telvyn-api@sha256:…`), never by a mutable tag.

## 3. SBOM (CycloneDX)

`scripts/deploy/sbom.ps1` — read-only, offline-capable (uses the pinned Trivy 0.76.2 from
`SCANNER-TOOLS.md`, overridable with `-TrivyPath` / `TELVYN_TRIVY`), never uploads, never reads
`.env*` / `.secrets/`:

```powershell
powershell -File scripts/deploy/sbom.ps1 -OutDir "D:\Claude Dev\portal.telvyn-launch\evidence\ws-f\20261204-sbom"
powershell -File scripts/deploy/sbom.ps1 -OutDir .\sbom-out -Image telvyn-api:local,telvyn-web:local-staging
```

| Output | Content |
|---|---|
| `source-runtime.cdx.json` | lockfile, production dependencies |
| `source-all.cdx.json` | lockfile incl. devDependencies (build-time tree; the API image no longer ships devDependencies) |
| `image-<ref>.cdx.json` | OS packages + `node_modules` inside a locally built image (no implicit pull) |
| `SHA256SUMS.txt` | hashes of the files written |

Reproducibility: the **component set** is deterministic per commit / image digest; CycloneDX
`serialNumber` and `timestamp` differ per run, so compare sorted purl lists, not file hashes.

Evidence (2026-12-04, commit base `f32a378` + WS-F changes): EXECUTED — `source-runtime` 319
components, `source-all` 731 components; files and hashes in
`D:\Claude Dev\portal.telvyn-launch\evidence\ws-f\20261204-sbom\`. Image SBOMs: EXECUTED later the same day — 241 components per API image
(`IMAGE_REVIEW.md` §SBOM).

**IMG-PRUNE-001 (closed in this branch, pending image verification):** the API image no longer
transpiles at run time. `scripts/deploy/compile-api.cjs` compiles `src` → `dist` with
`@swc-node/register`'s own option derivation; the runtime tree comes from
`pnpm install --frozen-lockfile --prod` (same lockfile; `pnpm deploy` is not used because pnpm 9
does not honour the workspace lockfile there). The build fails closed if a devDependency, a missing
Prisma engine or a source map appears in the runtime tree. Parity: EXECUTED 2026-12-04 — all 185
compiled files are **byte-identical** to what the `@swc-node/register` hook emits at run time
(scratch parity script comparing `compile()` output with `dist/`), so tested behaviour is unchanged.

## 4. CI job proposal (NOT applied — `.github/workflows/ci.yml` needs a controller lease)

Proposed job, to be added by the lease holder after review. It builds the images without pushing,
generates SBOMs and fails on fixable CRITICAL vulnerabilities in the images:

```yaml
  images:
    name: images-sbom
    runs-on: ubuntu-latest
    needs: build-test
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v4          # pin to a full commit SHA when added
      - uses: docker/setup-buildx-action@v3 # pin to a full commit SHA when added
      - name: Build images (no push)
        run: |
          SHA=${{ github.sha }}
          for t in api authn finance; do
            docker buildx build --load -f apps/api/Dockerfile --target $t \
              --build-arg GIT_SHA=$SHA -t telvyn-$t:ci .
          done
          docker buildx build --load -f apps/web/Dockerfile --build-arg GIT_SHA=$SHA \
            --build-arg NEXT_PUBLIC_API_URL=https://api.ci.example.invalid -t telvyn-web:ci .
      - name: Install Trivy (pinned)
        run: |
          curl -sSfL -o trivy.tgz https://github.com/aquasecurity/trivy/releases/download/v0.76.2/trivy_0.76.2_Linux-64bit.tar.gz
          echo "<sha256 from the release checksums file>  trivy.tgz" | sha256sum -c -
          tar -xzf trivy.tgz trivy
      - name: SBOM + image scan
        run: |
          mkdir -p sbom
          ./trivy fs --format cyclonedx --include-dev-deps --skip-dirs .git -o sbom/source-all.cdx.json .
          for i in api authn finance web; do
            ./trivy image --format cyclonedx -o sbom/image-$i.cdx.json telvyn-$i:ci
            ./trivy image --exit-code 1 --severity CRITICAL --ignore-unfixed telvyn-$i:ci
          done
      - uses: actions/upload-artifact@v4    # pin to a full commit SHA when added
        with:
          name: sbom-${{ github.sha }}
          path: sbom/
          retention-days: 90
```

Open points for the lease holder: action SHA pinning (repository convention), the Trivy checksum
value, runner memory for `next build`, and whether the job is required for merge (proposed: required
on `main` once stable for 2 weeks). Image signing (e.g. cosign keyless with the CI OIDC identity) and
registry push are deferred to the release pipeline after ADR-0031 acceptance.

## 5. Security checks on the Dockerfiles

EXECUTED 2026-12-04: `trivy config --skip-check-update` on `apps/api/Dockerfile` and
`apps/web/Dockerfile` — **0 misconfigurations** each (log:
`D:\Claude Dev\portal.telvyn-launch\evidence\ws-f\trivy-config-dockerfiles.txt`).

## 6. Build evidence

API images: built, smoke-tested (31/0), scanned and SBOM'd — `IMAGE_REVIEW.md`. Smoke test:
`powershell -File scripts/deploy/image-smoke.ps1 -Tag <tag> [-WebImage <ref>] -EvidenceFile <file>`.
