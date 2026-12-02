# Container image for the duck-web-api server.
#
# Two targets share this file:
#   - Hugging Face Spaces (Docker SDK) builds it from the repo root and expects
#     the app on port 7860, which is why PORT defaults to 7860 here.
#   - Any plain `docker run` host can override PORT at runtime.
#
# Node 24 is mandatory, not cosmetic: jsdom 31 -> html-encoding-sniffer 7 ->
# @exodus/bytes 1.x is ESM-only and is pulled in through require(). Node 22.11
# dies at boot with ERR_REQUIRE_ESM.
FROM node:24-alpine

# Space containers run as uid 1000; give that user the tree up front so the
# image also works when the platform overrides the default user.
RUN addgroup -g 1000 app && adduser -u 1000 -G app -D -h /app app

WORKDIR /app

COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server/src ./src

ENV NODE_ENV=production \
    PORT=7860 \
    TRUST_PROXY=1

EXPOSE 7860

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1 || exit 1

USER app

CMD ["node", "src/index.js"]
