FROM node:24.22.3-trixie-slim@sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4 AS base

WORKDIR /workspace

# Prisma needs OpenSSL to select and run the matching Linux engine.
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*

FROM base AS build
ENV COREPACK_HOME=/usr/local/share/corepack
RUN corepack enable && corepack prepare pnpm@10.34.9 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY server/package.json server/package.json
COPY packages/shared-types/package.json packages/shared-types/package.json

RUN pnpm install --frozen-lockfile

COPY server server
COPY packages/shared-types packages/shared-types

# Prisma generation needs a syntactically valid URL, but it does not connect to it.
RUN DATABASE_URL=postgresql://build:build@127.0.0.1:5432/build pnpm generate \
    && pnpm build

FROM build AS maintenance
WORKDIR /workspace/server
USER node
CMD ["node", "scripts/prisma.ts", "deploy"]

FROM build AS runtime-dependencies
RUN pnpm --filter @messaging/server deploy --prod --legacy /runtime
RUN set -eu; \
    generated=$(cd /workspace/server && node -p 'require.resolve(".prisma/client/default", { paths: [require.resolve("@prisma/client")] })'); \
    target=$(cd /runtime && node -p 'require("node:path").resolve(require.resolve("@prisma/client/package.json"), "../../../.prisma/client")'); \
    mkdir -p "$target"; \
    cp -a "$(dirname "$generated")/." "$target/"

FROM base AS runtime
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
COPY --from=runtime-dependencies /runtime/node_modules /workspace/server/node_modules
COPY --from=build /workspace/server/package.json /workspace/server/package.json
COPY --from=build /workspace/server/dist /workspace/server/dist
COPY --from=build /workspace/server/prisma/migrations /workspace/server/prisma/migrations
WORKDIR /workspace/server
RUN install -d -o node -g node -m 0700 /var/lib/messaging/media

ENV NODE_ENV=production \
    API_HOST=0.0.0.0 \
    API_PORT=4080

EXPOSE 4080

USER node
CMD ["node", "dist/index.js"]
