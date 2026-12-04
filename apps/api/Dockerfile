# syntax=docker/dockerfile:1.7
#
# Telvyn control-plane image (TB-RR-1, ADR-0025; hardened by WS-F, ADR-0031 Proposed).
# ONE code base, ONE dependency tree, THREE process targets (identical layers, different
# default command and healthcheck):
#   target api      node -r @swc-node/register src/main.ts          (telvyn_app)      :3311
#   target authn    node -r @swc-node/register src/authn/main.ts    (telvyn_authn)    :3312
#   target finance  node -r @swc-node/register src/finance/main.ts  (telvyn_finance)  :3313
# The default target (no --target) is `api`, so docker-compose.isolation.yml keeps working
# unchanged (it overrides the command per service).
#
# The image contains NO secret. Every secret is injected at run time as a file
# (`<NAME>_FILE=/run/secrets/...`), and each process refuses to start when a secret of
# another process is present (src/config/service-secrets.ts). Nothing here reads, copies or
# defaults a credential; .dockerignore excludes .env*, .secrets/ and .git/.
#
# Build context = repository root (see docs/deploy/IMAGES.md for the full command set):
#   docker build -f apps/api/Dockerfile --target api     -t telvyn-api:<sha>     .
#   docker build -f apps/api/Dockerfile --target authn   -t telvyn-authn:<sha>   .
#   docker build -f apps/api/Dockerfile --target finance -t telvyn-finance:<sha> .
#
# Runtime transpilation (@swc-node/register) matches the existing `start` scripts: the `@/`
# path alias is resolved by the register hook, not by tsc. Consequently the runtime keeps the
# full workspace dependency tree (including devDependencies such as @swc-node/register).
# Pruning devDependencies requires ahead-of-time compilation with alias rewriting — a build
# change tracked as IMG-PRUNE-001 (docs/deploy/IMAGES.md), not done here.
#
# Base image: pinned by version AND multi-arch index digest (resolved 2026-12-04 with
# `docker buildx imagetools inspect node:22.23.5-bookworm-slim`). Bump both together.
ARG NODE_IMAGE=node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
ARG PNPM_VERSION=9.12.0

# ---------------------------------------------------------------------------------------------
# OS base shared by every stage. bookworm-slim ships no libssl: node links OpenSSL statically,
# but the Prisma query engine loads the system libssl3 (and needs CA certificates for
# sslmode=verify-full to a managed/remote PostgreSQL). Without it Prisma falls back to the
# openssl-1.1.x engine, which cannot load on bookworm (observed in the WS-F build log,
# 2026-12-04). Debian package versions follow the pinned base snapshot plus bookworm security
# updates at build time; the image SBOM records the exact versions.
FROM ${NODE_IMAGE} AS os-base
RUN apt-get update  && apt-get install -y --no-install-recommends openssl ca-certificates  && rm -rf /var/lib/apt/lists/*

# ---------------------------------------------------------------------------------------------
FROM os-base AS deps
ARG PNPM_VERSION
ENV PNPM_HOME=/pnpm \
    CI=true
WORKDIR /repo
RUN corepack enable && corepack prepare pnpm@${PNPM_VERSION} --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
# The store lives in a BuildKit cache mount, never in an image layer.
RUN --mount=type=cache,id=telvyn-pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --store-dir /pnpm/store --filter @telvyn/api...

# ---------------------------------------------------------------------------------------------
FROM deps AS build
COPY apps/api/prisma apps/api/prisma
RUN pnpm --filter @telvyn/api exec prisma generate

# ---------------------------------------------------------------------------------------------
FROM os-base AS runtime
ARG GIT_SHA=unknown
LABEL org.opencontainers.image.title="telvyn-control-plane" \
      org.opencontainers.image.source="https://github.com/digisutrasolution/portal.telvyn" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.vendor="Telvyn" \
      org.opencontainers.image.description="Telvyn DID Portal control plane (api / authn / finance, ADR-0025)"
ENV NODE_ENV=production
# Package managers are not needed at run time: remove them (smaller attack surface; nothing
# in the runtime path invokes npm, npx, corepack or yarn).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*
WORKDIR /repo
# Code and dependencies stay owned by root (read-only to the runtime user even without a
# read-only root filesystem); the process runs as the unprivileged `node` user (uid 1000).
COPY --from=build /repo /repo
COPY apps/api/tsconfig.json apps/api/tsconfig.json
COPY apps/api/src apps/api/src
WORKDIR /repo/apps/api
USER node
# PID 1 is node; Nest shutdown hooks (enableShutdownHooks) handle SIGTERM and close the HTTP
# server and the Prisma pool. Run with an init (`--init` / platform equivalent) to reap zombies.
STOPSIGNAL SIGTERM

# ---------------------------------------------------------------------------------------------
# authn: internal only. Bind host defaults to 127.0.0.1 in the app (fail closed); the
# deployment sets AUTHN_BIND_HOST explicitly when the service must be reachable.
FROM runtime AS authn
EXPOSE 3312
HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --retries=6 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.AUTHN_PORT||3312)+'/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "-r", "@swc-node/register", "src/authn/main.ts"]

# ---------------------------------------------------------------------------------------------
# finance: internal only (same bind-host rule as authn).
FROM runtime AS finance
EXPOSE 3313
HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --retries=6 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.FINANCE_PORT||3313)+'/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "-r", "@swc-node/register", "src/finance/main.ts"]

# ---------------------------------------------------------------------------------------------
# api (default target — keep LAST): the only process with a public HTTP surface.
FROM runtime AS api
EXPOSE 3311
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.API_PORT||3311)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "-r", "@swc-node/register", "src/main.ts"]
