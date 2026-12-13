// Seed a dispatching placement intent even when the fund already holds blocking
// rows, which the production recorder refuses to do. The row is appended in a
// single save, so a failed write leaves the existing rows as they were. Not safe
// against concurrent writers; test recording behavior with the real recorder.
const { randomUUID } = require('node:crypto');
const storage = require('../../src/storage/placement-intent-storage');

/**
 * @param {Parameters<typeof storage.recordPlacementIntentIfUnblockedAsync>[0]} descriptor
 * @returns {Promise<any>} The persisted intent
 */
const seedPlacementIntent = async (descriptor) => {
  const { exchange = 'coinbase', pair, ...rest } = descriptor;
  const now = Date.now();
  const intent = {
    clientOrderId: null,
    reason: null,
    ...rest,
    id: randomUUID(),
    instanceId: storage.PROCESS_INSTANCE_ID,
    status: storage.PLACEMENT_INTENT_STATUS.DISPATCHING,
    exchange,
    pair: pair ?? null,
    createdAt: now,
    updatedAt: now,
  };
  storage.savePlacementIntents([...storage.loadPlacementIntents(exchange, pair), intent], exchange, pair);
  return intent;
};

module.exports = { seedPlacementIntent };
