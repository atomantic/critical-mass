// @ts-check
/**
 * One settings section of `config.global`, read and written from its
 * declaration (`shared/settings-sections.mjs`) instead of hand-written merges.
 *
 * - `get()` merges the stored section over the defaults, recursing into the
 *   object fields; arrays and scalars replace. A stored leaf that fails its
 *   schema rule reads as its default, with one warning per field and stored
 *   value per section instance. An array rule with `of` is read item by
 *   item instead (see `resolveList`). Only keys with a default are read, so a key
 *   the schema does not declare (or read-only metadata the schema accepts
 *   without a default) never reaches a reader.
 * - `update(updates)` merges already-validated updates into the stored
 *   section the same way, under the shared config write lock. Stored values
 *   it does not touch, valid or not, are kept as they are.
 *
 * Warnings name the field and the rule it failed, never the stored value, so
 * a malformed secret such as a bot token cannot reach the log.
 */

const { createHash } = require('node:crypto');
const { validateConfigUpdate } = require('../../schema-validate');
const { isPlainObject } = require('../../value-guards');

/**
 * @typedef {import('../../schema-validate').Rule} Rule
 * @typedef {{ key: string, defaults: Record<string, any>, schema: Record<string, Rule> }} SectionDeclaration
 * @typedef {{ warn: (message: string, data?: Object) => void }} SectionLogger
 */

/** @param {unknown} value */
const copy = (value) => (value !== null && typeof value === 'object' ? structuredClone(value) : value);

/**
 * The first error a stored value raises against its rule, without the value.
 * @param {Rule} rule
 * @param {unknown} value
 * @returns {string | null}
 */
const ruleError = (rule, value) => {
  const { errors } = validateConfigUpdate({ value: rule }, { value });
  return errors.length ? errors[0].replace(/^value(?=[:.[])/, '').replace(/^: /, '') : null;
};

/** Memo key for one field and stored value; hashed so no secret is retained. */
const warningKey = (path, value) => `${path}:${createHash('sha256').update(String(JSON.stringify(value))).digest('hex')}`;

/**
 * @template {Record<string, any>} T
 * @param {SectionDeclaration & { defaults: T }} declaration
 * @param {{ loadConfig: () => any, mutateConfig: (mutator: (config: any) => void) => any, mutateConfigAsync?: (mutator: (config: any) => void) => Promise<any>, logger: SectionLogger }} deps
 * @returns {{ get: () => T, update: (updates: Record<string, any>) => any, updateAsync: (updates: Record<string, any>) => Promise<any> }}
 */
const createSection = ({ key, defaults, schema }, { loadConfig, mutateConfig, mutateConfigAsync, logger }) => {
  const warned = new Set();

  /**
   * @param {string} path
   * @param {string} reason
   * @param {unknown} value
   * @param {string} [outcome] what the reader did instead
   */
  const warnOnce = (path, reason, value, outcome = 'using the default') => {
    const memo = warningKey(path, value);
    if (warned.has(memo)) return;
    warned.add(memo);
    logger.warn(`⚠️ Stored ${key}.${path} is invalid (${reason}); ${outcome}`, {
      section: key,
      field: path,
      reason,
    });
  };

  /**
   * Read a stored array whose rule declares `of`: keep each valid item and
   * drop each invalid one, so a single hand-edited entry cannot replace the
   * operator's whole list. The default applies only when the stored value is
   * not an array, a non-empty list has no valid item left, or fewer items
   * remain than the rule's `minLength`. Past `maxLength` the first valid
   * items are kept. A read never writes, so dropped entries stay in storage
   * until the field is saved.
   * @param {string} path
   * @param {Rule} rule
   * @param {unknown} value
   * @param {unknown} base
   * @returns {unknown}
   */
  const resolveList = (path, rule, value, base) => {
    if (!Array.isArray(value)) {
      warnOnce(path, 'must be an array', value);
      return copy(base);
    }
    const itemRule = /** @type {Rule} */ (rule.of);
    const kept = value.filter((item, index) => {
      const reason = ruleError(itemRule, item);
      if (reason) warnOnce(`${path}[${index}]`, reason, item, 'dropping the entry');
      return !reason;
    });
    if ((value.length > 0 && kept.length === 0) || kept.length < (rule.minLength ?? 0)) {
      warnOnce(path, 'has no valid entries', value);
      return copy(base);
    }
    if (rule.maxLength !== undefined && kept.length > rule.maxLength) {
      warnOnce(path, `must contain at most ${rule.maxLength} entries`, value, `keeping the first ${rule.maxLength}`);
      return kept.slice(0, rule.maxLength).map(copy);
    }
    return kept.map(copy);
  };

  /**
   * @param {Record<string, any>} fallback
   * @param {Record<string, Rule>} rules
   * @param {unknown} stored
   * @param {string} prefix
   * @returns {Record<string, any>}
   */
  const resolve = (fallback, rules, stored, prefix) => {
    const source = isPlainObject(stored) ? stored : {};
    /** @type {Record<string, any>} */
    const result = {};
    for (const [name, base] of Object.entries(fallback)) {
      const path = prefix ? `${prefix}.${name}` : name;
      const rule = rules[name];
      const present = Object.hasOwn(source, name);
      const value = source[name];
      if (rule?.type === 'object' && isPlainObject(base)) {
        if (present && !isPlainObject(value)) warnOnce(path, 'must be an object', value);
        result[name] = resolve(base, rule.fields ?? {}, value, path);
        continue;
      }
      if (rule?.type === 'array' && rule.of) {
        result[name] = present ? resolveList(path, rule, value, base) : copy(base);
        continue;
      }
      const reason = present && rule ? ruleError(rule, value) : null;
      if (reason) warnOnce(path, reason, value);
      result[name] = present && !reason ? copy(value) : copy(base);
    }
    return result;
  };

  /**
   * @param {unknown} current
   * @param {Record<string, any>} updates
   * @param {Record<string, Rule>} rules
   * @returns {Record<string, any>}
   */
  const merge = (current, updates, rules) => {
    const result = isPlainObject(current) ? { ...current } : {};
    for (const [name, value] of Object.entries(updates)) {
      const rule = rules[name];
      result[name] = rule?.type === 'object' && isPlainObject(value)
        ? merge(result[name], value, rule.fields ?? {})
        : value;
    }
    return result;
  };

  const get = () => /** @type {T} */ (resolve(defaults, schema, loadConfig().global?.[key], ''));

  /** @param {Record<string, any>} updates */
  const applyUpdates = (updates) => (config) => {
    config.global = config.global || {};
    config.global[key] = merge(config.global[key], updates, schema);
  };

  /** @param {Record<string, any>} updates */
  const update = (updates) => mutateConfig(applyUpdates(updates));

  /** @param {Record<string, any>} updates */
  const updateAsync = (updates) => (mutateConfigAsync
    ? mutateConfigAsync(applyUpdates(updates))
    : Promise.resolve().then(() => mutateConfig(applyUpdates(updates))));

  return { get, update, updateAsync };
};

module.exports = { createSection };
