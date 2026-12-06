// @ts-check
/**
 * Read-only Simple DCA inventory for the admin's "Simple DCA records need
 * converting" banner. It reports counts only: no file paths, order ids or
 * amounts, and it never changes a file. `simpleDcaEnabled` says whether the
 * inert `global.simpleDcaEnabled` flag is still set to true.
 */

const { inventoryLegacyDca, isSimpleDcaFlagSet } = require('../dca-legacy/dca-deprecation');

/**
 * @param {Pick<import('./route-utils').RouteRegistrar, 'get'>} app
 * @param {{inventory?: typeof inventoryLegacyDca, flagSet?: typeof isSimpleDcaFlagSet}} [deps]
 */
module.exports = (app, { inventory = inventoryLegacyDca, flagSet = isSimpleDcaFlagSet } = {}) => {
  app.get('/api/legacy-dca', (req, res) => {
    const funds = inventory().map(({ label: _label, ...fund }) => fund);
    res.json({ success: true, funds, simpleDcaEnabled: flagSet() });
  });
};
