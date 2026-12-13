// @ts-check
// Some engine suites use a dry-run engine as a network-free way to drive the
// live wallet preflight (a held, tiny or empty balance). Dry-run sizes against
// a paper balance (#3098), so requiring this BEFORE the engine modules (they
// destructure at load) points their quote reads back at the mock adapter.
const pureHelpers = require('../../src/regime/regime-pure-helpers');

const createReader = pureHelpers.createQuoteBalanceReader;
pureHelpers.createQuoteBalanceReader = (deps) => createReader({ ...deps, isDryRun: false });
