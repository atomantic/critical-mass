// @ts-check
const { createBtcFeedService } = require('./btc-feed-service');
const registerRoutes = require('../routes/btc-feed-routes');

const feedWriters = (service) => [
  { name: 'BTC index history', pause: () => service.pauseHistory(), resume: () => service.resumeHistory() },
  { name: 'BTC second recorder', pause: () => service.pauseSeconds(), resume: () => service.resumeSeconds() },
];

const isSecondRecordingEnabled = () => {
  const raw = process.env.BTC_FEED_RECORD_SECONDS?.trim().toLowerCase();
  return raw !== '0' && raw !== 'false';
};

const createFeature = ({ io, DATA_DIR }) => {
  const service = createBtcFeedService(io, { DATA_DIR, recordSeconds: isSecondRecordingEnabled() });
  return {
    name: 'btc-feed', room: 'btc-feed', feedsConsumers: true, service,
    routes: (app) => registerRoutes(app, { btcFeedService: service }),
    start: () => service.start(), stop: () => service.stop(),
    writers: () => feedWriters(service),
    health: () => null,
  };
};

module.exports = { createFeature, feedWriters };
