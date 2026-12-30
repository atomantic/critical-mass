#!/usr/bin/env bash
set -euo pipefail

# Run this with a Linux container engine and the Node image already available
# locally. The container has networking disabled; it runs the real
# docker-entrypoint.sh and scripts/container-supervisor.js with stubs standing
# in for the gateway and the engines, then `docker stop`s it.
# Stale writer locks must be swept before startup. On shutdown, no engine may
# receive SIGTERM before the gateway has exited.
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
NODE_IMAGE="${NODE_IMAGE:-node:26-alpine}"
TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/critical-mass-docker-stop-order.XXXXXX")"
CONTAINER="critical-mass-stop-order-smoke-$$"

cleanup() {
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  rm -rf "$TMP_ROOT"
}
trap cleanup EXIT

fail() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

command -v docker >/dev/null 2>&1 || fail "Docker CLI is required"
docker image inspect "$NODE_IMAGE" >/dev/null 2>&1 || fail "Docker image '$NODE_IMAGE' is not available locally"

mkdir -p "$TMP_ROOT/engines" "$TMP_ROOT/data" "$TMP_ROOT/logs"
# The container runs as UID 1000; the host directories only need to be writable.
LOCK_PATH=coinbase/BTC-USDC/placement-intents.json.lock
mkdir -p "$TMP_ROOT/data/$LOCK_PATH" "$TMP_ROOT/data/.restore-owner-lock"
printf '{"pid":1,"host":"old-container"}\n' > "$TMP_ROOT/data/$LOCK_PATH/owner.json"
touch "$TMP_ROOT/data/.restore-owner-lock/1-12345678-1234-1234-1234-123456789012"
chmod -R a+rwX "$TMP_ROOT/data" "$TMP_ROOT/logs"

# Stub gateway: its slow exit makes an unordered stop observable.
cat > "$TMP_ROOT/server.js" <<'STUB'
const { existsSync } = require('node:fs');
if (process.env.CRITICAL_MASS_DEV_UI !== '0' || existsSync('/app/data/coinbase/BTC-USDC/placement-intents.json.lock')
  || !existsSync('/app/data/.restore-owner-lock')) {
  console.error('gateway expected the production apps and only the restore lock after the startup sweep');
  process.exit(78);
}
process.on('SIGTERM', () => setTimeout(() => { console.log('gateway stopped'); process.exit(0); }, 1000));
setInterval(() => {}, 1000);
console.log('gateway ready');
STUB
cat > "$TMP_ROOT/engines/exchange-engine.js" <<'STUB'
const name = process.env.EXCHANGE_NAME;
process.on('SIGTERM', () => { console.log(`${name} engine received SIGTERM`); process.exit(0); });
setInterval(() => {}, 1000);
console.log(`${name} engine ready`);
STUB

docker run -d --name "$CONTAINER" --hostname replacement-container --network none --user 1000:1000 \
  --mount "type=bind,source=$REPO_ROOT/docker-entrypoint.sh,target=/docker-entrypoint.sh,readonly" \
  --mount "type=bind,source=$REPO_ROOT/scripts/container-supervisor.js,target=/app/scripts/container-supervisor.js,readonly" \
  --mount "type=bind,source=$REPO_ROOT/ecosystem.config.cjs,target=/app/ecosystem.config.cjs,readonly" \
  --mount "type=bind,source=$REPO_ROOT/src,target=/app/src,readonly" \
  --mount "type=bind,source=$TMP_ROOT/server.js,target=/app/server.js,readonly" \
  --mount "type=bind,source=$TMP_ROOT/engines,target=/app/engines,readonly" \
  --mount "type=bind,source=$TMP_ROOT/data,target=/app/data" \
  --mount "type=bind,source=$TMP_ROOT/logs,target=/app/logs" \
  -e CRITICAL_MASS_DEV_UI=1 \
  --entrypoint /bin/sh "$NODE_IMAGE" /docker-entrypoint.sh >/dev/null

# Wait until every stub has installed its signal handler.
ready_count() { docker logs "$CONTAINER" 2>&1 | grep -c ' ready$' || true; }
for _ in $(seq 1 100); do
  [[ "$(ready_count)" = 4 ]] && break
  sleep 0.2
done
[[ "$(ready_count)" = 4 ]] || fail "the gateway and three engines did not start"$'\n'"$(docker logs "$CONTAINER" 2>&1)"

docker stop --time 20 "$CONTAINER" >/dev/null
EXIT_CODE="$(docker inspect --format '{{.State.ExitCode}}' "$CONTAINER")"
LOGS="$(docker logs "$CONTAINER" 2>&1)"

[[ "$EXIT_CODE" = 0 ]] || fail "container exited with $EXIT_CODE, expected 0"$'\n'"$LOGS"

line_of() { printf '%s\n' "$LOGS" | grep -n -m1 -F "$1" | cut -d: -f1; }
SWEEP_LINE="$(line_of "Cleared stale lock at cold start: /app/data/$LOCK_PATH")"
START_LINE="$(line_of 'supervisor: critical-mass')"
[[ -n "$SWEEP_LINE" && -n "$START_LINE" ]] || fail "missing startup log lines"$'\n'"$LOGS"
(( SWEEP_LINE < START_LINE )) || fail "startup sweep did not precede the first process start"$'\n'"$LOGS"

GATEWAY_LINE="$(line_of 'supervisor: critical-mass exited with code 0')"
[[ -n "$GATEWAY_LINE" ]] || fail "the gateway did not exit cleanly"$'\n'"$LOGS"
for exchange in coinbase gemini cryptocom; do
  ENGINE_LINE="$(line_of "$exchange engine received SIGTERM")"
  [[ -n "$ENGINE_LINE" ]] || fail "the $exchange engine did not receive SIGTERM"$'\n'"$LOGS"
  (( GATEWAY_LINE < ENGINE_LINE )) || fail "the $exchange engine was stopped before the gateway exited"$'\n'"$LOGS"
done

printf 'Docker startup sweep and ordered shutdown smoke test passed\n'
