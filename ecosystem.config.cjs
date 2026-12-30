// Read by PM2 on native installs and by scripts/container-supervisor.js in the
// container image. The supervisor applies only the settings used below.
require('./src/runtime-env').loadRuntimeEnv();

const exchanges = require('./src/config/exchanges');

/** @type {{API: number, UI: number} & Partial<Record<`${string}_IPC`, number>>} */
const PORTS = {
  API: 5570, // Express API server + static admin UI (gateway)
  UI: 5571, // Vite dev server (admin UI development)
  ...Object.fromEntries(exchanges.map(({ name, ipcPort }) => [`${name.toUpperCase()}_IPC`, ipcPort])),
};

// PM2 SIGTERM->SIGKILL grace for exchange engines. Must stay above the engines'
// in-process force-exit watchdog (SHUTDOWN_WATCHDOG_MS in src/engine/engine-main.js)
// and below the Docker stop_grace_period. PM2's 1600ms default would SIGKILL mid-save.
const ENGINE_KILL_TIMEOUT_MS = 25000;

// PM2 restarts a process whose memory exceeds this. At 512M the gateway was
// restarted by full backups and by an UpDown source switch (~600 MB peaks), and a
// live engine once at ~540 MB, which interrupts trading. Leave wide headroom.
const MAX_MEMORY_RESTART = "4G";

// Exit status of a permanent startup refusal (EXIT_STARTUP_REFUSED in
// src/config/layout-preflight.js). PM2 leaves such a process stopped instead of
// restarting it into the same refusal every restart_delay.
const STARTUP_REFUSED_EXIT_CODE = 78;

function engineApp({ name, ipcPort, pm2Name }) {
  return {
    name: pm2Name,
    script: "engines/exchange-engine.js",
    cwd: __dirname,
    interpreter: "node",
    env: {
      NODE_ENV: "production",
      EXCHANGE_NAME: name,
      EXCHANGE_IPC_PORT: ipcPort,
      NODE_OPTIONS: "--dns-result-order=ipv4first",
    },
    watch: false,
    autorestart: true,
    max_restarts: 10,
    min_uptime: "10s",
    restart_delay: 5000,
    stop_exit_codes: [STARTUP_REFUSED_EXIT_CODE],
    kill_timeout: ENGINE_KILL_TIMEOUT_MS,
    max_memory_restart: MAX_MEMORY_RESTART,
    out_file: `./logs/${pm2Name}-out.log`,
    error_file: `./logs/${pm2Name}-error.log`,
    log_date_format: "YYYY-MM-DD HH:mm:ss",
    merge_logs: true,
  };
}

module.exports = {
  PORTS, // Export for other configs to reference

  apps: [
    {
      name: "critical-mass",
      script: "server.js",
      cwd: __dirname,
      interpreter: "node",
      env: {
        NODE_ENV: "production",
        PORT: PORTS.API,
        ...Object.fromEntries(exchanges.map(({ portEnv, ipcPort }) => [portEnv, ipcPort])),
        OPERATOR_BOOTSTRAP_SECRET: process.env.OPERATOR_BOOTSTRAP_SECRET,
        OPERATOR_BOOTSTRAP_SECRET_FILE: process.env.OPERATOR_BOOTSTRAP_SECRET_FILE,
        NODE_OPTIONS: "--dns-result-order=ipv4first", // Force IPv4 for API stability (IPv6 rotates)
      },
      watch: false,
      autorestart: true,
      max_restarts: 10,
      min_uptime: "10s",
      restart_delay: 5000,
      stop_exit_codes: [STARTUP_REFUSED_EXIT_CODE],
      kill_timeout: 35000, // Gateway drain deadline is 30s; leave time for its exit.
      max_memory_restart: MAX_MEMORY_RESTART,
      out_file: "./logs/critical-mass-out.log",
      error_file: "./logs/critical-mass-error.log",
      log_date_format: "YYYY-MM-DD HH:mm:ss",
      merge_logs: true,
    },
    ...exchanges.map(engineApp),
    ...(process.env.CRITICAL_MASS_DEV_UI === "1" ? [{
      name: "critical-mass-ui",
      script: `${__dirname}/admin/node_modules/vite/bin/vite.js`,
      cwd: `${__dirname}/admin`,
      interpreter: "node",
      args: ["--host", "0.0.0.0", "--port", String(PORTS.UI)],
      env: {
        NODE_ENV: "development",
        VITE_PORT: PORTS.UI,
        VITE_API_PORT: PORTS.API,
      },
      watch: false,
      autorestart: true,
      max_restarts: 5,
      min_uptime: "10s",
    }] : []),
  ].map(app => app.env.NODE_ENV === "production" ? { ...app, env_production: app.env } : app),
};
