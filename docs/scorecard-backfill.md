# Scorecard historical replay

Run `node scripts/backfill-scorecard.js --from YYYY-MM-DD --to YYYY-MM-DD`
for a dry run. It computes and validates replay records and existing daily
history without writing anything. Add `--apply` to explicitly publish them.
`--step 5` controls minutes between predictions.

The replay reads Coinbase candle caches, so `--apply` refuses (exit 1) unless
`global.updown.priceSource` is `coinbase`; a dry run is never blocked. Every
record it publishes carries `priceSource: 'coinbase'`. After a switch to
Crypto.com the scorecard directory is archived and starts empty, so a replay
would mix venues and is not allowed.

Adaptive weights learn from directional indicator scores at matching horizons
even when the composite signal skips the trade. The live windows are 1m, 5m,
15m and 1h. The replay uses 5m, 15m and 1h because its source file has 5m
candles. The dashboard's prediction and accuracy totals count published Up
calls. Legacy multi-timeframe outcome rows contribute only their matching
timeframe to adaptive training.

The live contract scorecard uses the BTC marks from the active `priceSource`
(Coinbase by default, or Crypto.com when selected; see `src/updown/updown-service.js`
and `src/updown/scorecard.js`) as a proxy for the app's contract index. It records
the first observed bound touch and closes those listing terms through expiry, or
settles against a fresh expiry mark. It compares proceeds after the app fee with
the modeled entry cost. Recovery can use retained journal prices and ticks
received during startup. A feed gap can hide touches between observed marks.

UpDown's BTC charts fetch candles from `GET /api/updown/candles`
(`src/routes/updown-routes.js`, consumed by `admin/src/components/updown/PriceChart.jsx`),
which serves the active `priceSource`.

UpDown keeps only the newest 30 daily journals (`SCORECARD_RETENTION_DAYS` in
`src/updown/scorecard.js`) and prunes the rest at every start and daily. The
script therefore clamps `--from` to the oldest retained UTC day (today and the
previous 29) and prints when it does; older days would be deleted on the next
UpDown start. A rerun after such a prune treats completed manifest days older
than the window as satisfied rather than failing with "Completed backfill day is
missing records".

The script coordinates with live UpDown writers via the scorecard maintenance
lock, and reports its mode, lock path and resume manifest. Apply refuses a busy
lock; retry after the current writer finishes. Live appends wait up to two minutes
while publication holds the lock, then append to the newly published daily file;
an append that times out, or is still waiting when UpDown stops for a full
archive backup, a restore or a restart, is dropped and marks the scorecard
journal unhealthy. Hourly fund-state snapshots leave UpDown running.
Retention pruning skips a busy lock after a few seconds and retries daily; UpDown
startup waits up to two minutes for publication before loading history; if a
replay publishes for longer than that, restart UpDown once it completes.

Each day is staged beside its destination, flushed, validated and renamed
atomically. The original bytes are retained in a hidden `.backfill-*.backup`
file before replacement. Hidden `.backfill-*.manifest.json` files record completed
days, keyed by the generated replay contents. Rerunning the same command and
candle inputs resumes those days without duplicates. If interruption happens
between a day replacement and its manifest update, semantic record keys make
that day safe to retry. Changing replay inputs starts a separate manifest.
These backup and manifest files are not daily journals and are not automatically
pruned; retain them until the replay has been checked.

An interrupted process can leave `.maintenance-lock/` and hidden staging files.
During normal operation, a lock older than 5 seconds is reclaimed and logged
when its recorded PID is no longer running. The gateway logs the lock path and
owner when a journal write or prune gives up waiting. After all writers and replay
processes have stopped, a full native or Docker start clears the lock. Inspect
any staging files left by an interrupted replay before resuming it. Malformed
daily history blocks replay. Repair or restore it while all engines are stopped
before retrying.
