# ─── Stage 1: Build admin UI ───────────────────────────────────
# The tag carries the full Node version so a closed Dependabot PR skips only that version.
FROM --platform=$BUILDPLATFORM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS builder

WORKDIR /app

ENV npm_config_ignore_scripts=true

COPY admin/package.json admin/package-lock.json ./admin/
RUN --mount=type=cache,target=/root/.npm cd admin && npm ci

COPY admin/ ./admin/
COPY shared/ ./shared/
RUN cd admin && npm run build

# ─── Stage 2: Production runtime ──────────────────────────────
FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS runtime

WORKDIR /app

ENV npm_config_ignore_scripts=true

# zip/unzip are used by src/backup/backup-service.js for archive create/restore.
# tini runs as PID 1: it forwards signals to the supervisor and reaps orphaned
# processes, which Node.js does not do.
# Upgrade the base image's Alpine packages so fixes released after the base image ship too.
# The release build rebuilds this stage without cache (no-cache-filters in docker-build.yml).
RUN apk upgrade --no-cache && apk add --no-cache tini zip unzip

# Prepare writable application storage before adding dependencies or code.
RUN mkdir -p data logs && chown 1000:1000 /app data logs
USER 1000:1000

# Install production dependencies as the runtime user.
COPY --chown=1000:1000 package.json package-lock.json ./
RUN --mount=type=cache,uid=1000,gid=1000,target=/home/node/.npm npm ci --omit=dev

# npm is only used at build time. Drop its bundled tooling from the runtime image.
USER root
RUN rm -rf /usr/local/lib/node_modules/npm \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx
USER 1000:1000

# Copy application code
COPY --chown=1000:1000 server.js ecosystem.config.cjs ./
# Seed config (safe dry-run defaults); operator config.json stays excluded
COPY --chown=1000:1000 config.example.json ./
COPY --chown=1000:1000 src/ ./src/
COPY --chown=1000:1000 shared/ ./shared/
COPY --chown=1000:1000 engines/ ./engines/
# Runs the gateway and engines; stops the gateway before the engines
COPY --chown=1000:1000 scripts/container-supervisor.js ./scripts/container-supervisor.js

# Copy built admin UI from builder stage
COPY --chown=1000:1000 --from=builder /app/admin/dist ./admin/dist

COPY --chmod=755 docker-entrypoint.sh /docker-entrypoint.sh

EXPOSE 5570

# Report a dead gateway even while the exchange engines keep running.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 5570) + '/api/auth/session', { signal: AbortSignal.timeout(3000) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

ENTRYPOINT ["/sbin/tini", "--", "/docker-entrypoint.sh"]
