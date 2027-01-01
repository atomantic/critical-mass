// @ts-check
/**
 * IPC Server
 *
 * WebSocket server that runs inside each engine process.
 * - Receives requests from the gateway and dispatches to registered handlers
 * - Broadcasts events back to the gateway (for realtime bus forwarding)
 */

const { WebSocketServer, OPEN, DEFAULT_MAX_PAYLOAD, encodeTextFrame } = require('./ws-server');
const { MSG_TYPE, IPC_CHANNELS, IPC_SECRET_HEADER, getIpcSecret, ipcSecretMatches, createMessage, serialize, deserialize } = require('./ipc-protocol');
const { createContextLogger } = require('../logger');
const { trackPendingWrite } = require('../storage/pending-writes');
const { setEngineMaintenance, refuseDuringMaintenance } = require('../engine/engine-maintenance');

/**
 * Context logger for the engine-side IPC server. `peer` is the engine process
 * the socket belongs to; `channel` rides along per call where the message
 * names one (JSON.stringify drops undefined keys).
 * @param {string} name - Engine process name owning this server
 * @returns {{info: (message: string, data?: Object) => void, warn: (message: string, data?: Object) => void, error: (message: string, data?: Object) => void}} Context logger
 */
const ipcServerLogger = (name) => createContextLogger({ module: 'ipc-server', peer: name });

// Events broadcast with `hold` while no gateway is connected (an engine boot
// that beats the gateway's reconnect backoff, a gateway restart) are kept for
// the next subscribing gateway instead of being dropped. Bounded: the oldest
// go first so a long gateway outage cannot grow engine memory.
const MAX_HELD_EVENTS = 200;
// Slow-reader cap for events (broadcasts and held replay): a gateway that lets
// this much event data queue up is disconnected. Bytes of queued replies are
// not counted, so one large RPC reply cannot get the socket killed on the
// next status tick.
const MAX_PENDING_BYTES = 8 * 1024 * 1024;
// RPC responses answer a request the gateway is waiting on. One may be as
// large as the wire limit, and may queue behind a full event backlog. A
// response that does not fit is replaced by an error response for that request
// alone; the socket is dropped only when even that cannot fit. PONG is exempt
// (see sendFrame).
const MAX_REPLY_BYTES = DEFAULT_MAX_PAYLOAD;
// A wire-limit reply with its frame header (10 bytes at that size).
const MAX_REPLY_FRAME_BYTES = MAX_REPLY_BYTES + 10;
// Room for a full event backlog plus that reply.
const MAX_REPLY_BACKLOG_BYTES = MAX_PENDING_BYTES + MAX_REPLY_FRAME_BYTES;

/**
 * Create an IPC server for an engine process
 * @param {number} port - Port to listen on (localhost only)
 * @param {string} name - Human-readable name for logs (e.g. 'coinbase-engine')
 * @param {{ secret?: string, redactHandlerError?: (message: string, exchange: string|null) => string }} [options] - `secret` overrides the shared env/file secret (tests); optional handler error redaction is owned by the engine caller
 * @returns {Object}
 */
const createIPCServer = (port, name, options = {}) => {
  const logger = ipcServerLogger(name);
  // Resolved at start() so a missing/unwritable secret fails startup loudly
  // instead of silently leaving the socket open.
  const resolveSecret = options.secret ? () => options.secret : () => getIpcSecret();
  /** @type {InstanceType<typeof WebSocketServer> | null} */
  let wss = null;
  /** @type {Promise<void> | null} */
  let startPromise = null;
  /** @type {((error: Error) => void) | null} */
  let rejectStart = null;
  let initializing = false;
  let shuttingDown = false;
  /** @type {Set<InstanceType<typeof import('./ws-server').WebSocketConnection>>} */
  const clients = new Set();
  /** @type {Set<Promise<void>>} Outbound frames awaiting their send callback. */
  const pendingBroadcasts = new Set();
  /** @type {Map<string, (payload: any, exchange: string|null, pair: string|null) => Promise<any>>} */
  const requestHandlers = new Map();
  /** @type {Set<(remaining: number) => void>} Observers of a gateway socket closing. */
  const disconnectListeners = new Set();
  /** @type {Buffer[]} Encoded held event frames, oldest first. */
  let heldFrames = [];
  let droppedHeldFrames = 0;
  // Built-in, registered for every engine: the gateway opens a maintenance
  // window here before a backup restore so this process stops mutating the
  // files being replaced (issue #429). Registering it centrally keeps the three
  // engine entry points identical and impossible to forget.
  requestHandlers.set(IPC_CHANNELS.ENGINE_MAINTENANCE, async (payload) => {
    const ack = setEngineMaintenance(payload);
    logger.info(
      ack.maintenance
        ? `ℹ️ 🔗 [${name}] Maintenance window OPEN (${ack.maintenance.reason}), mutating requests blocked until ${new Date(ack.maintenance.expiresAt).toISOString()}`
        : `ℹ️ 🔗 [${name}] Maintenance window closed, mutating requests accepted again`,
      { channel: IPC_CHANNELS.ENGINE_MAINTENANCE, active: Boolean(ack.maintenance), kind: ack.maintenance?.kind, reason: ack.maintenance?.reason },
    );
    return ack;
  });

  // What the gateway needs of the 1 Hz status, and the connection that said so.
  // null until one does, and again once it is gone: an engine then streams
  // everything, as it does for a gateway that sends no demand.
  /** @type {import('./status-demand').StatusDemand | null} */
  let statusDemand = null;
  /** @type {object | null} */
  let statusDemandFrom = null;
  /** @type {((previous: import('./status-demand').StatusDemand | null) => void) | null} */
  let statusDemandListener = null;

  const start = () => {
    if (startPromise) return startPromise;
    let server;
    try {
      const secret = resolveSecret();
      server = new WebSocketServer({
        port,
        host: '127.0.0.1',
        // Process IPC only: browsers always supply Origin, including opaque
        // ('null') origins. Check presence so an empty header is rejected too.
        // Then require the shared secret: loopback alone is not a credential.
        verifyClient: (req) => {
          if (shuttingDown || Object.hasOwn(req.headers, 'origin')) return false;
          if (ipcSecretMatches(req.headers[IPC_SECRET_HEADER], secret)) return true;
          logger.warn(`⚠️ 🔗 [${name}] IPC connection refused: missing or invalid secret`, { event: 'refused', port });
          return false;
        },
      });
    } catch (err) {
      return Promise.reject(err);
    }
    wss = server;
    startPromise = new Promise((resolve, reject) => {
      const onListening = () => {
        rejectStart = null;
        logger.info(`ℹ️ 🔗 [${name}] IPC server listening on 127.0.0.1:${port}`, { event: 'listening', port });
        resolve();
      };
      rejectStart = (err) => {
        server.removeListener('listening', onListening);
        rejectStart = null;
        startPromise = null;
        wss = null;
        for (const client of clients) client.terminate();
        clients.clear();
        server.close(() => {});
        reject(err);
      };
      server.once('listening', onListening);
    });

    server.on('connection', (ws) => {
      clients.add(ws);
      logger.info(`ℹ️ 🔗 [${name}] IPC client connected (${clients.size} total)`, {
        event: 'connection',
        clients: clients.size,
        port,
      });

      ws.on('message', (data) => {
        let msg;
        try {
          msg = deserialize(data.toString());
        } catch (err) {
          logger.error(`❌ 🔗 [${name}] IPC message deserialize error: ${String(err)}`, {
            event: 'message',
            error: String(err),
          });
          return;
        }
        handleIncoming(ws, msg).catch((err) => {
          logger.error(`❌ 🔗 [${name}] IPC message handler error: ${String(err)}`, {
            event: 'message',
            channel: msg?.channel,
            error: String(err),
          });
        });
      });

      ws.on('close', () => {
        clients.delete(ws);
        if (statusDemandFrom === ws) statusDemand = statusDemandFrom = null;
        logger.info(`ℹ️ 🔗 [${name}] IPC client disconnected (${clients.size} remaining)`, {
          event: 'close',
          clients: clients.size,
        });
        for (const listener of disconnectListeners) {
          try {
            listener(clients.size);
          } catch (err) {
            logger.error(`❌ 🔗 [${name}] IPC disconnect listener failed: ${err.message}`, { event: 'close', error: err.message });
          }
        }
      });

      ws.on('error', (err) => {
        logger.error(`❌ 🔗 [${name}] IPC client error: ${err.message}`, {
          event: 'client-error',
          error: err.message,
        });
      });
    });

    server.on('error', (err) => {
      logger.error(`❌ 🔗 [${name}] IPC server error: ${err.message}`, {
        event: 'server-error',
        port,
        error: err.message,
      });
      if (wss === server && rejectStart) rejectStart(err);
    });

    server.once('close', () => {
      if (wss === server && rejectStart) rejectStart(new Error('IPC server closed before listening'));
    });

    return startPromise;
  };

  /**
   * Handle an incoming message from the gateway
   * @param {InstanceType<typeof import('./ws-server').WebSocketConnection>} ws
   * @param {Object} msg
   */
  const handleIncoming = async (ws, msg) => {
    if (msg.type === MSG_TYPE.PING) {
      // One queued PONG already answers: a peer that stopped draining cannot
      // grow the queue one PONG per ping.
      if (!pongQueued.has(ws)) sendFrame(ws, encodeTextFrame(serialize(createMessage(MSG_TYPE.PONG, 'ping', null))), 'ping', 'pong');
      return;
    }

    // Admitted while initializing: startup alerts are what the hold is for.
    if (msg.type === MSG_TYPE.SUBSCRIBE) {
      replayHeldFrames(ws);
      return;
    }

    if (msg.type === MSG_TYPE.STATUS_DEMAND) {
      const previous = statusDemandFrom === ws ? statusDemand : null;
      statusDemand = msg.payload;
      statusDemandFrom = ws;
      statusDemandListener?.(previous);
      return;
    }

    // Even reads may lazily load a ledger. Admit only liveness probes until
    // restore recovery and migration have completed. Automatic fund starts
    // run after the gate opens, under the start supervisor (issue #1554).
    if (initializing && (msg.type === MSG_TYPE.REQUEST)) {
      const refusal = {
        success: false,
        code: 'engine-initializing',
        statusCode: 503,
        error: 'Engine is initializing; retry after startup recovery completes.',
      };
      sendReply(ws, createMessage(MSG_TYPE.RESPONSE, msg.channel, refusal, { id: msg.id }));
      return;
    }

    if (shuttingDown) {
      if (msg.type === MSG_TYPE.REQUEST) {
        const refusal = {
          success: false,
          code: 'engine-shutting-down',
          statusCode: 503,
          error: 'Engine is shutting down; request rejected.',
        };
        try {
          sendReply(ws, createMessage(MSG_TYPE.RESPONSE, msg.channel, refusal, { id: msg.id }));
        } catch { /* client disconnected */ }
      }
      return;
    }

    if (msg.type === MSG_TYPE.REQUEST) {
      const channel = msg.channel;
      const handler = requestHandlers.get(channel);
      if (!handler) {
        const response = createMessage(MSG_TYPE.RESPONSE, msg.channel, null, {
          id: msg.id,
          error: `No handler for channel: ${msg.channel}`,
        });
        sendReply(ws, response);
        return;
      }

      // A restore in flight outranks every mutating request: answering one
      // would write the exact files the gateway is replacing.
      const refusal = refuseDuringMaintenance(channel, msg.exchange);
      if (refusal) {
        logger.warn(`⚠️ 🔗 [${name}] Refused "${msg.channel}" during maintenance (${refusal.heldBy})`, {
          channel: msg.channel, exchange: msg.exchange, pair: msg.pair,
        });
        sendReply(ws, createMessage(MSG_TYPE.RESPONSE, msg.channel, refusal, { id: msg.id }));
        return;
      }

      try {
        const run = () => handler(msg.payload, msg.exchange, msg.pair);
        const result = await ([IPC_CHANNELS.ENGINE_MAINTENANCE, IPC_CHANNELS.ENGINE_BACKUP_PAUSE, IPC_CHANNELS.ENGINE_BACKUP_RESUME].includes(channel) ? run() : trackPendingWrite(`ipc:${channel}`, run));
        const response = createMessage(MSG_TYPE.RESPONSE, msg.channel, result, { id: msg.id });
        sendReply(ws, response);
      } catch (err) {
        logger.error(`❌ 🔗 [${name}] IPC handler failed: ${err?.message}`, {
          event: 'handler-error',
          channel: msg.channel,
          exchange: msg.exchange,
          error: err?.message,
          stack: err?.stack,
        });
        let error = err?.message || 'Internal server error';
        try {
          // The server itself has no credential context. A caller that can
          // safely redact known secrets may provide a formatter here.
          if (typeof options.redactHandlerError === 'function') {
            error = options.redactHandlerError(err?.message || '', msg.exchange) || 'Internal server error';
          }
        } catch {
          // If credentials cannot be enumerated, the source is not safe to
          // relay. Keep the request error generic and retain server logs.
          error = 'Internal server error';
        }
        const response = createMessage(MSG_TYPE.RESPONSE, msg.channel, null, {
          id: msg.id,
          error,
        });
        sendReply(ws, response);
      }
      return;
    }
  };

  /**
   * Send held frames to a gateway that asked for them, in their original
   * order. A client that never subscribes (an older gateway, an offline
   * maintenance tool) leaves them held.
   * @param {InstanceType<typeof import('./ws-server').WebSocketConnection>} ws
   */
  const replayHeldFrames = (ws) => {
    if (ws.readyState !== OPEN || (heldFrames.length === 0 && droppedHeldFrames === 0)) return;
    let delivered = 0;
    while (delivered < heldFrames.length && sendFrame(ws, heldFrames[delivered], 'replay')) delivered++;
    heldFrames = heldFrames.slice(delivered);
    const dropped = droppedHeldFrames;
    if (heldFrames.length === 0) droppedHeldFrames = 0;
    const log = dropped > 0 ? logger.warn : logger.info;
    log(`${dropped > 0 ? '⚠️' : 'ℹ️'} 🔗 [${name}] Delivered ${delivered} held event(s); ${heldFrames.length} remain${dropped > 0 ? `; ${dropped} older event(s) were dropped` : ''}`, {
      event: 'replay', delivered, dropped,
    });
  };

  /**
   * Whether a reply frame may be queued on `client` now.
   * @param {InstanceType<typeof import('./ws-server').WebSocketConnection>} client
   * @param {Buffer} frame - Encoded frame
   */
  const replyFits = (client, frame) => frame.length <= MAX_REPLY_FRAME_BYTES
    && client.bufferedAmount + frame.length <= MAX_REPLY_BACKLOG_BYTES;

  /**
   * Send an RPC RESPONSE. One that does not fit becomes an error RESPONSE for
   * the same request, so only that request fails; the shared socket and its
   * sibling requests stay up.
   * @param {InstanceType<typeof import('./ws-server').WebSocketConnection>} client
   * @param {{ id: string, channel: string }} message
   */
  const sendReply = (client, message) => {
    const data = serialize(message);
    let frame = encodeTextFrame(data);
    if (client.readyState === OPEN && !replyFits(client, frame)) {
      const bytes = Buffer.byteLength(data);
      const oversized = bytes > MAX_REPLY_BYTES;
      logger.warn(`⚠️ 🔗 [${name}] IPC reply cannot be queued (${bytes} bytes, ${client.bufferedAmount} buffered); sending an error reply instead`, {
        channel: message.channel, event: 'oversized-reply', bytes, buffered: client.bufferedAmount,
      });
      frame = encodeTextFrame(serialize(createMessage(MSG_TYPE.RESPONSE, message.channel, null, {
        id: message.id,
        error: oversized
          ? `Engine reply for ${message.channel} is too large to send over IPC (${bytes} bytes); narrow the request`
          : `Engine reply queue is full; retry ${message.channel} shortly`,
      })));
    }
    return sendFrame(client, frame, message.channel, 'reply');
  };

  /** @type {WeakMap<object, number>} Reply bytes queued per client and not yet flushed. */
  const queuedReplyBytes = new WeakMap();
  /** @type {WeakSet<object>} Clients with a PONG queued and not yet flushed. */
  const pongQueued = new WeakSet();

  /**
   * Queue one frame, or terminate a peer that would exceed its cap.
   * `event` frames are held to MAX_PENDING_BYTES of queued event data, `reply`
   * frames to the reply ceiling, and a `pong` is always queued: it is tiny and
   * at most one is outstanding per peer, and dropping the socket for it would fail every
   * pending request of an engine that is still answering.
   * @param {InstanceType<typeof import('./ws-server').WebSocketConnection>} client
   * @param {Buffer} frame - Encoded frame, possibly shared with other clients
   * @param {string} channel - For the failure log
   * @param {'event' | 'reply' | 'pong'} [kind]
   */
  const sendFrame = (client, frame, channel, kind = 'event') => {
    if (client.readyState !== OPEN) return false;
    // bufferedAmount includes encoded WebSocket bytes, so include the whole
    // next frame before queueing it.
    const bytes = frame.length;
    const reply = kind !== 'event';
    const fits = kind === 'pong'
      || (kind === 'reply' ? replyFits(client, frame)
        : client.bufferedAmount - (queuedReplyBytes.get(client) ?? 0) + bytes <= MAX_PENDING_BYTES);
    if (!fits) {
      logger.warn(`⚠️ 🔗 [${name}] Disconnecting slow IPC client`, { channel, event: 'backpressure' });
      client.terminate();
      return false;
    }
    if (reply) queuedReplyBytes.set(client, (queuedReplyBytes.get(client) ?? 0) + bytes);
    if (kind === 'pong') pongQueued.add(client);
    /** @type {PromiseWithResolvers<void>} */
    const { promise: sent, resolve: complete } = Promise.withResolvers();
    pendingBroadcasts.add(sent);
    let settled = false;
    const onSent = (err) => {
      if (settled) return;
      settled = true;
      pendingBroadcasts.delete(sent);
      if (reply) queuedReplyBytes.set(client, (queuedReplyBytes.get(client) ?? 0) - bytes);
      if (kind === 'pong') pongQueued.delete(client);
      complete();
      if (err && client.readyState === OPEN) {
        client.terminate();
        logger.error(`❌ 🔗 [${name}] IPC send failed: ${err.message}`, {
          channel, event: 'broadcast', error: err.message,
        });
      }
    };
    try {
      client.sendEncoded(frame, onSent);
    } catch (err) {
      onSent(err);
      client.terminate();
      return false;
    }
    return client.readyState === OPEN;
  };

  /**
   * Broadcast an event to all connected gateway clients
   * @param {string} channel - Event channel name
   * @param {*} payload - Event data
   * @param {{room?: string, exchange?: string, pair?: string, hold?: boolean}} [options] - Additional message options
   * `hold` keeps the event for the next subscribing gateway when none is connected.
   */
  const broadcast = (channel, payload, options = {}) => {
    const msg = createMessage(MSG_TYPE.EVENT, channel, payload, options);
    const frame = encodeTextFrame(serialize(msg));
    let delivered = false;
    for (const client of clients) {
      if (sendFrame(client, frame, channel)) delivered = true;
    }
    if (!delivered && options.hold) {
      // A permanently oversized event can never be replayed. Do not let it
      // poison the head of the hold and disconnect every future subscriber.
      if (frame.length > MAX_PENDING_BYTES) {
        droppedHeldFrames++;
        logger.warn(`⚠️ 🔗 [${name}] Dropped oversized held IPC event`, { channel, event: 'oversized-held-event' });
        return;
      }
      heldFrames.push(frame);
      if (heldFrames.length > MAX_HELD_EVENTS) {
        droppedHeldFrames += heldFrames.length - MAX_HELD_EVENTS;
        heldFrames = heldFrames.slice(-MAX_HELD_EVENTS);
      }
    }
  };

  // Fatal process guards wait for queued frames to leave the engine socket.
  // The guard owns the timeout, so a wedged socket cannot prevent exit(1).
  const flush = () => Promise.all([...pendingBroadcasts]);

  /**
   * Register a handler for incoming requests on a channel.
   * Handler signature: (payload, exchange, pair) => Promise<any>
   * The pair argument is optional — handlers that don't need it can ignore it
   * (existing handlers using the legacy 2-arg form continue to work since
   * extra arguments are silently ignored).
   *
   * @param {string} channel - Request channel name
   * @param {(payload: any, exchange: string|null, pair: string|null) => Promise<any>} handler
   */
  const onRequest = (channel, handler) => {
    requestHandlers.set(channel, handler);
  };

  /**
   * Observe gateway sockets closing. The engine owns state the gateway opened
   * (a backup pause); when its only client is gone, that state has no owner.
   * @param {(remaining: number) => void} listener - Receives the connected client count
   */
  const onClientDisconnect = (listener) => {
    disconnectListeners.add(listener);
  };

  const stop = () => {
    if (rejectStart) rejectStart(new Error('IPC server stopped before listening'));
    startPromise = null;
    for (const client of clients) {
      client.close();
    }
    clients.clear();
    if (wss) {
      wss.close();
      wss = null;
    }
    logger.info(`ℹ️ 🔗 [${name}] IPC server stopped`, { event: 'stopped', port });
  };

  return {
    start,
    stop,
    broadcast,
    flush,
    onRequest,
    onClientDisconnect,
    getStatusDemand: () => statusDemand,
    /**
     * Observe demand messages. `previous` is what the same connection sent
     * before, or null for its first one: it has been told nothing yet.
     * @param {(previous: import('./status-demand').StatusDemand | null) => void} listener
     */
    onStatusDemand: (listener) => { statusDemandListener = listener; },
    setInitializing: (value) => { initializing = Boolean(value); },
    setShuttingDown: (value) => { shuttingDown = Boolean(value); },
    isShuttingDown: () => shuttingDown,
    getHeldEventCount: () => heldFrames.length,
  };
};

module.exports = { createIPCServer, MAX_HELD_EVENTS, MAX_PENDING_BYTES, MAX_REPLY_BYTES };
