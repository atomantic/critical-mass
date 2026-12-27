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
FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33

WORKDIR /app

ENV npm_config_ignore_scripts=true

# Install the container process manager from its dedicated dependency lock
COPY docker/pm2/package.json docker/pm2/package-lock.json /opt/pm2/
# Build with the pinned Node image’s npm. The runtime image drops npm below.
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --prefix /opt/pm2
ENV PATH="/opt/pm2/node_modules/.bin:${PATH}"
# PM2 otherwise calls version.pm2.io daily with TLS verification disabled
ENV PM2_DISABLE_VERSION_CHECK=1
# pm2-runtime needs a writable PM2 home.
ENV PM2_HOME=/opt/pm2-home
RUN mkdir -p "$PM2_HOME" && chown 1000:1000 "$PM2_HOME"

# zip/unzip are used by src/backup/backup-service.js for archive create/restore.
# The BusyBox minimums pull in the fix for CVE-2026-124747 ahead of the base image.
# Drop them only when the pinned base already ships 1.38.0-r12 or newer.
RUN apk add --no-cache zip unzip \
    'busybox>=1.38.0-r12' 'busybox-binsh>=1.38.0-r12' 'ssl_client>=1.38.0-r12'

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
# Ordered gateway-then-engines stop, run by docker-entrypoint.sh on SIGTERM
COPY --chown=1000:1000 scripts/pm2-stack.js ./scripts/pm2-stack.js

# Copy built admin UI from builder stage
COPY --chown=1000:1000 --from=builder /app/admin/dist ./admin/dist

COPY --chmod=755 docker-entrypoint.sh /docker-entrypoint.sh

EXPOSE 5570

# Check the gateway even when PM2 keeps the exchange engines running.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 5570) + '/api/auth/session', { signal: AbortSignal.timeout(3000) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

ENTRYPOINT ["/docker-entrypoint.sh"]
