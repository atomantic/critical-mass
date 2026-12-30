# Upgrade Notes

## Minimum data layout: v3.1.0

After a successful upgrade past v3.1.0, delete any `keys.json.migrated` file left in the repository root.

Modern per-fund installs can use the routine upgrade below. If this release
refuses to start because it finds a legacy on-disk layout, use the exact
[v3.1.0 release](https://github.com/atomantic/critical-mass/releases/tag/v3.1.0)
as a bridge. No version marker is required on a fresh or already-migrated
install; the startup check is based on the files present.

1. Stop the gateway and then the engines using the ordered procedure below.
   Keep an offline copy of the data directory, base config, and any root
   `keys.json` or `dry-run-state.json`. Protect copies containing credentials.
2. Start v3.1.0 on the same data and configuration and allow its migrations to
   finish. Confirm the files that belong to each fund are in
   `data/<exchange>/<pair>/`, and confirm any legacy credentials moved into
   `data/<exchange>-keys.json`. If both generations of an accounting file
   remain, preserve both and resolve the conflict; do not discard order or
   placement-intent records. Follow v3.1.0's upgrade notes for that recovery.
3. If there is a root `dry-run-state.json`, v3.1.0 imports it only when each
   dry-run fund loads. Verify the expected state for every fund you intend to
   preserve, then stop the stack and move the original root file to your offline
   backup. Do not start any live fund solely to migrate a simulation.
4. Upgrade from v3.1.0. The new gateway, engines, and CLI refuse incompatible
   layouts instead of moving or deleting files on startup.

**Archived backups are separate.** The restore flow still accepts legacy and
pre-manifest archives under the existing rules below. Do not unpack old
archives directly into the live data directory.

## Routine upgrade

Review the version-specific notes below for any operator actions before upgrading.

**Native (PM2)**

```bash
npm run upgrade
```

Run from the repository on a branch that tracks an upstream and can fast-forward.
The command checks tracked changes and fetches first, and exits without
stopping anything when the checkout is already current. When only the admin UI,
docs, tests or container and repository files (such as `Dockerfile`,
`umbrel/` or `.gitignore`) changed, it updates (and rebuilds the UI if needed) with the stack
running. Otherwise it stops the stack, backs up `data/` (the archive name is
printed), pulls, installs each dependency set whose lockfile changed, builds the
admin UI, restarts, and reports how long the stack was stopped.
If installation or build fails, fix the reported step and run the upgrade again.
Run `npm start` if you need to restart using the code currently checked out. If
you updated the checkout by hand, run `npm run install:all`, `npm run build` and
`npm start` instead.

A Gemini key with **Requires Heartbeat** has its open orders cancelled about five
minutes after the last heartbeat, so a longer stop cancels resting orders.

Two folders under `data/` are no longer used and are safe to delete: `data/screenshots/`
holds UpDown screenshots of your trading account from releases before v2.24.0, and
`data/runs/` holds AI prompt playground prompts and outputs from releases before
v3.2.0. Neither is written or read now, and the upgrade does not delete them. Backups
made before this change still contain the screenshots until they are pruned.

Native upgrades no longer install or configure PM2 modules; the gateway rotates
its own PM2 logs. If this installation previously installed
`pm2-logrotate`, retire it before starting the upgraded gateway so two rotators do
not touch the same files. On a dedicated PM2 daemon, run
`pm2 uninstall pm2-logrotate` with the same PM2 user and home. For a shared
daemon, coordinate other apps' log rotation before removing the global module.

**Docker Compose**

First, open **Backups** in the dashboard, press **Create Backup Now** and note
the archive's name. The Compose commands do not make a backup, and you need one
from before the upgrade to [roll back](#roll-back-to-the-previous-release).

Compose builds from the local checkout. Choose the target tag from the
[published releases](https://github.com/atomantic/critical-mass/releases), then
replace `vX.Y.Z` with that tag before running:

```bash
release_tag=vX.Y.Z
git fetch origin tag "$release_tag" &&
  git switch --detach "refs/tags/$release_tag" &&
  docker compose up -d --build
```

If you intentionally track `main`, run this from your local `main` branch:

```bash
git pull --ff-only && docker compose up -d --build
```

The container image no longer contains PM2, so `docker exec ... pm2` commands stop
working. Use `docker compose logs`, the dashboard's log viewer and its gateway
restart instead. Compose settings, data and logs need no change.

The native command drains and confirms the gateway is stopped before stopping
the exchange engines. That keeps the engines available for commands the gateway
already admitted. It starts the engines before the gateway so IPC is available
when the gateway starts. Check expected fund status on the dashboard after the
upgrade. See [PM2 architecture](docs/pm2-architecture.md) for shutdown timing.

## Roll back to the previous release

Do not trade with the old release on the upgraded data
([why](#rollback-over-newer-trading-data-is-not-supported-v2280)). Restore the
backup from before the upgrade, then change the code. Going back also removes
these steps from your local copy of this file, so keep them open elsewhere.

1. With the new version still running, open **Backups** and restore the archive
   made before the upgrade. On a native install, `npm run upgrade` printed its
   name (`Backed up data to ...`). A successful restore leaves every fund
   stopped. Do not press **Start** yet. If the new version will not start, see
   below instead.
2. Replace `vX.Y.Z` with the release you ran before the upgrade, and run the
   commands for your install one at a time. Stop if one fails.

   **Native (PM2)**

   ```bash
   npm run pm2:stop
   git fetch origin tag vX.Y.Z
   git switch --detach refs/tags/vX.Y.Z
   npm run install:all
   npm run build
   npm start
   ```

   **Docker Compose**

   ```bash
   git fetch origin tag vX.Y.Z
   git switch --detach refs/tags/vX.Y.Z
   docker compose up -d --build
   ```

3. Compare each fund's open orders and recent fills with the exchange. A restore
   does not undo orders or fills at the exchange, and the restored data does not
   know about orders placed after the backup was made. Leave a fund stopped until
   you have resolved every difference, then press **Start** on it. Check the
   exchange for orders from funds you created after the backup too: the restored
   dashboard does not show those funds.

**If the new version will not start**, its Backups page cannot be used. A fund
that was running still has a `regime-engine-running.json` file in its fund
folder, and the old release would resume it on the newer data as soon as it
starts. From the repository folder:

1. Stop everything: `npm run pm2:stop` (native) or `docker compose stop`
   (Docker Compose).
2. Rename those files. The names show which funds were running. If your data
   directory is not `data/`, use its path instead, and use `sudo` if the files
   belong to another user.

   ```bash
   find data -mindepth 3 -maxdepth 3 -name regime-engine-running.json -exec mv {} {}.off \;
   find data -mindepth 3 -maxdepth 3 -name regime-engine-running.json
   ```

   The second command must print nothing. If it lists a file, or either command
   reports an error, do not start the old release until the file is renamed.

3. Run the commands in step 2 above to start the old release.
   If the old release refuses to start because the UpDown state was "written by a
   newer build", rename `data/updown-state.json` (the restore brings back the
   backup's copy) and run `npm start` (native) or `docker compose up -d` again.
   For any other startup refusal, stop again, keep `data/` and its backups as
   they are, and report the message on GitHub.
4. Restore the backup from its **Backups** page, then continue with step 3 above.

**Upgrading again after a rollback.** The checkout is left detached, and
`npm run upgrade` refuses to run there. On a native install, do not just run
`git switch main` and then `npm run upgrade`: if `main` has not moved since the
rolled-back upgrade, the command reports `Already up to date.` and installs,
builds and backs up nothing. Instead, create a backup on the **Backups** page,
then run these one at a time (use your own branch name if it is not `main`):

```bash
npm run pm2:stop
git switch main
git pull --ff-only
npm run install:all
npm run build
npm start
```

Later upgrades can use `npm run upgrade` again. With Docker Compose, follow the
Compose upgrade steps above (run `git switch main` first if you track `main`).

## Simple DCA Removed (v3.3.0)

This release removes Simple DCA, its Backtest and its Optimizer. It does not
migrate, delete or rewrite any Simple DCA state or config: each fund's
`state.json`, `transactions.tsv` and the Simple DCA config keys stay as they
are. `layout-preflight` is unchanged, so the v3.1.0 bridge rule above still
applies.

The upgrade procedure is the checklist in the README section
[Simple DCA was removed](README.md#simple-dca-was-removed). An interrupted
Convert DCA import (`.dca-import-journal.json`) still recovers on fund start.

## Node.js minimum (26)

Update native Node.js installations to Node.js 26 or newer before upgrading
Critical Mass. The production image and CI use Node.js 26.

If you run PM2 through nvm or fnm and start at boot with `pm2 startup`, run
`pm2 unstartup` and then `pm2 startup` again after changing Node.js versions.
Run any command either one prints (on Linux these usually need `sudo`). The
boot entry stores the path to Node.js, so it otherwise keeps starting the old
version. PM2 is installed per Node.js version under nvm or fnm, so install it
again there first (`npm install -g pm2`) if the new version lacks it.

## Realized P&L Counts Only Cash Gained

Expect each fund's realized P&L, and its Total P&L, to read lower after this
upgrade. Nothing was lost: earlier releases counted part of the profit twice.

A take-profit sells most of a body and holds the rest back as reserves. Earlier
releases charged the sale only the cost of the quantity it sold, so the
purchase cost of the held-back quantity was charged nowhere while the reserves
were also valued in full. A take-profit now pays back the whole cost of its
body. Realized P&L is the quote currency actually gained, and reserves are a
zero-cost quantity valued at the current price.

No migration runs and no file is rewritten. Past sales are corrected when they
are read, from the buys the ledger links to each sale. An older sale whose buy
links no longer add up to what it sold and held back keeps the figure it was
booked with. The fund total does not depend on those links: it is sales −
buys + the cost of the open position, read straight from the ledger. Where the
sales listed in Filled Orders add up to something else, one line under the
total shows the difference.

Two things do not correct themselves:

- **Fund capital.** Each take-profit added its booked profit to the fund's
  `maxUsdcDeployed`, so that limit grew by the same overstated amounts. Lower
  it in the fund's settings if you want it to match the cash the fund really
  holds. New take-profits add only the cash gained.
- **A manual trade pair imported with the remainder booked as reserves.** The
  sale now pays back the whole buy, so its P&L is the cash difference and can
  be a large negative number, with the remainder valued in reserves.

---

## `data/config.json` Holds the Complete Configuration

`data/config.json` now stores the complete configuration instead of only the
settings that differ from the root `config.json` (or the image's
`config.example.json`). The root file is only the starting point for a new
installation.

- **First start.** When there is no `data/config.json`, gateway or engine
  startup copies the root `config.json`, or `config.example.json` when there is
  none, into it, readable only by its owner (mode `0600`). Change settings in the
  admin UI from then on.
- **Upgrading from before v3.2.0.** The first start writes the configuration the
  previous release ran on into `data/config.json` automatically. If you changed a
  value in the root config since that release's last start and want to keep it,
  set it again in the admin UI after upgrading.
- **Root config edits no longer apply.** Changes to `config.json` or
  `config.example.json`, including those an upgrade brings, never change an
  existing installation. To edit a setting by hand, stop the gateway and then
  the engines, edit `data/config.json`, and start the engines followed by the
  gateway. Keep its `"configFormat": 2` entry; without it the file is read as
  an old partial override.
- **Write safety.** Startup and settings writes are atomic and serialized by
  `data/.config-write.lock`, and each settings write re-reads
  `data/config.json` after taking the lock, so concurrent engine and gateway
  updates to different keys all persist. If a crash leaves the lock behind, the
  next config write reclaims it once the operating system reports the recorded
  process gone; a live owner is never displaced. The next full start via
  `npm start`, `npm run upgrade`, or the Docker entrypoint also clears it before
  starting any writers. A corrupt `data/config.json` or
  snapshot, or a `data/config.json` written by a newer release, blocks startup
  and settings saves without replacing either file. A first start with neither
  root config file fails without creating `data/config.json`.
- **Backups.** Archives still carry the non-secret settings in their manifest
  and never include `data/config.json`, which can hold credentials. Archives
  from earlier releases restore as before, except that renamed copies of
  credential files are now skipped (below). Matching is by name: a file whose
  name starts with a credential file's name followed by a dot is skipped, so
  `config.json.backup-1` is skipped but `config-backup.json` is not. A restore writes the archived funds
  and portable settings into the destination's complete configuration and
  keeps the destination's Telegram and Sentinel credentials. Archives made
  before this release can contain renamed copies of these files (such as
  `coinbase-keys.json.bak` or `config.json.backup-1`), so check an old archive
  before sharing it, or delete it from the Backups page.
- **Rollback.** Restore a backup taken before the upgrade rather than starting
  an older build on the upgraded data
  ([steps](#roll-back-to-the-previous-release)). An older build reads the
  complete file as a partial override, so a fund you deleted that its root
  `config.json` still defines comes back.

---

## Orphan Gate: Releasing an Entry by Hand

A fund records its own stray (orphaned) sell orders in an orphan gate, saved in
`regime-state.json` under `position.orphanGate.orders` (`positionState.orphanGate`
in the code). Each entry names its candidate bodies: the bodies the order was
sized for. The entry blocks only those bodies (no new take-profit, no take-profit
replacement or re-pricing, no merge). Every other body keeps trading. Entries
release themselves once the order is confirmed closed with nothing sold; the
reconcile loop retries the cancel of a stray order that is still open.

One case needs an operator. A stray order **sold** part or all of its size while
no body owned it, and its size matched a body. That sale was never booked, so
the engine cannot tell how much of the body is left, and the entry stays. Its
hourly warning (`🚨 … Gated orphan … has N … executed`) names the order, the
quantity and the candidate bodies. To release it:

1. Drain the gateway, then stop the fund's engine, in the order given in
   [Routine upgrade](#routine-upgrade) (`pm2 stop critical-mass`, wait
   until it is stopped, then stop the engine). A running engine saves state
   periodically and would overwrite your edit.
2. On the exchange, confirm the stray order is closed and how much it sold.
3. In `data/<exchange>/<pair>/regime-state.json`, correct the affected body in
   `position.celestialBodies`: reduce `assetQty` by the quantity the stray order
   sold, and reduce `costBasis` in proportion
   (`costBasis × sold / assetQty`, using the values before the edit). If the
   sale emptied the body, remove it. With several candidate bodies, apply the
   sale to the body that actually held that asset.
4. In the same file, delete the entry `position.orphanGate.orders["<orderId>"]`.
   Delete `position.orphanGate` when no entries remain.
5. Check that the file is valid JSON, then start the engine, then the gateway.
   On start, the fund places the missing take-profits for the bodies it no
   longer holds.

Do not delete an entry whose order is still open on the exchange: the order can
still sell. Leave it, and the engine retries its cancel.

The hand edit corrects the body but does not book the stray order's sale: realized
P&L omits that sale, and the affected buys keep a small unconsumed remainder in
their consumption records. No supported route books such a sale onto a body (the
manual trade import handles trades made outside the engine, pairing a sell with a
recovery buy, not an engine body's sale).

If the warning instead says the order is not found and nothing is recorded as
executed, no body needs correcting: once the exchange confirms the order never
sold, do steps 1, 4 and 5 only.

---

## UpDown Price Source (Coinbase or Crypto.com)

UpDown can run on the Crypto.com index instead of Coinbase. The default is Coinbase,
and switching does not touch engines: do not stop or restart them. To switch, wait
for the Crypto.com candles to seed (the UpDown source control shows the archive and
candle status), then change the source in the UpDown dashboard. The switch archives
the scorecard and paper history to `data/updown/archive/source-<from>-<ts>/` and
starts fresh on the new source; trades, position, contract and app quotes are kept.
Start recording app quotes before the observation period (from an Up select
screenshot in Contract Setup, or typed in on the Up Dip panel; nothing is recorded
without **Record quote**). After about a week of recording and trading,
`node scripts/research-app-price-source.js` shows which venue the app's prices match.

The gateway writes `data/btc-feed/seconds-*.jsonl`, about 6.4 MB a day (about 190 MB at the 30-day limit). Scheduled and manual backups leave `data/btc-feed/` and `data/updown/archive/` out; only the recovery point taken automatically before a restore includes them.

---

## Hourly Snapshots Carry Placement Intents (v2.29.0)

Hourly fund-state snapshots now include each fund's `placement-intents.json`, so a
restored fund still refuses new placements until normal reconciliation resolves
an order POST whose outcome was unknown. Intents are safety metadata, not
accounting: a snapshot without the file never removes the destination's intents,
and restore merges snapshot and destination rows by intent id (a restore can add
blockers, never clear one). The intents file is staged in the same transaction
as the accounting files, so a failed restore rolls both back. Placement ownership
locks (`placement-intents.json.lock*`) are never captured or restored.

Snapshots taken before this change cannot recover intents. They are listed with
`placementIntentsCaptured: false`, and restoring one is refused (code
`placement-intents-not-captured`, before any engine stops) unless the request sets
`acceptMissingPlacementIntents: true`. Check the exchange for open or duplicate
orders on the fund before restarting it.

---

## Restores Reproduce Missing Fund Accounting State (v2.28.0)

Hourly fund snapshots and full archives now reproduce the presence or absence of
the accounting files listed below for each included fund. If a snapshot predates
a file, restore removes the newer
`manual-trades.json`, `fill-ledger.json`, `regime-state.json`, or `state.json`.
Missing `dry-run-state.json` is removed from the restored fund, so the fund starts
with no simulation.

`closed-trades.json` is retired (issue #2777), and so is `pending-corrective-buys.json`
(issue #3445): nothing reads or writes them, new snapshots and archives leave them
out, and restore never removes a copy on disk. Restoring an older backup that holds
one copies it back unchanged. An entry
order that only a closed-trade record could prove unbooked is now logged for
manual review at startup.

Only these accounting files for restored funds receive absence operations. Other
funds, rebuildable caches, and machine-local credentials are not removed. Full
archives still replace any non-excluded files they actually contain. The archive's
configured funds (including empty funds), plus fund directories carrying accounting
state after legacy layout translation, define its restored fund set. Hourly restore
affects only the selected fund.

Replacements and removals share one durable rollback transaction. Failure
or interrupted startup recovery restores previous bytes and permissions. New
journals use version 2; this build still recovers existing version 1 journals.
Finish recovery with this build before switching back to an older build that does
not understand version 2 journals.

### Recovery limits to check before restoring

Archive restore refuses symbolic links and unsafe member paths before
anything is replaced. Member names must be valid UTF-8; multi-disk ZIPs and
Unicode-path metadata that disagrees with the stored name are unsupported. Keep
the original archive and reconcile any such entries on an isolated copy before
retrying the restore.

These file replacements do not rewind orders or fills at the exchange. Hourly
snapshots made by this version capture `placement-intents.json` when present,
and full archives preserve it too. Older hourly snapshots lack that evidence and
cannot recover a lost fund's unresolved placement blockers; restoring one requires
the acknowledgement described above. Neither recovery path establishes the current
exchange outcome. Preserve available intent records and reconcile unresolved
submissions against the exchange before resuming trading; do not treat any
snapshot as proof of the current exchange state.
See [issue #1810](https://github.com/atomantic/critical-mass/issues/1810).

An interrupted DCA import is another recovery boundary. A pending
`.dca-import-journal.json` would replay newer accounting over an older restore, or
block the next fund start when the restored bytes differ, and a snapshot taken
under it would capture a partially published import without its journal. So
hourly snapshots refuse (`dca-import-pending`) while any configured fund has a
pending import, publishing and pruning nothing; hourly and full restores refuse
before stopping any engine when a fund they would restore has one; and a full
archive carrying a journal refuses (`archive-dca-import-pending`). Funds the
restore does not touch are not checked. Finish ordinary import recovery — start
the fund or retry the import — then retry. Preserve the journal and accounting
files; deleting the journal to bypass recovery is not a repair. Verify uncertain
recovery on an isolated copy before using it on a live fund
([issue #1809](https://github.com/atomantic/critical-mass/issues/1809)).

---

## Rollback Over Newer Trading Data Is Not Supported (v2.28.0)

Running an older Critical Mass build over trading data written by a newer one is
**unsupported**. Some fields change meaning between releases (for example the fill
ledger's `consumedBy` and `bodyBookedSize` markers, first shipped in v2.26.0, and the
UpDown paper book's `contractSizeBtc`). An older build keeps those fields but does
not maintain them, so a later re-upgrade would misread what it left behind: sold
quantity counted as held again, booked fills treated as unbooked, paper P&L rescaled
twice.

`fill-ledger.json` rows and `updown-state.json` now carry a `formatVersion`. A build
that finds a version newer than it understands refuses to start with a "written by a
newer build" error and leaves the file untouched (a live ledger reload keeps its
in-memory state instead). Files with no version are treated as the oldest format and
load normally.

To roll back, restore a backup taken **before** the upgrade rather than pointing the
older image at the current `data/` directory. Builds older than this change cannot
check the marker, so the guard only protects rollbacks from this release onward.
See [Roll back to the previous release](#roll-back-to-the-previous-release) for
the commands.

---

## Dry-Run State Storage

Dry-run simulation state is stored per fund at `data/<exchange>/<pair>/dry-run-state.json` (written atomically via `atomicWriteSync`, included in backups and restores, and preserved on mounted Docker/Umbrel volumes). Legacy root `dry-run-state.json` is no longer imported automatically on startup — `src/config/layout-preflight.js` refuses startup (exit code `78`) if it is present; use the [v3.1.0 bridge](#minimum-data-layout-v310) to migrate legacy installs first.

### Resuming a simulation

A saved simulation resumes however old it is, including one recovered from a
full archive or an hourly snapshot. A file the loader cannot use (unreadable,
unrecognized version, or no `savedAt` timestamp) is renamed aside and a fresh
simulation starts. See `src/engine/dry-run-state.js` and
`src/regime/regime-state-persistence.js`.

---

## Multi-Pair Fund Layout & Legacy Archive Restore

Per-fund state lives under `data/<exchange>/<pair>/` (`state.json`, `regime-state.json`, `fill-ledger.json`, `transactions.tsv`, `chart-data-buffer.json`, `optimizer-cache.json`, `pending-corrective-buys.json`, `regime-engine-running.json`, `dry-run-state.json`, `manual-trades.json`, `placement-intents.json`; older installs may also hold a retired `closed-trades.json`). Exchange-scoped context (`long-term-candles-*.json`, `*price-cache-*.json`, `<exchange>-keys.json`) stays at `data/<exchange>/` or `data/`.

Live startup layout migration (`pair-migration.js`) has been removed; installs still using pre-multi-pair `data/<exchange>/` per-fund files are refused at startup (`src/config/layout-preflight.js`, exit `78`) and must bridge through [v3.1.0](#minimum-data-layout-v310).

After starting the gateway, inspect fund readiness in the dashboard or `GET /api/health`: `funds.<exchange>.<pair>.startup` exposes `starting`, `retrying`, or `blocked` starts (see [Gateway health](docs/pm2-architecture.md#gateway-health-get-apihealth)).

### Restoring an archive taken before multi-pair (v2.19.3)

Backup archives store data files at the paths they had on the source machine, so an archive taken before v2.19.3 holds per-fund files at `data/<exchange>/`. Restore **translates the archive into the per-fund layout while staged**, before writing any destination file:

- Per-fund files at `<exchange>/` are relocated into `<exchange>/<pair>/` so recovery lands where `resolveFundDataDir` reads it.
- The pair comes from the archive's configuration manifest when present, or this machine's default fund for a manifest-less data-only restore.
- If neither names a fund for an exchange the archive carries, restore is **refused before touching any destination** (`legacy-layout-unresolvable-pair`). Configure the fund, then retry.
- Translation is part of the same atomic rollback transaction as every other replacement.
- An archive holding both an exchange-level and a per-fund copy of `state.json`, `regime-state.json`, `fill-ledger.json`, `closed-trades.json`, `manual-trades.json` or `placement-intents.json` is refused before stopping engines, even when the two are identical. Preserve both, reconcile them (including unresolved submissions in `placement-intents.json` against the exchange) and prepare one verified per-fund file before restoring.
- For any other per-fund file held at both levels (`transactions.tsv`, `chart-data-buffer.json`, `optimizer-cache.json`, `pending-corrective-buys.json`, `regime-engine-running.json`, `dry-run-state.json`; releases v2.19.3 to v2.24.1 could back up two copies of `transactions.tsv`), the fund's copy stays active and the exchange-level copy is restored beside it as `<exchange>/<pair>/<name>.exchange-level`. The startup check ignores that name and the two are not merged. (`regime-engine-running.json` is process state, so restore still never writes the fund's own copy of it.) If the archive already holds a file of that name, or this machine holds one with different contents (saved by an earlier restore), restore is refused with no files changed; move the saved file elsewhere and retry.

### Notes on multi-pair funds

- Single-fund exchanges keep working with the legacy flat config format (`exchanges.coinbase.productId`, `.regime`); adding a second fund converts the exchange block to the nested `pairs` map.
- Fund routes require `?pair=<PAIR>`; omitting it returns HTTP 400 (`pair is required`).
- API keys are shared by every fund on an exchange; changing or deleting keys affects the whole exchange. All funds on an exchange share one engine PM2 process.

---

## Backup Archives Carry Their Configuration (v2.24.1)

**Affects anyone restoring a backup onto a different machine or a fresh clone.**

### What changed

- Archives now contain **`backup-manifest.json`**: a versioned, schema-allowlisted snapshot of the *effective* non-secret configuration — every configured pair identity, its capital settings and its full regime (strategy) block, already materialized so it depends on no base file.
- Restore validates the manifest, applies it to **the destination's** configuration, and verifies in memory that loading the result reproduces the archived funds — all **before** a single destination file is written.
- Secrets never enter the manifest: `notifications` (Telegram bot token) and `sentinel` (AI classification credentials) are excluded by allowlist, and a restore leaves the destination's own copies of both untouched. API keys (`*-keys.json`) are excluded from the archive as before.
- The restore confirmation screen (**Backups** in the top navigation bar, `/backups`) shows a pre-flight compatibility report listing exactly which funds the archive would restore.

### Restoring an OLD archive (taken before this release)

Old archives have no manifest, so they cannot be made portable on their own. Restore refuses them by default rather than silently letting the destination's defaults win. You have two options:

**Oldest flat-layout archives are translated.** Archives with accounting files
directly at the data root (`state.json`, `transactions.tsv`, `optimizer-cache.json`,
`btc-price-cache*.json`) predate exchange namespacing. Restore maps that root to
`coinbase`, places per-fund files in `coinbase/<pair>/` (the pair comes from
`legacyBaseConfig` when supplied, otherwise this machine's coinbase fund), and
leaves no root file behind to block the next startup. The restore confirmation
screen notes that legacy data files will move into the per-fund layout. Restore refuses, before writing anything, when
no coinbase fund can be resolved or when the archive carries two differing
generations of the same file (for example a root `state.json` and a different
`coinbase/<pair>/state.json`); remove the stale copy from the archive and retry.

1. **Recommended — supply the source machine's base config.** Copy the *source* install's root `config.json` and pass it to the restore API as `legacyBaseConfig`:

   ```bash
   curl -X POST http://localhost:5570/api/backups/backup-2026-01-01T00-00-00.zip/restore \
     -H "Authorization: Bearer $OPERATOR_PASSWORD" \
     -H 'Content-Type: application/json' \
     -d "{\"legacyBaseConfig\": $(cat /path/to/source/config.json)}"
   ```

   Set `OPERATOR_PASSWORD` to your operator password in your local shell first (and use your configured gateway URL if it differs). The archive's stored override is merged onto that base to recover what the source machine actually ran.

2. **Data-only restore.** Click **Restore Data Only** in the restore dialog, which appears for legacy archives (or send `{"acceptLegacyWithoutBase": true}`). Your state files are recovered, but **you must configure the destination's funds yourself** so their pair identities match the restored state directories.

Archives with a supported manifest need neither step.

### Manifest and configuration compatibility

Restore rejects an archive with an unsupported **manifest version** before changing any destination files. For a newer manifest, upgrade to a release that supports that version. For an older manifest, use a release that supports it and follow that release’s upgrade steps after restoring. For archives without a manifest, use the legacy restore steps above.

Inside the manifest, the configuration snapshot carries **two** markers, and they answer different questions:

| Marker | Meaning | Bump it when |
| --- | --- | --- |
| `version` (`CONFIG_SNAPSHOT_VERSION`) | The snapshot's *shape*. A mismatch is fatal — the reader cannot interpret the payload at all. | A field is removed, retyped, or moved in a way that prevents cross-build restore. |
| `fieldRevision` (`CONFIG_SNAPSHOT_FIELD_REVISION`) | Snapshot allowlist size plus two per retired field. | A field is **added** to `DEFAULTS`, `REGIME_DEFAULTS` or `GLOBAL_DEFAULTS`, or retired with a backward-compatible reader migration. |

Additions and backward-compatible field retirements advance the field revision. Reserve snapshot version changes for incompatible changes.

When both builds support the manifest and snapshot versions, the field revision allows cross-build restores in both directions:

- **Older archive → newer build.** The reader restores supported fields and discards any known retired fields.
- **Newer archive → older build** (the multi-machine and rollback cases). Because the archive's field revision is strictly greater than the running build's, a setting the build has no concept of is **ignored rather than fatal**: it is dropped from the reconstructed configuration, the machine keeps its own default for it, and the restore dialog lists the dropped settings as a pre-restore warning (`droppedFields`). The restore itself proceeds. Upgrade the destination first if you need those settings applied.

Tolerance stops at the allowlist: a dropped field is **never** written to `data/config.json`, so a crafted archive still cannot smuggle a credential in through an unknown key. At an equal or older field revision an unknown key remains a hard rejection, as before.

---
