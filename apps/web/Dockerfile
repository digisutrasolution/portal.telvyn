# syntax=docker/dockerfile:1.7
#
# Telvyn operator console image (Next.js 15 standalone server). WS-F, ADR-0031 (Proposed).
#
# Build context = repository root. BuildKit uses apps/web/Dockerfile.dockerignore (next to this
# file) instead of the root .dockerignore, which excludes apps/web for the API image.
#
#   docker build -f apps/web/Dockerfile \
#     --build-arg NEXT_PUBLIC_API_URL=https://<api-origin-of-the-target-environment> \
#     --build-arg GIT_SHA=$(git rev-parse HEAD) \
#     -t telvyn-web:<sha>-<environment> .
#
# NEXT_PUBLIC_API_URL is NOT a secret: it is the public API origin, inlined into the browser
# bundle and the CSP connect-src at build time (src/lib/api/client.ts, src/middleware.ts).
# Because it is inlined, a web image is built PER ENVIRONMENT (staging, production) from the
# same commit; the API images are environment-neutral. Tracked as WEB-ENV-001 in
# docs/deploy/IMAGES.md (runtime-injected public config would allow one promoted web image).
#
# The image contains no secret: the web tier holds no credential (it calls the API from the
# browser with the user's own session cookie).
ARG NODE_IMAGE=node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
ARG PNPM_VERSION=9.12.0

# ---------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS deps
ARG PNPM_VERSION
ENV PNPM_HOME=/pnpm \
    CI=true
WORKDIR /repo
RUN corepack enable && corepack prepare pnpm@${PNPM_VERSION} --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json apps/web/package.json
COPY apps/api/package.json apps/api/package.json
RUN --mount=type=cache,id=telvyn-pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --store-dir /pnpm/store --filter @telvyn/web...

# ---------------------------------------------------------------------------------------------
FROM deps AS build
ARG NEXT_PUBLIC_API_URL
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    NEXT_OUTPUT=standalone \
    NEXT_PUBLIC_API_URL=${NEXT_PUBLIC_API_URL}
COPY apps/web apps/web
# Fail closed: a production console without an explicit API origin would silently target
# http://localhost:3311 (the development default in src/lib/api/client.ts).
RUN test -n "${NEXT_PUBLIC_API_URL}" || { echo "NEXT_PUBLIC_API_URL build arg is required" >&2; exit 64; } \
 && case "${NEXT_PUBLIC_API_URL}" in https://*) ;; *) echo "NEXT_PUBLIC_API_URL must be https:// for a deployable image" >&2; exit 64;; esac \
 && pnpm --filter @telvyn/web build

# ---------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
ARG GIT_SHA=unknown
LABEL org.opencontainers.image.title="telvyn-web" \
      org.opencontainers.image.source="https://github.com/digisutrasolution/portal.telvyn" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.vendor="Telvyn" \
      org.opencontainers.image.description="Telvyn DID Portal operator console (Next.js standalone)"
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3211 \
    HOSTNAME=0.0.0.0
# Current bookworm security updates for the shipped OS packages (see apps/api/Dockerfile).
RUN apt-get update  && apt-get -y upgrade --no-install-recommends  && rm -rf /var/lib/apt/lists/*  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*
WORKDIR /app
# Root-owned, read-only to the runtime user. The standalone server writes nothing at run time
# except its optional image/fetch cache under .next/cache, which is NOT used (no next/image
# optimisation, no ISR); run with a read-only root filesystem and a tmpfs /tmp.
COPY --from=build /repo/apps/web/.next/standalone ./
COPY --from=build /repo/apps/web/.next/static ./apps/web/.next/static
# Numeric UID:GID of the image's unprivileged `node` user.
USER 1000:1000
EXPOSE 3211
STOPSIGNAL SIGTERM
# The console has no dedicated health route; any non-5xx answer from the server (the root
# page may redirect to sign-in) proves the process serves requests. Redirects are not followed.
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3211)+'/',{redirect:'manual'}).then(r=>process.exit(r.status<500?0:1),()=>process.exit(1))"]
CMD ["node", "apps/web/server.js"]
