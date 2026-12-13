// Seed a dispatching placement intent even when the fund already holds blocking
// rows. Production only records through the unblocked check, so set the existing
// rows aside for the write and put them back. Not safe against concurrent writers.
const storage = require('../../src/storage/placement-intent-storage');

/**
 * @param {Parameters<typeof storage.recordPlacementIntentIfUnblockedAsync>[0]} descriptor
 * @returns {Promise<any>} The persisted intent
 */
const seedPlacementIntent = async (descriptor) => {
  const exchange = descriptor.exchange ?? 'coinbase';
  const { pair } = descriptor;
  const existing = storage.loadPlacementIntents(exchange, pair);
  storage.savePlacementIntents([], exchange, pair);
  const result = await storage.recordPlacementIntentIfUnblockedAsync(descriptor);
  if (!('intent' in result)) throw new Error('placement intent seed was blocked');
  storage.savePlacementIntents([...existing, result.intent], exchange, pair);
  return result.intent;
};

module.exports = { seedPlacementIntent };
