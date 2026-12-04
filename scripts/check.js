#!/usr/bin/env node
// @ts-check
/**
 * `npm run check`: runs the independent gates (backend tests, admin tests, admin
 * lint, typecheck, build) concurrently, buffers each gate's output, and prints a
 * pass/fail summary. Exits non-zero when any gate fails; only failing gates'
 * output is replayed.
 */
const { spawn } = require('child_process');

const GATES = [
  { name: 'backend tests', script: 'test' },
  { name: 'admin tests', script: 'test:admin' },
  { name: 'admin lint', script: 'lint:admin' },
  { name: 'typecheck', script: 'typecheck' },
  { name: 'build', script: 'build' },
];

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

/** @param {{name: string, script: string}} gate */
const runGate = (gate) => new Promise((resolve) => {
  const startedAt = Date.now();
  let output = '';
  const finish = (/** @type {number|null} */ code) => resolve({
    ...gate, code: code ?? 1, output, seconds: ((Date.now() - startedAt) / 1000).toFixed(1),
  });
  let child;
  try {
    child = spawn(npm, ['run', gate.script], { stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' });
  } catch (err) {
    output += `${err instanceof Error ? err.message : err}\n`;
    return finish(1);
  }
  child.on('error', (err) => { output += `${err.message}\n`; finish(1); });
  for (const stream of [child.stdout, child.stderr]) {
    stream?.setEncoding('utf8');
    stream?.on('data', (chunk) => { output += chunk; });
  }
  child.on('close', finish);
});

const main = async () => {
  console.log(`Running ${GATES.length} gates in parallel: ${GATES.map((g) => g.name).join(', ')}`);
  const results = await Promise.all(GATES.map(runGate));
  const failed = results.filter((r) => r.code !== 0);
  for (const r of failed) console.log(`\n===== ${r.name} (npm run ${r.script}) FAILED =====\n${r.output}`);
  console.log('\nSummary:');
  for (const r of results) console.log(`  ${r.code === 0 ? 'PASS' : 'FAIL'}  ${r.name} (${r.seconds}s)`);
  process.exitCode = failed.length ? 1 : 0;
};

main();
