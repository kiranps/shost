FROM docker.io/oven/bun:1 AS install
WORKDIR /app

COPY package.json bun.lock ./
COPY apps/server/package.json apps/server/
COPY apps/cli/package.json apps/cli/
COPY packages/shared/package.json packages/shared/
RUN bun install --frozen-lockfile --production

FROM docker.io/oven/bun:1
WORKDIR /app
ENV NODE_ENV=production

COPY --from=install /app/node_modules ./node_modules
COPY package.json ./
COPY packages/shared ./packages/shared
COPY apps/server ./apps/server

USER bun
EXPOSE 8080
CMD ["bun", "run", "apps/server/src/index.ts"]
