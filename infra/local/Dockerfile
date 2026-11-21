# Node and pnpm are pinned to the versions the host toolchain was tested with (WP-01 toolchain record).
FROM node:24.18.0-alpine@sha256:a0b9bf06e4e6193cf7a0f58816cc935ff8c2a908f81e6f1a95432d679c54fbfd
# npm, not corepack: corepack's own downloader fails inside the image build on this host
# ("Error when performing the request to registry.npmjs.org"), while npm reaches the registry.
RUN npm install -g pnpm@11.9.0
WORKDIR /src
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json tsconfig.json ./
# Every package: the API, worker and web import i18n, sms, matching, policy, geo and ai by relative
# path or tsconfig alias, not only the workspace packages that have a package.json.
COPY packages packages
COPY apps/api apps/api
COPY apps/worker apps/worker
COPY apps/web apps/web
COPY infra/local/src infra/local/src
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @seats/web build
