// @ts-check

/** @typedef {{ name: string, pause: () => unknown, resume: (options: {reload: boolean}) => unknown }} FeatureWriter */
/** @typedef {{status: string, [detail: string]: unknown}} FeatureHealth */
/**
 * @typedef {object} GatewayFeature
 * @property {string} name Key in the health response.
 * @property {string} room
 * @property {(app: any) => void} routes
 * @property {() => void} start
 * @property {() => void} stop
 * @property {() => FeatureWriter[]} writers Fresh descriptors for each backup or restore.
 * @property {() => FeatureHealth | null} health Null for features outside the health roll-up.
 */

/** @param {GatewayFeature[]} features */
const createGatewayFeatures = (features) => ({
  register(app, io) {
    for (const feature of features) {
      io.registerRoom(feature.room);
      feature.routes(app);
    }
  },
  start() {
    for (const feature of features) feature.start();
  },
  // The shutdown coordinator attempts every stop even if an earlier one throws.
  stopSteps: () => features.map((feature) => /** @type {const} */ ([feature.name, () => feature.stop()])),
  writers: () => features.flatMap((feature) => feature.writers()),
  health() {
    /** @type {Record<string, FeatureHealth>} */
    const reports = {};
    for (const feature of features) {
      const report = feature.health();
      if (report) reports[feature.name] = report;
    }
    return reports;
  },
});

module.exports = { createGatewayFeatures };
