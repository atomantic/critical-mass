// @ts-check
const { isPlainObject } = require('./value-guards');

/**
 * @typedef {object} Rule
 * @property {string} [type]
 * @property {Record<string, Rule>} [fields]
 * @property {Rule} [of]
 * @property {boolean} [required]
 * @property {boolean} [integer]
 * @property {number} [min]
 * @property {number} [max]
 * @property {boolean} [exclusiveMin]
 * @property {boolean} [allowZero]
 * @property {boolean} [nonEmpty]
 * @property {number} [minLength]
 * @property {number} [maxLength]
 * @property {readonly unknown[]} [enum]
 * @property {RegExp} [pattern]
 */

/**
 * Pick allowed fields and validate values, including partial nested objects.
 * @param {Record<string, Rule>} schema
 * @param {unknown} update
 * @param {{ unknown?: 'drop' | 'error' }} [options]
 * @returns {{ value: Record<string, any>, errors: string[] }}
 */
const validateConfigUpdate = (schema, update, { unknown = 'drop' } = {}) => {
  const errors = [];

  /**
   * @param {Record<string, Rule>} fields
   * @param {Record<string, unknown>} input
   * @param {string} path
   */
  const validateObject = (fields, input, path) => {
    const result = {};
    for (const [key, value] of Object.entries(input)) {
      const fieldPath = path ? `${path}.${key}` : key;
      if (!Object.hasOwn(fields, key)) {
        if (unknown === 'error') errors.push(`${fieldPath}: unknown field`);
        continue;
      }
      const before = errors.length;
      const validated = validateValue(fields[key], value, fieldPath);
      if (errors.length === before) result[key] = validated;
    }
    for (const [key, rule] of Object.entries(fields)) {
      if (rule.required && !Object.hasOwn(input, key)) {
        errors.push(`${path ? `${path}.${key}` : key}: required`);
      }
    }
    return result;
  };

  /**
   * @param {Rule} rule
   * @param {unknown} value
   * @param {string} path
   */
  const validateValue = (rule, value, path) => {
    if (rule.type === 'object') {
      if (!isPlainObject(value)) return errors.push(`${path}: must be an object`);
      return validateObject(rule.fields ?? {}, value, path);
    }
    if (rule.type === 'array') {
      if (!Array.isArray(value)) return errors.push(`${path}: must be an array`);
      if (rule.minLength !== undefined && value.length < rule.minLength) {
        return errors.push(`${path}: must contain at least ${rule.minLength} entries`);
      }
      if (rule.maxLength !== undefined && value.length > rule.maxLength) {
        return errors.push(`${path}: must contain at most ${rule.maxLength} entries`);
      }
      const elementRule = rule.of;
      return elementRule ? value.map((entry, index) => validateValue(elementRule, entry, `${path}[${index}]`)) : value;
    }
    if (rule.type && typeof value !== rule.type) {
      return errors.push(`${path}: expected ${rule.type}, got ${typeof value}`);
    }
    if (typeof value === 'number' && rule.type === 'number') {
      if (!Number.isFinite(value)) return errors.push(`${path}: must be a finite number`);
      if (rule.integer && !Number.isInteger(value)) return errors.push(`${path}: must be an integer`);
      const belowMinimum = rule.min !== undefined && (rule.exclusiveMin ? value <= rule.min : value < rule.min);
      if (belowMinimum && !(rule.allowZero && value === 0)) {
        const operator = rule.exclusiveMin ? '>' : '>=';
        const zeroOption = rule.allowZero ? '0 or ' : '';
        return errors.push(`${path}: must be ${zeroOption}${operator} ${rule.min}`);
      }
      if (rule.max !== undefined && value > rule.max) return errors.push(`${path}: must be <= ${rule.max}`);
    }
    if (typeof value === 'string') {
      if (rule.nonEmpty && !value.trim()) return errors.push(`${path}: must be a non-empty string`);
      if (rule.maxLength !== undefined && value.length > rule.maxLength) {
        return errors.push(`${path}: must be at most ${rule.maxLength} characters`);
      }
      if (rule.pattern && !rule.pattern.test(value)) {
        return errors.push(`${path}: must match ${rule.pattern}`);
      }
    }
    if (rule.enum && !rule.enum.includes(value)) {
      return errors.push(`${path}: must be one of [${rule.enum.join(', ')}]`);
    }
    return value;
  };

  if (!isPlainObject(update)) return { value: {}, errors: ['update must be an object'] };
  return { value: validateObject(schema, update, ''), errors };
};

module.exports = { validateConfigUpdate };
