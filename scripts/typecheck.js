#!/usr/bin/env node
// @ts-check
/**
 * `npm run typecheck`: run the independent tsc projects concurrently. Output is
 * buffered per project so diagnostics never interleave; any failure fails the run.
 */
const { spawn } = require('node:child_process');
const path = require('node:path');
const { checkInstall } = require('./check-install');

const ROOT = path.join(__dirname, '..');
const PROJECTS = ['jsconfig.json', 'tsconfig.strict.json', 'tsconfig.tests.json'];

/** @param {string} project */
function typecheckProject(project) {
  const tsc = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  const pretty = process.stdout.isTTY ? ['--pretty'] : [];
  const child = spawn(process.execPath, [tsc, '-p', project, ...pretty], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => { output += chunk; });
  }
  return new Promise((resolve) => {
    child.on('error', (error) => { output += `${error.message}\n`; });
    child.on('close', (code) => resolve({ project, code: code ?? 1, output }));
  });
}

async function main() {
  if (!checkInstall(ROOT)) return 1;
  const results = await Promise.all(PROJECTS.map(typecheckProject));
  const failed = results.filter((result) => result.code !== 0);
  for (const { project, output } of failed) console.log(`===== tsc -p ${project} FAILED =====\n${output}`);
  return failed.length ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; });
}
