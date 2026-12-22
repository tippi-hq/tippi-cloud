# Build from the top of the repo: docker build -f apps/relay/Dockerfile -t tippi-relay .
FROM node:24.24.0-alpine AS build
WORKDIR /repo
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile --filter @tippi/relay...
RUN pnpm --filter @tippi/relay-protocol build && pnpm --filter @tippi/relay build:node

FROM node:24.24.0-alpine
COPY --from=build /repo/apps/relay/dist/node/main.cjs /app/main.cjs
COPY LICENSE /app/LICENSE
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT ?? 8080}/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "/app/main.cjs"]
