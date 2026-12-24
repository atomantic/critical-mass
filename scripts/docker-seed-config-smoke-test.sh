#!/usr/bin/env bash
set -euo pipefail

# Verifies the BUILT runtime image ships the committed config.example.json and
# that the packaged loader resolves the three starter funds from it. Containers
# run with networking disabled, no credentials, and disposable storage (--rm);
# nothing starts the trading engines or touches exchange APIs.
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
IMAGE="${IMAGE:-critical-mass-seed-smoke-$$}"
BUILT_HERE=0

cleanup() {
  if [[ "$BUILT_HERE" = 1 ]]; then
    docker image rm "$IMAGE" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }

command -v docker >/dev/null 2>&1 || fail "Docker CLI is required"
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  docker build -q -t "$IMAGE" "$REPO_ROOT" >/dev/null
  BUILT_HERE=1
fi

run() {
  docker run --rm --network none --entrypoint node "$IMAGE" "$@"
}

# 1. Exact committed seed is in the image; no operator config or credentials.
sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1"
  else
    shasum -a 256 "$1"
  fi
}

EXPECTED="$(sha256_file "$REPO_ROOT/config.example.json" | cut -d' ' -f1)"
ACTUAL="$(docker run --rm --network none --entrypoint sha256sum "$IMAGE" /app/config.example.json | cut -d' ' -f1)"
[[ "$EXPECTED" = "$ACTUAL" ]] || fail "image config.example.json differs from the committed seed (or is missing)"
docker run --rm --network none --entrypoint sh "$IMAGE" -c \
  'test ! -e /app/config.json && test ! -e /app/data/config.json && test -z "$(ls -A /app/keys 2>/dev/null)"' \
  || fail "image contains operator config or credentials"

# 2. Empty data: packaged loader yields the three seeded funds, disabled + dry-run.
run -e '
const c = require("/app/src/config/config-utils");
const funds = c.getConfiguredFunds();
const ex = [...new Set(funds.map((f) => f.exchange))].sort().join(",");
if (ex !== "coinbase,cryptocom,gemini") throw new Error("unexpected exchanges: " + ex);
const cfg = c.loadConfig();
for (const k of ["coinbase", "gemini", "cryptocom"]) {
  if (cfg.exchanges[k].enabled !== false || cfg.exchanges[k].dryRun !== true) throw new Error(k + " not disabled/dry-run");
}
' || fail "packaged loader did not resolve the seeded funds"

# 3. Startup upgrades a pre-complete partial data/config.json onto the seed
#    into the complete configuration, keeping its saved settings.
run -e '
const fs = require("fs");
fs.writeFileSync("/app/data/config.json", JSON.stringify({ exchanges: { gemini: { dryRun: false } } }));
const c = require("/app/src/config/config-utils");
c.initializeConfig();
if (JSON.parse(fs.readFileSync("/app/data/config.json", "utf8")).configFormat !== 2) throw new Error("data/config.json not upgraded");
const cfg = c.loadConfig();
if (cfg.exchanges.gemini.dryRun !== false) throw new Error("saved setting lost");
if (!cfg.exchanges.cryptocom || !cfg.exchanges.coinbase) throw new Error("upgrade dropped seeded exchanges");
' || fail "partial user config upgrade failed"

printf 'Docker seed config smoke test passed\n'
