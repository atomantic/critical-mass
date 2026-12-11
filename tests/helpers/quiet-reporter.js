// @ts-check
/**
 * Compact Node test reporter: show failures (including load-time stderr) and
 * one aggregate summary, while keeping passing test output out of CI logs.
 */
const util = require('node:util');

/** @param {AsyncIterable<any>} source */
module.exports = async function* quietReporter(source) {
  // testId counts from 1 inside each test file's own subprocess, so ids from
  // different files collide. Key every lookup by file as well as id.
  /** @type {Map<string, { name: string, parentId: number, file?: string }>} */
  const tests = new Map();
  /** @type {Map<string, string>} */
  const stderr = new Map();
  /** @param {any} data @param {number} [id] */
  const keyOf = (data, id = data.testId) => `${data.entryFile || data.file || ''}\0${id}`;
  for await (const event of source) {
    const data = event.data;
    if (event.type === 'test:enqueue') {
      tests.set(keyOf(data), {
        name: data.name,
        parentId: data.parentId,
        file: data.entryFile || data.file,
      });
    } else if (event.type === 'test:stderr') {
      const file = data.entryFile || data.file;
      if (file) stderr.set(file, (stderr.get(file) || '') + data.message);
      if (process.env.TEST_CONSOLE) yield data.message;
    } else if (event.type === 'test:stdout' && process.env.TEST_CONSOLE) {
      yield data.message;
    } else if (event.type === 'test:fail') {
      const test = tests.get(keyOf(data));
      const file = data.entryFile || data.file || test?.file || 'unknown test file';
      // A failing parent suite only repeats its failing children.
      if (data.details?.error?.failureType === 'subtestsFailed') continue;
      const names = [data.name];
      let parentId = data.parentId;
      while (parentId && tests.has(keyOf(data, parentId))) {
        const parent = tests.get(keyOf(data, parentId));
        names.unshift(parent.name);
        parentId = parent.parentId;
      }
      const key = `${file}:${data.line || 1}:${data.column || 1}`;
      let output = `✖ ${key} — ${names.join(' > ')}\n`;
      const error = data.details?.error;
      if (error) output += `${util.inspect(error, { depth: 8, colors: false, compact: false })}\n`;
      const loadError = stderr.get(file);
      if (loadError && !output.includes(loadError.trim())) output += `${loadError.trimEnd()}\n`;
      yield output;
    } else if (event.type === 'test:summary' && !data.file) {
      const counts = data.counts;
      yield `\nTests: ${counts.tests}, pass: ${counts.passed}, fail: ${counts.failed}, cancelled: ${counts.cancelled}, skipped: ${counts.skipped}, duration: ${data.duration_ms.toFixed(0)} ms\n`;
    }
  }
};
