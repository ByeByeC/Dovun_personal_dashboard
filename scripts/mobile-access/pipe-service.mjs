// One process and one private quota file per relay. TLS, origin and desktop
// credentials are checked by the local front end and its authorize callback.
import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync,
  renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { blockSize, budgetLevel } from './phone-budget.mjs';

const MAX_FRAME = 23 * 1024;
const MAX_PENDING_FRAMES = 128;
// Leave room for both request and reply within the phone's 12 s deadline.
const MAX_WAIT_MS = 4_000;
// Match the exact two JSON shapes, including rejection of duplicate keys.
const dial = /^[ \t\r\n]*\{[ \t\r\n]*"dial"[ \t\r\n]*:[ \t\r\n]*"([a-f0-9]{64})"[ \t\r\n]*\}[ \t\r\n]*$/;
const join = /^[ \t\r\n]*\{[ \t\r\n]*"join"[ \t\r\n]*:[ \t\r\n]*"([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})"[ \t\r\n]*\}[ \t\r\n]*$/;
const hello = /^r1h\.(desktop|browser)\.04[0-9a-f]{128}$/;
const ciphertext = /^r1d\.[0-9a-f]{8}\.[A-Za-z0-9_-]{22,21867}$/;
const utc = time => new Date(time).toISOString().slice(0, 10);
const positive = (value, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value > 0 && value <= max;

function identity(stat) {
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > 128n || (stat.mode & 0o022n)) throw Error('INVALID_QUOTA');
  return [stat.dev, stat.ino, stat.ctimeNs].join('.');
}

function syncDirectory(file) {
  const dir = openSync(dirname(file), 'r');
  try { fsyncSync(dir); } finally { closeSync(dir); }
}

// Reserve *before* forwarding. A crash can forfeit the remainder of the last
// block but cannot add to the daily allowance. Never refund on close.
function ledger(file, dailyBytes, blockBytes, now) {
  let day, bytes = 0, reservedBytes = 0, version;
  function load() {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      version = identity(fstatSync(fd, { bigint: true }));
      const raw = readFileSync(fd, 'utf8');
      const record = JSON.parse(raw);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(record.day) || utc(record.day) !== record.day ||
          !Number.isSafeInteger(record.bytes) || record.bytes < 0 ||
          raw !== JSON.stringify({ day: record.day, bytes: record.bytes })) throw Error('INVALID_QUOTA');
      day = record.day;
      bytes = reservedBytes = record.bytes;
    } finally { closeSync(fd); }
  }

  function reserve(date, count) {
    const temp = file + '.' + randomUUID();
    const fd = openSync(temp, 'wx', 0o600);
    try {
      try {
        writeFileSync(fd, JSON.stringify({ day: date, bytes: count }));
        fsyncSync(fd);
      } finally { closeSync(fd); }
      renameSync(temp, file);
    } catch (error) {
      try { unlinkSync(temp); } catch { /* No frame is sent on a failed reservation. */ }
      throw error;
    }
    syncDirectory(file);
    version = identity(lstatSync(file, { bigint: true }));
    day = date;
    reservedBytes = count;
  }

  function refresh() {
    const date = utc(now());
    if (day && (date < day || identity(lstatSync(file, { bigint: true })) !== version)) throw Error('INVALID_QUOTA');
    if (day !== date) {
      reserve(date, 0);
      bytes = 0;
    }
  }
  // A zero-length marker distinguishes a brand new directory from loss of
  // the ledger between runs. An existing valid ledger can be upgraded in place.
  const marker = file + '.initialized';
  let initialized = false;
  try {
    const stat = lstatSync(marker, { bigint: true });
    identity(stat);
    if (stat.size !== 0n) throw Error('INVALID_QUOTA');
    initialized = true;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  try { load(); } catch (error) { if (initialized || error.code !== 'ENOENT') throw error; }
  refresh();
  if (!initialized) {
    const fd = openSync(marker, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try { fsyncSync(fd); } finally { closeSync(fd); }
    syncDirectory(marker);
  }
  return {
    usage: () => ({ day, bytes, reservedBytes, dailyBytes }),
    allow(n) {
      refresh();
      if (n > dailyBytes - bytes) return false;
      if (n && bytes + n > reservedBytes) {
        reserve(day, Math.min(dailyBytes, reservedBytes + Math.max(blockBytes, bytes + n - reservedBytes)));
      }
      bytes += n;
      return true;
    },
  };
}

// No application routes, logs or service credentials. A successful join proves
// possession of a one-use signal ID only. The endpoints authenticate each other.
export function attachPipeService(server, {
  authorize, request, quotaFile, dailyBytes, path = '/pipe', maxPairs = 20, roomDialsPerMinute = 6,
  framesPerSecond = 64, bytesPerSecond = 256 * 1024, queueBytes = 4 * MAX_FRAME,
  handshakeMs = 10_000, heartbeatMs = 15_000, blockBytes = blockSize, now = Date.now,
  pauseAt90 = false, onBudget, accepts, automatic = false,
} = {}) {
  if (typeof authorize !== 'function' || typeof request !== 'function' || typeof now !== 'function' ||
      typeof pauseAt90 !== 'boolean' || (onBudget !== undefined && typeof onBudget !== 'function') ||
      !['/pipe', '/phone/pipe'].includes(path) || typeof quotaFile !== 'string' || !isAbsolute(quotaFile) || !positive(dailyBytes) ||
      !positive(maxPairs, 64) || !positive(roomDialsPerMinute, 60) || !positive(framesPerSecond, 256) ||
      !positive(bytesPerSecond, 4 * 1024 * 1024) || !positive(queueBytes, 16 * MAX_FRAME) ||
      !positive(handshakeMs, 30_000) || !positive(heartbeatMs, 60_000) || !positive(blockBytes, 1024 * 1024)) {
    throw Error('INVALID_PIPE_OPTIONS');
  }
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME, perMessageDeflate: false, autoPong: false });
  const clients = new Set(), calls = new Set(), waiting = new Map();
  const admissions = [], attempts = [];
  let meter, stopped = false, paused = false;
  let previousLevel = 'normal', previousDay;

  function report(level, accepting) {
    // Never pass a socket, room, filesystem error or raw frame to the reporter.
    const { day = null, bytes = null, reservedBytes = null } = meter?.usage() ?? {};
    try { onBudget?.({ level, day, bytes, reservedBytes, dailyBytes, accepting }); }
    catch { /* Reporting must not alter the accounting or admission decision. */ }
  }

  function rejectUnpaired() {
    // Include WebSockets upgraded before the cutoff and half-open dials.
    for (const client of clients) if (!client.call?.desktop) end(client);
  }

  function pauseNew() {
    if (stopped || paused) return;
    paused = true;
    rejectUnpaired();
    report('manual-pause', false);
  }

  function stopRelay() {
    stopped = true;
    clearInterval(heartbeat);
    for (const client of clients) end(client, 0);
    for (const ws of wss.clients) ws.terminate();
    attempts.length = admissions.length = 0;
  }

  function allowed(n = 0) {
    if (stopped) return false;
    let charged;
    try { charged = meter.allow(n); }
    catch {
      stopRelay();
      report('meter-lost', false);
      return false;
    }
    const usage = meter.usage();
    const level = budgetLevel(usage);
    const accepting = !paused && level !== 'exhausted' && !(pauseAt90 && level === 'pause-growth');
    if (level !== previousLevel || (previousDay !== usage.day && level !== 'normal')) {
      previousLevel = level;
      if (!accepting) rejectUnpaired();
      report(level, accepting);
    }
    previousDay = usage.day;
    // Only a joined pair can submit a non-empty frame. Never revoke the
    // frame that consumed the last available byte.
    return n > 0 ? charged : accepting;
  }

  function disconnect(client, code) {
    if (!client || !clients.delete(client)) return;
    clearTimeout(client.timer);
    if (code && client.ws.readyState === WebSocket.OPEN) {
      client.ws.close(code);
      client.timer = setTimeout(() => client.ws.terminate(), 1000);
      client.timer.unref();
    } else if (!code) client.ws.terminate();
  }

  function end(client, code = 1008) {
    const call = client.call;
    if (call && calls.delete(call)) {
      waiting.delete(call.id);
      clearTimeout(call.wake);
      call.pending.length = call.queuedBytes = 0;
      disconnect(call.browser, code);
      disconnect(call.desktop, code);
    } else disconnect(client, code);
  }

  function deadline(client) {
    clearTimeout(client.timer);
    client.timer = setTimeout(() => end(client), handshakeMs);
    client.timer.unref();
  }

  function send(client, data) {
    const ws = client.ws;
    if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount + data.length > queueBytes) return end(client);
    ws.send(data, { binary: false }, error => { if (error) end(client); });
  }

  function callDesktop(client, room) {
    const time = performance.now();
    while (attempts.length && time - attempts[0].at >= 60_000) attempts.shift();
    // Keep the old authenticated channel until the desktop accepts its
    // replacement. Possession of a room name alone cannot evict a live pair.
    const key = client.scope ? client.scope + '/' + room : room;
    if (calls.size >= maxPairs || [...calls].filter(call => call.key === key).length >= 3 ||
        attempts.filter(item => item.key === key).length >= roomDialsPerMinute) return end(client);
    attempts.push({ key, at: time });
    const call = { id: randomUUID(), key, room, browser: client, frames: [], bytes: 0, pending: [], queuedBytes: 0 };
    client.call = call;
    calls.add(call);
    waiting.set(call.id, call);
    deadline(client);
    if (request(room, call.id, client.scope) !== true) end(client, 4404);
  }

  function joinCall(client, id) {
    const call = waiting.get(id);
    if (!call || client.scope !== call.browser.scope || call.browser.ws.readyState !== WebSocket.OPEN) return end(client);
    waiting.delete(id);
    call.desktop = client;
    client.call = call;
    deadline(call.browser);
    deadline(client);
    send(call.browser, 'ready');
    send(client, 'ready');
  }

  // The first sync may require 128 small frames for 32 lists. Share a bounded
  // FIFO and a single wake-up across both directions, without increasing the
  // rolling one-second budget. Reserve daily bytes only at dispatch.
  function drain(call) {
    while (call.pending.length) {
      const { peer, text, expires } = call.pending[0];
      const time = performance.now();
      if (time >= expires || call.browser.ws.readyState !== WebSocket.OPEN ||
          call.desktop.ws.readyState !== WebSocket.OPEN || peer.ws.bufferedAmount + text.length > queueBytes) {
        return end(peer);
      }
      while (call.frames.length && time - call.frames[0].at >= 1000) call.bytes -= call.frames.shift().size;
      let release = 0, bytes = call.bytes + text.length;
      while (call.frames.length - release >= framesPerSecond || bytes > bytesPerSecond) {
        bytes -= call.frames[release++].size;
      }
      if (release) {
        const wake = Math.min(expires, call.frames[release - 1].at + 1000);
        call.wake = setTimeout(() => {
          try { drain(call); } catch { end(peer); }
        }, Math.ceil(wake - time));
        call.wake.unref();
        return;
      }
      if (!allowed(text.length)) return end(peer);
      call.pending.shift();
      call.queuedBytes -= text.length;
      call.frames.push({ at: performance.now(), size: text.length });
      call.bytes += text.length;
      send(peer, text);
    }
  }

  function forward(client, data) {
    const call = client.call;
    if (!call.desktop) return end(client);
    const peer = client === call.browser ? call.desktop : call.browser;
    if (peer.ws.readyState !== WebSocket.OPEN || data.length > bytesPerSecond ||
        call.pending.length >= MAX_PENDING_FRAMES ||
        peer.ws.bufferedAmount + call.queuedBytes + data.length > queueBytes) return end(client);
    const text = data.toString('utf8');
    if (!client.greeted) {
      if (hello.exec(text)?.[1] !== (client === call.browser ? 'browser' : 'desktop')) return end(client);
      client.greeted = true;
      if (peer.greeted) {
        clearTimeout(client.timer);
        clearTimeout(peer.timer);
      }
    } else if (!peer.greeted || !ciphertext.test(text)) return end(client);

    // Keep only the validated ASCII string, never the underlying socket slab.
    call.pending.push({ peer, text, expires: performance.now() + MAX_WAIT_MS });
    call.queuedBytes += data.length;
    if (call.pending.length === 1) drain(call);
  }

  function accept(ws, role, scope) {
    const client = { ws, scope, alive: true, pings: 0 };
    clients.add(client);
    deadline(client);
    ws.on('error', () => end(client, 0));
    ws.on('close', () => { clearTimeout(client.timer); end(client); });
    ws.on('pong', data => { if (!data.length) client.alive = true; });
    ws.on('ping', data => {
      if (++client.pings > 8 || ws.bufferedAmount + data.length > queueBytes) return end(client);
      if (ws.readyState === WebSocket.OPEN) ws.pong(data);
    });
    ws.on('message', (data, binary) => {
      if (binary || stopped || ws.readyState !== WebSocket.OPEN || !clients.has(client)) return end(client);
      try {
        if (client.call) return forward(client, data);
        if (data.length > 256 || !allowed()) return end(client);
        const value = (role === 'dial' ? dial : join).exec(data.toString('utf8'))?.[1];
        if (!value) return end(client);
        if (role === 'dial') callDesktop(client, value);
        else joinCall(client, value);
      } catch { end(client); }
    });
  }

  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (!client.alive || client.ws.readyState !== WebSocket.OPEN) end(client, 0);
      else {
        client.alive = false;
        client.pings = 0;
        client.ws.ping();
      }
    }
  }, heartbeatMs);
  heartbeat.unref();
  try { meter = ledger(quotaFile, dailyBytes, blockBytes, now); }
  catch { stopRelay(); report('meter-lost', false); }
  if (meter) allowed(); // Report and enforce the restored reservation before accepting calls.

  function upgrade(req, socket, head) {
    if (req.url !== path || (accepts && !accepts(req))) return;
    const time = performance.now();
    while (admissions.length && time - admissions[0] >= 10_000) admissions.shift();
    if (req.method !== 'GET' || req.socket.remoteAddress !== '127.0.0.1' || server.address()?.address !== '127.0.0.1' ||
        admissions.length >= 120 || wss.clients.size >= maxPairs * 2 + 16 || !allowed()) return socket.destroy();
    admissions.push(time);
    try {
      const result = authorize(req);
      if (automatic && !result?.scope) return socket.destroy();
      const role = automatic ? result.role : result;
      if (role !== 'dial' && role !== 'listen') return socket.destroy();
      wss.handleUpgrade(req, socket, head, ws => accept(ws, role, automatic ? result.scope : undefined));
    } catch { socket.destroy(); }
  }
  server.on('upgrade', upgrade);
  return {
    stopRelay, pauseNew,
    usage() {
      const enabled = allowed();
      return {
        ...(meter?.usage() ?? { day: null, bytes: null, reservedBytes: null, dailyBytes }),
        pairs: calls.size - waiting.size, pending: waiting.size, enabled,
      };
    },
    close() {
      server.off('upgrade', upgrade);
      stopRelay();
      wss.close();
    },
  };
}
