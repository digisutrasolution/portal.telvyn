# Telvyn control-plane image (TB-RR-1, ADR-0025). ONE image, THREE processes:
#   api     node -r @swc-node/register src/main.ts          (telvyn_app)
#   authn   node -r @swc-node/register src/authn/main.ts    (telvyn_authn)
#   finance node -r @swc-node/register src/finance/main.ts  (telvyn_finance)
# The process is chosen by the container command (docker-compose.isolation.yml);
# the image itself contains NO secret. Every secret is injected at run time as a
# file (`<NAME>_FILE=/run/secrets/...`), and each process refuses to start when a
# secret of another process is present (src/config/service-secrets.ts).
#
# Build context = repository root:
#   docker build -f apps/api/Dockerfile -t telvyn-api:local .
#
# Runtime transpilation (@swc-node/register) matches the existing `start`
# scripts: the `@/` path alias is resolved by the register hook, not by tsc.

FROM node:22-bookworm-slim AS deps
WORKDIR /repo
RUN corepack enable && corepack prepare pnpm@9.12.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
RUN pnpm install --frozen-lockfile --filter @telvyn/api...

FROM deps AS build
COPY apps/api/prisma apps/api/prisma
RUN pnpm --filter @telvyn/api exec prisma generate

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /repo
# Code and dependencies stay owned by root (read-only to the runtime user even
# without a read-only root filesystem); the process runs as the unprivileged node user.
COPY --from=build /repo /repo
COPY apps/api/tsconfig.json apps/api/tsconfig.json
COPY apps/api/src apps/api/src
WORKDIR /repo/apps/api
USER node
# Default: the general API. authn / finance override the command.
CMD ["node", "-r", "@swc-node/register", "src/main.ts"]
