FROM node:22-alpine

WORKDIR /app

COPY package.json ./
COPY src ./src

ENV NODE_ENV=production \
    CHERRY_GATEWAY_DATA_DIR=/data \
    CHERRY_GATEWAY_HOST=0.0.0.0 \
    CHERRY_GATEWAY_PORT=23333

VOLUME ["/data"]
EXPOSE 23333

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${CHERRY_GATEWAY_PORT}/healthz" || exit 1

CMD ["node", "src/index.js", "serve"]