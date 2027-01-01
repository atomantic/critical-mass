// @ts-check
/**
 * Realtime event bus for the operator admin UI.
 *
 * Owned replacement for the socket.io server. Every gateway HTTP listener
 * upgrades `GET <path>` to an RFC 6455 connection (src/ipc/ws-server.js) once
 * `authorize(req)` accepts the request, and the bus fans JSON events out to
 * every connection or to the members of a room.
 *
 * Wire protocol, one JSON object per text frame:
 *   server -> client  { t: 'open', id, pingInterval, pingTimeout }  (first frame)
 *                     { t: 'event', e: <name>, p: <payload> }
 *                     { t: 'ping' }
 *   client -> server  { t: 'sub' | 'unsub', r: <room> }
 *                     { t: 'event', e: <name>, p: <payload> }
 *                     { t: 'pong' }
 *
 * The server pings every `pingInterval` and terminates a connection that has
 * not answered within `pingTimeout` (engine.io's 25 s / 20 s). The client
 * treats `pingInterval + pingTimeout` of silence as a dead connection.
 *
 * Surface kept from socket.io so emitters keep their call shape: `emit(event,
 * payload)`, `to(room).emit(event, payload)`, `on('connection', handler)` and,
 * per socket, `id`, `rooms`, `on(event, handler)` (client events plus the local
 * `disconnect`), `emit`, `join`, `leave` and `disconnect()`.
 */
const { fundDataSignature } = require('../ipc/status-demand');
const crypto = require('node:crypto');
const { handshakeRefusal, refuseUpgrade, acceptUpgrade, encodeTextFrame } = require('../ipc/ws-server');

const DEFAULT_PATH = '/realtime';
const PING_INTERVAL_MS = 25_000;
const PING_TIMEOUT_MS = 20_000;
// Client frames are subscriptions and small commands.
const MAX_CLIENT_PAYLOAD = 64 * 1024;
// A tab that stopped reading is dropped (it reconnects) instead of growing
// the gateway's write buffer without bound.
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const PING_FRAME = encodeTextFrame(JSON.stringify({ t: 'ping' }));

/** Encoded once per broadcast and shared by every recipient. @param {string} event @param {unknown} payload */
const eventFrame = (event, payload) => encodeTextFrame(JSON.stringify({ t: 'event', e: event, p: payload }));

/** @param {string | undefined} url */
const pathnameOf = (url) => {
  const raw = url || '/';
  const query = raw.indexOf('?');
  return query === -1 ? raw : raw.slice(0, query);
};

/**
 * @typedef {Object} RealtimeSocket
 * @property {string} id
 * @property {Set<string>} rooms
 * @property {boolean} connected
 * @property {(event: string, handler: (payload?: any) => void) => void} on
 * @property {(event: string, payload?: unknown) => void} emit
 * @property {(room: string) => void} join
 * @property {(room: string) => void} leave
 * @property {(code?: number, reason?: string) => void} disconnect
 */

/**
 * @param {{
 *   httpServer?: import('node:http').Server,
 *   path?: string,
 *   authorize?: (req: import('node:http').IncomingMessage) => boolean | Promise<boolean>,
 *   isStopping?: () => boolean,
 *   rooms?: Iterable<string> | null,
 *   pingInterval?: number,
 *   pingTimeout?: number,
 *   maxPayload?: number,
 *   maxFragments?: number,
 *   maxBufferedBytes?: number,
 *   onStatusDemand?: () => void,
 *   log?: (level: string, message: string) => void,
 * }} [options]
 */
const createRealtimeBus = ({
  httpServer,
  path = DEFAULT_PATH,
  authorize = () => true,
  isStopping = () => false,
  rooms = null,
  pingInterval = PING_INTERVAL_MS,
  pingTimeout = PING_TIMEOUT_MS,
  maxPayload = MAX_CLIENT_PAYLOAD,
  maxFragments,
  maxBufferedBytes = MAX_BUFFERED_BYTES,
  // Called when `statusDemand()` may have changed.
  onStatusDemand = () => {},
  log = () => {},
} = {}) => {
  const joinable = rooms ? new Set(rooms) : null;
  /** @type {Map<string, RealtimeSocket>} */
  const sockets = new Map();
  /** @type {Map<string, Set<RealtimeSocket>>} */
  const members = new Map();
  /** @type {Set<(socket: RealtimeSocket, req: import('node:http').IncomingMessage) => void>} */
  const connectionHandlers = new Set();
  /** @type {WeakMap<RealtimeSocket, (frame: Buffer) => void>} */
  const senders = new WeakMap();
  /**
   * Last `regime:state` sent per fund, so only a change in the header-level
   * state (running, dry-run, lifecycle, connectivity) is announced, not every status tick.
   * @type {Map<string, {exchange: string, pair: string, isRunning: boolean, isDryRun: boolean, lifecycle: string, engineDown?: boolean, startup?: {state: string}}>}
   */
  const lastRegimeState = new Map();
  /**
   * Last fund-data signature seen per fund (orders, cycles, realized P&L).
   * @type {Map<string, string>}
   */
  const lastRegimeData = new Map();
  /** @type {Set<InstanceType<typeof import('../ipc/ws-server').WebSocketConnection>>} */
  const live = new Set();
  let closing = false;
  let credentialRevision = 0;
  /** @type {Promise<void> | null} */
  let closePromise = null;
  /** @type {(() => void) | null} */
  let resolveClose = null;

  const refusing = () => closing || isStopping();
  /** @param {RealtimeSocket} socket @param {Buffer} frame */
  const sendRaw = (socket, frame) => senders.get(socket)?.(frame);

  /**
   * @param {{exchange: string, pair: string, isRunning: boolean, isDryRun: boolean, lifecycle: string, engineDown?: boolean, startup?: {state: string}}} state
   * @param {boolean} [force] Broadcast an explicit lifecycle event even if a status tick already showed the state.
   */
  const announceState = (state, force = false) => {
    const key = `${state.exchange}::${state.pair}`;
    const prev = lastRegimeState.get(key);
    if (!force && prev && prev.isRunning === state.isRunning && prev.isDryRun === state.isDryRun && prev.lifecycle === state.lifecycle && Boolean(prev.engineDown) === Boolean(state.engineDown) && prev.startup?.state === state.startup?.state) return;
    lastRegimeState.set(key, state);
    if (sockets.size === 0) return;
    const frame = eventFrame('regime:state', state);
    for (const socket of sockets.values()) sendRaw(socket, frame);
  };

  /**
   * Derive the compact `regime:state` notification from a full `regime:status`
   * emit and broadcast it to every socket when it differs from the last one
   * for that fund. The shell header needs only these fields (plus a pending
   * start's state); this keeps it off a status poll and off the full status stream.
   * @param {unknown} payload
   */
  const announceRegimeState = (payload) => {
    const data = /** @type {{exchange?: unknown, pair?: unknown, status?: any} | null} */ (payload);
    const status = data?.status;
    if (typeof data?.exchange !== 'string' || typeof data?.pair !== 'string' || typeof status?.isRunning !== 'boolean') return;
    announceState({
      exchange: data.exchange,
      pair: data.pair,
      isRunning: status.isRunning,
      isDryRun: Boolean(status.isDryRun),
      lifecycle: status.lifecycle?.lifecycle || 'active',
      ...(status.engineDown === true ? { engineDown: true } : {}),
      // Only a pending or failed start: 'stopped' and 'running' say nothing new.
      ...(['starting', 'retrying', 'blocked'].includes(status.startup?.state) ? { startup: status.startup } : {}),
    });
  };

  /** @param {string} exchange @param {string} pair */
  const announceRegimeChanged = (exchange, pair) => {
    if (sockets.size === 0) return;
    const frame = eventFrame('regime:changed', { exchange, pair });
    for (const socket of sockets.values()) sendRaw(socket, frame);
  };

  /**
   * Tell every socket when a fund's stored data changes (an order placed,
   * filled or cancelled, a cycle closed), so pages that read the ledger, open
   * orders or summary re-read on this instead of a timer. The signature comes
   * from fields the status stream already carries; price ticks do not change
   * it. The first status seen after a gateway start only records a baseline:
   * clients reconcile on reconnect anyway.
   * @param {unknown} payload
   */
  const announceRegimeData = (payload) => {
    const data = /** @type {{exchange?: unknown, pair?: unknown, status?: any} | null} */ (payload);
    const status = data?.status;
    if (typeof data?.exchange !== 'string' || typeof data?.pair !== 'string' || !status || typeof status !== 'object') return;
    const signature = fundDataSignature(status);
    const key = `${data.exchange}::${data.pair}`;
    const prev = lastRegimeData.get(key);
    if (prev === signature) return;
    lastRegimeData.set(key, signature);
    if (prev === undefined) return;
    announceRegimeChanged(data.exchange, data.pair);
  };

  const settleClose = () => {
    if (resolveClose && live.size === 0) {
      resolveClose();
      resolveClose = null;
    }
  };

  /**
   * @param {InstanceType<typeof import('../ipc/ws-server').WebSocketConnection>} connection
   * @param {import('node:http').IncomingMessage} req
   */
  const register = (connection, req) => {
    const id = crypto.randomBytes(12).toString('base64url');
    /** @type {Map<string, Set<Function>>} */
    const handlers = new Map();
    /** @type {Set<string>} */
    const joined = new Set();
    /** @type {NodeJS.Timeout | null} */
    let pingTimer = null;
    /** @type {NodeJS.Timeout | null} */
    let pongTimer = null;
    let connected = true;

    /** @param {Buffer} frame */
    const send = (frame) => {
      if (!connected) return;
      if (connection.bufferedAmount > maxBufferedBytes) {
        log('WARN', `Realtime client ${id} stopped reading; dropping it`);
        connection.terminate();
        return;
      }
      connection.sendEncoded(frame);
    };

    /** @param {string} event @param {unknown[]} args */
    const dispatch = (event, args) => {
      for (const handler of handlers.get(event) || []) {
        try {
          handler(...args);
        } catch (err) {
          log('ERROR', `Realtime ${event} handler failed for ${id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    };

    const schedulePing = () => {
      pingTimer = setTimeout(() => {
        pingTimer = null;
        send(PING_FRAME);
        pongTimer = setTimeout(() => {
          log('INFO', `Realtime client ${id} missed its heartbeat; closing`);
          connection.terminate();
        }, pingTimeout);
        pongTimer.unref();
      }, pingInterval);
      pingTimer.unref();
    };

    /** @param {string} reason */
    const teardown = (reason) => {
      if (!connected) return;
      connected = false;
      if (pingTimer) clearTimeout(pingTimer);
      if (pongTimer) clearTimeout(pongTimer);
      pingTimer = pongTimer = null;
      for (const room of [...joined]) socket.leave(room);
      sockets.delete(id);
      onStatusDemand();
      dispatch('disconnect', [reason]);
      handlers.clear();
    };

    /** @type {RealtimeSocket} */
    const socket = {
      id,
      rooms: joined,
      get connected() { return connected; },
      on: (event, handler) => {
        if (!handlers.has(event)) handlers.set(event, new Set());
        handlers.get(event)?.add(handler);
      },
      emit: (event, payload) => {
        if (!connected) return;
        send(eventFrame(event, payload));
      },
      join: (room) => {
        if (!connected) return;
        joined.add(room);
        if (!members.has(room)) members.set(room, new Set());
        members.get(room)?.add(socket);
        onStatusDemand();
      },
      leave: (room) => {
        joined.delete(room);
        const set = members.get(room);
        if (!set) return;
        set.delete(socket);
        if (set.size === 0) members.delete(room);
        onStatusDemand();
      },
      // Synchronous: handlers registered for `disconnect` (log-stream cleanup)
      // have run, and nothing more is delivered, before this returns.
      disconnect: (code = 1000, reason = '') => {
        teardown('server disconnect');
        connection.close(code, reason);
      },
    };

    /** @param {string} text */
    const onFrame = (text) => {
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        msg = null;
      }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        socket.disconnect(1008, 'invalid message');
        return;
      }
      switch (msg.t) {
        case 'pong':
          if (!pongTimer) return;
          clearTimeout(pongTimer);
          pongTimer = null;
          schedulePing();
          return;
        case 'sub':
        case 'unsub':
          if (refusing() || typeof msg.r !== 'string' || (joinable && !joinable.has(msg.r) && !/^regime:status:(?:all|[^:]{1,256}:[^:]{1,256})$/.test(msg.r))) return;
          if (msg.t === 'sub') socket.join(msg.r);
          else socket.leave(msg.r);
          return;
        case 'event':
          // `disconnect` is local-only; a client cannot fire it.
          if (refusing() || typeof msg.e !== 'string' || msg.e === 'disconnect') return;
          dispatch(msg.e, [msg.p]);
          return;
        default:
          socket.disconnect(1008, 'invalid message');
      }
    };

    live.add(connection);
    sockets.set(id, socket);
    senders.set(socket, send);
    onStatusDemand();
    connection.on('message', (data, isBinary) => {
      if (!connected) return;
      if (isBinary) socket.disconnect(1003, 'binary frames are not supported');
      else onFrame(String(data));
    });
    // Protocol errors close the connection; the close event performs teardown.
    connection.on('error', () => {});
    connection.once('close', () => {
      teardown('transport close');
      live.delete(connection);
      settleClose();
    });

    connection.send(JSON.stringify({ t: 'open', id, pingInterval, pingTimeout }));
    schedulePing();
    for (const handler of connectionHandlers) {
      try {
        handler(socket, req);
      } catch (err) {
        log('ERROR', `Realtime connection handler failed for ${id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:net').Socket} socket
   * @param {Buffer} head
   */
  const onUpgrade = (req, socket, head) => {
    socket.on('error', () => {});
    if (pathnameOf(req.url) !== path) return refuseUpgrade(socket, 404);
    if (refusing()) return refuseUpgrade(socket, 503);
    const refusal = handshakeRefusal(req);
    if (refusal) return refuseUpgrade(socket, refusal.status, refusal.headers);
    const revision = credentialRevision;
    Promise.resolve()
      .then(() => authorize(req))
      .then((allowed) => {
        if (refusing()) return refuseUpgrade(socket, 503);
        if (!allowed || revision !== credentialRevision) return refuseUpgrade(socket, 401);
        acceptUpgrade(req, socket, head, { maxPayload, maxFragments }, (connection) => register(connection, req));
      }, (err) => {
        // Rate-limited or busy credential checks carry their HTTP status.
        const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 401;
        refuseUpgrade(socket, status, err?.headers?.['Retry-After'] ? { 'Retry-After': String(err.headers['Retry-After']) } : {});
      });
  };

  /** @param {import('node:http').Server} server */
  const attach = (server) => {
    server.on('upgrade', onUpgrade);
  };

  if (httpServer) attach(httpServer);

  return {
    /** Register a feature room before the gateway binds. @param {string} room */
    registerRoom: (room) => { joinable?.add(room); },
    sockets,
    attach,
    /** Undo `attach` for a server that never served (failed late bind). @param {import('node:http').Server} server */
    detach: (server) => { server.removeListener('upgrade', onUpgrade); },
    /** @param {'connection'} event @param {(socket: RealtimeSocket, req: import('node:http').IncomingMessage) => void} handler */
    on: (event, handler) => {
      if (event !== 'connection') throw new TypeError(`Unsupported realtime bus event: ${event}`);
      connectionHandlers.add(handler);
    },
    /** @param {string} event @param {unknown} [payload] */
    emit: (event, payload) => {
      if (event === 'regime:status') {
        announceRegimeState(payload);
        announceRegimeData(payload);
      } else if (event === 'regime:closed' || event === 'regime:reopened') {
        const data = /** @type {{exchange?: unknown, pair?: unknown, isDryRun?: unknown, isRunning?: unknown} | null} */ (payload);
        if (typeof data?.exchange === 'string' && typeof data?.pair === 'string') {
          const { exchange, pair } = data;
          const cached = lastRegimeState.get(`${exchange}::${pair}`);
          announceState({
            exchange,
            pair,
            // A running drain reactivates in place. Stopped reopen and auto-close stay stopped.
            isRunning: event === 'regime:reopened' && data.isRunning === true,
            isDryRun: typeof data.isDryRun === 'boolean' ? data.isDryRun : (cached?.isDryRun ?? false),
            lifecycle: event === 'regime:closed' ? 'closed' : 'active',
          }, true);
          announceRegimeChanged(exchange, pair);
        }
      }
      if (sockets.size === 0) return;
      const isRegimeStatus = event === 'regime:status';
      let statusRoom = null;
      if (isRegimeStatus) {
        const data = /** @type {{exchange?: string, pair?: string} | null} */ (payload);
        statusRoom = typeof data?.exchange === 'string' && typeof data?.pair === 'string'
          ? `regime:status:${encodeURIComponent(data.exchange)}:${encodeURIComponent(data.pair)}`
          : null;
      }
      let frame = null;
      for (const socket of sockets.values()) {
        if (isRegimeStatus && !socket.rooms.has('regime:status:all') && !(statusRoom && socket.rooms.has(statusRoom))) continue;
        if (frame === null) frame = eventFrame(event, payload);
        sendRaw(socket, frame);
      }
    },
    /** @param {string} room */
    to: (room) => ({
      /** @param {string} event @param {unknown} [payload] */
      emit: (event, payload) => {
        const set = members.get(room);
        if (!set || set.size === 0) return;
        const frame = eventFrame(event, payload);
        for (const socket of set) sendRaw(socket, frame);
      },
    }),
    /** Close every connection now (credential change); clients reconnect and re-authenticate. */
    disconnectSockets: (code = 1008, reason = 'Operator credentials changed') => {
      credentialRevision += 1;
      for (const socket of [...sockets.values()]) socket.disconnect(code, reason);
    },
    /**
     * Which of an exchange's funds need their full status every second.
     * @param {string} exchange
     * @returns {import('../ipc/status-demand').StatusDemand}
     */
    statusDemand: (exchange) => {
      const prefix = `regime:status:${encodeURIComponent(exchange)}:`;
      return {
        clients: sockets.size > 0,
        all: members.has('regime:status:all'),
        pairs: [...members.keys()].filter((room) => room.startsWith(prefix)).map((room) => room.slice(prefix.length)),
      };
    },
    /**
     * The gateway lost an exchange's engine: no status will follow, so announce
     * its funds as unreachable, then forget them so the first status
     * after recovery is announced again even when it matches what was sent.
     * @param {string} exchange
     */
    engineDown: (exchange) => {
      for (const [key, state] of [...lastRegimeState]) {
        if (state.exchange !== exchange) continue;
        announceState({ ...state, isRunning: false, engineDown: true });
        lastRegimeState.delete(key);
      }
    },
    /**
     * The gateway reached an exchange's engine. A closed fund gets no status
     * push, so clients re-read on this to clear an earlier unreachable result.
     * @param {string} exchange
     */
    engineUp: (exchange) => {
      const frame = eventFrame('engine:up', { exchange });
      for (const socket of sockets.values()) sendRaw(socket, frame);
    },
    /** Refuse new upgrades and close every connection; resolves once all are gone. */
    close: () => {
      if (closePromise) return closePromise;
      closing = true;
      lastRegimeState.clear();
      lastRegimeData.clear();
      ({ promise: closePromise, resolve: resolveClose } = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers()));
      for (const socket of [...sockets.values()]) socket.disconnect(1001, 'Gateway is shutting down');
      settleClose();
      return closePromise;
    },
  };
};

module.exports = { createRealtimeBus };
