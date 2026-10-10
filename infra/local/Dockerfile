# Node and pnpm are pinned to the versions the host toolchain was tested with (WP-01 toolchain record).
FROM node:24.18.0-alpine@sha256:a0b9bf06e4e6193cf7a0f58816cc935ff8c2a908f81e6f1a95432d679c54fbfd
RUN corepack enable && corepack prepare pnpm@11.9.0 --activate
WORKDIR /src
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/shared packages/shared
COPY packages/db packages/db
COPY packages/domain packages/domain
COPY apps/api apps/api
COPY apps/worker apps/worker
COPY apps/web apps/web
COPY infra/local/src infra/local/src
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @seats/web build
