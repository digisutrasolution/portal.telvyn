# syntax=docker/dockerfile:1.7
#
# Telvyn control-plane image (TB-RR-1, ADR-0025; hardened by WS-F, ADR-0031 Proposed).
# ONE code base, ONE production dependency tree, THREE process targets (identical layers,
# different default command and healthcheck):
#   target api      node dist/main.js          (telvyn_app)      :3311
#   target authn    node dist/authn/main.js    (telvyn_authn)    :3312
#   target finance  node dist/finance/main.js  (telvyn_finance)  :3313
# The default target (no --target) is `api`; docker-compose.isolation.yml builds it and sets
# the command per service.
#
# The image contains NO secret. Every secret is injected at run time as a file
# (`<NAME>_FILE=/run/secrets/...`), and each process refuses to start when a secret is missing
# or a secret of another process is present (src/config/service-secrets.ts). Nothing here reads,
# copies or defaults a credential; .dockerignore excludes .env*, .secrets/ and .git/.
# Migrations are NEVER run by these images: no prisma CLI, no migrations, no seed are shipped.
#
# Build context = repository root (docs/deploy/IMAGES.md):
#   docker build -f apps/api/Dockerfile --target api     -t telvyn-api:<sha>     .
#   docker build -f apps/api/Dockerfile --target authn   -t telvyn-authn:<sha>   .
#   docker build -f apps/api/Dockerfile --target finance -t telvyn-finance:<sha> .
#
# Compilation (IMG-PRUNE-001): scripts/deploy/compile-api.cjs compiles src → dist ahead of time
# with @swc-node/register's OWN tsconfig→swc conversion, i.e. the same code the register hook
# produces in every test lane, minus source maps; it fails closed on unresolved `@/` aliases and
# on imports outside production dependencies. The runtime has no TypeScript, swc, tsx or prisma CLI.
#
# Base images (IMG-DL-001, docs/deploy/IMAGE_REVIEW.md "Distroless runtime"). Every base is pinned by
# tag AND multi-arch OCI index digest; bump NODE_VERSION, NODE_IMAGE and RUNTIME_IMAGE together, in one
# reviewed change, in BOTH apps/api/Dockerfile and apps/web/Dockerfile.
#   NODE_IMAGE     build stages only (Debian 12 bookworm-slim, as before). Resolved 2026-12-15 from the
#                  Docker Hub registry API (GET /v2/library/node/manifests/22.24.0-bookworm-slim,
#                  docker-content-digest header).
#   RUNTIME_IMAGE  the shipped runtime: Google distroless Node.js 22 on Debian 13, `nonroot` variant.
#                  No shell, no package manager, no coreutils. Resolved 2026-12-15 from the gcr.io
#                  registry API (tags/list: tag `nonroot` -> this index digest, uploaded 2026-12-09);
#                  its signature is verified in CI with cosign (keyless@distroless.iam.gserviceaccount.com).
#   NODE_VERSION   the Node.js release BOTH bases must contain. Distroless has no version-pinned tag, so
#                  the runtime Node.js version is whatever the digest holds; the build fails closed (in a
#                  build stage and in the runtime stage) when either base carries another release.
ARG NODE_VERSION=v22.24.0
ARG NODE_IMAGE=node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
ARG RUNTIME_IMAGE=gcr.io/distroless/nodejs22-debian13:nonroot@sha256:985b7a195968208e02e7af9713e0941b395b71a0cc861f218991076a73a28533
ARG PNPM_VERSION=9.12.0

# ---------------------------------------------------------------------------------------------
# OS base shared by every BUILD stage (the runtime stage is distroless, below). bookworm-slim
# ships no libssl: node links OpenSSL statically, but the Prisma query engine loads the system libssl3 (and needs CA certificates for
# sslmode=verify-full to a managed/remote PostgreSQL). Without it Prisma falls back to the
# openssl-1.1.x engine, which cannot load on bookworm (observed in the WS-F build log,
# 2026-12-04). Debian package versions follow the pinned base snapshot plus bookworm security
# updates at build time; the image SBOM records the exact versions.
FROM ${NODE_IMAGE} AS os-base
ARG NODE_VERSION
# Node.js parity gate (build side): the build stages must run the same release as the runtime.
RUN test "$(node --version)" = "${NODE_VERSION}" \
 || { echo "NODE_VERSION_MISMATCH build=$(node --version) expected=${NODE_VERSION}" >&2; exit 1; }
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# ---------------------------------------------------------------------------------------------
FROM os-base AS pnpm-base
ARG PNPM_VERSION
ENV PNPM_HOME=/pnpm     CI=true
RUN corepack enable && corepack prepare pnpm@${PNPM_VERSION} --activate

# ---------------------------------------------------------------------------------------------
# Full (dev) dependency tree: compiler and prisma CLI for the build stage only.
FROM pnpm-base AS deps
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
# The store lives in a BuildKit cache mount, never in an image layer.
RUN --mount=type=cache,id=telvyn-pnpm-store,target=/pnpm/store     pnpm install --frozen-lockfile --store-dir /pnpm/store --filter @telvyn/api...

# ---------------------------------------------------------------------------------------------
# Production-only dependency tree, from the SAME frozen lockfile (no devDependencies).
# (`pnpm deploy` is not used: in pnpm 9 it does not honour the workspace lockfile.)
FROM pnpm-base AS prod-deps
WORKDIR /prod
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
RUN --mount=type=cache,id=telvyn-pnpm-store,target=/pnpm/store     pnpm install --frozen-lockfile --prod --store-dir /pnpm/store --filter @telvyn/api...  && rm -rf apps/web

# ---------------------------------------------------------------------------------------------
FROM deps AS build
COPY apps/api/tsconfig.json apps/api/tsconfig.json
COPY apps/api/prisma/schema.prisma apps/api/prisma/schema.prisma
COPY apps/api/src apps/api/src
COPY scripts/deploy/compile-api.cjs scripts/deploy/prune-runtime.cjs scripts/deploy/
# 1. Ahead-of-time compile (fails closed; see header).
RUN node scripts/deploy/compile-api.cjs
COPY --from=prod-deps /prod /prod
# 2. Generate the Prisma client INTO the production tree (the prisma CLI runs here only; it is a
#    devDependency and is not shipped). Prisma resolves @prisma/client from the schema's
#    directory, so the client and the debian-openssl-3.0.x query engine land in /prod.
RUN cp apps/api/prisma/schema.prisma /prod/apps/api/schema.prisma  && pnpm --filter @telvyn/api exec prisma generate --schema /prod/apps/api/schema.prisma  && rm /prod/apps/api/schema.prisma  && cp -a apps/api/dist /prod/apps/api/dist
# 3. Drop the optional peers `prisma` (CLI) and `typescript` that the lockfile attaches to
#    @prisma/client, and everything reachable only through them (scripts/deploy/prune-runtime.cjs).
RUN node scripts/deploy/prune-runtime.cjs /prod
# 4. Fail closed on the assembled runtime tree.
RUN set -e; cd /prod;     test -f apps/api/dist/main.js; test -f apps/api/dist/authn/main.js; test -f apps/api/dist/finance/main.js;     if ls node_modules/.pnpm | grep -qE '^(@swc|@swc-node|typescript@|prisma@|vitest@|tsx@|@vitest|supertest@)'; then       echo "DEV_DEPENDENCY_IN_RUNTIME_TREE" >&2; ls node_modules/.pnpm | grep -E '^(@swc|typescript@|prisma@|vitest@|tsx@|@vitest|supertest@)' >&2; exit 1; fi;     find node_modules/.pnpm -path '*/.prisma/client/libquery_engine-debian-openssl-3.0.x.so.node' | grep -q .       || { echo "PRISMA_ENGINE_MISSING_IN_RUNTIME_TREE" >&2; exit 1; };     if find . -name '*.map' -path './apps/*' | grep -q .; then echo "SOURCE_MAP_IN_DIST" >&2; exit 1; fi

# ---------------------------------------------------------------------------------------------
# Runtime: distroless (IMG-DL-001). Only the assembled production tree (/prod) is copied in; nothing
# from the build stages' OS is shipped. The base holds glibc, libssl3t64 (system OpenSSL 3 for the
# Prisma query engine), ca-certificates, tzdata, netbase, libstdc++ and Node.js under /nodejs.
FROM ${RUNTIME_IMAGE} AS runtime
ARG GIT_SHA=unknown
ARG NODE_VERSION
ARG RUNTIME_IMAGE
LABEL org.opencontainers.image.title="telvyn-control-plane" \
      org.opencontainers.image.source="https://github.com/digisutrasolution/portal.telvyn" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.vendor="Telvyn" \
      org.opencontainers.image.description="Telvyn DID Portal control plane (api / authn / finance, ADR-0025)" \
      org.opencontainers.image.base.name="${RUNTIME_IMAGE}"
# Distroless puts node at /nodejs/bin/node and sets ENTRYPOINT to it. Put /nodejs/bin on PATH and clear
# the ENTRYPOINT so the runtime contract is unchanged: CMD, compose `command: ["node", ...]` and the
# exec-form HEALTHCHECKs below run exactly as on the Debian slim image. OS security updates arrive ONLY
# by bumping RUNTIME_IMAGE's digest (no package manager; IMAGE_REVIEW.md "Refresh cadence").
ENV NODE_ENV=production \
    PATH=/nodejs/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ENTRYPOINT []
# Build steps of this stage run as root so /app is root-owned; the process user is set at the end.
USER 0:0
# Node.js parity gate (runtime side; exec form, there is no shell): fails the build when the distroless
# digest carries another Node.js release than NODE_VERSION, i.e. than the build stages.
RUN ["node", "-e", "const e=process.env.NODE_VERSION;if(process.version!==e){console.error('NODE_VERSION_MISMATCH runtime='+process.version+' expected='+e);process.exit(1)}console.log('NODE_VERSION_OK '+process.version+' '+process.execPath)"]
WORKDIR /app
# Root-owned and not writable by the runtime user; the processes write nothing to the image
# filesystem, so run with a read-only root filesystem and a tmpfs /tmp.
COPY --from=build /prod /app
# Numeric UID:GID 1000:1000, unchanged from the Debian images (contract continuity: compose `user:`,
# file-mounted secrets readable by 1000, orchestrator policies, verify-image / smoke gates). Distroless's
# own `nonroot` user is 65532; 1000 has no /etc/passwd entry here, which nothing in the runtime path
# needs (no os.userInfo(), no child processes, HOME unused). Decision record: IMAGE_REVIEW.md.
USER 1000:1000
WORKDIR /app/apps/api
# PID 1 is node (or the platform init); Nest shutdown hooks (enableShutdownHooks) handle SIGTERM, close
# the HTTP server (in-flight requests finish) and the Prisma pool. Run with an init (`--init` / platform
# equivalent) to reap zombies; the smoke test gates SIGTERM handling with and without one.
STOPSIGNAL SIGTERM

# ---------------------------------------------------------------------------------------------
# authn: internal only. Bind host defaults to 127.0.0.1 in the app (fail closed); the
# deployment sets AUTHN_BIND_HOST explicitly when the service must be reachable.
FROM runtime AS authn
EXPOSE 3312
HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --retries=6 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.AUTHN_PORT||3312)+'/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/authn/main.js"]

# ---------------------------------------------------------------------------------------------
# finance: internal only (same bind-host rule as authn).
FROM runtime AS finance
EXPOSE 3313
HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --retries=6 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.FINANCE_PORT||3313)+'/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/finance/main.js"]

# ---------------------------------------------------------------------------------------------
# api (default target — keep LAST): the only process with a public HTTP surface.
FROM runtime AS api
EXPOSE 3311
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.API_PORT||3311)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/main.js"]
