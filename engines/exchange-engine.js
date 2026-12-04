require('../src/runtime-env').loadRuntimeEnv();

// PM2 entry point for the exchange engines; the engine body lives in src/engine-main.js.
require('../src/engine-main').runEngine();
