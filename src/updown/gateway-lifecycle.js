// @ts-check
const { stopProducers } = require('../gateway/gateway-features');

const updownLifecycle = (service, { track, log, isMaintenanceActive }) => ({
  start() {
    track(service.start()).catch((err) => log('ERROR', `UpDown startup failed: ${err.message}`));
  },
  stop() {
    if (!isMaintenanceActive() || service.getStatus().running) service.stop();
  },
  writers() {
    let wasRunning = false;
    return [{
      name: 'UpDown',
      pause() {
        wasRunning = service.getStatus().running;
        return service.stop();
      },
      resume({ reload }) {
        // A running UpDown reloads state as the first step of start().
        if (wasRunning) return service.start();
        if (reload) service.reloadState();
      },
    }];
  },
});

const bookWriter = (name, book) => {
  let wasRunning = false;
  return {
    name,
    pause() {
      wasRunning = book.isRunning();
      return book.stop();
    },
    resume({ reload }) {
      if (reload) book.reload();
      if (wasRunning) return book.start();
    },
  };
};

const upDipLifecycle = ({ upDipPaper, upDipShadow, upDipSwing = null, cryptocomCandles }, isMaintenanceActive) => {
  const books = /** @type {Array<[string, any]>} */ ([['UpDown paper book', upDipPaper], ['UpDown shadow book', upDipShadow], ['UpDown swing book', upDipSwing]])
    .filter(([, book]) => book);
  return {
    name: 'Up-dip',
    start() {
      cryptocomCandles.start();
      for (const [, book] of books) book.start();
    },
    stop() {
      stopProducers([
        ...books.map(([name, book]) => /** @type {const} */ ([name, () => {
          if (!isMaintenanceActive() || book.isRunning()) book.stop();
        }])),
        ['Crypto.com candles', () => cryptocomCandles.stop()],
      ]);
    },
    writers: () => books.map(([name, book]) => bookWriter(name, book)),
  };
};

module.exports = { updownLifecycle, upDipLifecycle };
