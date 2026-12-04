// Load src/sentinel/feed-poller.js over a fake network and logger. The module
// destructures both at load, so each call reloads it.
const { loadWithFakes } = require('./module-fakes');

/**
 * @param {{ fetchBounded: (...args: any[]) => Promise<any>, warn?: (...args: any[]) => void }} fakes
 */
const loadFeedPoller = ({ fetchBounded, warn = () => {} }) => loadWithFakes('sentinel/feed-poller', {
  'bounded-fetch': (actual) => ({ ...actual, fetchBounded }),
  logger: () => ({ createContextLogger: () => ({ warn }) }),
});

/** Placeholder for a pubDate defaulted to the fetch time. */
const NOW = '<now>';

/** Run fetchFeedOutcome over `xml` with the network and logger stubbed out. */
const fetchOutcome = async (xml) => {
  const warnings = [];
  const poller = loadFeedPoller({
    fetchBounded: async () => ({ ok: true, text: async () => xml }),
    warn: (_message, meta) => warnings.push(meta?.action),
  });
  const before = Date.now();
  const outcome = JSON.parse(JSON.stringify(
    await poller.fetchFeedOutcome({ name: 'fixture', url: 'https://example.com/feed' })));
  const after = Date.now();
  for (const item of outcome.items) {
    const at = Date.parse(item.pubDate);
    if (at >= before && at <= after) item.pubDate = NOW;
  }
  return { ...outcome, warnings };
};

module.exports = { loadFeedPoller, fetchOutcome, NOW };
