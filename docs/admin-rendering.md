# React 19 admin rendering

The admin app uses React and React DOM 19, React Three Fiber 9, and Three.js.
Check their renderer peer compatibility when upgrading; `admin/package.json`
and its lockfile are the source of truth for installed versions.

Drei, React Three Postprocessing, and the runtime icon package have been removed.
The celestial renderer uses local `OrbitControlsLite`, `Html`, and `Starfield`
components. `BloomEffect` wraps Three.js's own `EffectComposer` and
`UnrealBloomPass` addons; icons live in `admin/src/components/icons/` with their
upstream license. Maintain these local owners when changing rendering behavior.

Charts have no third-party charting dependency. `admin/src/lib/chart-math.js`
owns the scales, nice ticks, local-time ticks, monotone-x paths, bins and
time formatting (ported from d3 7.9), and `admin/src/components/charts/primitives/`
owns the axis, grid, tooltip, legend, reference-line and responsive pieces
plus `CartesianChart`, the line/area frame the BTC price and
scorecard charts use. BTC candles, Atomoku clouds and signal markers read
that frame's own scales through `usePriceChartCoordinates`. The main price
chart uses a unique index category and formats ticks/tooltips with the
original time label, so repeated labels across days occupy distinct
coordinates.

`admin/tests/fixtures/d3-parity.json` is the frozen output of d3 and of the
former d3 charts for flat, monotonic, spiky, two-point, one-point and empty
fixtures (`admin/tests/fixtures/chart-series.js`); `chart-math-parity` and
`chart-parity` hold the owned code to it within 1e-6. d3 is no longer
installed, so the snapshot cannot be regenerated — add new fixture cases
rather than editing the existing ones. The legacy Simple DCA chart cases were
removed with those charts; the remaining fixtures are unchanged.

Run the ordinary tests and production build:

```sh
npm test
npm run test:admin
npm run build
```

For browser rendering, with Chrome/Chromium already installed:

```sh
npm run test:browser-smoke
node scripts/perf-browser-audit.js --json
```

Set `CM_PERF_CHROME` to an installed Chrome executable if automatic discovery
does not find one. Neither command downloads a browser. The rendering smoke
builds a dedicated synthetic fixture in external temporary storage, binds an
ephemeral loopback HTTP server, and uses a separate disposable browser profile.
It checks StrictMode, repeated-label candle/cloud/signal coordinates, responsive
resize, the actual BTC chart and candle hook, all Celestial tiers with actual
WebGL draw calls, empty data and unmount cleanup. Missing Chrome or WebGL fails
the smoke check. It never contacts an exchange or reads operator credentials/data.

## Status frame and on-demand buy rows

A fund's status frame is sent once a second, so it must not grow with the number
of buys. `position` carries no `celestialBodies` or `completedMergeTps`, and each
`celestial.bodies[]` entry reports `buyOrderCount` instead of the rows. The
tooltip, data table, scenes and Open Orders counts need only those fields.

Orders & Execution needs the rows for expansion and search by buy ID. It reads
`GET /api/:exchange/regime/body-buys` (`{ bodyBuys: { [bodyId]: rows } }`, from
the running engine or the saved live or dry-run state) while the tab is open,
and again only when a body's id, `buyOrderCount` or `costBasis` changes. Until
a body's rows arrive its count stays visible and no other buys are shown under
it; a failed read offers a retry.

## Authenticated route-load and idle-network audit

The audit requires 60 idle seconds for a performance verdict. An
`--idle-seconds 1` run exercises navigation and reports **UNVERIFIED**.

The runner builds a temporary copy of the actual UI, starts the actual gateway on an ephemeral loopback
port, and connects three real engine IPC servers with synthetic read handlers and telemetry. It generates
30,000 schema-valid fills per fund, including unique trade IDs, numeric timestamps and oversized detail
metadata, loaded by the real ledger reader from each temporary fund namespace, and four funds (including two on one exchange). Files,
auth hashes and the dedicated Chrome profile live in external OS temporary storage. No source configuration,
keys, operator browser profiles, live services or production state are used. The gateway child receives an
allowlist of environment variables and a generated fixture-only IPC secret, no caller credentials; public candle seeding and prediction startup are disabled,
and outbound gateway HTTP is refused except its fixture IPC ports. Only fixture processes are stopped, with
a bounded forced termination fallback, and storage is removed on success or failure.

Enrollment consumes only the bootstrap credential generated in the temporary installation; no bootstrap
secret or password is inherited from the caller. Aggregate reads use the actual fill aggregate view.

The browser uses the real operator sign-in form with a randomly generated fixture-only password. After
sign-in, a cache-disabled cold Transactions navigation measures time until 100 real DOM rows and pagination
are ready, followed by two animation frames. The scenario holds Transactions idle across the former 10-second polling cadence and clicks Next to verify a bounded second page.
The scenario then clicks Config, settles its initial reads, and records at least 60 seconds of idle activity.
It tests the oversized server page cap, edits synthetic config through the authenticated API and checks a
Config remount reads the new value. It then visits a fund dashboard and Overview, forces a transport reconnect in
each, verifies listener counts and visible telemetry, and checks Overview removes its consumer on unmount.

Reports contain only aggregate redacted fetch/XHR endpoint patterns and websocket event patterns, request
counts/overlap, encoded/decoded response bytes, useful-content timing and idle bytes/minute. HTTP encoded
bytes come from CDP `encodedDataLength` (including response headers); decoded bytes come from `dataLength`.
Websocket bytes are **frame payload bytes**, split by inbound/outbound event or protocol traffic. Websocket
framing, compression and TCP/TLS wire overhead are unavailable and are not claimed as measured. No headers,
cookies, passwords, personal records, screenshots, traces or raw bodies are saved in artifacts. Temporary
response parsing retains only page counts, projection checks and config-invalidation booleans.

Assertions cover bounded page/DOM rows and compact projection, no eager detail transfer, no fill-history
hydration or Transactions reads after Config navigation, stable reference reads, and exact visible consumer
listener recovery. The dashboard and Overview share one status dispatcher on the websocket. It routes
frames by fund and restores delivery through the per-fund room subscriptions after reconnect.
Transactions and Config have no status listeners and receive no full status frames in the fixture. The shell no longer polls `/regime/status`:
the gateway sends a compact `regime:state` frame (running, dry-run, lifecycle) to every socket only when
a fund's state changes (or its engine connection is lost, which reports its running funds as stopped), and the
shell re-reads status once per fund, on socket reconnect and when the tab becomes visible. On the last two it
also re-reads the fund list, so the other funds' badges recover from missed events. When the gateway reaches an engine again it sends `engine:up`, which the shell,
Overview and Transactions treat like a socket reconnect, because a closed fund gets no status push. Pages that read a fund's ledger, orders or summary (shell summary, Transactions) re-read on a
compact `regime:changed` frame the gateway derives from the status stream when a fund's orders or cycles
change; Sentinel and UpDown pages re-read on their own events. The Config idle window asserts no HTTP reads
at all and at most one small state frame. Other events and protocol frames can still contribute to idle traffic. Synthetic engine reads/feed do not exercise exchange APIs, order
execution, realistic market timing or production latency.

Exit codes: **0 PASS**, **1 FAIL** for assertion failures, **2 UNVERIFIED** for a missing browser, missing or
incomplete fixture/session, navigation timeout or a shortened idle window. External/production URLs are
unsupported, so the runner cannot enroll, edit configuration or force reconnects on a live installation.
A PASS applies only to the isolated fixture and this machine; it is not a production performance claim.

## Read-only measurement in an existing operator session

Live measurements require an already authorized operator session for the installation under study. Use the operator's existing browser tab and its built-in Network and Performance panels; do not sign in through the fixture runner, enroll an installation, edit configuration, or force a reconnect. If no authorized session is available, leave the live results **UNVERIFIED**. Do not attempt to obtain one by reusing credentials or changing the installation.

1. In DevTools Network, enable **Preserve log** and **Disable cache**, clear the request list, then navigate to Transactions once. Start timing at navigation and stop when the useful content is visible and stable: record the first moment the transaction rows and their controls can be used. Do not include account-specific values in notes.
2. Record request count and total transferred and decoded response bytes, grouped by redacted endpoint pattern and resource type. Replace identifiers and query values with placeholders (for example, `/api/{exchange}/regime/fills?pair={pair}&paged=true`). Record overlapping requests as the maximum number in flight and the longest overlap interval. Use the Network summary for transfer size; use response sizes only as decoded-byte estimates when DevTools does not expose decoded totals.
3. Navigate to Config and let its initial requests settle. Keep the session idle for at least 60 seconds. Record the same HTTP aggregates for the idle interval.
4. For websocket traffic, record only frame direction/event pattern and aggregate payload bytes and frame counts during the idle interval. DevTools' websocket Messages view can be sampled manually; do not copy message contents. Separate inbound, outbound, and protocol/control frames where visible. Do not describe payload totals as wire bytes: framing, compression, and transport overhead are not included.
5. Report the browser/version, date, route sequence, idle duration, cache setting, request counts, transfer/decoded totals by redacted endpoint pattern, maximum overlap, useful-content time, and websocket aggregate totals. Note missing metrics as **UNVERIFIED** and distinguish estimates from directly displayed totals. Never save or share HAR files, request/response bodies, headers, cookies, screenshots, or traces because they may contain credentials or private records.

This procedure reports observations from one existing session; it does not make live changes or establish a production-wide baseline. The fixture runner above remains synthetic and cannot produce these live measurements. Recheck route and listener behavior before comparing measurements across revisions.
