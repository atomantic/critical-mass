# PM2 Process Architecture

## Overview

Production runs a thin API gateway and three isolated engine processes. The gateway serves the built admin UI.
PM2 supervises them on native installs. The container image has no PM2; there
[`scripts/container-supervisor.js`](#container-supervisor) applies the same `ecosystem.config.cjs` settings.

```
┌───────────────────────────────────────────────────┐
│   critical-mass (:5570)                           │  API gateway, realtime hub, admin UI,
│   server.js                                       │  UpDown, Sentinel, Arbitrage, backup, notifier
└────────┬──────────────────┬──────────────────┬────┘
      IPC WS             IPC WS             IPC WS
         │                  │                  │
┌────────┴────────┐ ┌───────┴─────────┐ ┌──────┴──────────┐
│ cm-coinbase     │ │ cm-gemini       │ │ cm-cryptocom    │
│ IPC :5572       │ │ IPC :5573       │ │ IPC :5574       │
└─────────────────┘ └─────────────────┘ └─────────────────┘
  All three run engines/exchange-engine.js (regime engines, market data,
  chart buffers, exchange WebSockets) scoped by EXCHANGE_NAME.
```

## IPC Layer (`src/ipc/`)

| File | Purpose |
|---|---|
| `ipc-protocol.js` | Message types, serialization, UUID correlation |
| `ws-server.js` | Owned RFC 6455 loopback WebSocket server (handshake, framing, close handshake, `verifyClient` hook) |
| `ipc-server.js` | WS server for engine processes (request/response, Origin and secret refusal) |
| `ipc-client.js` | WS client for gateway (auto-reconnect, backoff) over Node's global `WebSocket` |
| `realtime-proxy.js` | Engine-side stand-in for the gateway realtime bus, forwarding over IPC |
| `status-demand.js` | How much of a fund's `regime:status` the gateway needs: every second, on change, or nothing |
| `ipc-secret.js` | Shared secret that the gateway and every engine read from `CRITICAL_MASS_IPC_SECRET` or `<data dir>/ipc-secret` |
| `regime-ipc-handlers.js` | Engine-side `regime:*` request handlers registered on the engine's IPC server |

IPC listens only on loopback and accepts process clients only. Every WebSocket
upgrade containing an `Origin` header is rejected before connection admission,
including same-origin, `null`, and empty values. The gateway IPC client sends no
Origin header. Every engine process uses this shared server gate; loopback
binding alone does not prevent browser access.

Admission also requires the shared IPC secret in the `x-critical-mass-ipc-secret`
header. The secret is `CRITICAL_MASS_IPC_SECRET` when set, otherwise a 0600 file
at `<data dir>/ipc-secret`; whichever process needs it first creates the file, and
`src/ipc/ipc-secret.js` compares it in constant time. A connection without the
matching header is refused, so a local process that is not the gateway or an
engine cannot drive manual trades or config updates.

Requests are not limited by count: the gateway is each engine's only client, on
loopback, so a Stop is never refused behind slow status reads. Client deadlines
bound pending replies, and the byte caps below bound memory. Config updates
receive correlated acknowledgements. Engine lock/reentrancy rules apply as usual.

Each engine bounds queued event output (broadcasts and held-event replay) to
**8 MiB per IPC peer**, including the next UTF-8 message and its WebSocket frame
header; bytes of queued replies do not count. A peer that would exceed it is
terminated immediately so the gateway can reconnect; healthy peers and producers
continue independently. RPC responses and refusals answer a request the gateway
is waiting on, so they get a separate ceiling: one may be up to the 100 MiB wire
limit and may queue behind a full event backlog. A response that does not fit is
replaced by an error response for that request alone (too large, or queue full,
retry); the peer is terminated only when even that error cannot be queued. PONG
is always queued.

The gateway client pings each engine every 10 seconds. Any inbound frame counts
as liveness; after two unanswered pings (about 30 seconds of silence) the socket
is terminated and reconnected, which raises `ENGINE_DOWN`. An upgrade that has
not completed within 10 seconds is abandoned and retried by the same backoff.
Pending send callbacks and shutdown flushes settle on disconnect or error. Events
remain best effort: acceptance into a socket is not an acknowledgement from the
gateway. A `hold:true` trade event refused by every peer stays in the existing
200-event disconnected hold (oldest dropped first); replay keeps its unaccepted
tail for the next subscribing gateway. A single frame larger than 8 MiB is
dropped with a diagnostic because it can never be replayed within the bound. The hold is bounded by event count, not bytes.

## Admin realtime bus (`src/gateway/realtime-bus.js`)

The admin UI receives live events over one WebSocket per tab at `/realtime` on
every gateway listener (primary, extra hosts and late Tailscale binds), using the
same RFC 6455 code as IPC. The upgrade is refused with 401 unless it carries an
operator session cookie or bearer password and, when an `Origin` header is
present, that origin is the gateway itself or an entry in `CORS_ORIGINS` (same rule as session-cookie
mutations); it is refused with 503 while the gateway drains. Frames are JSON:
the server sends `{t:'open', id, pingInterval, pingTimeout}` and then
`{t:'event', e, p}` and `{t:'ping'}`; the client sends `{t:'sub'|'unsub', r}`
for the `coinbase`/`gemini`/`cryptocom`/`updown`/`sentinel`/`arbitrage`/`btc-feed` rooms plus dynamic `regime:status:all` and `regime:status:<exchange>:<pair>` rooms,
`{t:'event', e, p}` for log viewer commands, and `{t:'pong'}`. A client that misses
a heartbeat for 20 seconds is dropped. A password change closes every
connection; shutdown closes them with 1001. `admin/src/lib/realtime.js` is the
client: shared subscriptions re-sent after every reconnect, events queued while
disconnected, and 1–30 second exponential backoff.

The full `regime:status` is built only for a fund somebody is watching. The
gateway sends each engine a `status-demand` message on every IPC connect and
whenever its browsers or their `regime:status:*` rooms change. On its 1 Hz tick an
engine then does one of three things per fund (`src/ipc/status-demand.js`):

- a browser is in the fund's room or in `regime:status:all`: push the full status;
- browsers are connected, but none watches the fund: push it only when its
  lifecycle, orders or position change, which is what `regime:state` and
  `regime:changed` are derived from;
- no browser is connected: push nothing.

When a fund moves into one of the first two cases, or the gateway reconnects while it
is in one, the engine pushes that fund at once instead of at the next tick. An engine
whose gateway has sent no demand streams everything. The chart buffer is sampled every
second in all cases, and the Coinbase engine keeps sending
`{exchange, pair, market: {lastPrice, volume24h}}` for its default BTC pair, which the gateway's BTC candle cache reads.

## BTC 1s feed (`src/btc-feed/`)

The gateway itself opens three public market sockets, without keys and whatever
funds are open: Coinbase `BTC-USD` trades, the Crypto.com `BTCUSD-INDEX` and the
Crypto.com `BTC_USD` trade stream (`src/btc-feed/trade-client.js`).
Trades become 1s bars held in memory for an hour, with volume by aggressor (the
Coinbase feed converts the maker side it receives). Only an accepted trade or value counts as
liveness: a source silent for 30 seconds is replaced, at most once a minute. The
`BTC_USD` snapshot replayed on every (re)connect is not: a trade counts only if it is
newer than any seen and at most 2s old, so a replay neither refreshes the last price
nor ends a trade outage.
`GET /api/btc-feed/seconds` and the `btc-feed` room serve the UpDown 1s chart.
Completed 1m index bars are appended to `data/btc-feed/index-YYYY-MM-DD.jsonl`
(UTC, not pruned); full backups and restores pause that writer. Only a minute seen
from within 2s of its open to within 2s of its end, with no silence over 5s, is
written, so a reconnect never records a minute cut short, holed or joined late. The Up dip paper books and contract panel
read the index. The Crypto.com candle seed reads these files back only as far as its
intraday timeframes reach (about 10 days), not the 1d seed's year.

`src/btc-feed/second-recorder.js` appends one line per second, `{t, coinbase, index, btcUsd}`,
to `data/btc-feed/seconds-YYYY-MM-DD.jsonl` (30-day retention; also paused by
backup and restore). A day's file is about 6.4 MB, so about 190 MB at 30 days. Backup exclusions for
these files are listed in [UPGRADE.md](../UPGRADE.md#updown-price-source-coinbase-or-cryptocom). `scripts/research-app-price-source.js` reads these files and
the 1m candles, read-only, to report which venue the app's fills and quotes match.

UpDown reads one price source, `global.updown.priceSource` (`coinbase` default, or
`cryptocom`), through `src/updown/price-source.js` and `updown-service.js`. The
active source drives the signal, scorecard, perp paper book, trade-log prices,
status and health. A stale selected source pauses UpDown with no fallback to the
other. Crypto.com candles come from `src/updown/cryptocom-candles.js` (index OHLC,
BTC_USD trade volume, `substitute`-flagged BTC_USD minutes where the index is thin).
It is the only Crypto.com candle engine: the Up dip books and contract panel read the
same bars, each 1m bar also carrying Coinbase's extremes as a second witness.
`data/updown-state.json` is format v2 and stamped with the source; a stamp/setting
mismatch or an unreadable setting holds UpDown paused. `PUT /api/updown/config`
archives the scorecard directory and paper sections to
`data/updown/archive/source-<from>-<ts>/`, then runs on the new source. Nothing in the feed reaches an engine or an order.

## Engine Processes (`engines/`)

All three PM2 processes run `engines/exchange-engine.js` (a shim over
`src/engine/engine-main.js`, which holds the engine body) with
`EXCHANGE_NAME` and `EXCHANGE_IPC_PORT` set from `src/config/exchanges.js`.
Each runs the regime engine, market data service, and chart buffer.

| Exchange | PM2 process | Exchange setting | IPC port |
|---|---|---|---|
| Coinbase | `critical-mass-coinbase` | `coinbase` (standalone default) | 5572 |
| Gemini | `critical-mass-gemini` | `gemini` | 5573 |
| Crypto.com | `critical-mass-cryptocom` | `cryptocom` | 5574 |

## Restore recovery at startup

Before the gateway or any exchange engine loads persisted funds, its synchronous
restore guard acquires cross-process ownership of the shared data directory.
Ownership covers reading the journal, applying or rolling back files, and retiring
the journal, originals and temporary replacements. Contending starters wait up to
5 seconds, then exit without loading state so the supervisor can retry. After
ownership transfers, each starter reads the journal again; a completed recovery
cannot be replayed from another starter's stale snapshot.

Ownership atomically publishes a populated `.restore-owner-lock` directory from
a unique `.restore-owner-*` candidate. Retirement removes only the observed
owner identity and then the empty directory; it cannot remove a new owner. Only a
process confirmed dead by the operating system can have its identity reclaimed. A live owner, including a conservatively treated reused PID,
is never displaced by elapsed time. Do not delete live ownership markers or
recovery artifacts to bypass a startup refusal. Corrupt ownership markers and
unusable or unsupported journals block startup for operator investigation. These
coordination identities are excluded from backup archives and restore payloads.
Restore maintenance still quiesces writers before application; filesystem
ownership does not replace that writer drain.

## Gateway Routing

- Regime/exchange routes → IPC proxy via `exchangeIPCMap` (per-exchange routing)
- Manual and scheduled backups → share `runBackup` and the restore maintenance lock:
  - **In-place engine fence:** live funds quiesce without stopping engines (`src/engine/engine-locks.js`). New accounting writers park before taking a lock while in-flight writers finish within a bounded wait and flush one file generation; websockets, market data, and resting orders stay live, and parked writers are skipped by the process-wide pending-write drain.
  - **Gateway writers & standalone services:** standalone market-data services of stopped funds (which write no fund files) and all registered `GATEWAY_FEATURES` writers (`btc-feed`, `updown`, `up-dip`, `sentinel`, `arbitrage`) pause and drain before copy, then resume in order (standalone restart failures are surfaced in UI warnings and retried with backoff).
  - **Ownerless-pause protection:** if gateway IPC closes or the maintenance window expires before `engine:backup-resume`, the engine self-resumes via `src/engine/engine-backup-window.js`. Backup/restore handlers stay tracked for shutdown but are excluded from their own pending-write drain.
  - **Durability:** full archives and hourly fund-state snapshots flush copied bytes, manifests, and publication directories (`src/storage/fsync-dir.js`) before reporting success or pruning older recovery points; quiescence or flush failure aborts without pruning and reopens fences immediately.
- Settings restore → opens restore maintenance (`src/backup/restore-maintenance.js`, 503s mutating `/api` requests) and sends `stop-all` to every **configured** engine in parallel:
  - **Engine teardown:** each engine joins accepted IPC commands, cancels automatic starts, stops standalone market-data services, stops regime producers, joins tracked writers, flushes final state/ledgers, and retires chart-buffer timers/caches before acknowledging `{ success: true, stopped: [...] }`. Reads and config updates are refused during restore, and restored funds remain stopped until explicitly started.
  - **Strict quiesce gate:** any rejection, timeout, disconnect, or malformed reply blocks restore (HTTP 409, `code: writers-not-quiesced`) with zero destination writes; `POST` body `{ "force": true }` overrides for an already-dead engine.
  - **Gateway feature writers:** all registered `GATEWAY_FEATURES` writers (`btc-feed`, `updown`, `up-dip`, `sentinel`, `arbitrage`, via `createGatewayWriters(..., { reloadOnResume: true })` in `src/gateway/gateway-app.js`) pause before the copy and resume/reload restored state afterwards.
- Realtime bus events → forwarded via IPC clients

## Gateway health (`GET /api/health`)

Aggregation lives in `src/gateway/runtime-health.js`. The gateway enumerates `getConfiguredFunds()` and sends an explicit pair-scoped `regime:status` request (3 s timeout) per fund, unwraps the `{ success, running, status }` envelope and reads `status.health.mode`. The response keeps `engines.<name>` summaries and adds `funds.<exchange>.<pair>` (`status`, `mode`, `reason`, `isRunning`, `required`). A fund is **required** when it is meant to be trading: a regime fund whose running flag is set (`shouldAutoResumeRegime`, the flag Start sets and Stop clears; `getRequiredFunds()` in `src/config/config-utils.js` ignores legacy Simple DCA `enabled: true`).

| Fund status | Source | Roll-up |
|---|---|---|
| `ok` | mode `ACTIVE` | healthy |
| `stopped` | mode `STOPPED` | visible, **not** an outage |
| `safe` / `auth_denied` | mode `SAFE` / `AUTH_DENIED` | `degraded` |
| `error` | `success:false`, missing `status`, malformed reply, unknown mode, IPC rejection, startup `starting` / `retrying` / `blocked` | `degraded` |
| `timeout` / `unreachable` | probe timeout / IPC not connected | `degraded` |

An exchange summary shows its worst required fund (failure > ok > stopped). Failures of funds that are not required, exchanges with no configured funds (`unconfigured`) and exchanges with no required fund do not degrade the roll-up. A stopped regime fund (no running flag) is visible as `stopped` and is not an outage. Among registered `GATEWAY_FEATURES` (`src/gateway/gateway-features.js`), UpDown is `ok` when running with a fresh price and no price-source hold, `degraded` when running with `priceFresh:false` (`priceAgeMs` is exposed) or held on `source-mismatch` / `setting-unreadable` (reported in `reason`), `stopped` otherwise (optional); Sentinel is `degraded` on `unavailable`/`degraded` feeds; `btc-feed` and `arbitrage` opt out of the health roll-up (`health: () => null`). Overall `status` is `degraded` if any required service fails and `critical` when every required service is down or stopped and at least one failed.

Fund health and the selected exchange summary retain `startup` (`state`, `error`, `nextRetryAt`), or `null` when supervision is unavailable. A pending or failed start reports `error` with a startup reason and `isRunning:false`, even when the engine synthesizes `STOPPED` health or exposes an `ACTIVE` object before initialization finishes. This keeps auto-resume failures visible until a successful retry or an intentional stop; normal supervised `running` / `stopped` states still follow the engine's health mode.

## PM2 Config

Native installs and Docker both start every production app defined in `ecosystem.config.cjs`; Docker always disables the development UI. The ecosystem builds the engine apps and gateway IPC settings from `src/config/exchanges.js`, sets `max_memory_restart: "4G"`, and configures `stop_exit_codes: [78]` (`STARTUP_REFUSED_EXIT_CODE` in `ecosystem.config.cjs`, the same value as `EXIT_STARTUP_REFUSED` in `src/config/layout-preflight.js`) so permanent startup refusals stay stopped instead of crash-looping. Set `CRITICAL_MASS_DEV_UI=1` and select `--only critical-mass-ui` to run the development UI separately under PM2.

Native npm lifecycle commands use `scripts/pm2-stack.js`. They wait for the
gateway stop command and verify its stopped state before stopping any engine.
Start/restart recreates the stack to refresh environment settings, submits engine
starts before the gateway, and saves only when the gateway and every engine report online. This
PM2 status check confirms process startup. Check funds and migrations on the
dashboard after running `npm run upgrade` for native installs. See
[Routine upgrade](../UPGRADE.md#routine-upgrade). Stop failures abort the
sequence, and unrelated PM2 processes are left untouched.

## Container supervisor

`docker-entrypoint.sh` execs `scripts/container-supervisor.js`, which uses only
Node's standard library. `tini` is PID 1 in the image (`ENTRYPOINT` in the
`Dockerfile`): it forwards signals to the supervisor and reaps orphaned processes,
which Node.js does not do. The supervisor also handles signals correctly when it is
PID 1 itself.

- **Start:** the engines, then the gateway, each in its own process group so Ctrl+C
  in an attached terminal reaches only the supervisor. Undefined `env` entries are
  left out, and `CRITICAL_MASS_SUPERVISOR=1` is added.
- **Restart rules:** exit code 78 leaves the process `stopped`. Any other unrequested
  exit restarts it after `restart_delay`. After `max_restarts` exits in a row that each
  came within `min_uptime` it is `errored` and stays down; a run of at least
  `min_uptime` resets the count. PM2 differs here: it stops counting once a process is
  `min_uptime × max_restarts` old, so on a native install an older process is retried forever.
  A process above `max_memory_restart` (`VmRSS`, checked every 30 s) gets a graceful restart.
- **Gateway restart:** `POST /api/gateway/restart` sends `{ type: 'restart' }` over the
  gateway's IPC channel to the supervisor. It restarts only the gateway, does not count
  toward `max_restarts`, and leaves the engines running. Without `CRITICAL_MASS_SUPERVISOR=1`
  the route uses `pm2 describe` and `pm2 restart`.
- **Logs:** output lines go to each app's `out_file` / `error_file` with a timestamp, and to
  the container's stdout and stderr for `docker logs`. If Docker stops reading, at most about
  1 MB waits in memory and further lines go only to the files. A log file that cannot be written
  (a full disk) is reported once and never stops a process.
- **Status:** each state change rewrites `/tmp/critical-mass-supervisor-status.json`
  (`CRITICAL_MASS_SUPERVISOR_STATUS_FILE` overrides the path): name, status, pid, restarts and
  start time per app, never `env`.

**When processes are down.** The container stays up while any process runs or is waiting to
restart, so engines keep managing their orders without a gateway. The `HEALTHCHECK` covers only
the gateway and marks the container `unhealthy`; Docker does not restart it for that. The gateway's
engine-down alert covers a missing engine. When every process is `stopped` or `errored`, the
supervisor exits with code 2, as `pm2-runtime` did, and the restart policy (`unless-stopped` in
`docker-compose.yml`, `on-failure` on Umbrel) starts the container again. Staying up instead would
leave a transient fault unrecovered; a permanent startup refusal writes nothing, so repeating it is
harmless and ends when the operator fixes the cause.

## Development topology

`npm run dev` (`scripts/dev.js`) supervises only two children: the gateway (`server.js`) and the Vite UI. The engines are separate processes that the gateway connects to as IPC clients (PM2 processes in a live install, direct Node processes in development); with none running, regime commands return HTTP 503 (`Engine unavailable: IPC not connected`). If a live install runs on the same machine, first set different ports in the `.env` file in the development checkout (`PORT`, `COINBASE_IPC_PORT`, `GEMINI_IPC_PORT`, and `CRYPTOCOM_IPC_PORT`). Start each engine you need directly with Node, in its own terminal (`EXCHANGE_NAME=coinbase node engines/exchange-engine.js`, or `gemini` or `cryptocom` for the other engines), then run `npm run dev` in another terminal, and stop each development engine with Ctrl+C when finished. Do not run the PM2 commands for the `critical-mass-*` engines from a second checkout: PM2 matches processes by name, so they would restart or delete the live engines. Engines auto-resume configured funds, so use a separate development configuration with stopped or dry-run funds.

## Gateway startup order

The gateway binds every HTTP listener (`bindGatewayListeners` in
`src/gateway/gateway-listen.js`) before it starts anything with side effects: engine
IPC connections, `candleCache.seedAll()`, all registered `GATEWAY_FEATURES` (`btc-feed`,
`updown`, `sentinel`, `arbitrage`), the notifier, `src/backup/backup-scheduler.js`, and
`src/gateway/log-rotator.js`. A port another gateway already owns
therefore exits with code 1 and a single `failed to bind` log line, with no
state file rewritten, no engine attached and no notification
sent — the gateway-side counterpart of the engines' IPC-bind-first rule
(issue #816). Routes and services are constructed before the bind so a request
admitted immediately afterwards finds them. `tests/gateway-startup-order.test.js`
runs the production start block against that contract.

## Gateway shutdown grace period

The gateway handles SIGTERM and SIGINT through one drain coordinator. It stops
admitting HTTP requests and realtime client commands, cancels the backup timer,
and stops the local producers (all registered `GATEWAY_FEATURES`: independent features in registration order, then the Up-dip consumers, then `btc-feed`; plus log tails. `candleCache` and `logRotator` stop just before, with the schedules), which save their own
state, before it waits for accepted request handlers. A
deadline exit therefore never skips the producers' final save, and UpDown's startup
lock wait, which only its stop cancels, cannot hold the drain. Producers are stopped
again after the drain in case drained work restarted one. A failed teardown step
(a producer that cannot persist, an IPC disconnect) is reported and exits 1, but
every later step, the drain and the notifier included, still runs. While a restore
holds the maintenance lock it owns the feature writers (and keeps them stopped after
an incomplete rollback), so shutdown leaves them alone rather than persisting
pre-restore memory over restored files. An aborted HTTP client does not cancel the
handler's ownership.
The 30-second deadline still applies to a job that never finishes.
IPC remains connected through that drain. IPC then disconnects, so an engine
event raised from here on is held by the engine for the next gateway instead of
reaching a notifier that has stopped listening; queued and already-sending
Telegram notifications settle before the realtime bus and every HTTP listener close.

Engines hold `trade:event` frames (fills, TP placements, SAFE-mode and fault
alerts) broadcast while no gateway is connected — an engine boot that finishes
before the gateway's reconnect backoff, or a gateway restart — and replay them
in order when the next gateway subscribes on connect (`MSG_TYPE.SUBSCRIBE`). The
hold is in memory and keeps the newest 200 events (`MAX_HELD_EVENTS` in
`src/ipc/ipc-server.js`); an engine exit discards it. An older gateway never
subscribes and an older engine ignores the subscription, so mixed versions keep
the previous drop-while-disconnected behavior.

The internal deadline is **30 seconds** (`SHUTDOWN_TIMEOUT_MS` in
`src/gateway/gateway-shutdown.js`). Deadline expiry or a teardown failure exits with code
1; it does not clear placement intents or other durable trading recovery state.
Repeated signals share the same drain and deadline. Normal completion exits 0.

The gateway's `kill_timeout` is **35000 ms** in `ecosystem.config.cjs`. Keep any
supervisor/container stop grace longer than that. The supplied Docker Compose
configuration uses `stop_grace_period: 70s` (see
[Docker ordered stop](#docker-ordered-stop)); standalone Docker runs need
`docker stop --time 70`. For an ordered whole-stack
restart, drain the gateway before stopping exchange engine processes so admitted
IPC operations can finish; stopping all engines simultaneously cannot provide
that dependency guarantee. The exchange engines (`critical-mass-coinbase`, `-gemini`, `-cryptocom`) set
`kill_timeout: 25000` (`ENGINE_KILL_TIMEOUT_MS`), above their 22 s in-process
force-exit watchdog (`SHUTDOWN_WATCHDOG_MS` in `src/engine/engine-main.js`). The watchdog
covers the bounded pre-stop steps in `src/engine/engine-shutdown.js` (IPC drain 3 s, fund-start and
market-data-start joins 2 s each — a hung start is abandoned, not awaited), the single 10 s
flash-cancel/in-flight-fill wait that `regime-engine` `stop()` performs before saving state
(`FILL_DRAIN_MS` in `src/engine/engine-locks.js`), and the 3 s post-stop process drain.
PM2's 1600 ms default would SIGKILL an engine mid state-save. Required ordering:
in-process deadline < `kill_timeout`, and Docker `stop_grace_period` (70 s)
> gateway `kill_timeout` + engine `kill_timeout` (35 s + 25 s, the ordered
worst case, plus margin). `tests/pm2-kill-timeout.test.js` enforces it.

### Docker ordered stop

Signalling the gateway and the engines together would refuse an admitted command
with `engine-shutting-down`. On SIGTERM, SIGINT or SIGHUP the
[container supervisor](#container-supervisor) cancels pending restarts, sends
SIGTERM to the gateway, waits for it to exit, and only then sends SIGTERM to all
engines at once. A process that outlives its `kill_timeout` gets SIGKILL, with its
whole process group. Nothing is started again after the first signal, and repeated
signals join the same stop. The container exits 0, or 1 if a process had to be
killed. The worst case is 35 s + 25 s = 60 s, hence the 70 s grace; Umbrel
deployments should likewise use at least `70s`.

`scripts/docker-stop-order-smoke-test.sh` verifies this order with a Docker
engine: it runs the real entrypoint and supervisor with a stub gateway and stub
engines, `docker stop`s the container, and asserts that the gateway exited before
any engine received SIGTERM and that the exit code is 0. `tests/container-supervisor.test.js`
covers the timeouts and restart cases.

The gateway deadline bounds its own lifetime even
when an exchange or transport hangs.

## Log viewer

The admin log viewer reads the same files on every deployment. `src/gateway/log-stream-manager.js`
takes each app's `out_file` and `error_file` from `ecosystem.config.cjs`, resolved against its `cwd`
as PM2 does, and `src/gateway/log-tail.js` replays the last lines and polls for new ones every 250 ms.
A flush truncates both files in place. No `pm2` process is started. A gateway that runs without a
supervisor (`npm run dev`) writes no log files, so its viewer stays empty.

## Process log rotation

The gateway checks the ecosystem's eight stdout and stderr logs every
30 seconds on native, Docker and Umbrel deployments. It also checks
`$PM2_HOME/pm2.log` when that environment variable is set.

Each non-empty file rotates at 20 MiB or on the first check after local
midnight. The gateway publishes a timestamped gzip archive beside the log
before truncating the live file in place, and keeps the newest 90 archives per file
(about 90 days of daily rollovers; busier days that rotate on size use more of that budget).
The gateway also copies entries appended while compression is in progress.
An attempt that cannot catch up within the copy budget leaves the live log
intact and retries on a later check. Copy-truncate still has a small race
between the final size check and truncation. Temporary archives left by an
interrupted rotation are removed during startup or a later rotation if they
are at least ten minutes old. Log bursts can exceed 20 MiB between checks. After a restart,
the newest archive date or the file's creation date supplies the initial
rollover date. Missing logs warn
once per absence, and other I/O errors warn without interrupting the gateway. Checking
starts after listener bind and stops at the start of gateway shutdown.

Native upgrades no longer install or configure PM2 modules. Retiring a leftover
`pm2-logrotate` is an operator step in [UPGRADE.md](../UPGRADE.md#routine-upgrade).
