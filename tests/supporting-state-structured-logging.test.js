const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

describe('supporting state structured logging', () => {
  it('keeps persistent trading-state modules off direct console calls', () => {
    for (const relativePath of [
      '../src/dry-run-state.js',
      '../src/closed-trades.js',
      '../src/manual-trades.js',
      '../src/chart-data-buffer.js',
    ]) {
      const source = fs.readFileSync(path.join(__dirname, relativePath), 'utf8');
      assert.doesNotMatch(source, /\bconsole\.(?:log|warn|error)\b/, relativePath);
      assert.match(source, /createContextLogger\(/, relativePath);
    }
  });
});
