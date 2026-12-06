// @ts-check
/**
 * Realtime Proxy
 *
 * Stand-in for the gateway's realtime bus (src/realtime-bus.js) inside an
 * engine process: .emit() and .to(room).emit() are forwarded over IPC to the
 * gateway, which re-emits them on the bus.
 *
 * Engine processes use this instead of a bus of their own so the admin UI
 * only connects to the gateway (:5570).
 */

const { tradeEvents } = require('../trade-events');

/**
 * Bridge process-local engine events into the gateway's IPC transport. Held
 * while no gateway is connected, so fills and alerts from an engine boot or a
 * gateway restart still reach the notifier once it reconnects.
 * @param {{broadcast: (channel: string, event: unknown, options: {hold: boolean}) => unknown}} ipcServer
 * @param {Pick<import('node:events').EventEmitter, 'on'|'removeListener'>} [emitter]
 */
const forwardTradeEvents = (ipcServer, emitter = tradeEvents) => {
  const listener = (event) => ipcServer.broadcast('trade:event', event, { hold: true });
  emitter.on('trade', listener);
  return () => emitter.removeListener('trade', listener);
};

/** Deliver trade events through the gateway bus so its notifier hears them. */
const forwardIPCEvent = (io, msg, emitter = tradeEvents) => {
  if (msg.channel === 'trade:event') {
    // The gateway's existing trade listener performs the single UI emission.
    emitter.emit('trade', msg.payload);
  } else if (msg.room) {
    io.to(msg.room).emit(msg.channel, msg.payload);
  } else {
    io.emit(msg.channel, msg.payload);
  }
};

/**
 * Create a bus-compatible proxy backed by an IPC server
 * @param {Object} ipcServer - IPC server instance (from ipc-server.js)
 * @returns {Object} bus-compatible `io` object
 */
const createRealtimeProxy = (ipcServer) => {
  /** @type {Map<string, Set<Function>>} event -> handlers (for io.on('connection', ...)) */
  const localHandlers = new Map();

  const proxy = {
    /**
     * Emit an event to all connected clients (via gateway)
     * @param {string} channel - Event name
     * @param  {...any} args - Event data
     */
    emit: (channel, ...args) => {
      ipcServer.broadcast(channel, args.length === 1 ? args[0] : args);
    },

    /**
     * Target a specific realtime bus room
     * @param {string} room - Room name
     * @returns {{ emit: Function }}
     */
    to: (room) => ({
      emit: (channel, ...args) => {
        ipcServer.broadcast(channel, args.length === 1 ? args[0] : args, { room });
      },
    }),

    /**
     * Register a local event handler (no-op for most engine uses; included
     * for API compatibility so code that calls io.on('connection', ...) doesn't crash)
     * @param {string} event
     * @param {Function} handler
     */
    on: (event, handler) => {
      if (!localHandlers.has(event)) localHandlers.set(event, new Set());
      localHandlers.get(event).add(handler);
    },
  };

  return proxy;
};

module.exports = { createRealtimeProxy, forwardTradeEvents, forwardIPCEvent };
