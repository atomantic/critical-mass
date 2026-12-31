#!/usr/bin/env bash
# Usage: scan-image.sh <local image> <platform>
# Fails on fixable HIGH or CRITICAL vulnerabilities, or when the scan cannot run.
set -euo pipefail
IMAGE="$1" PLATFORM="$2"
# The multi-arch index digest. The vulnerability database is downloaded on each run, so this
# only needs changing for new scanner features.
TRIVY='ghcr.io/aquasecurity/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36'
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
docker save --platform "$PLATFORM" --output "$work/image.tar" "$IMAGE"
status=0
# The scanner gets the image archive and nothing else: no Docker socket, credentials or workspace.
docker run --rm --volume "$work/image.tar:/image.tar:ro" "$TRIVY" image --input /image.tar \
  --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 > "$work/results.txt" || status=$?
cat "$work/results.txt"
if [[ -s "$work/results.txt" && -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  { printf '### Fixable HIGH and CRITICAL vulnerabilities (%s)\n\n```text\n' "$PLATFORM"
    cat "$work/results.txt"
    printf '\n```\n'; } >> "$GITHUB_STEP_SUMMARY"
fi
exit "$status"
