// @ts-check
/**
 * Read-only Simple DCA inventory for the admin's "Simple DCA records need
 * converting" banner. It reports counts only: no file paths, order ids or
 * amounts, and it never changes a file. `simpleDcaEnabled` says whether the
 * inert `global.simpleDcaEnabled` flag is still set to true.
 */

const { inventoryLegacyDcaAsync, isSimpleDcaFlagSet } = require('../dca-legacy/dca-deprecation');
const { asyncRoute } = require('./route-utils');

/**
 * @param {Pick<import('./route-utils').RouteRegistrar, 'get'>} app
 * @param {{inventory?: () => import('../dca-legacy/dca-deprecation').LegacyDcaEntry[] | Promise<import('../dca-legacy/dca-deprecation').LegacyDcaEntry[]>, flagSet?: typeof isSimpleDcaFlagSet}} [deps]
 */
module.exports = (app, { inventory = inventoryLegacyDcaAsync, flagSet = isSimpleDcaFlagSet } = {}) => {
  app.get('/api/legacy-dca', asyncRoute(async (req, res) => {
    const entries = await inventory();
    const funds = entries.map(({ label: _label, ...fund }) => fund);
    res.json({ success: true, funds, simpleDcaEnabled: flagSet() });
  }));
};
