FROM node:24-bookworm-slim
RUN corepack enable && corepack prepare pnpm@11.9.0 --activate
WORKDIR /src
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/shared packages/shared
COPY packages/db packages/db
COPY packages/domain packages/domain
COPY apps/api apps/api
COPY apps/worker apps/worker
COPY apps/web apps/web
RUN pnpm install --frozen-lockfile
