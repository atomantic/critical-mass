'use strict';
// Explicit browser smoke: npm run test:browser-smoke
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { startChrome } = require('./lib/perf-cdp');
const { stopChild } = require('./lib/perf-browser-fixture');
const { trapSignals } = require('./lib/interrupt');

const CLEANUP_FAILED = 'Smoke fixture cleanup failed';
const BUILD_SCRIPT = path.join(__dirname, 'lib/react19-smoke-build.js');

/**
 * @param {AbortSignal} signal
 * @param {string} buildScript
 */
async function smoke(signal, buildScript) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-react19-smoke-'));
  let builder, browser, server;
  const errors = [];
  try {
    builder = spawn(process.execPath, [buildScript, dir], { stdio: ['ignore', 'inherit', 'inherit'] });
    if ((await once(builder, 'exit', { signal }))[0] !== 0) throw new Error('Smoke UI build failed');
    server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://fixture');
      const file = path.resolve(dir, '.' + decodeURIComponent(url.pathname));
      if (!file.startsWith(dir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        res.writeHead(404).end(); return;
      }
      res.setHeader('content-type', file.endsWith('.js') ? 'text/javascript' : 'text/html');
      fs.createReadStream(file).pipe(res);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening', { signal });
    const address = server.address();
    assert.ok(address && typeof address !== 'string', 'Smoke server must have a TCP address');
    browser = await startChrome(undefined, { signal });
    browser.on('Runtime.exceptionThrown', () => errors.push('uncaught browser exception'));
    browser.on('Runtime.consoleAPICalled', event => { if (event.type === 'error') errors.push('browser console error'); });
    await browser.call('Page.navigate', { url: 'http://127.0.0.1:' + address.port + '/tests/react19-smoke.html' });
    const waitFor = async expression => {
      for (let i = 0; i < 300; i++) {
        assert.deepEqual(errors, []);
        if (await browser.evaluate(expression)) return;
        await delay(50, undefined, { signal });
      }
      throw new Error('Rendering assertion timed out: ' + expression);
    };
    // A mount alone cannot prove a Three renderer works: require actual draw calls.
    await waitFor('window.__smokeDraws > 5 && !!document.querySelector(\'canvas[aria-label^="Celestial system:"]\')');
    await waitFor('[...document.querySelectorAll("#layers path.candle-bodies")].flatMap(el => el.getAttribute("d").match(/M[^ ]+ /g) || []).length === 4');
    // Every rendered body of each celestial preview must project inside the frame (issue #1812),
    // at several orbit-clock phases so nested motion cannot carry a body out of view.
    const PADDING_LIMIT = 1; // NDC; fitting adds its own padding on top
    for (const id of ['celestial-five-desktop', 'celestial-five-mobile', 'celestial-single', 'celestial-siblings', 'celestial-incoming']) {
      // Previews mount their canvas only near the viewport, so bring each one into view first.
      await browser.evaluate('(document.querySelector("#' + id + '").scrollIntoView({ block: "center" }), true)');
      // The canvas element appears before fiber has configured its root.
      await waitFor('(async () => !!(await window.__celestialProjection("#' + id + '", 0))?.count)()');
      for (const elapsed of [0, 35, 90, 210, 480, 1300]) {
        const projection = await browser.evaluate('window.__celestialProjection("#' + id + '", ' + elapsed + ')');
        const { count, wireframes, bounds, camera } = projection;
        // Two orders of four wireframe meshes each (issue #3079).
        assert.equal(wireframes, id === 'celestial-incoming' ? 8 : 0, id + ': incoming order meshes');
        assert.ok(count > 0 && camera.every(Number.isFinite), id + ': scene must have finite camera and meshes');
        for (const [edge, value] of Object.entries(bounds)) {
          assert.ok(Number.isFinite(value) && Math.abs(value) <= PADDING_LIMIT, id + ' t=' + elapsed + ': projected ' + edge + '=' + value + ' falls outside the preview');
        }
      }
    }
    assert.equal(await browser.evaluate('window.__celestialProjection("#celestial-empty", 0)'), null, 'empty system renders no canvas');
    assert.match(await browser.evaluate('document.querySelector("#celestial-empty").textContent'), /No celestial bodies yet/);
    const geometry = () => browser.evaluate(`(() => {
      const host = document.querySelector('#layers');
      return {
        xs: [...host.querySelectorAll('path.candle-bodies')]
          .flatMap(el => [...el.getAttribute('d').matchAll(/M([^ ]+) /g)].map(m => Number(m[1])))
          .sort((a, b) => a - b),
        cloudCount: host.querySelectorAll('polygon.cloud-bullish, polygon.cloud-bearish').length,
        markers: [...host.querySelectorAll('text[font-weight="bold"]')].map(el => el.textContent),
        invalid: /NaN|Infinity/.test(host.innerHTML),
      };
    })()`);
    const initial = await geometry();
    assert.equal(initial.cloudCount, 2);
    assert.deepEqual(initial.markers, ['OPEN', 'CLOSE', 'OPEN']);
    assert.ok(initial.xs.every((x, i) => Number.isFinite(x) && (!i || x > initial.xs[i - 1])), 'repeated time labels must occupy distinct coordinates');
    assert.equal(initial.invalid, false);
    // Exercise the actual BTCPriceChart + hook, not only standalone layers.
    await waitFor('[...document.querySelectorAll("#btc path.candle-bodies")].flatMap(el => el.getAttribute("d").match(/M[^ ]+ /g) || []).length > 2 && document.querySelectorAll("#btc polygon").length > 0 && [...document.querySelectorAll("#btc text")].some(el => el.textContent === "OPEN")');
    await browser.evaluate('document.querySelector("#resize").click()');
    await waitFor('document.querySelector("#layers svg").getBoundingClientRect().width === 420');
    const resized = await geometry();
    assert.ok(resized.xs.at(-1) < initial.xs.at(-1), 'overlay geometry must follow responsive width');
    assert.equal(resized.invalid, false);
    await browser.evaluate('document.querySelector("#empty").click()');
    await waitFor('document.querySelectorAll("#layers path.candle-bodies, #layers path.candle-wicks, #layers polygon").length === 0');
    await browser.evaluate('window.__smokeUnmount()');
    assert.equal(await browser.evaluate('document.querySelectorAll("canvas, svg").length'), 0);
    assert.deepEqual(errors, []);
    console.log('PASS: React 19 StrictMode, repeated-label overlays, responsive resize, actual BTC chart, all Celestial tiers/WebGL draws, empty data and unmount.');
  } finally {
    server?.closeAllConnections();
    const results = await Promise.allSettled([stopChild(builder), browser?.stop(), server && new Promise(resolve => server.close(resolve))]);
    const failures = results.flatMap(result => (result.status === 'rejected' ? [result.reason] : []));
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, CLEANUP_FAILED);
  }
}

/** @returns {Promise<number>} the process exit code */
async function main({ buildScript = BUILD_SCRIPT } = {}) {
  const interrupt = trapSignals();
  try {
    await smoke(interrupt.signal, buildScript);
  } catch (error) {
    // An interrupted run fails in whatever it was doing; only a failed cleanup is news then.
    if (!interrupt.received || error.message === CLEANUP_FAILED) console.error(error);
    return interrupt.exitCode ?? 1;
  } finally {
    interrupt.release();
  }
  return interrupt.exitCode ?? 0;
}
if (require.main === module) main().then(code => { process.exitCode = code; });
module.exports = { main };
