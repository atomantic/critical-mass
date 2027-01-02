// @ts-check
/**
 * Delivery of the built admin UI (`admin/dist`).
 *
 * Vite puts a content hash in every file name under `assets/`, so those are
 * cached for a year and never revalidated; `index.html` names the current
 * hashes and is revalidated on every load. The build also writes `.br` and
 * `.gz` siblings next to each script and stylesheet (admin/vite.config.js),
 * served here when the request accepts them. Without a sibling the plain file
 * is served.
 */

const express = require('express');
const fs = require('node:fs');
const path = require('node:path');

const IMMUTABLE = 'public, max-age=31536000, immutable';
const REVALIDATE = 'no-cache';

// The precompressed asset types, and encodings in order of preference.
const CONTENT_TYPES = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const ENCODINGS = [['br', '.br'], ['gzip', '.gz']];

/** @param {string} distDir */
const createAdminStatic = (distDir) => {
  const assetsDir = path.join(distDir, 'assets');
  const router = express.Router();

  router.use('/assets', (req, res, next) => {
    const type = CONTENT_TYPES[path.extname(req.path)];
    if (!type || (req.method !== 'GET' && req.method !== 'HEAD')) return next();
    res.vary('Accept-Encoding');

    const accepted = ENCODINGS.filter(([encoding]) => req.acceptsEncodings(encoding));
    const serve = (index) => {
      if (index >= accepted.length) return next();
      const [encoding, suffix] = accepted[index];
      const headers = { 'Content-Encoding': encoding, 'Content-Type': type, 'Cache-Control': IMMUTABLE };
      // No byte ranges: a 416 would arrive with the encoding headers already set.
      res.sendFile(`.${req.path}${suffix}`, { root: assetsDir, headers, acceptRanges: false }, (err) => {
        if (!err || res.headersSent) return;
        // A missing sibling leaves the headers untouched; other errors do not.
        if (/** @type {any} */ (err).status === 404) return serve(index + 1);
        res.removeHeader('Content-Encoding');
        next(err);
      });
    };
    serve(0);
  });

  router.use(express.static(distDir, {
    setHeaders: (res, filePath) => {
      if (filePath.startsWith(assetsDir + path.sep)) res.setHeader('Cache-Control', IMMUTABLE);
      else if (path.basename(filePath) === 'index.html') res.setHeader('Cache-Control', REVALIDATE);
    },
  }));

  // SPA catch-all: client-side routes load index.html.
  router.get('*splat', (req, res) => {
    if (fs.existsSync(path.join(distDir, 'index.html'))) {
      res.sendFile('index.html', { root: distDir, headers: { 'Cache-Control': REVALIDATE } });
    } else {
      res.status(404).send('Admin UI not built. Run: cd admin && npm run build');
    }
  });

  return router;
};

module.exports = { createAdminStatic };
