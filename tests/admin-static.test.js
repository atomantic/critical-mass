// @ts-check
/** The built admin UI: precompressed siblings and cache headers (src/gateway/admin-static.js). */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const express = require('express');
const { createAdminStatic } = require('../src/gateway/admin-static');

const SCRIPT = 'console.log("plain");'.repeat(50);
const IMMUTABLE = 'public, max-age=31536000, immutable';

describe('admin static delivery', () => {
  /** @type {string} */
  let dist;
  /** @type {import('node:http').Server} */
  let server;

  before(async () => {
    dist = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-admin-static-'));
    fs.mkdirSync(path.join(dist, 'assets'));
    fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>fixture</title>');
    fs.writeFileSync(path.join(dist, 'assets', 'app-abc.js'), SCRIPT);
    fs.writeFileSync(path.join(dist, 'assets', 'app-abc.js.br'), zlib.brotliCompressSync(SCRIPT));
    fs.writeFileSync(path.join(dist, 'assets', 'app-abc.js.gz'), zlib.gzipSync(SCRIPT));
    fs.writeFileSync(path.join(dist, 'assets', 'old-abc.js'), SCRIPT);
    server = express().use(createAdminStatic(dist)).listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
  });

  after(() => {
    server.close();
    fs.rmSync(dist, { recursive: true, force: true });
  });

  // http.get sends no Accept-Encoding and leaves the body encoded, unlike fetch.
  /**
   * @param {string} url
   * @param {Record<string, string>} [headers]
   * @returns {Promise<{ status?: number, headers: import('node:http').IncomingHttpHeaders, body: Buffer }>}
   */
  const get = (url, headers = {}) => new Promise((resolve, reject) => {
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    http.get({ host: '127.0.0.1', port, path: url, headers }, (res) => {
      /** @type {Buffer[]} */
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });

  it('serves the brotli sibling, else gzip, as an immutable asset', async () => {
    for (const [accept, encoding, decode] of /** @type {const} */ ([
      ['gzip, deflate, br', 'br', zlib.brotliDecompressSync],
      ['gzip, br;q=0', 'gzip', zlib.gunzipSync],
    ])) {
      const res = await get('/assets/app-abc.js', { 'Accept-Encoding': accept });
      assert.equal(res.status, 200);
      assert.equal(res.headers['content-encoding'], encoding);
      assert.equal(res.headers['content-type'], 'text/javascript; charset=utf-8');
      assert.equal(res.headers['cache-control'], IMMUTABLE);
      assert.equal(res.headers.vary, 'Accept-Encoding');
      assert.equal(decode(res.body).toString(), SCRIPT);
    }
  });

  it('serves the plain file without Accept-Encoding or without a sibling', async () => {
    for (const res of [
      await get('/assets/app-abc.js'),
      await get('/assets/old-abc.js', { 'Accept-Encoding': 'gzip, br' }),
    ]) {
      assert.equal(res.status, 200);
      assert.equal(res.headers['content-encoding'], undefined);
      assert.match(String(res.headers['content-type']), /javascript/);
      assert.equal(res.headers['cache-control'], IMMUTABLE);
      assert.equal(res.body.toString(), SCRIPT);
    }
  });

  it('ignores byte ranges on a compressed sibling', async () => {
    const res = await get('/assets/app-abc.js', { 'Accept-Encoding': 'br', Range: 'bytes=100000-' });
    assert.equal(res.status, 200);
    assert.equal(zlib.brotliDecompressSync(res.body).toString(), SCRIPT);
  });

  it('revalidates index.html at / and on client-side routes', async () => {
    for (const url of ['/', '/systems', '/assets/gone-abc.js']) {
      const res = await get(url, { 'Accept-Encoding': 'br' });
      assert.equal(res.status, 200);
      assert.equal(res.headers['cache-control'], 'no-cache');
      assert.equal(res.headers['content-encoding'], undefined);
      assert.match(String(res.headers['content-type']), /text\/html/);
    }
  });
});
