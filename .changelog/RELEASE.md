# Release v3.10.1 - Patched Hull

Released: 2026-12-24

## Upgrade requirements

None beyond the [routine upgrade procedure](https://github.com/atomantic/critical-mass/blob/v3.10.1/UPGRADE.md#routine-upgrade). Native installs require Node.js 26 or newer and upgrade in place. Operators upgrading directly from v3.9.0 should also review the [v3.10.0 release notes](https://github.com/atomantic/critical-mass/releases/tag/v3.10.0) for the retirement of Auto Aggressiveness in favor of **Cash Pacing**.

## Fixed

- **Container security patches:** Updated BusyBox and its companion packages in the container image to include fixes for CVE-2026-38754 and CVE-2026-124747 so multi-architecture release images pass vulnerability scanning and publish cleanly.
- **Image scan diagnostics:** Container vulnerability scans now print their findings directly in job logs alongside the workflow summary.

## Umbrel

The Umbrel package stays pinned to the previously published v3.8.0 image for this release PR. A separate follow-up PR will update the Umbrel manifests after the `v3.10.1` `amd64` and `arm64` image publication and provenance attestation are verified.

## Full Changelog

[Compare v3.10.0 and v3.10.1](https://github.com/atomantic/critical-mass/compare/v3.10.0...v3.10.1)
