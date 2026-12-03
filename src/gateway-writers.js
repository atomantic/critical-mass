// @ts-check

/**
 * Bind one maintenance operation to freshly captured feature writers.
 * @param {import('./gateway-features').FeatureWriter[]} writers
 * @param {{reloadOnResume: boolean}} options
 */
const createGatewayWriters = (writers, { reloadOnResume }) => writers.map((writer) => ({
  name: writer.name,
  stop: () => writer.pause(),
  resume: () => writer.resume({ reload: reloadOnResume }),
}));

module.exports = { createGatewayWriters };
