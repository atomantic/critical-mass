<p align="center">
  <img src="logo.svg" alt="Critical Mass logo" width="128" height="128" />
</p>

# Critical Mass

Multi-exchange crypto accumulation engine with adaptive regime detection and celestial position management.

> **Disclaimer:** This software trades real money on cryptocurrency exchanges. Use at your own risk. The authors are not responsible for any financial losses. Always start with dry-run mode and small allocations to verify behavior before committing real capital.

<!-- portos-launch-video:start -->
https://github.com/user-attachments/assets/3fefb540-2bed-4eca-b3e9-1191af08ecc1

[Download the launch video (MP4)](docs/assets/launch-video.mp4)
<!-- portos-launch-video:end -->

<p align="center">
  <img src="umbrel/gallery/screenshot-1.png" alt="Critical Mass Dashboard (sample data)" width="800" />
</p>

<p align="center">
  <img src="umbrel/gallery/screenshot-2.png" alt="Critical Mass Systems" width="800" />
</p>

## How It Works

Each exchange fund runs the **Regime strategy**:

### Regime Strategy (Adaptive)

A real-time, volatility-aware strategy that adapts to market conditions:

- **Regime Detection** - Classifies the market as TREND, HARVEST, or CAUTION using ATR and momentum indicators
- **Adaptive Sizing** - Scales each entry by the current regime and by how far price has fallen below average cost, within the remaining budget
- **Fibonacci Laddering** - Spreads entries down a price ladder (sqrt-spaced by default) with Fibonacci-weighted sizes
- **Dynamic Take-Profit** - Sets sell targets from a multiple of the recent swing range (last three 5-minute candles), within configurable min/max bounds
- **Macro Overlay** - Scores hourly and daily moving-average trends to classify the broader market, which adjusts buy size, take-profit and entry offset
- **Aggressiveness Presets** - Conservative, Moderate, Aggressive, and Maximum profiles

### Simple DCA (Removed)

The original fixed-interval DCA mode, its Backtest and its Optimizer have been removed. Existing Simple DCA records are kept and can be moved into the regime engine with **Convert DCA**. See [Simple DCA was removed](#simple-dca-was-removed).

## Features

- **Regime Strategy** - Adaptive, volatility-aware trading with aggressiveness presets
- **Long-Term Trend Recommendation** - Recommends an aggressiveness level from the long-term price trend and how much of the fund's cash is used, shown in the dashboard. Two optional per-fund switches, both off by default: Auto-follow applies the recommended level, and Cash Pacing makes buys smaller and less frequent as cash runs low. In an uptrend it uses cash freely, and it never slows a fund set to Aggressive or Maximum. Pacing slows buying but does not stop it or cap spending, and both switches need Macro Regime and Long-Term Bias on
- **Multi-Exchange** - Coinbase, Gemini, and Crypto.com with per-exchange configuration
- **Multi-Pair Funds** - Create separate funds for each exchange and trading pair from the dashboard
- **Real-Time Dashboard** - React admin UI with WebSocket-driven live updates
- **Celestial Visualization** - Positions rendered as orbiting bodies in a solar system view
- **Volatility Charts** - Live ATR, price, and regime timeline charts
- **Live Logs** - Engine and gateway log viewers in the admin UI
- **UpDown Predictions** - Tracks UpDown prediction signals and their scorecards
- **Sentinel News Monitor** - RSS feed monitoring with AI classification of incoming items
- **Cross-Pair Arbitrage Monitor** - Uses public order books to compare implied BTC prices across currency pairs within each monitored exchange (Coinbase, Gemini, Crypto.com, and Kraken). It flags same-exchange arbitrage loops and places no orders.
- **Dry-Run Mode** - Test strategies without real trades
- **Notifications** - Configurable alerts for fills, errors, and regime changes
- **Backup & Restore** - Automatic state backups with pruning, plus restore from the dashboard
- **Health Monitor** - Tracks WebSocket connectivity, latency, rate limits, and error rates
- **PM2 Support** - Production-ready process management

## Requirements

- Node.js 26 or newer for the gateway, engines and admin tooling. CI and the Docker image use Node.js 26.
- For a native install, PM2 available on your `PATH` for the production commands below (installed separately from the project dependencies)
- `zip` and `unzip` for creating, listing, and restoring full backup archives
- Exchange API key with View and Trade permissions

For a native install, confirm both archive tools are available on `PATH` before
relying on full backups or restores:

```bash
command -v zip
command -v unzip
```

The Docker image already installs `zip` and `unzip`. Hourly fund-state snapshots
are separate JSON recovery points and do not use these tools; they are not a
replacement for a full backup archive.

## Installation

Clone the repository and install both the server and admin UI dependencies:

```bash
git clone https://github.com/atomantic/critical-mass.git
cd critical-mass
nvm use                                # or: fnm use (picks up the Node major in .nvmrc, 26)
npm run install:all                    # Install both server and admin UI dependencies
cp config.example.json config.json     # Optional: customize the first-start configuration
```

Build the admin UI, then start the stack (see [Usage](#usage) for the dashboard and PM2 commands):

```bash
npm run build
npm install -g pm2   # One-time prerequisite for a native install; Docker does not need it
npm run pm2:start    # To start again after a reboot, see "Start after a reboot" under PM2 (Production)
```

Then open http://localhost:5570 and complete [operator authentication](#operator-authentication).

### Operator authentication

The gateway starts in a fail-closed bootstrap state until the first operator password is enrolled. With no `OPERATOR_BOOTSTRAP_SECRET`, it binds loopback-only and the setup screen lets you create the password from a direct local browser; no secret is needed. With `HOST` unset, the gateway enables its default Tailscale listener after enrollment without a restart. To bootstrap over Tailscale or another non-loopback listener, set a one-time `OPERATOR_BOOTSTRAP_SECRET` of at least 32 bytes (for example, `openssl rand -hex 32`) and enter it in the setup screen. When a secret is configured it is required for enrollment on every connection, including loopback. A request that carries proxy headers (`X-Forwarded-For`, `Forwarded`, `X-Real-IP`) or a non-loopback `Host` is never treated as a direct local browser, but a reverse proxy that adds no headers cannot be told apart from one, so set `OPERATOR_BOOTSTRAP_SECRET` (or enroll the password first) before putting one in front. The secret is accepted only for enrollment and is never returned by the API or written to logs.

The password is stored as a scrypt hash in `data/operator-auth.json`. After sign-in, a signed HttpOnly, SameSite=Strict browser session is renewed on each visit and remains valid for 30 days. HTTPS sessions are also Secure. Changing the password invalidates existing sessions and disconnects realtime clients.

If you forget the operator password, recover it from the gateway host.

1. Stop the gateway. For Docker, stop the container and use its mounted app data directory for the next step.
2. Delete `data/operator-auth.json` and remove any leftover `data/operator-bootstrap-secret`. If you set `OPERATOR_BOOTSTRAP_SECRET`, unset it before restarting to enroll from the local browser, or replace it with a newly generated secret for intentional remote enrollment. If `HOST` is set to a network address (for example `0.0.0.0`), also remove it until you have chosen the new password: with no password enrolled and no `OPERATOR_BOOTSTRAP_SECRET` set, the gateway refuses to start on a non-loopback `HOST`.
3. Start the gateway. On a native install, open the setup screen from the gateway host and choose a password. On Docker, the entrypoint generates a new credential at `data/operator-bootstrap-secret`; enter it in the setup screen.

Failed sign-in attempts share one process-wide limit (5 failures per minute); successful sign-ins do not count.

Docker Compose and Umbrel must bind the container interface for their local proxy. On a fresh container start, the entrypoint therefore generates the one-time credential at `data/operator-bootstrap-secret` with owner-only permissions; read that file from the mounted app data directory and enter it in the setup screen. Successful enrollment deletes the file. You can instead supply a fresh `OPERATOR_BOOTSTRAP_SECRET` explicitly.

### Docker Compose on Linux

The rootful Docker daemon creates missing bind-mount sources as root-owned
directories. Prepare the persistent directories before the first Compose
start:

```bash
sudo ./scripts/prepare-docker-storage.sh
docker compose up -d --build
```

The application container runs as numeric UID/GID `1000:1000`. The preparation
script creates new `data/` and `logs/` directories with that ownership and mode
`700`. It never recursively changes an existing directory: if either path
already exists with another owner, it stops and prints the explicit ownership
correction needed. The Compose bind mounts also refuse missing paths, and the
entrypoint reports an actionable error before generating a bootstrap secret if
the mounted paths are not writable.

`docker compose logs -f` shows the gateway and all exchange engines; the same
output is saved in `logs/`. The container restarts a process that crashes. A
process that fails 10 starts in a row, or refuses to start because its data needs
attention, stays stopped while the others keep running. After you fix the
cause, run `docker compose restart`.

This preparation step is for the rootful Linux Compose deployment only. Do not
run it against an Umbrel-managed `APP_DATA_DIR`; Umbrel owns those host paths.

## Configuration

### API Keys

> **Tip:** You can configure exchange API keys directly in the admin dashboard (the **Exchange Keys** page in the top navigation) instead of editing files by hand. The UI writes the same `data/<exchange>-keys.json` files described below.

Create exchange-specific key files in the `data/` directory:

**Coinbase** (`data/coinbase-keys.json`):

> **Important:** Critical Mass requires **Coinbase Advanced API** credentials via the [Coinbase Developer Platform (CDP)](https://portal.cdp.coinbase.com/api-keys/secret), **NOT** the regular/legacy Coinbase API (`coinbase.com/settings/api`). Standard Coinbase API keys are incompatible and will fail to authenticate.

```json
{
  "name": "organizations/{org-id}/apiKeys/{key-id}",
  "privateKey": "-----BEGIN EC PRIVATE KEY-----\n...\n-----END EC PRIVATE KEY-----\n"
}
```

**Gemini** (`data/gemini-keys.json`):
```json
{
  "apiKey": "your-api-key",
  "apiSecret": "your-api-secret"
}
```

**Crypto.com** (`data/cryptocom-keys.json`):
```json
{
  "apiKey": "your-api-key",
  "apiSecret": "your-api-secret"
}
```

### Bot Settings (`config.json`)

On first start, the gateway copies `config.json` (or `config.example.json`
when there is no `config.json`) to `data/config.json`. From then on,
`data/config.json` holds the complete live configuration: change settings in
the admin UI. Later edits to `config.json` or `config.example.json`, including
ones that arrive with an upgrade, do not change an existing installation. To
edit `data/config.json` by hand, stop the gateway and then the engines first,
as described in [UPGRADE.md](UPGRADE.md).

Each fund runs the regime strategy:

```json
{
  "exchanges": {
    "coinbase": {
      "dryRun": true,
      "productId": "BTC-USDC",
      "regime": {
        "baseSizeUsdc": 100,
        "aggressiveness": "moderate"
      }
    }
  }
}
```

Configs from older versions can still hold Simple DCA settings (`intervalType`,
`sellMarkupPercent`, `holdbackPercent`, `dcaStrategy`, `global.simpleDcaEnabled`
and similar). They are kept so older backups restore, but nothing reads them
except Convert DCA.

### Simple DCA was removed

The original fixed-interval Simple DCA mode, its Backtest and its Optimizer are
gone. Use this section if your install still holds Simple DCA records, for
example because you skipped the release that announced the removal.

**What is gone.** Nothing schedules, places, retries or tracks Simple DCA
orders. The Simple DCA dashboard, the Charts, Backtest and Optimizer tabs, the
`run` and `status` CLI commands and the Simple DCA trade endpoints are removed.

**What stays.**

- Each fund's `state.json` and `transactions.tsv` are left in place, unchanged.
- Open Simple DCA sells on the exchange are not cancelled.
- Setting `global.simpleDcaEnabled` has no effect except a startup warning.

**How you are told.** The gateway logs each fund with unconverted Simple DCA
records on every start, and the dashboard shows a "Simple DCA records need
converting" banner. The counts are local and are not confirmed against the
exchange.

**What to do, for each listed fund:**

1. Check its open orders on the exchange.
2. Stop the fund, open its dashboard, and use **Convert DCA**.
3. Before you start the fund, cancel its remaining Simple DCA sell orders on the exchange and confirm they are no longer open. Converting does not cancel them.
4. After checking the exchange, resolve any leftover Simple DCA placements under **Unresolved Placements**.
5. Once every fund is converted, stop the stack and set `global.simpleDcaEnabled` to `false` in `data/config.json`.

**A buy awaiting fill recovery.** Convert DCA refuses a fund whose Simple DCA
buy is still awaiting fill recovery. Resolve it first with **Resume buy
recovery** on that fund's Simple DCA dashboard on the previous release (v3.2.x),
or check the exchange and record the outcome before upgrading. Then run
`node scripts/check-dca-removal.js` on that release. It exits nonzero while any
local blocker remains.

**Before upgrading from v3.2.x.** Run
`node scripts/check-dca-removal.js` while still on that release, resolve what
it reports, and stop the old scheduler (set `global.simpleDcaEnabled` to
`false`) before upgrading. The script still exists after the upgrade and
reports the same local blockers. Even a successful check cannot verify balances
or orders at the exchange.

**Upgrading from v3.1.0 or older.** These releases never showed the deprecation
warning and do not include `scripts/check-dca-removal.js`. Upgrade to v3.2.x
first, run the check there as described above, then upgrade again. If you
upgrade directly, the steps are the same, but the pre-upgrade check is not
available. The new release reports their funds in the same
way, and Convert DCA reads their older state fields.

### Configuration Options

**Fund Settings:**

| Setting | Description |
|---------|-------------|
| `dryRun` | Simulate trades without executing |
| `productId` | Trading pair (e.g., `BTC-USDC`, `BTCUSD`, `CRO_USD`) |

**Regime Settings** (`regime` sub-object):

| Setting | Description |
|---------|-------------|
| `aggressiveness` | Preset: `conservative`, `moderate`, `aggressive`, `maximum` |
| `baseSizeUsdc` | Base order size in quote currency |
| `atrPeriod` | ATR calculation period |
| `kFactor` | Price move, in multiples of the 1-minute ATR from the anchor, that triggers the next single buy |
| `minIntervalMs` / `maxIntervalMs` | Bounds for adaptive trade interval |
| `entryMinGapPct` | Skip a single buy priced within this percentage of the average cost of a position that has not sold yet (0 = off, the default). Positions in that range that together cost under a quarter of `baseSizeUsdc` do not count. Ladder rungs are not affected |
| `entryUnsoldWaitMs` | After a buy fills, wait this long before the next single buy, unless the position holding it sells first (0 = off, the default). Ladder rungs are not affected |
| `minBuyEnabled` | Buy at the market price when limit bids have not bought `minBuyUsdc` within `minBuyIntervalMs` (off by default). Pays the higher taker fee. Single orders only; paused while a ladder is in use |
| `minBuyUsdc` | Least to buy in every interval, in quote currency (default 100). Limit bids that fill count toward it. Must be at least `minOrderSizeUsdc` while Minimum Buy is on |
| `minBuyIntervalMs` | Minimum Buy interval, 5 minutes to 7 days (default 1 hour). Restarts each time the fund has bought the amount; missed intervals are not made up |
| `dailyBuyLimitUsdc` | Most that can be bought in any 24 hours and still be held, in quote currency (0 = off, the default). When a buy sells, its room comes back. Ladder buys count toward it, but a ladder is not stopped by it |
| `tpMinPercent` / `tpMaxPercent` | Take-profit range |
| `holdbackRatio` | Base share of gross TP profit allocated to retained asset (0–1, default 0.5); tier-adjusted and capped at 0.95 |
| `tpFeeBasis` | Which account fee rate a take-profit must clear: `maker` (default) or `taker`. The rate is the one the exchange charges the account on the fund's pair |
| `maxUsdcDeployed` | Maximum capital deployed at once. While the fund is running, changing this value counts as a deposit or withdrawal and moves Deposited Capital by the same amount. Stop the fund first to change only the limit. |
| `maxAssetExposure` | Maximum base asset exposure (0 = uncapped) |
| `ladderSizeMode` | Ladder sizing: `flat`, `linear`, `sqrt`, `fibonacci` |

Regime take-profit sells are placed post-only, so they rest on the book and pay the maker fee. A target the market has already passed is priced at the best ask instead, and a sell the exchange rejects as crossing is re-priced just above a fresh quote, up to three times. A manual TP edit can opt to sell immediately as a taker.

For regime `holdbackRatio`, gross TP profit is position quantity × (target price − average cost). The engine multiplies the configured ratio by the body tier's `holdbackScale`, caps the effective share at 0.95, and converts that share of profit to asset at the target price; the rest of the position is sized for sale. For example, with 0.01 BTC at an average cost of $100,000/BTC, a target of $110,000/BTC, ratio 0.5 and tier scale 1, gross profit is $100: $50 represents about 0.00045455 BTC of retained value, leaving about 0.00954545 BTC to sell (about 4.55% retained). This illustration excludes fees and rounds quantities to eight decimals; actual placement also applies quantity rounding, a minimum holdback, fee floors and exchange minimums. It is not a guaranteed net return. Simple DCA's separate `holdbackPercent` setting retains its own meaning.

### AI Providers

Save an OpenAI-compatible HTTP or HTTPS endpoint in **AI Providers** to test its connection and refresh its model list. Local providers work with their usual endpoints, such as `http://localhost:11434/v1` for Ollama. Sentinel AI classification and UpDown screenshot analysis also use saved providers.

### Sentinel RSS feeds

Sentinel RSS feeds may point at any `http` or `https` address, including localhost, LAN and Tailscale hosts. Fetches follow at most five redirects, time out after 15 seconds and are capped at 2 MiB.

## Usage

### Native environment settings

For native installs, copy `.env.example` to `.env` in the repository root and
edit the settings before starting. PM2, `node server.js`, `node index.js` (the `debug` and `exchanges` commands), and
`npm run dev` load that file before reading configuration, regardless of the
launch directory. Existing shell environment values take precedence. A missing
file is allowed; an unreadable file stops startup without printing its values.
Only `.env` is loaded, not variants such as `.env.local`.

Restart after changing settings. For PM2, use `npm start` to recreate the
processes with fresh values. `npm run pm2:start` and `npm run pm2:restart` use the
same sequence: stop and confirm the gateway first while engines remain available
for its drain, then stop the engines and development UI, recreate the processes,
and save the PM2 list only after all four report online. Engines are launched
before the gateway; this does not wait for fund initialization or migration. When
upgrading on-disk state, use `npm run upgrade` (see [PM2 (Production)](#pm2-production)).
A failed stop or port check aborts startup; inspect the error and PM2 status before retrying.
`npm run pm2:stop` uses the same shutdown order and keeps process registrations.
Production PM2 uses the ports in `ecosystem.config.cjs`. The development launcher accepts port overrides.

Local environment files are ignored by Git and Docker. Compose/Umbrel deployments
continue to inject environment settings through their container configuration;
they do not need a repository `.env` inside the image. Compose's host-side
`.env` interpolation is separate from the native application loader.

### Admin Dashboard (Recommended)

**Development (with hot-reload)**

Development, test, typecheck, admin lint, and admin build commands check the
installed direct dependencies against their lockfiles. If the check reports
missing or mismatched packages, run `npm ci && npm ci --prefix admin` from the
repository root. In a worktree with linked installs, reinstall in the checkout
that owns the dependency directories. Set `CRITICAL_MASS_SKIP_INSTALL_CHECK=1`
for an intentionally different install.

`npm run dev` starts exactly two children: the gateway (`server.js`) and the Vite UI.
It does not start any exchange engine. The gateway reaches the engines over IPC,
so without running engines the dashboard loads but regime commands fail with
HTTP 503 `Engine unavailable: IPC not connected`. Start each engine you need directly with Node, in its own terminal, then start the gateway. If a live install runs on the same machine, first set different ports in the `.env` file in the development checkout (`PORT`, `COINBASE_IPC_PORT`, `GEMINI_IPC_PORT`, and `CRYPTOCOM_IPC_PORT`) so the development gateway and engines do not clash with the live ones:

```bash
EXCHANGE_NAME=coinbase node engines/exchange-engine.js   # in its own terminal; use gemini or cryptocom for the other engines
npm run dev   # in another terminal, once the engines you need are running
```

When finished, stop each development engine with Ctrl+C in its terminal.

Warnings:
- Do not run the PM2 commands for the `critical-mass-*` engines (such as `pm2 start`, `pm2 describe`, or `pm2 delete`) from a second checkout. PM2 matches processes by name, so those commands would restart or delete the live engines instead of acting on the development ones.
- The production gateway and development gateway share port 5570 by default. Set `PORT` to override the development gateway port, `VITE_PORT` for Vite, and `VITE_API_PORT` if Vite should proxy to a different gateway. `npm run dev:server` and `npm run dev:ui` launch the two independently.
- An engine resumes every fund that was running when the engine last stopped. A development checkout that holds production data must set dry run on **every fund** before starting the engines (`dryRun: true` at `exchanges.<exchange>.pairs.<pair>.dryRun`, or at `exchanges.<exchange>.dryRun` only when that exchange has no `pairs` block), or use a data directory in which the funds are stopped, so no real orders are placed.

**Production**

```bash
npm install -g pm2   # One-time prerequisite for a native install; Docker does not need it
npm run build
npm run pm2:start    # To start again after a reboot, see "Start after a reboot" under PM2 (Production)
```

The production gateway serves the built admin UI. Use `npm run dev:ui` for Vite, or set `CRITICAL_MASS_DEV_UI=1` when explicitly starting only `critical-mass-ui` via PM2.

**URLs:**
- **API/Production UI:** http://localhost:5570
- **Dev UI (hot-reload):** http://localhost:5571

### CLI Commands

The CLI has two commands. `node index.js` with no command prints this usage:

```
Usage: node index.js <command> [--exchange <exchange>]

Commands:
  debug      - Show raw account information
  exchanges  - List all configured exchanges

Options:
  --exchange, -e <name>  - Specify exchange (default: coinbase)

Examples:
  node index.js debug --exchange gemini
  node index.js exchanges
```

```bash
# List all configured exchanges
node index.js exchanges

# Debug - show account balances
node index.js debug --exchange coinbase
# or
npm run cli:debug
```

### PM2 (Production)

```bash
npm run pm2:start      # Start
npm run pm2:logs       # View gateway logs
npm run pm2:status     # Check status
npm run pm2:restart    # Restart
npm run pm2:stop       # Stop
```

Use `pm2 logs` to view the gateway and all exchange engine logs together.

**Start after a reboot (native installs).** `npm run pm2:start` saves the PM2
process list, but PM2 restores it at boot only after you register the boot
entry once: run `pm2 startup`, then run the command it prints. On Linux this
starts PM2 at boot. On macOS it installs a LaunchAgent that starts when your user
logs in. Funds that were running resume by themselves. Until the entry exists,
a reboot leaves the gateway and engines stopped. Docker installs restart by
themselves. If you switch Node.js versions with nvm or fnm, see
[UPGRADE.md](UPGRADE.md#nodejs-minimum-26).

Upgrade native installations with `npm run upgrade`. The command drains the gateway before stopping the engines and starts the engines before the gateway. Check `UPGRADE.md` and the [release notes](https://github.com/atomantic/critical-mass/releases) for any version-specific operator actions before upgrading.

## Testing

Developer quick reference (contributor details live in `AGENTS.md`):

```bash
npm run check              # full gate: backend + admin tests, admin lint, typecheck, admin build
npm test                   # backend suite (npm test -- tests/<file>.test.js to run one file)
npm run test:admin         # admin (Vitest) suite
npm run lint:admin         # ESLint on admin/
npm run typecheck          # TypeScript check (tsc, must report zero errors)
npm run test:docker-storage # Docker storage check (needs npm on the host and a cached node:26-alpine image)
```

Always run tests through `npm test`, not `node --test` directly. Backend tests
run against a disposable data directory, so they never touch your real `data/`.

## Safety Features

- **Capital limits** - `maxUsdcDeployed` and `maxAssetExposure` caps
- **Drawdown protection** - Pauses new buys if drawdown exceeds the threshold, and sends a notification when the pause starts and when it ends on its own
- **Flash crash detection** - Detects extreme price moves; when `cancelEntriesOnFlash` is enabled, cancels resting reactive entries
- **Spread monitoring** - Pauses new reactive entries if bid-ask spread is too wide
- **Rate limit tracking** - After more than `maxRateLimits` (default 3) rate-limit responses in 5 minutes, the fund enters SAFE mode, which pauses new buys
- **Stale data protection** - Pauses if market data feed goes stale
- **Dry-run mode** - Test configuration without real trades
- **Order execution** - Regime entries use post-only limits, except Minimum Buy (`minBuyEnabled`, off by default), which buys at the ask and pays the taker fee. Regime take-profit sells are placed post-only, so they pay the maker fee, unless the operator chooses to sell immediately in a manual TP edit.
- **Auto-sync** - Detects filled sell orders and updates fund balance
- **Fee accounting** - Accurate cost basis including fees and rebates
- **Automatic backups** - Periodic state backups with configurable retention

Depth-based entry protection is unavailable in this build: the engine does not
supply order book depth to the guard. Stored `minDepthUsdc` and `depthPauseMs`
values do not provide that protection. Ladder mode deliberately bypasses the
spread and flash entry guards and leaves resting ladder rungs in place; health,
drawdown, and capital checks still apply to new ladders.

## Exchange Setup

### Coinbase

> **Important:** You must use the **Coinbase Advanced API** via the [Coinbase Developer Platform (CDP)](https://portal.cdp.coinbase.com/api-keys/secret), **NOT** the regular/legacy Coinbase API (`coinbase.com/settings/api`). Standard/legacy Coinbase API keys do not support the required EC private key authentication and will fail.

1. Go to the [Coinbase Developer Platform (CDP) API Keys](https://portal.cdp.coinbase.com/api-keys/secret) portal
2. Create a new API key with **View** and **Trade** permissions under Advanced Trade (leave **Transfer** off). Open **Advanced settings** and set the signature algorithm to **ECDSA**. The portal's default (**Ed25519**) will not work.
3. Add your server's IP to the IP allowlist (recommended)
4. Download or copy your API credentials:
   - **API Key Name**: Formatted as `organizations/{org-id}/apiKeys/{key-id}`
   - **Private Key**: The ECDSA private key in PEM format (`-----BEGIN EC PRIVATE KEY-----\n...\n-----END EC PRIVATE KEY-----\n`)
   - Ed25519 keys and standard API secrets are not supported.
5. Save the credentials via the admin UI (**Exchange Keys** page) or copy them to `data/coinbase-keys.json`:
   ```json
   {
     "name": "organizations/{org-id}/apiKeys/{key-id}",
     "privateKey": "-----BEGIN EC PRIVATE KEY-----\n...\n-----END EC PRIVATE KEY-----\n"
   }
   ```

### Gemini

1. Go to [Gemini API Settings](https://exchange.gemini.com/settings/api)
2. Create an account-level (**Primary**) API key with the **Trading** role. The key starts with `account-`; master keys are not supported.
3. If you enable **Requires Heartbeat**, Gemini cancels this key's open orders about 5 minutes after the last Gemini fund stops.
4. Save the API key and secret via the admin UI (**Exchange Keys** page) or copy them to `data/gemini-keys.json`

### Crypto.com

1. Go to [Crypto.com Exchange](https://crypto.com/exchange), then open **Profile**, **Manage Account**, **API Management**
2. Create new API key with **Trade** permissions (leave withdrawals off)
3. Save the API key and secret via the admin UI (**Exchange Keys** page) or copy them to `data/cryptocom-keys.json`

## License

[MIT](LICENSE)
