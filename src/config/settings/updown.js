// @ts-check
/**
 * UpDown settings (`config.global.updown`).
 * Persistence stays in config-utils; injected readers/writers avoid a runtime
 * back-edge and keep updates on the shared config write lock.
 */

const { isPlainObject } = require('../../value-guards');

const UPDOWN_PRICE_SOURCES = Object.freeze(['coinbase', 'cryptocom']);
const UPDOWN_DEFAULTS = Object.freeze({ priceSource: 'coinbase' });
const UPDOWN_CONFIG_SCHEMA = {
  priceSource: { type: 'string', enum: UPDOWN_PRICE_SOURCES, required: true },
};

/**
 * @param {{ loadConfig: () => any, mutateConfig: (mutator: (config: any) => void) => any, mutateConfigAsync?: (mutator: (config: any) => void) => Promise<any> }} deps
 */
const createUpDownSettings = ({ loadConfig, mutateConfig, mutateConfigAsync }) => {
  /**
   * A missing block or key means the default. A present but invalid value
   * yields `priceSource: null` plus an error, never the default, so callers
   * can pause instead of silently trading on a source the operator didn't pick.
   * @returns {{ priceSource: string|null, error?: string }}
   */
  const getUpDownConfig = () => {
    const block = loadConfig()?.global?.updown;
    if (block !== undefined && !isPlainObject(block)) {
      return { priceSource: null, error: `Invalid global.updown block ${JSON.stringify(block)}; expected an object` };
    }
    const stored = block?.priceSource;
    if (stored === undefined) return { priceSource: UPDOWN_DEFAULTS.priceSource };
    if (typeof stored === 'string' && UPDOWN_PRICE_SOURCES.includes(stored)) return { priceSource: stored };
    return { priceSource: null, error: `Invalid global.updown.priceSource ${JSON.stringify(stored)}; expected one of ${UPDOWN_PRICE_SOURCES.join(', ')}` };
  };

  const applyPriceSource = (name) => {
    if (!UPDOWN_PRICE_SOURCES.includes(name)) {
      throw new Error(`Unknown UpDown price source ${JSON.stringify(name)}; expected one of ${UPDOWN_PRICE_SOURCES.join(', ')}`);
    }
    return (config) => {
      config.global = config.global || {};
      config.global.updown = { ...(isPlainObject(config.global.updown) ? config.global.updown : {}), priceSource: name };
    };
  };

  /** @param {string} name */
  const setUpDownPriceSource = (name) => {
    mutateConfig(applyPriceSource(name));
  };

  /** @param {string} name */
  const setUpDownPriceSourceAsync = async (name) => {
    const mutator = applyPriceSource(name);
    if (mutateConfigAsync) await mutateConfigAsync(mutator);
    else mutateConfig(mutator);
  };

  return { getUpDownConfig, setUpDownPriceSource, setUpDownPriceSourceAsync };
};

module.exports = { createUpDownSettings, UPDOWN_PRICE_SOURCES, UPDOWN_DEFAULTS, UPDOWN_CONFIG_SCHEMA };
