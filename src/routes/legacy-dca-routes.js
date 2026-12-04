// @ts-check
/**
 * Read-only Simple DCA inventory for the admin's "Simple DCA records need
 * converting" banner. It reports counts only: no file paths, order ids or
 * amounts, and it never changes a file.
 */

const { inventoryLegacyDca } = require('../dca-deprecation');

/**
 * @param {Pick<import('express').Express, 'get'>} app
 * @param {{inventory?: typeof inventoryLegacyDca}} [deps]
 */
module.exports = (app, { inventory = inventoryLegacyDca } = {}) => {
  app.get('/api/legacy-dca', (req, res) => {
    const funds = inventory().map(({ label: _label, ...fund }) => fund);
    res.json({ success: true, funds });
  });
};
