require('./src/runtime-env').loadRuntimeEnv();
require('./src/data-writer-fence').holdDataWriterUntilExit();

const { createContextLogger } = require('./src/logger');
const { guardCurrentLayout } = require('./src/layout-preflight');
const { guardIncompleteRestore } = require('./src/restore-apply');
const { initializeConfig } = require('./src/config-utils');
const { registerProcessGuards } = require('./src/process-guard');

// A backup restore that a crash interrupted leaves data/ as a mix of
// archive-era and current-era files. Finish its rollback BEFORE anything reads
// persisted state (migration included) — and refuse to start at all if the
// rollback cannot complete, rather than serving mismatched accounting data
// (issue #431).
guardIncompleteRestore({ processLabel: 'gateway', logger: createContextLogger({ module: 'server' }) });

guardCurrentLayout({ processLabel: 'gateway', logger: createContextLogger({ module: 'server' }) });
initializeConfig();

// The gateway body lives in src/gateway-app.js; constructing it starts
// nothing, and start() binds every listener before any service starts.
const gateway = require('./src/gateway-app').createGateway();
gateway.start();

// ============ Graceful Shutdown ============

process.on('SIGTERM', () => gateway.shutdown('SIGTERM'));
process.on('SIGINT', () => gateway.shutdown('SIGINT'));

// Last-resort fault reporters (issue #532): log + push a critical Telegram
// message before the process dies, so a gateway crash isn't silent. The
// notifier lives in the gateway, so its queue is flushed rather than lost on exit.
registerProcessGuards({
  logger: createContextLogger({ module: 'gateway' }),
  source: 'gateway',
  flush: () => gateway.notifier.flush(),
});
