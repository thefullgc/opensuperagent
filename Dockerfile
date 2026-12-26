# Multi-stage Dockerfile for OpenSuperAgent (Node 22 + Web Console + Git)
FROM node:22-slim AS builder

WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
COPY web/package.json web/package-lock.json ./web/
RUN npm ci && npm ci --prefix web

COPY src ./src
COPY web ./web
COPY seed ./seed
COPY scripts ./scripts
COPY config.example.yaml ./
RUN npm run build

FROM node:22-slim AS runtime

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates openssh-client openssl \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production
ENV OPENSUPERAGENT_DATA_ROOT=/data

COPY --from=builder /app/package.json /app/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/web/dist ./web/dist
COPY --from=builder /app/seed ./seed
COPY --from=builder /app/config.example.yaml ./config.example.yaml

RUN mkdir -p /data && chown -R node:node /data /app
USER node

EXPOSE 7420
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:7420/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["node", "dist/cli.js"]
CMD ["serve"]
