// @ts-check

/** @typedef {{ name: string, pause: () => unknown, resume: (options: {reload: boolean}) => unknown }} FeatureWriter */
/** @typedef {{status: string, [detail: string]: unknown}} FeatureHealth */
/**
 * @typedef {object} Producer
 * @property {string} name
 * @property {() => void} start
 * @property {() => unknown} stop
 * @property {() => FeatureWriter[]} writers Fresh descriptors for each backup or restore.
 */
/**
 * @typedef {Producer & {
 *   room: string, routes: (app: any) => void, health: () => FeatureHealth | null,
 *   feedsConsumers?: boolean, consumers?: Producer[]
 * }} GatewayFeature
 */

/** Run every producer stop synchronously (even after an earlier throw) and await any returned flush promises.
 * @param {Array<readonly [string, () => unknown]>} steps
 * @returns {void | Promise<void>} */
const stopProducers = (steps) => {
  const failures = [];
  /** @type {Promise<void>[]} */
  const pending = [];
  for (const [name, stop] of steps) {
    try {
      const result = stop();
      if (result && typeof (/** @type {PromiseLike<unknown>} */ (result)).then === 'function') {
        pending.push(Promise.resolve(result).then(() => {}, (err) => { failures.push(`${name}: ${err.message}`); }));
      }
    } catch (err) {
      failures.push(`${name}: ${err.message}`);
    }
  }
  if (pending.length) {
    return Promise.all(pending).then(() => {
      if (failures.length) throw new Error(failures.join('; '));
    });
  }
  if (failures.length) throw new Error(failures.join('; '));
};

/**
 * Construct shared sources first so dependent factories can use their service.
 * Independent features start first. Sources then start before their consumers,
 * and pause and stop after those consumers have had a chance to persist.
 * @param {Array<(ctx: any, built: Map<string, any>) => GatewayFeature>} factories
 * @param {object} ctx
 */
const createGatewayFeatures = (factories, ctx) => {
  const built = new Map();
  const features = factories.map((create) => {
    const feature = create(ctx, built);
    built.set(feature.name, feature);
    return feature;
  });
  const independent = features.filter((f) => !f.feedsConsumers);
  const sources = features.filter((f) => f.feedsConsumers);
  const consumers = features.flatMap((f) => f.consumers ?? []);
  const startOrder = [...independent, ...sources, ...consumers];
  const stopOrder = [...independent, ...consumers, ...sources];
  return {
    register(app, io) {
      for (const feature of features) {
        io.registerRoom(feature.room);
        feature.routes(app);
      }
    },
    start() {
      for (const producer of startOrder) producer.start();
    },
    stopSteps: () => stopOrder.map((producer) => /** @type {const} */ ([producer.name, () => producer.stop()])),
    writers: () => stopOrder.flatMap((producer) => producer.writers()),
    health() {
      /** @type {Record<string, FeatureHealth>} */
      const reports = {};
      for (const feature of features) {
        const report = feature.health();
        if (report) reports[feature.name] = report;
      }
      return reports;
    },
  };
};

/**
 * Bind one maintenance operation to freshly captured feature writers.
 * @param {FeatureWriter[]} writers
 * @param {{reloadOnResume: boolean}} options
 */
const createGatewayWriters = (writers, { reloadOnResume }) => writers.map((writer) => ({
  name: writer.name,
  stop: () => writer.pause(),
  resume: () => writer.resume({ reload: reloadOnResume }),
}));

module.exports = { createGatewayFeatures, createGatewayWriters, stopProducers };
