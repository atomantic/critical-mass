// @ts-check
const { stopProducers } = require('../gateway/gateway-features');

const updownLifecycle = (service, { track, log, isMaintenanceActive, flushers = [] }) => {
  return {
    start() {
      track(service.start()).catch((err) => log('ERROR', `UpDown startup failed: ${err.message}`));
    },
    stop() {
      const steps = /** @type {Array<readonly [string, () => unknown]>} */ ([
        ['UpDown', () => {
          if (!isMaintenanceActive() || service.getStatus().running) return service.stop();
        }],
        ...flushers,
      ]);
      return stopProducers(steps);
    },
    writers() {
      let wasRunning = false;
      return [{
        name: 'UpDown',
        pause() {
          wasRunning = service.getStatus().running;
          const stopResult = service.stop();
          if (!flushers.length) return stopResult;
          return stopProducers([
            ['UpDown', () => stopResult],
            ...flushers,
          ]);
        },
        resume({ reload }) {
          // start() rereads the state file, but only reloadState() also drops the
          // scorecard, which a source hold or a failed hydration would keep.
          if (reload) service.reloadState();
          if (wasRunning) return service.start();
        },
      }];
    },
  };
};

/** Run `stop`, then `flush` once it has settled; a failed stop still flushes, and both failures are reported. */
const stopThenFlush = async (stop, flush) => {
  const failures = [];
  for (const step of [stop, flush]) {
    try {
      await step();
    } catch (err) {
      failures.push(err.message);
    }
  }
  if (failures.length) throw new Error(failures.join('; '));
};

const bookWriter = (name, book, stop) => {
  let wasRunning = false;
  return {
    name,
    pause() {
      wasRunning = book.isRunning();
      return stop();
    },
    resume({ reload }) {
      if (reload) book.reload();
      if (wasRunning) return book.start();
    },
  };
};

const upDipLifecycle = ({ upDipPaper, upDipShadow, upDipSwing = null, upDipHeld = null, cryptocomCandles }, isMaintenanceActive) => {
  const books = /** @type {Array<[string, any]>} */ ([['UpDown paper book', upDipPaper], ['UpDown shadow book', upDipShadow], ['UpDown swing book', upDipSwing]])
    .filter(([, book]) => book);
  // The paper book's steps write the held contract's touches, so it is flushed after that book stops.
  const stopBook = (book, stop) => (book === upDipPaper && typeof upDipHeld?.flush === 'function'
    ? stopThenFlush(stop, () => upDipHeld.flush())
    : stop());
  return {
    name: 'Up-dip',
    start() {
      cryptocomCandles.start();
      for (const [, book] of books) book.start();
    },
    stop() {
      return stopProducers([
        ...books.map(([name, book]) => /** @type {const} */ ([name, () => stopBook(book, () => {
          if (!isMaintenanceActive() || book.isRunning()) return book.stop();
        })])),
        ['Crypto.com candles', () => cryptocomCandles.stop()],
      ]);
    },
    writers: () => books.map(([name, book]) => bookWriter(name, book, () => stopBook(book, () => book.stop()))),
  };
};

module.exports = { updownLifecycle, upDipLifecycle };
