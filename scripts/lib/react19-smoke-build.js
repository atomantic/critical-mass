// @ts-check
'use strict';
// Builds the smoke page into the directory named by argv[2]. A separate process
// because an in-process Vite build cannot be cancelled on interrupt.
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');

async function build(outDir) {
  const admin = path.resolve(__dirname, '../../admin');
  const requireAdmin = createRequire(path.join(admin, 'package.json'));
  const vite = await import(pathToFileURL(requireAdmin.resolve('vite')).href);
  const { default: react } = await import(pathToFileURL(requireAdmin.resolve('@vitejs/plugin-react')).href);
  // Vite 8 uses rolldownOptions; the legacy rollupOptions alias is deprecated.
  await vite.build({ root: admin, configFile: false, plugins: [react()], logLevel: 'silent',
    build: { outDir, rolldownOptions: { input: path.join(admin, 'tests/react19-smoke.html') } } });
}

build(process.argv[2]).catch((error) => { console.error(error); process.exitCode = 1; });
