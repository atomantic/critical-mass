require('../src/runtime-env').loadRuntimeEnv();
require('../src/data-writer-fence').holdDataWriterUntilExit();

// PM2 entry point for the exchange engines; the engine body lives in src/engine-main.js.
require('../src/engine-main').runEngine();
