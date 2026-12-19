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
#
# Base images: the same pins as apps/api/Dockerfile (provenance and the bump rule are documented
# there; bump both files together). Build stages stay on Debian 12 node:*-bookworm-slim; the runtime
# is distroless Node.js 22 on Debian 13 (`nonroot`): no shell, no package manager (IMG-DL-001).
# NODE_VERSION is enforced in a build stage and in the runtime stage (fail closed).
ARG NODE_VERSION=v22.24.0
ARG NODE_IMAGE=node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
ARG RUNTIME_IMAGE=gcr.io/distroless/nodejs22-debian13:nonroot@sha256:985b7a195968208e02e7af9713e0941b395b71a0cc861f218991076a73a28533
ARG PNPM_VERSION=9.12.0

# ---------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS deps
ARG PNPM_VERSION
ARG NODE_VERSION
ENV PNPM_HOME=/pnpm \
    CI=true
# Node.js parity gate (build side): the build stages must run the same release as the runtime.
RUN test "$(node --version)" = "${NODE_VERSION}" \
 || { echo "NODE_VERSION_MISMATCH build=$(node --version) expected=${NODE_VERSION}" >&2; exit 1; }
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
FROM ${RUNTIME_IMAGE} AS runtime
ARG GIT_SHA=unknown
ARG NODE_VERSION
ARG RUNTIME_IMAGE
LABEL org.opencontainers.image.title="telvyn-web" \
      org.opencontainers.image.source="https://github.com/digisutrasolution/portal.telvyn" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.vendor="Telvyn" \
      org.opencontainers.image.description="Telvyn DID Portal operator console (Next.js standalone)" \
      org.opencontainers.image.base.name="${RUNTIME_IMAGE}"
# Distroless: node on PATH and ENTRYPOINT cleared, so CMD and the exec-form HEALTHCHECK are
# unchanged. OS updates arrive only by bumping RUNTIME_IMAGE's digest (see apps/api/Dockerfile).
# npm / npx / corepack / yarn are not part of the distroless image.
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3211 \
    HOSTNAME=0.0.0.0 \
    PATH=/nodejs/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ENTRYPOINT []
# Build steps of this stage run as root so /app is root-owned; the process user is set below.
USER 0:0
# Node.js parity gate (runtime side; exec form, there is no shell).
RUN ["node", "-e", "const e=process.env.NODE_VERSION;if(process.version!==e){console.error('NODE_VERSION_MISMATCH runtime='+process.version+' expected='+e);process.exit(1)}console.log('NODE_VERSION_OK '+process.version+' '+process.execPath)"]
WORKDIR /app
# Root-owned, read-only to the runtime user. The standalone server writes nothing at run time
# except its optional image/fetch cache under .next/cache, which is NOT used (no next/image
# optimisation, no ISR); run with a read-only root filesystem and a tmpfs /tmp.
COPY --from=build /repo/apps/web/.next/standalone ./
COPY --from=build /repo/apps/web/.next/static ./apps/web/.next/static
# Numeric UID:GID 1000:1000, unchanged from the Debian image. It has no /etc/passwd entry in
# distroless (its `nonroot` user is 65532); see apps/api/Dockerfile and IMAGE_REVIEW.md.
USER 1000:1000
EXPOSE 3211
STOPSIGNAL SIGTERM
# The console has no dedicated health route; any non-5xx answer from the server (the root
# page may redirect to sign-in) proves the process serves requests. Redirects are not followed.
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3211)+'/',{redirect:'manual'}).then(r=>process.exit(r.status<500?0:1),()=>process.exit(1))"]
CMD ["node", "apps/web/server.js"]
