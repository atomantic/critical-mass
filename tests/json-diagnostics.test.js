// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { jsonReadError } = require('../src/storage/json-diagnostics');

describe('jsonReadError', () => {
  it('reports native JSON line and column without retaining parser content', () => {
    const source = '{"a": 1, "credential": "sk-secret-123",}';
    let nativeError;
    try {
      JSON.parse(source);
    } catch (error) {
      nativeError = error;
    }
    assert.ok(nativeError instanceof SyntaxError);

    const diagnostic = jsonReadError(nativeError, 'user config');
    assert.match(diagnostic.message, /user config: invalid JSON at line 1, column \d+ \(ERR_INVALID_JSON\)/);
    assert.doesNotMatch(diagnostic.message, /sk-secret-123|credential|Expected double-quoted/);
    assert.equal(diagnostic.cause, undefined);
    assert.doesNotMatch(diagnostic.stack, /sk-secret-123|credential/);
  });

  it('maps an offset to line and column when source is supplied', () => {
    const error = new SyntaxError('Unexpected token sk-secret-123 at position 5');
    const diagnostic = jsonReadError(error, 'config', 'one\ntwo\nthree');
    assert.equal(diagnostic.message, 'config: invalid JSON at line 2, column 2 (ERR_INVALID_JSON)');
  });

  it('reports an offset when source is unavailable and preserves non-syntax behavior', () => {
    const parseError = jsonReadError(new SyntaxError('Unexpected token at position 12'), 'config');
    assert.equal(parseError.message, 'config: invalid JSON at position 12 (ERR_INVALID_JSON)');

    const readError = Object.assign(new Error('secret file detail'), { code: 'ENOENT' });
    const diagnostic = jsonReadError(readError, 'config');
    assert.equal(diagnostic.message, 'config: unable to read JSON (ENOENT)');
    assert.equal(diagnostic.code, 'ENOENT');
    assert.equal(diagnostic.cause, undefined);
  });
});
