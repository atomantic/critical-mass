'use strict';
// Actual protected shell navigation; no browser-local network mocks.
const { aggregate } = require('../scripts/lib/perf-metrics');
const { setTimeout: delay } = require('node:timers/promises');
// Long waits take the harness's abort signal; short polls end at the next
// browser call, which rejects once aborted.
const pause = (ms, signal) => delay(ms, undefined, { signal });
async function waitFor(browser, expression) {
  for (let i = 0; i < 300; i++) {
    if (await browser.evaluate(expression)) return;
    await pause(50);
  }
  throw new Error('browser content did not become useful before the deadline');
}
const state = `(() => {
  const socket = window.__perfSocket();
  return { connected: socket.connected, id: socket.id,
    statusListeners: socket.listeners('regime:status').length,
    connectListeners: socket.listeners('connect').length,
    tradeListeners: socket.listeners('trade:event').length };
})()`;
const pagination = `document.querySelector('main nav[aria-label="Transactions pages"]')`;
const rowCount = `${pagination} && document.querySelectorAll('main table tbody tr').length`;
const configReady = `location.pathname.endsWith('/config') && !!document.querySelector('main input')`;
async function runBrowserScenario({ browser, fixture, metrics, idleMs = 60000, signal = undefined }) {
  const checks = [];
  const check = (name, ok) => checks.push({ name, ok: Boolean(ok) });
  const route = '/coinbase/BTC-USDC/transactions';
  // Count commits from the real React root in this disposable browser fixture.
  await browser.call('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__perfRootCommits = 0;
    window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
      supportsFiber: true,
      renderers: new Map(),
      inject(renderer) { const id = this.renderers.size + 1; this.renderers.set(id, renderer); return id; },
      onCommitFiberRoot() { window.__perfRootCommits++; },
      onCommitFiberUnmount() {},
    };
  ` });
  await browser.call('Page.navigate', { url: fixture.baseUrl + route });
  await waitFor(browser, `!!document.querySelector('#operator-password')`);
  await browser.evaluate(`(() => {
    const input = document.querySelector('#operator-password');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(fixture.password)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await browser.evaluate(`document.querySelector('#operator-password').form.requestSubmit()`);
  await waitFor(browser, `${rowCount} === 100`);
  await browser.call('Page.navigate', { url: 'about:blank' });
  await waitFor(browser, `location.href === 'about:blank'`);
  await browser.call('Network.clearBrowserCache');
  await browser.call('Network.setCacheDisabled', { cacheDisabled: true });
  metrics.phase = 'transactions';
  const coldStart = performance.now();
  await browser.call('Page.navigate', { url: fixture.baseUrl + route });
  await waitFor(browser, `${rowCount} === 100 && window.__perfSocket().connected`);
  await browser.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const timeToUsefulMs = Math.round(performance.now() - coldStart);
  check('bounded rendered Transactions rows', await browser.evaluate(rowCount) === 100);
  await pause(500, signal); // settle cold navigation reads before measuring idle activity
  await metrics.flush();
  const transactions = aggregate(metrics.collector, metrics.phase, performance.now() - coldStart);
  const txState = await browser.evaluate(state);
  await browser.evaluate(`void (window.__perfTradeListeners = window.__perfSocket().listeners('trade:event'))`);
  check('Transactions shell has no regime status listener', txState.statusListeners === 0);
  const rootCommitsBeforeStatusWindow = await browser.evaluate('window.__perfRootCommits');
  metrics.phase = 'transactions-idle';
  const statusWindowStarted = performance.now();
  await pause(10500, signal); // covers the former 10-second polling cadence
  await metrics.flush();
  const transactionsIdle = aggregate(metrics.collector, metrics.phase, performance.now() - statusWindowStarted);
  const rootCommitsAfterStatusWindow = await browser.evaluate('window.__perfRootCommits');
  const statusCommitMeasurement = {
    durationMs: Math.round(performance.now() - statusWindowStarted),
    rootCommitsBefore: rootCommitsBeforeStatusWindow,
    rootCommitsAfter: rootCommitsAfterStatusWindow,
    rootCommitsDuringStatusWindow: rootCommitsAfterStatusWindow - rootCommitsBeforeStatusWindow,
  };
  check('status telemetry causes no Transactions root commits while idle', statusCommitMeasurement.rootCommitsDuringStatusWindow === 0);
  check('idle Transactions makes no fills or config reads', !Object.keys(transactionsIdle.http).some(key => /\/regime\/fills|\/config(?:\?|$)/.test(key)));
  check('Transactions receives no unneeded regime status frames', !transactions.ws['in regime:status'] && !transactionsIdle.ws['in regime:status']);

  metrics.phase = 'transactions-page-2';
  await browser.evaluate(`Array.from(${pagination}.querySelectorAll('button')).find(button => button.textContent.trim() === 'Next').click()`);
  await waitFor(browser, `${rowCount} === 100 && ${pagination}.textContent.includes('Page 2 of')`);
  await metrics.flush();
  check('page response cap and compact projection', metrics.pages.some(page => page.phase === 'transactions' && page.index === 0)
    && metrics.pages.some(page => page.phase === 'transactions-page-2' && page.index === 1)
    && metrics.pages.every(page => page.rows === 100 && page.total === 30000 && page.compact && page.bytes < 300 * 1024));
  check('no eager details requests', !metrics.collector.http.some(row => row.phase.startsWith('transactions') && /details/.test(row.endpoint)));

  metrics.phase = 'config-load';
  const configStart = performance.now();
  await browser.evaluate(`document.querySelector('a[href="/coinbase/BTC-USDC/config"]').click()`);
  await waitFor(browser, configReady);
  await pause(500, signal); // settle navigation reads before starting the idle window
  await metrics.flush();
  const configLoad = aggregate(metrics.collector, metrics.phase, performance.now() - configStart);
  const configState = await browser.evaluate(state);
  check('Config has no regime status listener', configState.statusListeners === 0);
  metrics.phase = 'config-idle';
  const idleStart = performance.now();
  await pause(idleMs, signal);
  await metrics.flush();
  const config = aggregate(metrics.collector, metrics.phase, performance.now() - idleStart);
  check('Config receives no unneeded regime status frames', !config.ws['in regime:status']);
  check('Config idle does not poll regime status over HTTP', !Object.keys(config.http).some(key => /regime\/status/.test(key)));
  check('Config idle makes no timer-driven HTTP reads', Object.keys(config.http).length === 0);
  check('Config idle receives only change-driven compact regime state frames', (config.ws['in regime:state']?.count || 0) <= 1 && (config.ws['in regime:state']?.bytes || 0) < 1024);
  check('Config does not hydrate historical fills', ![...Object.keys(configLoad.http), ...Object.keys(config.http)].some(key => /\/fills/.test(key)));
  check('unmounted Transactions leaves no fills and manual-trades polling', !Object.keys(config.http).some(key => /fills|manual-trades/.test(key)));
  check('stable Config reference reads are not repeatedly transferred', !Object.keys(config.http).some(key => /\/config(?:\?|$)/.test(key)));
  check('Transactions unmount preserves shell trade-event consumer', txState.tradeListeners > 0 && await browser.evaluate(`
    window.__perfTradeListeners.every(listener => window.__perfSocket().listeners('trade:event').includes(listener))
  `));
  metrics.phase = 'validation';
  check('gateway enforces the page cap on oversized requests', await browser.evaluate(`fetch('/api/coinbase/regime/fills?pair=BTC-USDC&paged=true&pageSize=99999').then(r => r.json()).then(data => data.fills?.length === 100)`));
  const edited = await browser.evaluate(`fetch('/api/coinbase/config?pair=BTC-USDC', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ regime: { baseSizeUsdc: 51 } }) }).then(r => r.ok)`);
  await browser.evaluate(`document.querySelector('a[href="/coinbase/BTC-USDC/transactions"]').click()`);
  await waitFor(browser, `location.pathname.endsWith('/transactions') && ${rowCount} === 100`);
  metrics.phase = 'config-remount';
  await browser.evaluate(`document.querySelector('a[href="/coinbase/BTC-USDC/config"]').click()`);
  await waitFor(browser, configReady);
  await metrics.flush();
  check('remount invalidates stable config after a change', edited && metrics.changedConfigRead);
  metrics.phase = 'reconnect';
  const visiblePrices = `(() => {
    const prices = document.querySelector('main').textContent.match(/(?:61|62|63|64),[0-9]{3}(?:\\.[0-9]{2})?/g) || [];
    return Object.fromEntries(prices.map(price => [price.slice(0, 2), price]));
  })()`;
  const reconnect = async prefixes => {
    await waitFor(browser, `${JSON.stringify(prefixes)}.every(prefix => (${visiblePrices})[prefix])`);
    const beforePrices = await browser.evaluate(visiblePrices);
    const before = await browser.evaluate(state);
    await browser.evaluate('void window.__perfSocket().reconnect()');
    await waitFor(browser, `window.__perfSocket().connected && window.__perfSocket().id !== ${JSON.stringify(before.id)}`);
    // Existing DOM values cannot establish recovery: require a newer live
    // fixture tick for each visible fund after the new transport connects.
    await waitFor(browser, `${JSON.stringify(prefixes)}.every(prefix => (${visiblePrices})[prefix] && (${visiblePrices})[prefix] !== ${JSON.stringify(beforePrices)}[prefix])`);
    const after = await browser.evaluate(state);
    return ['statusListeners', 'connectListeners', 'tradeListeners'].every(key => before[key] === after[key]);
  };
  await browser.evaluate(`document.querySelector('a[href="/coinbase/BTC-USDC"]').click()`);
  await waitFor(browser, `(window.__perfSocket?.().listeners('regime:status').length || 0) === 1`);
  check('fund-specific consumer reconnect restores exactly its listeners', await reconnect(['61']));
  check('fund consumer filters sibling telemetry after reconnect', await browser.evaluate("!document.querySelector('main').textContent.includes('62,')"));
  await browser.evaluate(`document.querySelector('a[href="/"]').click()`);
  await waitFor(browser, `location.pathname === '/' && (window.__perfSocket?.().listeners('regime:status').length || 0) === 1`);
  check('Overview shared dispatcher reconnect restores exactly its listeners', await reconnect(['61', '62', '63', '64']));
  await browser.evaluate(`document.querySelector('a[href="/coinbase/BTC-USDC"]').click()`);
  await waitFor(browser, `location.pathname === '/coinbase/BTC-USDC' && !!document.querySelector('a[href="/coinbase/BTC-USDC/config"]')`);
  await browser.evaluate(`document.querySelector('a[href="/coinbase/BTC-USDC/config"]').click()`);
  await waitFor(browser, `location.pathname.endsWith('/config') && window.__perfSocket().listeners('regime:status').length === ${configState.statusListeners}`);
  check('Overview unmount removes the shared dispatcher', true);
  await pause(500, signal);
  await metrics.flush();
  check('completed HTTP reads succeeded', metrics.collector.http.every(row => row.status >= 200 && row.status < 400));
  check('no browser runtime exceptions', metrics.runtimeErrors === 0);
  return { timeToUsefulMs, transactions, transactionsIdle, configLoad, config, statusCommitMeasurement, checks, failedReads: metrics.collector.http.filter(row => row.status >= 400).map(row => ({ endpoint: row.endpoint, status: row.status, phase: row.phase })) };
}
module.exports = { runBrowserScenario, waitFor };
