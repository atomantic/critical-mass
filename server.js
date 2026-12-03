require('./src/runtime-env').loadRuntimeEnv();

const express = require('express');
const { spawn } = require('child_process');

const path = require('path');
const fs = require('fs');
const http = require('http');
const { log, createContextLogger } = require('./src/logger');
const { guardLegacyMigration } = require('./src/migration');
const { guardIncompleteRestore } = require('./src/restore-apply');
const { asyncRoute } = require('./src/routes/route-utils');
const { errorMiddleware } = require('./src/error-middleware');
const {
  initializeConfigBase,
  getFundConfig,
  getEnabledExchanges,
  getEnabledFunds,
  getConfiguredFunds,
  getConfiguredExchanges,
  getBackupConfig,
} = require('./src/config-utils');
const {
  normalizeConfig,
  formatInterval,
  getTimeUntilNext,
} = require('./src/interval-utils');
const { createDcaScheduler } = require('./src/dca-scheduler');
const { reportDcaDeprecation } = require('./src/dca-deprecation');
const { createNotifier } = require('./src/notifier');
const { createBackupScheduler, createBackupKinds } = require('./src/backup-scheduler');
const { DATA_DIR } = require('./src/paths');
const {
  readJSON,
  writeJSON,
  calculateCostBasis,
  getNextTradeInfo,
  fundLabel,
} = require('./src/shared-utils');
const { createIPCClient } = require('./src/ipc/ipc-client');
const { forwardIPCEvent } = require('./src/ipc/realtime-proxy');
const { createRealtimeBus } = require('./src/realtime-bus');
const { createGatewayBackupRunner } = require('./src/backup-coordinator');
const { createGatewayWriters } = require('./src/gateway-writers');
const { trackPendingWrite } = require('./src/pending-writes');
const { maintenanceGuard } = require('./src/restore-maintenance');
const { createCandleCache } = require('./src/candle-cache');
const { createProviderStore } = require('./src/ai/provider-store');
const { createGatewayFeatures, stopProducers } = require('./src/gateway-features');
const { createRuntimeHealthMonitor } = require('./src/runtime-health');
const { createOperatorAuth } = require('./src/operator-auth');
const { resolveListenHosts, createCorsMiddleware, createSecurityHeadersMiddleware, bindGatewayListeners, watchTailscaleListeners } = require('./src/gateway-listen');
const { registerProcessGuards } = require('./src/process-guard');
const exchanges = require('./src/exchanges');
const { resolveIpcPort } = require('./src/ipc-port-defaults');
const { PORTS, apps: pm2Apps } = require('./ecosystem.config.cjs');
const { createLogRotator, getPm2LogPaths } = require('./src/log-rotator');
const { createGatewayShutdown, closeGatewayListeners } = require('./src/gateway-shutdown');

// A backup restore that a crash interrupted leaves data/ as a mix of
// archive-era and current-era files. Finish its rollback BEFORE anything reads
// persisted state (migration included) — and refuse to start at all if the
// rollback cannot complete, rather than serving mismatched accounting data
// (issue #431).
guardIncompleteRestore({ processLabel: 'gateway', logger: createContextLogger({ module: 'server' }) });

initializeConfigBase();

// Finish the legacy namespace migration before anything reads persisted
// state; a conflicting or still-in-progress migration refuses to start (issue #971).
guardLegacyMigration({ processLabel: 'gateway', logger: createContextLogger({ module: 'server' }) });

// ============ Server Setup ============

const app = express();
const server = http.createServer(app);
const PORT = process.env.PORT || PORTS.API;
// Loopback is not proof of a local browser: a same-host reverse proxy that adds
// no forwarding headers looks identical (#1328). By default enrollment therefore
// needs the generated data/operator-bootstrap-secret; set
// OPERATOR_TRUST_LOOPBACK_BOOTSTRAP=true only when no reverse proxy is in front.
const TRUST_LOOPBACK_BOOTSTRAP = process.env.OPERATOR_TRUST_LOOPBACK_BOOTSTRAP === 'true';
const operatorAuth = createOperatorAuth({
  authFile: path.join(DATA_DIR, 'operator-auth.json'),
  readJSON,
  writeJSON,
  bootstrapSecret: process.env.OPERATOR_BOOTSTRAP_SECRET,
  bootstrapSecretFile: process.env.OPERATOR_BOOTSTRAP_SECRET_FILE,
  ...(TRUST_LOOPBACK_BOOTSTRAP
    ? {}
    : {
      isTrustedBootstrapRequest: () => false,
      localBootstrapSecretFile: path.join(DATA_DIR, 'operator-bootstrap-secret'),
    }),
  // Every attached listener shares the bus and its disconnect cleanup.
  onPasswordChanged: () => {
    io.disconnectSockets();
    scanLateTailscale();
  },
  onSessionsRevoked: () => io.disconnectSockets(),
});
const ALLOW_REMOTE_LISTEN = operatorAuth.hasPassword() || operatorAuth.hasRemoteBootstrap();
const LISTEN_HOSTS = resolveListenHosts(process.env.HOST, undefined, { allowRemote: ALLOW_REMOTE_LISTEN });

// Exact credentialed CORS origins. Remote gateway pages are same-origin and do
// not need a CORS grant; any cross-origin UI must be listed in full.
const CORS_ORIGINS = (process.env.CORS_ORIGINS || `http://localhost:${PORT},http://localhost:5571`).split(',').map(s => s.trim());

// Admin realtime bus (src/realtime-bus.js). Upgrades are refused while the
// gateway drains and need an operator session or bearer password from this
// gateway's own origin; inbound client events are dropped while stopping.
const io = createRealtimeBus({
  httpServer: server,
  authorize: operatorAuth.authorizeUpgrade,
  isStopping: () => gatewayShutdown.isStopping(),
  rooms: exchanges.map(({ name }) => name),
  log,
});

// Notification system
const notifier = createNotifier({ onStatsChanged: () => io.emit('notifications:stats', {}) });

// Callbacks resolve their owners only when shutdown is requested, after startup.
let tailscaleWatcher = null;
const logRotator = createLogRotator({ files: getPm2LogPaths(pm2Apps), warn: message => log('WARN', message) });
const gatewayShutdown = createGatewayShutdown({
  cancelSchedules: () => {
    dcaScheduler.stop();
    gatewayShutdown.track(logRotator.stop());
    backupScheduler.stop();
    tailscaleWatcher?.stop();
    candleCache.stop();
  },
  // Each producer is stopped on its own, so one failing to persist its state
  // (e.g. a full disk) still lets the others persist and stop; any failure is
  // rethrown so the shutdown reports it.
  stopProducers: () => {
    stopProducers([...features.stopSteps(), ['log streams', () => activeLogStreams.stopAll()]]);
  },
  stopNotifier: () => notifier.stop(),
  disconnectIPC: () => {
    for (const ipc of Object.values(exchangeIPCMap)) ipc.disconnect();
  },
  closeListeners: () => closeGatewayListeners(io, [server, ...extraServers]),
  log,
});
const shutdownRoutes = gatewayShutdown.routes(app);
// Accepted async mutations outlive HTTP sockets; drain their handler promises.
const routes = Object.fromEntries(Object.entries(shutdownRoutes).map(([method, register]) => [method,
  (...args) => register(...args.flat(Infinity).map((arg) => typeof arg !== 'function' ? arg : (req, res, next) => {
    const result = arg(req, res, next);
    // Maintenance owners drain this set themselves. Tracking their own handler
    // would make a manual backup or restore wait for itself until timeout.
    const ownsMaintenance = req.method === 'POST' && (/^\/api\/backups\/?$/i.test(req.path) || /\/backups\/.+\/restore\/?$/.test(req.path));
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) || ownsMaintenance) return result;
    return result && typeof result.then === 'function' ? trackPendingWrite(`api:${req.method}:${req.path}`, () => result) : result;
  })),
]));

// ============ Middleware ============

// Security headers go first so responses short-circuited by later middleware (e.g. shutdown 503) carry them too.
app.disable('x-powered-by');
app.use(createSecurityHeadersMiddleware());

app.use(gatewayShutdown.middleware);

app.use(createCorsMiddleware(CORS_ORIGINS));

app.use(express.json());

operatorAuth.registerSessionRoutes(routes);
app.use('/api', gatewayShutdown.handler(operatorAuth.requireAuth));
// Hold every mutating API request while a backup restore is applying files, so
// nothing can land between "writers confirmed stopped" and "archive applied"
// and silently overwrite the recovered snapshot (issue #429).
app.use('/api', maintenanceGuard);
log('INFO', operatorAuth.hasPassword()
  ? '🔐 Operator sign-in is required (password in data/operator-auth.json)'
  : operatorAuth.hasRemoteBootstrap()
    ? '🔐 Operator bootstrap mode — remote enrollment requires the configured bootstrap credential'
    : '🔐 Operator bootstrap mode — gateway is loopback-only until a password is set');

// Exchange param validation middleware
app.param('exchange', (req, res, next, exchange) => {
  if (!/^[a-z0-9_-]+$/.test(exchange)) {
    return res.status(400).json({ success: false, error: `Invalid exchange name: ${exchange}` });
  }
  const configuredExchanges = getConfiguredExchanges();
  if (!configuredExchanges.includes(exchange)) {
    return res.status(400).json({ success: false, error: `Unknown exchange: ${exchange}. Configured: ${configuredExchanges.join(', ')}` });
  }
  next();
});

// ============ Crypto Exchange Engine IPC ============

/** @type {Array<(name: string, msg: Object) => void>} */
const ipcEventListeners = [];

const createExchangeIPC = (port, name) => {
  const client = createIPCClient(`ws://127.0.0.1:${port}`, name, {
    onEvent: (msg) => {
      forwardIPCEvent(io, msg);
      // Isolate each listener so one throwing does not starve the rest; the
      // first failure is rethrown for the IPC client's rate-limited logging.
      let failure = null;
      for (const listener of ipcEventListeners) {
        try {
          listener(name, msg);
        } catch (err) {
          failure = failure || err;
        }
      }
      if (failure) throw failure;
    },
    onConnect: () => log('INFO', `🔗 Gateway connected to ${name} engine IPC`),
    onDisconnect: () => {
      log('INFO', `🔗 Gateway disconnected from ${name} engine IPC`);
      io.engineDown(name);
    },
  });
  return client;
};

const exchangeIPCMap = Object.fromEntries(
  exchanges.map(({ name }) => [name, createExchangeIPC(resolveIpcPort(name), name)]),
);

// ============ Shared Candle Cache ============

const candleCache = createCandleCache();

// Construct shared feeds before the features that subscribe to them.
const providers = createProviderStore({ dataDir: DATA_DIR });
const features = createGatewayFeatures([
  require('./src/btc-feed').createFeature,
  require('./src/updown').createFeature,
  require('./src/sentinel').createFeature,
  require('./src/arbitrage').createFeature,
], {
  io, readJSON, writeJSON, DATA_DIR, providers, candleCache, exchangeIPCMap, log,
  track: gatewayShutdown.track, onIpcEvent: (listener) => ipcEventListeners.push(listener),
});
const runBackup = createGatewayBackupRunner({ exchangeIPCMap, featureWriters: features.writers });
const backupScheduler = createBackupScheduler({
  getConfig: getBackupConfig,
  isStopping: gatewayShutdown.isStopping,
  track: gatewayShutdown.track,
  log,
  alert: (message, data) => tradeEvents.error('system', message, data),
  kinds: createBackupKinds({ runBackup, log }),
});
const rescheduleBackupTimer = () => backupScheduler.reschedule();

const sharedDeps = { trackBackgroundWork: gatewayShutdown.track, io, calculateCostBasis, getNextTradeInfo, readJSON, writeJSON, DATA_DIR, notifier, exchangeIPCMap, rescheduleBackupTimer };

features.register(routes, io);
require('./src/routes/ai-routes')(routes, { ...sharedDeps, providers });
require('./src/routes/settings-routes')(routes, {
  ...sharedDeps, candleCache, runBackup,
  getGatewayWriters: () => createGatewayWriters(features.writers(), { reloadOnResume: true }),
  getBackupSchedulerStatus: () => backupScheduler.getStatus(),
});
require('./src/routes/candle-routes')(routes, { candleCache });
require('./src/routes/exchange-routes')(routes, sharedDeps);
require('./src/routes/regime-routes')(routes, sharedDeps);
require('./src/routes/keys-routes')(routes, sharedDeps);
require('./src/routes/backtest-routes')(routes, sharedDeps);

// ============ Health Aggregation ============

const runtimeHealthMonitor = createRuntimeHealthMonitor({
  exchangeIPCMap,
  getConfiguredFunds,
  getEnabledFunds,
  getFeatureHealth: features.health,
});

routes.get('/api/health', asyncRoute(async (req, res) => {
  const { status, engines, funds } = await runtimeHealthMonitor.getHealth();

  res.json({
    status,
    gateway: { uptime: process.uptime(), pid: process.pid },
    engines,
    funds,
    timestamp: new Date().toISOString(),
  });
}));

// ============ Static Files ============

// Catch-all for unhandled API routes — return JSON 404 instead of falling through to HTML
app.all('/api/*splat', (req, res) => {
  res.status(404).json({ success: false, error: 'Not found' });
});

app.use(express.static(path.join(__dirname, 'admin', 'dist')));

app.get('*splat', (req, res) => {
  const indexPath = path.join(__dirname, 'admin', 'dist', 'index.html');
  if (fs.existsSync(indexPath)) {
    res.sendFile(indexPath);
  } else {
    res.status(404).send('Admin UI not built. Run: cd admin && npm run build');
  }
});

// ============ Error Handling ============

// Centralized JSON error boundary (issue #530) — see src/error-middleware.js
// for the implementation (kept in its own module so it can be unit-tested
// directly). Registered here, after every route registration, the static
// file server, and the SPA catch-all, as a 4-arity function so Express
// recognizes it as error-handling middleware and it becomes the app's
// last-resort handler for every rejection.
app.use((err, req, res, next) => errorMiddleware(err, req, res, next));

// ============ PM2 Log Streaming ============

const { createLogStreamRegistry, registerLogStreamHandlers, disconnectLogStream } = require('./src/log-stream-manager');

const activeLogStreams = createLogStreamRegistry(); // socketId -> { process, processName }

const ALLOWED_LOG_PROCESSES = new Set(['critical-mass', ...exchanges.map(({ pm2Name }) => pm2Name)]);

// ============ WebSocket ============

const { tradeEvents } = require('./src/trade-events');

tradeEvents.on('trade', (event) => {
  io.emit('trade:event', event);
});

// The bus handles room subscriptions.
io.on('connection', (socket) => {
  log('INFO', `WebSocket client connected: ${socket.id}`);
  socket.on('disconnect', () => {
    disconnectLogStream({ socket, registry: activeLogStreams, log });
    log('INFO', `WebSocket client disconnected: ${socket.id}`);
  });

  // PM2 log streaming
  registerLogStreamHandlers({
    socket,
    registry: activeLogStreams,
    spawnFn: spawn,
    log,
    allowedProcesses: ALLOWED_LOG_PROCESSES,
  });
});

// ============ Scheduler ============

const dcaScheduler = createDcaScheduler({ isStopping: gatewayShutdown.isStopping, track: gatewayShutdown.track });

// ============ Start Server ============
//
// Own every HTTP listener BEFORE any writer, scheduler or exchange connection
// starts — the gateway-side counterpart of the engines' bind-first rule
// (#816). A second gateway on the same port (`node server.js` or `npm run dev`
// beside the PM2 process) must fail here without connecting to the engines,
// rewriting UpDown/Sentinel state, placing a scheduled DCA buy or sending
// Telegram. Routes and services are constructed above so a request admitted
// right after the bind finds them; nothing below has side effects until the
// bind resolves.

const extraServers = [];
const attachExtraServer = (s) => {
  io.attach(s);
  extraServers.push(s);
};
const detachExtraServer = (s) => {
  io.detach(s);
  const i = extraServers.indexOf(s);
  if (i !== -1) extraServers.splice(i, 1);
};

const scanLateTailscale = () => {
  tailscaleWatcher?.scan().catch((error) => log('WARN', `Tailscale scan failed: ${error.message}`));
};

// With HOST unset, discover Tailscale interfaces after enrollment or late
// interface startup. Keep the scanner gated on live credentials, not boot state.
const watchLateTailscale = () => {
  if (process.env.HOST?.trim()) return;
  tailscaleWatcher = watchTailscaleListeners({
    bound: LISTEN_HOSTS,
    port: PORT,
    createServer: () => http.createServer(app),
    onExtra: attachExtraServer,
    onExtraFailed: detachExtraServer,
    isStopping: () => gatewayShutdown.isStopping() || (!operatorAuth.hasPassword() && !operatorAuth.hasRemoteBootstrap()),
    log,
  });
  // Enrollment can arrive during the initial loopback binds, before the watcher exists.
  if (!ALLOW_REMOTE_LISTEN && operatorAuth.hasPassword()) scanLateTailscale();
};

const startGatewayServices = () => {
  if (gatewayShutdown.isStopping()) return;

  const enabledExchanges = getEnabledExchanges();

  const { version } = require('./package.json');
  log('INFO', `\n⚛  Critical Mass v${version}\n·  ·  · ◉ ·  ·  ·\nBTC Accumulation Engine\n`);
  log('INFO', `Critical Mass running on ${LISTEN_HOSTS.map((h) => `http://${h}:${PORT}`).join(' ')}`);
  watchLateTailscale();
  log('INFO', `Configured exchanges: ${getConfiguredExchanges().join(', ')}`);
  log('INFO', `Enabled exchanges: ${enabledExchanges.length > 0 ? enabledExchanges.join(', ') : 'none'}`);

  for (const { exchange, pair } of getEnabledFunds()) {
    const config = normalizeConfig(getFundConfig(exchange, pair));
    const intervalLabel = formatInterval(config.intervalType);
    const timeUntilNext = getTimeUntilNext(config.intervalType);
    log('INFO', `[${fundLabel(exchange, pair)}] Interval: ${intervalLabel}, next trade in ${timeUntilNext.formatted}`);
  }

  // Notifier first, so every event the starts below emit is delivered.
  notifier.start();

  // Regime engine auto-resume and market data services are owned by the
  // engine processes; the gateway only attaches to them.
  for (const ipc of Object.values(exchangeIPCMap)) ipc.connect();

  // Seed candle cache from public APIs (non-blocking)
  candleCache.seedAll();

  features.start();

  logRotator.start();

  // Start backup scheduler
  rescheduleBackupTimer();

  reportDcaDeprecation();
  dcaScheduler.start();
};

bindGatewayListeners({
  hosts: LISTEN_HOSTS,
  port: PORT,
  server,
  createServer: () => http.createServer(app),
  onExtra: attachExtraServer,
  log,
}).then(startGatewayServices, (err) => {
  // A shutdown that began mid-bind closes these servers itself; its own exit
  // path owns the outcome.
  if (gatewayShutdown.isStopping()) return;
  log('ERROR', `Gateway failed to bind http://${err.host}:${err.port} (${err.code || err.message}) — is another gateway running? No writer, scheduler or engine connection was started`);
  process.exit(1);
});

// ============ Graceful Shutdown ============

const gracefulShutdown = gatewayShutdown.shutdown;

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// Last-resort fault reporters (issue #532): log + push a critical Telegram
// message before the process dies, so a gateway crash isn't silent. The
// notifier lives here, so its queue is flushed rather than lost on exit.
registerProcessGuards({
  logger: createContextLogger({ module: 'gateway' }),
  source: 'gateway',
  flush: () => notifier.flush(),
});
