FROM node:24.22.3-bookworm-slim

WORKDIR /workspace
ENV COREPACK_HOME=/usr/local/share/corepack

# Prisma needs OpenSSL to select and run the matching Linux engine.
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare pnpm@10.32.1 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY server/package.json server/package.json
COPY packages/shared-types/package.json packages/shared-types/package.json

RUN pnpm install --frozen-lockfile

COPY server server
COPY packages/shared-types packages/shared-types

# Prisma generation needs a syntactically valid URL, but it does not connect to it.
RUN DATABASE_URL=postgresql://build:build@127.0.0.1:5432/build pnpm generate \
    && pnpm build

WORKDIR /workspace/server
RUN install -d -o node -g node -m 0700 /var/lib/messaging/media

ENV NODE_ENV=production \
    API_HOST=0.0.0.0 \
    API_PORT=4080

EXPOSE 4080

USER node
CMD ["node", "dist/index.js"]
