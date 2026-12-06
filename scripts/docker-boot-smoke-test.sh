#!/usr/bin/env bash
set -euo pipefail

# Exercise the published entrypoint with only disposable storage and no network.
IMAGE="${IMAGE:?Set IMAGE to a locally built Critical Mass image}"
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }

command -v docker >/dev/null 2>&1 || fail "Docker CLI is required"
docker image inspect "$IMAGE" >/dev/null || fail "Docker image is not available locally"

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/critical-mass-docker-boot.XXXXXX")"
TMP_ROOT="$(cd "$TMP_ROOT" && pwd -P)"
CONTAINER="${TMP_ROOT##*/}"
STORAGE=(
  --mount "type=bind,source=$TMP_ROOT/data,target=/app/data"
  --mount "type=bind,source=$TMP_ROOT/logs,target=/app/logs"
)

# The generated bootstrap credential is 64 hex digits. Filter it without ever
# reading the credential file, and never send PM2's process JSON to this stream.
redact_logs() { sed -E 's/[[:xdigit:]]{64}/[redacted]/g'; }

run_storage_helper() {
  docker run --rm -i --network none --user 0:0 "${STORAGE[@]}" --entrypoint /bin/sh "$IMAGE" "$@"
}

cleanup() {
  local status=$?
  if (( status != 0 )); then
    docker logs "$CONTAINER" 2>&1 | redact_logs >&2 || true
    run_storage_helper -s <<'ERROR_LOGS' 2>&1 | redact_logs >&2 || true
for log in /app/logs/*-error.log; do
  [ -f "$log" ] || continue
  printf "\n--- %s ---\n" "${log##*/}"
  tail -n 40 "$log"
done
ERROR_LOGS
  fi
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  # The runtime UID can create private subdirectories the Linux runner cannot
  # traverse. If needed, remove their contents from a root helper container.
  if ! rm -rf "$TMP_ROOT" 2>/dev/null; then
    # Recreate empty bind sources if the first removal already deleted one.
    mkdir -p "$TMP_ROOT/data" "$TMP_ROOT/logs"
    run_storage_helper -c 'find /app/data /app/logs -mindepth 1 -maxdepth 1 -exec rm -rf {} \;' >/dev/null
    rm -rf "$TMP_ROOT"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir "$TMP_ROOT/data" "$TMP_ROOT/logs"
chmod a+rwx "$TMP_ROOT/data" "$TMP_ROOT/logs"
docker run -d --name "$CONTAINER" --network none \
  -e HOST=0.0.0.0 -e NODE_ENV=production "${STORAGE[@]}" "$IMAGE" >/dev/null

docker exec "$CONTAINER" node -e '
  const { setTimeout: sleep } = require("node:timers/promises");
  const base = "http://127.0.0.1:5570";
  async function waitForGateway() {
    const deadline = performance.now() + 60_000;
    while (performance.now() < deadline) {
      try {
        const signal = AbortSignal.timeout(Math.min(1_000, Math.ceil(deadline - performance.now())));
        const [session, dashboard, exchanges] = await Promise.all(
          ["/api/auth/session", "/", "/api/exchanges"].map(path => fetch(base + path, { signal, redirect: "manual" }))
        );
        if (session.status === 200 && dashboard.status === 200 && exchanges.status === 401
          && /^text\/html\b/i.test(dashboard.headers.get("content-type"))
          && /<html[\s>]/i.test(await dashboard.text())) return;
      } catch {
        // The gateway may still be starting.
      }
      await sleep(Math.max(0, Math.min(1_000, deadline - performance.now())));
    }
    throw new Error("gateway did not serve the session, dashboard and protected route within 60 seconds");
  }
  waitForGateway().then(() => process.exit(0), error => {
    console.error(error.message);
    process.exit(1);
  });
' || fail "gateway readiness check failed"

docker exec "$CONTAINER" sh -ec '
  test "$(id -u)" = 1000
  test -f /app/data/operator-bootstrap-secret
  test "$(stat -c "%a" /app/data/operator-bootstrap-secret)" = 600
' || fail "expected UID 1000 and an owner-only bootstrap credential"

sleep 10
docker exec "$CONTAINER" node -e '
  const { spawnSync } = require("node:child_process");
  const expected = ["critical-mass", ...require("/app/src/config/exchanges").map(exchange => exchange.pm2Name)];
  const { status, stdout } = spawnSync("pm2", ["jlist"], { encoding: "utf8", timeout: 5000 });
  let apps;
  try {
    if (status !== 0) throw new Error();
    apps = JSON.parse(stdout);
    if (!Array.isArray(apps)) throw new Error();
  } catch {
    console.error("Could not read PM2 process status");
    process.exit(1);
  }
  for (const name of expected) {
    const app = apps.find(app => app.name === name);
    if (app?.pm2_env?.status !== "online" || app.pm2_env.restart_time !== 0) {
      console.error("Expected " + name + " to be online with zero restarts");
      process.exitCode = 1;
    }
  }
' || fail "production PM2 stack did not stay online"

docker stop --time 70 "$CONTAINER" >/dev/null
EXIT_CODE="$(docker inspect --format '{{.State.ExitCode}}' "$CONTAINER")"
[[ "$EXIT_CODE" = 0 ]] || fail "container exited with $EXIT_CODE, expected 0"
printf 'Docker boot smoke test passed\n'
