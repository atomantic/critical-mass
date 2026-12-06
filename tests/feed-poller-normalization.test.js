const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { loadFeedPoller } = require('./helpers/feed-poller-harness');

const fetchXML = async (xml) => {
  const warnings = [];
  const poller = loadFeedPoller({
    fetchBounded: async () => ({ ok: true, text: async () => xml }),
    warn: (...args) => warnings.push(args),
  });
  const { items } = await poller.fetchFeedOutcome({ name: 'fixture', url: 'https://example.com/feed' });
  return { items: JSON.parse(JSON.stringify(items)), warnings };
};

describe('feed item normalization', () => {
  it('retains RSS items with invalid dates using a current timestamp', async () => {
    const { items, warnings } = await fetchXML(`<rss><channel>
      <item><guid>a</guid><title>First</title><pubDate>2026-09-01</pubDate></item>
      <item><guid>bad</guid><title>Bad date</title><pubDate>not-a-date</pubDate></item>
      <item><guid>b</guid><title>Last</title><link>javascript:alert(1)</link></item>
    </channel></rss>`);
    assert.deepEqual(items.map(item => item.guid), ['a', 'bad', 'b']);
    assert.equal(items[0].pubDate, '2026-09-01T00:00:00.000Z');
    assert.ok(Number.isFinite(Date.parse(items[1].pubDate)));
    assert.equal(items[2].link, '');
    assert.equal(warnings.length, 0);
  });

  it('normalizes Atom text constructs with attributes and numeric RSS text', async () => {
    const { items } = await fetchXML(`<feed><entry><id>atom-1</id>
      <title type="text">News</title><summary type="html">&lt;p&gt;Details&lt;/p&gt;</summary>
      <link href="https://example.com/article"/><updated>2026-09-01</updated>
    </entry></feed>`);
    assert.equal(items.length, 1);
    assert.equal(items[0].title, 'News');
    assert.equal(items[0].description, 'Details');
    const rss = await fetchXML('<rss><channel><item><guid>r</guid><title>123</title><description>456</description></item></channel></rss>');
    assert.equal(rss.items[0].title, '123');
    assert.equal(rss.items[0].description, '456');
  });

  it('retains Atom entries with malformed dates using a current timestamp', async () => {
    const { items } = await fetchXML('<feed><entry><id>bad</id><updated>invalid</updated></entry><entry><id>good</id><title>Valid</title></entry></feed>');
    assert.deepEqual(items.map(item => item.guid), ['bad', 'good']);
    assert.ok(Number.isFinite(Date.parse(items[0].pubDate)));
    assert.ok(Number.isFinite(Date.parse(items[1].pubDate)));
  });

  it('fetches at most four feeds concurrently while preserving configured order', async () => {
    let active = 0;
    let peak = 0;
    const responseCaps = [];
    const poller = loadFeedPoller({
      fetchBounded: async (url, _init, options) => {
        active++;
        peak = Math.max(peak, active);
        responseCaps.push(options.maxResponseBytes);
        try {
          await new Promise(resolve => setImmediate(resolve));
          return { ok: true, text: async () => `<rss><channel><item><guid>${url}</guid></item></channel></rss>` };
        } finally {
          active--;
        }
      },
    });
    const feeds = Array.from({ length: 9 }, (_, i) => ({ name: `feed-${i}`, url: `https://example.com/${i}` }));
    const result = await poller.fetchAllFeeds(feeds);
    assert.equal(peak, 4);
    assert.deepEqual(responseCaps, Array(9).fill(2 * 1024 * 1024));
    assert.deepEqual(JSON.parse(JSON.stringify(result.items.map(item => item.source))), feeds.map(feed => feed.name));
  });
});
