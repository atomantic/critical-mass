#!/usr/bin/env bash
# Run every Docker smoke test in parallel and report each result.
# The caller's environment selects the image(s) under test.
set -euo pipefail

logs="$(mktemp -d)"
trap 'rm -rf "$logs"' EXIT
tests=(seed boot storage stop-order)
pids=()
for test in "${tests[@]}"; do
  npm run "test:docker-${test}" > "$logs/$test.log" 2>&1 &
  pids+=("$!")
done

failed=0
for i in "${!tests[@]}"; do
  test="${tests[i]}"
  status=0
  wait "${pids[i]}" || status=$?
  echo "::group::Docker $test smoke test (exit $status)"
  cat "$logs/$test.log"
  echo '::endgroup::'
  if (( status != 0 )); then
    echo "::error::Docker $test smoke test failed (exit $status)"
    failed=1
  fi
done
exit "$failed"
