// @ts-check
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { deepFreeze } = require('../src/value-guards');

describe('value-guards deepFreeze', () => {
  it('returns primitives and null unchanged', () => {
    const sym = Symbol('test');
    assert.equal(deepFreeze(null), null);
    assert.equal(deepFreeze(undefined), undefined);
    assert.equal(deepFreeze(42), 42);
    assert.equal(deepFreeze('hello'), 'hello');
    assert.equal(deepFreeze(true), true);
    assert.equal(deepFreeze(false), false);
    assert.equal(deepFreeze(sym), sym);
  });

  it('recursively freezes nested objects and prevents mutation', () => {
    const input = {
      a: 1,
      nested: {
        b: 'two',
        deep: { c: 3 },
      },
      empty: null,
    };

    const result = deepFreeze(input);

    assert.equal(result, input);
    assert.equal(Object.isFrozen(result), true);
    assert.equal(Object.isFrozen(result.nested), true);
    assert.equal(Object.isFrozen(result.nested.deep), true);
    assert.throws(() => {
      result.nested.deep.c = 99;
    }, TypeError);
  });

  it('recursively freezes arrays and objects nested inside arrays', () => {
    const input = {
      items: [
        { id: 1, tags: ['x', 'y'] },
        [10, 20],
      ],
    };

    const result = deepFreeze(input);

    assert.equal(Object.isFrozen(result.items), true);
    assert.equal(Object.isFrozen(result.items[0]), true);
    const first = /** @type {{ id: number, tags: string[] }} */ (result.items[0]);
    assert.equal(Object.isFrozen(first.tags), true);
    assert.equal(Object.isFrozen(result.items[1]), true);
    assert.throws(() => {
      first.tags.push('z');
    }, TypeError);
  });

  it('returns already-frozen inputs without error', () => {
    const alreadyFrozen = Object.freeze({ a: Object.freeze({ b: 1 }) });
    const result = deepFreeze(alreadyFrozen);

    assert.equal(result, alreadyFrozen);
    assert.equal(Object.isFrozen(result), true);
    assert.equal(Object.isFrozen(result.a), true);
  });

  it('terminates safely on cyclic object references', () => {
    /** @type {Record<string, any>} */
    const root = { name: 'root', child: { name: 'child' } };
    root.self = root;
    root.child.parent = root;

    const result = deepFreeze(root);

    assert.equal(result, root);
    assert.equal(Object.isFrozen(root), true);
    assert.equal(Object.isFrozen(root.child), true);
    assert.equal(root.self, root);
    assert.equal(root.child.parent, root);
  });
});
