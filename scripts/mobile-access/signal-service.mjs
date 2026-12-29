// Run with node --import tsx scripts/mobile-access/signal-service.mjs or attach to
// the HTTP server hosting the isolated mobile build. No task routes or access logs.
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import {
  DIRECT_UNAVAILABLE, NEGOTIATION_MS, ROOM_NOT_FOUND, SIGNAL_LIMIT, loopbackSdp, parseSignal, pilotSdp,
} from '../../server/src/mobile-access/signaling.ts';

export function attachSignalService(server, { issueLoopbackRelay, pilot, accepts } = {}) {
  if (pilot && (issueLoopbackRelay || !pilot.authorize)) throw Error('INVALID_PILOT');
  const wss = new WebSocketServer({ noServer: true, maxPayload: SIGNAL_LIMIT, perMessageDeflate: false });
  const rooms = new Map();
  const calls = new Map();
  const connected = new Set();
  const roomKey = (scope, room) => scope ? scope + '/' + room : room;
  let allowance = 120;
  const heartbeat = setInterval(() => {
    allowance = 120;
    for (const client of connected) {
      if (!client.alive) client.ws.terminate();
      else {
        client.alive = false;
        client.ws.ping();
      }
    }
  }, 15_000);
  heartbeat.unref();

  function send(client, frame) {
    if (client.ws.readyState !== WebSocket.OPEN || client.ws.bufferedAmount > SIGNAL_LIMIT * 4) {
      client.ws.terminate();
      return false;
    }
    client.ws.send(JSON.stringify(frame));
    return true;
  }

  function finish(call, success = false, failureCode = 1008) {
    if (!calls.delete(call.id)) return;
    clearTimeout(call.timer);
    if (!success) send(call.desktop, { type: 'cancel', id: call.id });
    call.browser.ws.close(success ? 1000 : failureCode);
  }

  function register(desktop, names) {
    const keys = names.map(name => roomKey(desktop.scope, name));
    if (keys.some(key => rooms.has(key) && rooms.get(key) !== desktop) ||
        rooms.size - desktop.rooms.length + keys.length > (desktop.scope ? 34 * 16 : 256)) return desktop.ws.close(1008);
    for (const room of desktop.rooms) rooms.delete(room);
    for (const key of keys) rooms.set(key, desktop);
    desktop.rooms = keys;
    for (const call of calls.values()) {
      if (call.desktop === desktop && !names.includes(call.room)) finish(call);
    }
    if (desktop.scope) send(desktop, { type: 'registered' });
  }

  function dial(browser, room, relay = false) {
    const key = roomKey(browser.scope, room);
    const desktop = rooms.get(key);
    if (!desktop || desktop.ws.readyState !== WebSocket.OPEN) return browser.ws.close(ROOM_NOT_FOUND);
    const useRelay = pilot && (relay || pilot.forceRelay);
    if (useRelay && !pilot.canRelay()) return browser.ws.close(1008);
    if (calls.size >= 32 || [...calls.values()].some(call => call.key === key)) {
      return browser.ws.close(1008);
    }
    // The controlled trial withholds ICE offers. The browser still has to
    // establish a separate, quota-limited pipe and prove its device identity.
    if (pilot?.pipe && pilot.forceWss) return browser.ws.close(DIRECT_UNAVAILABLE);
    const id = randomUUID();
    const call = { id, room, key, desktop, browser, stage: 'offer', useRelay };
    calls.set(id, call);
    call.timer = setTimeout(() => finish(call), NEGOTIATION_MS);
    if (!send(desktop, { type: 'call', id, room })) finish(call);
  }

  async function route(client, frame) {
    if (!client.role) {
      if (frame.type !== 'listen' && frame.type !== 'dial') return client.ws.close(1008);
      if (pilot && frame.type !== client.allowed) return client.ws.close(1008);
      clearTimeout(client.timeout);
      client.role = frame.type;
      if (frame.type === 'dial') return dial(client, frame.room, frame.relay);
    }
    if (client.role === 'listen' && frame.type === 'listen') return register(client, frame.rooms);
    const call = calls.get(frame.id);
    if (!call) {
      // A browser can abort while the desktop is still gathering candidates.
      if (client.role === 'listen' && ['offer', 'cancel'].includes(frame.type)) return;
      return client.ws.close(1008);
    }
    if (call.desktop === client && frame.type === 'cancel') {
      const unavailable = pilot?.pipe && frame.noOffer && call.stage === 'offer' && !call.useRelay;
      return finish(call, false, unavailable ? DIRECT_UNAVAILABLE : 1008);
    }
    if (call.desktop === client && call.stage === 'offer' && frame.type === 'offer' && !frame.ice) {
      call.stage = 'gathering';
      try {
        let ice;
        if (pilot) {
          frame.sdp = pilotSdp(frame.sdp).sdp;
          if (rooms.get(call.key) !== client || call.browser.ws.readyState !== WebSocket.OPEN) return finish(call);
          if (call.useRelay) ice = await pilot.issueRelay(call.room);
        } else {
          const { ports } = loopbackSdp(frame.sdp);
          ice = await issueLoopbackRelay?.(ports);
        }
        // Issuance can outlive the call, either socket or its room registration.
        if (!calls.has(call.id) || rooms.get(call.key) !== call.desktop ||
            call.browser.ws.readyState !== WebSocket.OPEN || call.desktop.ws.readyState !== WebSocket.OPEN ||
            (call.useRelay && (!ice || !pilot.canRelay()))) return finish(call);
        call.stage = 'answer';
        if (!send(call.browser, parseSignal(JSON.stringify({ ...frame, ice }), !!pilot))) finish(call);
      } catch { finish(call); }
      return;
    }
    if (call.browser === client && call.stage === 'answer' && frame.type === 'answer') {
      if (pilot) {
        frame.sdp = pilotSdp(frame.sdp, { answer: !call.useRelay }).sdp;
        if (call.useRelay && frame.sdp.split('\r\n').some(line => line.startsWith('a=candidate:') && !line.endsWith(' typ relay'))) {
          return finish(call);
        }
      } else loopbackSdp(frame.sdp, { answer: true });
      return finish(call, send(call.desktop, frame));
    }
    client.ws.close(1008);
  }

  function accept(ws, allowed, scope) {
    const client = { ws, allowed, scope, rooms: [], alive: true, timeout: setTimeout(() => ws.close(1008), 5000) };
    connected.add(client);
    ws.on('error', () => ws.terminate());
    ws.on('pong', () => { client.alive = true; });
    ws.on('close', () => {
      clearTimeout(client.timeout);
      connected.delete(client);
      for (const room of client.rooms) rooms.delete(room);
      for (const call of calls.values()) {
        if (call.desktop === client || call.browser === client) finish(call);
      }
    });
    let frames = 0;
    let windowStart = Date.now();
    ws.on('message', (data, binary) => {
      if (Date.now() - windowStart >= 10_000) { windowStart = Date.now(); frames = 0; }
      if (ws.readyState !== WebSocket.OPEN || binary || ++frames > 90) return ws.close(1008);
      try {
        const frame = parseSignal(data.toString('utf8'), !!pilot);
        void route(client, frame).catch(() => ws.close(1008));
      } catch { ws.close(1008); }
    });
  }

  function upgrade(req, socket, head) {
    if (accepts && !accepts(req)) return;
    if (pilot?.pipe && req.url === '/phone/pipe') return;
    const host = '127.0.0.1:' + req.socket.localPort;
    const origin = (req.socket.encrypted ? 'https://' : 'http://') + host;
    if (req.socket.remoteAddress !== '127.0.0.1' || req.url !== (pilot?.pipe ? '/phone/signal' : '/signal') || req.method !== 'GET' ||
        connected.size >= 64 || allowance <= 0) return socket.destroy();
    const role = pilot ? pilot.authorize(req) : (req.headers.host === host && req.headers.origin === origin ? 'both' : null);
    if (!role) return socket.destroy();
    if (pilot?.automatic && (connected.size >= 32 || !role.scope ||
        (role.role === 'listen' && [...connected].filter(c => c.allowed === 'listen').length >= 16))) return socket.destroy();
    allowance--;
    wss.handleUpgrade(req, socket, head, ws => accept(ws, role.role ?? role, role.scope));
  }

  server.on('upgrade', upgrade);
  return {
    // The room never grants access. Only the authenticated desktop registered
    // for it can receive the short-lived join challenge.
    request(room, id, scope) {
      const desktop = rooms.get(roomKey(scope, room));
      return !!(pilot?.pipe && desktop && send(desktop, { type: 'pipe', id, room }));
    },
    close() {
      clearInterval(heartbeat);
      server.off('upgrade', upgrade);
      for (const client of connected) client.ws.terminate();
      wss.close();
    },
  };
}

if (process.argv[1]?.endsWith('/signal-service.mjs') && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createServer((_req, res) => res.writeHead(404).end());
  const signal = attachSignalService(server);
  server.listen(0, '127.0.0.1', () => console.log('Loopback signal port', server.address().port));
  process.once('SIGINT', () => { signal.close(); server.close(); });
}
