// @ts-check
const { createBtcFeedService } = require('./btc-feed-service');
const registerRoutes = require('../routes/btc-feed-routes');

const feedWriters = (service) => [
  { name: 'BTC index history', pause: () => service.pauseHistory(), resume: () => service.resumeHistory() },
  { name: 'BTC second recorder', pause: () => service.pauseSeconds(), resume: () => service.resumeSeconds() },
];

const createFeature = ({ io, DATA_DIR }) => {
  const service = createBtcFeedService(io, { DATA_DIR });
  return {
    name: 'btc-feed', room: 'btc-feed', feedsConsumers: true, service,
    routes: (app) => registerRoutes(app, { btcFeedService: service }),
    start: () => service.start(), stop: () => service.stop(),
    writers: () => feedWriters(service),
    health: () => null,
  };
};

module.exports = { createFeature, feedWriters };
