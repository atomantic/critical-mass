# Release v3.11.1 - Sealed Hatch

Released: 2026-12-27

## Upgrade requirements

None beyond the [routine upgrade procedure](https://github.com/atomantic/critical-mass/blob/v3.11.1/UPGRADE.md#routine-upgrade). Native installs still require Node.js 26 or newer and upgrade in place. If you are upgrading from v3.10.1 or earlier, also read the [v3.11.0 release notes](https://github.com/atomantic/critical-mass/releases/tag/v3.11.0), which introduce **Minimum Buy** and **Daily Buy Limit**.

## Highlights

- **Container installs can now get the v3.11 features:** No container image was published for v3.11.0 because its security scan failed; this release fixes the cause, and the app itself is unchanged.

## Fixed

- **Container security patch:** The container image now includes the BusyBox fix for CVE-2026-124747.

## Full Changelog

[Compare v3.11.0 and v3.11.1](https://github.com/atomantic/critical-mass/compare/v3.11.0...v3.11.1)
