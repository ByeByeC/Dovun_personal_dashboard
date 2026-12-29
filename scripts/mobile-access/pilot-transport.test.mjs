// node --import tsx --test scripts/mobile-access/pilot-transport.test.mjs
// No sockets, DNS, ICE gathering or remote services. Run the transport modules
// against only the in-process browser/desktop doubles and a controlled clock.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { test } from 'node:test';
import { Script } from 'node:vm';
import { buildSync } from 'esbuild';
import {
  CHANNEL, NEGOTIATION_MS, ROOM_NOT_FOUND, SIGNAL_LIMIT, isPilotRelay, parseSignal,
  pilotEndpoint, pilotSdp, signalUrl,
} from '../../server/src/mobile-access/signaling.ts';

const web = 'https://pilot.invalid/mobile.html';
const room = randomBytes(32).toString('hex');
const token = randomBytes(32).toString('hex');
const stun = 'stun:discovery.invalid:3478';
const ice = { urls: 'turns:relay.invalid:5349?transport=tcp', username: 'temporary', credential: 'synthetic' };
const fingerprint = 'a=fingerprint:sha-256 ' + Array(32).fill('AA').join(':');
const candidate = 'a=candidate:1 1 udp 123 192.0.2.1 43210 typ host';
const base = ['v=0', 'o=- 123 12 IN IP4 0.0.0.0', fingerprint, 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 0.0.0.0', ''].join('\r\n');
const sdp = base + candidate + '\r\n';
const offer = (fields = {}) => ({ type: 'offer', id: randomUUID(), sdp, ...fields });
const settled = () => new Promise(resolve => setImmediate(resolve));

function compile(path) {
  const artifact = buildSync({
    entryPoints: [join(import.meta.dirname, '../..', path)], target: 'node22', platform: 'node',
    format: 'cjs', bundle: true, write: false, external: ['ws', 'werift'],
  });
  return new Script(artifact.outputFiles[0].text, { filename: path });
}
const client = compile('client/src/mobile/transport.ts');
const desktop = compile('server/src/mobile-access/desktop-transport.ts');

function harness(program = client, href = web) {
  const wires = [], peers = [];
  const timers = new Map();
  let sequence = 0, wallTime = 0;
  class Clock extends Date { static now() { return wallTime; } }
  function timer(fn, ms, repeat = false) {
    timers.set(++sequence, { fn, ms, repeat });
    return sequence;
  }
  const cancel = id => timers.delete(id);
  async function tick(ms) {
    const due = [...timers].filter(([, row]) => row.ms === ms);
    assert(due.length > 0, 'timer was not scheduled');
    for (const [id, row] of due) {
      if (!timers.has(id)) continue;
      if (!row.repeat) cancel(id);
      row.fn();
    }
    await settled();
  }
  class Wire extends EventEmitter {
    static OPEN = 1;
    readyState = 0;
    bufferedAmount = 0;
    frames = [];
    constructor(url, options) {
      super();
      this.url = String(url);
      this.options = options;
      wires.push(this);
    }
    open() { this.readyState = 1; this.onopen?.(); this.emit('open'); }
    send(text) { this.frames.push(JSON.parse(text)); }
    receive(frame) {
      const data = JSON.stringify(frame);
      this.onmessage?.({ data });
      this.emit('message', Buffer.from(data), false);
    }
    close() { this.readyState = 3; }
    terminate() { this.disconnect(1006); }
    disconnect(code) {
      if (this.readyState === 3) return;
      this.close();
      this.onclose?.({ code });
      this.emit('close');
    }
  }
  class Peer {
    iceGatheringState = 'complete';
    connectionState = 'new';
    closed = false;
    constructor(options) { this.options = options; peers.push(this); }
    createDataChannel(label) {
      return this.channel = { label, ordered: true, readyState: 'open', bufferedAmount: 0, send() {} };
    }
    async createOffer() { return { type: 'offer', sdp }; }
    async createAnswer() {
      const answer = this.options.iceTransportPolicy === 'relay' ? sdp.replace('typ host', 'typ relay') : base;
      return { type: 'answer', sdp: answer };
    }
    async setLocalDescription(description) { this.localDescription = description; }
    async setRemoteDescription(description) { this.remoteDescription = description; }
    async close() { this.closed = true; }
    fail() { this.connectionState = 'failed'; this.onconnectionstatechange(); }
    deliver() { this.ondatachannel({ channel: this.createDataChannel(CHANNEL) }); }
  }
  const module = { exports: {} };
  program.runInNewContext({
    module, exports: module.exports, Buffer, URL, TextDecoder, TextEncoder, performance, Date: Clock,
    location: new URL(href), WebSocket: Wire, RTCPeerConnection: Peer,
    setTimeout: timer, setInterval: (fn, ms) => timer(fn, ms, true), clearTimeout: cancel, clearInterval: cancel,
    require(id) {
      if (id === 'ws') return { WebSocket: Wire };
      if (id === 'werift') return { RTCPeerConnection: Peer };
      throw Error('unexpected import');
    },
  });
  return { ...module.exports, wires, peers, timers, tick, advanceClock(ms) { wallTime += ms; } };
}

function dial(href) {
  const app = harness(client, href);
  const abort = new AbortController();
  const connected = app.connectMobile(room, abort.signal);
  // Some failure paths settle during a controlled timer advance. Attach the
  // handler immediately, while keeping the original result for assertions.
  connected.catch(() => {});
  return { ...app, connected, abort };
}

async function negotiate(app, fields = {}) {
  const socket = app.wires.at(-1);
  socket.open();
  socket.receive(offer(fields));
  await settled();
  return app.peers.at(-1);
}
const dials = app => app.wires.flatMap(wire => wire.frames.filter(frame => frame.type === 'dial'));
const relays = app => dials(app).filter(frame => frame.relay);

test('pilot WSS stays on the web origin; plain HTTP is only for the original loopback probe', () => {
  assert.equal(signalUrl(web + '#invite=discard').href, 'wss://pilot.invalid/signal');
  assert.equal(signalUrl('http://127.0.0.1:4321/mobile.html').href, 'ws://127.0.0.1:4321/signal');
  for (const origin of ['http://pilot.invalid', 'http://192.168.1.1', 'https://user@pilot.invalid',
    'ws://127.0.0.1', 'file:///mobile.html']) assert.throws(() => signalUrl(origin));
  const app = harness(desktop);
  for (const [entry, config] of [[web, undefined], [web + '#fragment', { token }], [web + '?debug', { token }],
    [web.replace('mobile.html', 'index.html'), { token }], ['http://127.0.0.1/mobile.html', { token }],
    ['http://pilot.invalid/mobile.html', undefined], [web, { token, stun: 'stun:127.0.0.1:3478' }],
    [web, { token: 'a'.repeat(63) }], [web, { token: 'A'.repeat(64) }], [web, { token: 'z'.repeat(64) }]]) {
    assert.throws(() => app.listenMobile(entry, () => {}, config));
  }
  assert.equal(app.wires.length, 0);
});

test('TURN/STUN endpoints and relay signaling are strictly scoped to pilot mode', () => {
  assert.equal(pilotEndpoint(stun, true), true);
  assert.equal(pilotEndpoint(stun), false);
  assert.equal(pilotEndpoint(ice.urls, true), false);
  for (const urls of ['turn:192.0.2.1:3478?transport=udp', 'turn:relay.invalid:3478?transport=tcp', ice.urls]) {
    assert.equal(isPilotRelay({ ...ice, urls }), true);
  }
  for (const urls of ['turns:relay.invalid:3478?transport=udp', 'turn:127.0.0.1:3478?transport=udp',
    'turn:224.0.0.1:3478?transport=udp', 'turn:169.254.1.1:3478?transport=tcp',
    'turn:relay.local:3478?transport=udp', 'turn:relay.invalid:0?transport=tcp',
    'turn:relay.invalid:65536?transport=tcp', 'turn:user@relay.invalid:3478?transport=tcp',
    'turn:relay.invalid:3478?transport=udp&extra=1', 'turn:relay.invalid:3478']) {
    assert.equal(isPilotRelay({ ...ice, urls }), false);
  }
  for (const extra of [{ credential: '' }, { username: 'bad\nname' }, { extra: true }]) {
    assert.equal(isPilotRelay({ ...ice, ...extra }), false);
  }
  const attempt = JSON.stringify({ type: 'dial', room, relay: true });
  assert.equal(parseSignal(attempt, true).relay, true);
  assert.throws(() => parseSignal(attempt), /INVALID_SIGNAL/);
  assert.throws(() => parseSignal(JSON.stringify(offer({ ice }))), /INVALID_SIGNAL/);
  assert.throws(() => parseSignal(JSON.stringify({ type: 'dial', room, ice }), true), /INVALID_SIGNAL/);
  assert.throws(() => parseSignal('x'.repeat(SIGNAL_LIMIT + 1), true), /INVALID_SIGNAL/);
});

test('pilot SDP strips addresses and extensions outside the selected data candidate, refuses special IPs and malformed media', () => {
  const dirty = sdp.replaceAll('0.0.0.0', '10.0.0.1').replace('typ host', 'typ host raddr 10.0.0.1 rport 49212');
  assert.equal(pilotSdp(dirty).sdp, sdp);
  assert.equal(pilotSdp(base, { answer: true }).sdp, base);
  assert.throws(() => pilotSdp(base), /NO_CANDIDATES/);
  for (const ip of ['0.0.0.0', '127.0.0.1', '127.15.5.5', '169.254.0.1', '224.0.0.1', '255.255.255.255',
    '01.2.3.4', '256.1.2.3', 'node.local', '::1']) {
    const input = sdp.replace('192.0.2.1', ip);
    assert.throws(() => pilotSdp(input), /INVALID_CANDIDATE/);
    assert.equal(pilotSdp(input, { local: true, answer: true }).sdp, base);
  }
  for (const input of [sdp.replace('application', 'audio'), sdp + 'm=video 9 RTP/AVP 0\r\n',
    sdp.replace('1 udp', '2 udp'), sdp.replace('1 udp', '1 tcp'), sdp.replace('123 192', '4294967296 192'),
    sdp.replace('43210', '80'), sdp.replace('43210', '65536'), sdp.replace('typ host', 'typ prflx'),
    sdp + fingerprint, sdp.replace('sha-256', 'sha-1'), sdp + 'a=remote-candidates:1 10.0.0.1 3000',
    sdp + 'a=crypto:1', sdp + 'a=ice-mismatch', sdp + 'a=rtcp:3000', sdp + 'a=null\0byte',
    base + (candidate + '\r\n').repeat(17), sdp + 'a='.padEnd(16384, 'x'),
    sdp.replace('application 9 ', 'application 0 '), sdp.replace('application 9 ', 'application 65536 ')]) {
    assert.throws(() => pilotSdp(input));
  }
});

test('desktop authorizes only the WSS handshake and limits offer creation to registered rooms', async () => {
  const app = harness(desktop);
  const opened = [];
  const listener = app.listenMobile(web, name => opened.push(name), { token, stun });
  listener.update([room]);
  const ws = app.wires[0];
  assert.equal(ws.url, 'wss://pilot.invalid/signal');
  assert.equal(ws.options.origin, 'https://pilot.invalid');
  assert.equal(ws.options.rejectUnauthorized, true);
  assert.equal(ws.options.headers.Authorization === 'Bearer ' + token, true);
  ws.open();
  assert.equal(ws.frames[0].type, 'listen');
  ws.receive({ type: 'call', room: '0'.repeat(64), id: randomUUID() });
  assert.equal(ws.frames.at(-1).type, 'cancel');
  assert.equal(app.peers.length, 0);
  const id = randomUUID();
  ws.receive({ type: 'call', room, id });
  await settled();
  assert.equal(ws.frames.at(-1).type, 'offer');
  assert.equal(app.peers[0].options.iceServers[0].urls, stun);
  assert.equal(app.peers[0].options.iceUseDefaultStunServer, false);
  assert.equal(JSON.stringify(ws.frames).includes(token), false);
  ws.receive({ type: 'answer', id, sdp: base });
  app.peers[0].channel.onopen();
  assert.equal(opened.length, 1);
  listener.close();
  assert.equal(app.peers[0].closed, true);
  assert.equal(app.timers.size, 0);
});

test('desktop cancels expired or unregistered offers and ignores a late answer', async () => {
  const app = harness(desktop);
  const listener = app.listenMobile(web, () => assert.fail('late channel'), { token });
  listener.update([room]);
  const ws = app.wires[0];
  ws.open();
  for (const timeout of [true, false]) {
    const id = randomUUID();
    ws.receive({ type: 'call', room, id });
    await settled();
    if (timeout) await app.tick(NEGOTIATION_MS);
    else listener.update(['0'.repeat(64)]);
    assert(ws.frames.some(frame => frame.type === 'cancel' && frame.id === id));
    ws.receive({ type: 'answer', id, sdp });
    assert.equal(app.peers.at(-1).closed, true);
    assert.equal(app.peers.at(-1).remoteDescription, undefined);
  }
  listener.close();
});

test('browser direct success uses no TURN, carries no desktop credentials, and shutdown never redials', async () => {
  const app = dial();
  const peer = await negotiate(app);
  const ws = app.wires[0];
  assert.equal(ws.url, 'wss://pilot.invalid/signal');
  assert.equal(ws.options, undefined);
  assert.equal(peer.options.iceServers.length, 0);
  assert.equal(peer.options.iceTransportPolicy, 'all');
  assert.equal(ws.frames.at(-1).type, 'answer');
  ws.disconnect(1000);
  peer.deliver();
  const channel = await app.connected;
  assert.match(channel.binding, /^[a-f0-9]{64}\.[a-f0-9]{64}$/);
  let closed = 0;
  channel.onClose(() => closed++);
  channel.send('probe');
  app.abort.abort();
  await settled();
  assert.equal(closed, 1);
  assert.throws(() => channel.send('closed'), /CHANNEL_CLOSED/);
  assert.equal(peer.closed, true);
  assert.equal(app.timers.size, 0);
  assert.equal(relays(app).length, 0);
  assert.equal(app.wires.length, 1);
});

test('browser rejects an external HTTP origin and the legacy HTTP probe cannot switch to pilot TURN', async () => {
  const external = dial('http://pilot.invalid/mobile.html');
  await assert.rejects(external.connected, /UNSUPPORTED_SIGNAL_ORIGIN/);
  assert.equal(external.wires.length, 0);
  const local = dial('http://127.0.0.1:4321/mobile.html');
  const peer = await negotiate(local, { sdp: sdp.replace('192.0.2.1', '127.0.0.1') });
  peer.fail();
  await assert.rejects(local.connected, /DIRECT_FAILED/);
  assert.equal(local.wires.length, 1);
  assert.equal(relays(local).length, 0);
});

test('a rejected signal after the answer or a malformed data channel cannot trigger paid fallback', async () => {
  const rejected = dial();
  await negotiate(rejected);
  rejected.wires[0].disconnect(1008);
  await assert.rejects(rejected.connected, /NEGOTIATION_FAILED/);
  assert.equal(rejected.wires.length, 1);
  for (const channel of [{ ordered: false, label: CHANNEL }, { ordered: true, label: 'wrong' }]) {
    const app = dial();
    const peer = await negotiate(app);
    peer.ondatachannel({ channel });
    await assert.rejects(app.connected, /NEGOTIATION_FAILED/);
    assert.equal(peer.closed, true);
    assert.equal(app.wires.length, 1);
    assert.equal(relays(app).length, 0);
  }
});

for (const failure of ['expired', 'failed']) {
  test('only an answered direct attempt can request one fallback after it ' + failure, async () => {
    const app = dial();
    const direct = await negotiate(app);
    assert.equal(app.wires[0].frames.at(-1).type, 'answer');
    if (failure === 'expired') await app.tick(NEGOTIATION_MS);
    else { direct.fail(); await settled(); }
    assert.equal(direct.closed, true);
    const relay = await negotiate(app, { ice });
    assert.equal(app.wires.length, 2);
    assert.equal(relay.options.iceTransportPolicy, 'relay');
    assert.equal(relay.options.iceServers[0].urls, ice.urls);
    if (failure === 'expired') {
      relay.deliver();
      (await app.connected).close();
    } else {
      relay.fail();
      await assert.rejects(app.connected, /NEGOTIATION_FAILED/);
    }
    assert.equal(app.wires.length, 2);
    assert.equal(relays(app).length, 1);
    assert.equal(app.timers.size, 0);
  });
}

test('a missing relay credential on fallback or forced relay failure never starts another attempt', async () => {
  const fallback = dial();
  const direct = await negotiate(fallback);
  direct.fail();
  await settled();
  await negotiate(fallback);
  await assert.rejects(fallback.connected, /NEGOTIATION_FAILED/);
  assert.equal(fallback.wires.length, 2);
  assert.equal(fallback.peers.length, 1);
  const forced = dial();
  const peer = await negotiate(forced, { ice });
  assert.equal(peer.options.iceTransportPolicy, 'relay');
  await forced.tick(NEGOTIATION_MS);
  await assert.rejects(forced.connected, /NEGOTIATION_TIMEOUT/);
  assert.equal(forced.wires.length, 1);
});

for (const [code, reason, attempts] of [
  [ROOM_NOT_FOUND, 'ROOM_NOT_FOUND', 3], [1006, 'SIGNAL_UNAVAILABLE', 3], [1008, 'SIGNAL_REJECTED', 1],
]) {
  test('signaling failure ' + reason + ' never requests TURN', async () => {
    const app = dial();
    for (let n = 0; n < attempts; n++) {
      const ws = app.wires[n];
      ws.open();
      ws.disconnect(code);
      await settled();
      if (n + 1 < attempts) await app.tick(200 * 2 ** n);
    }
    await assert.rejects(app.connected, { message: reason });
    assert.equal(dials(app).length, attempts);
    assert.equal(relays(app).length, 0);
    assert.equal(app.timers.size, 0);
  });
}

test('missing, rejected or malformed offers and failures before the answer cannot trigger fallback', async () => {
  const waiting = dial();
  waiting.wires[0].open();
  await waiting.tick(NEGOTIATION_MS);
  await assert.rejects(waiting.connected, /NEGOTIATION_TIMEOUT/);
  assert.equal(waiting.wires.length, 1);
  for (const fields of [{ sdp: 'invalid' }, { type: 'cancel' }, { ice: { ...ice, username: '' } }]) {
    const app = dial();
    await negotiate(app, fields);
    await assert.rejects(app.connected, /NEGOTIATION_FAILED/);
    assert.equal(app.wires.length, 1);
  }
  const early = dial();
  early.wires[0].open();
  early.wires[0].receive(offer());
  early.peers[0].fail();
  await assert.rejects(early.connected, /NEGOTIATION_FAILED/);
  assert.equal(early.wires.length, 1);
  assert.equal(early.wires[0].frames.length, 1);
});

test('aborting before the offer, in backoff or while waiting for a channel cancels all work', async () => {
  const before = harness();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(before.connectMobile(room, controller.signal), /ABORTED/);
  await assert.rejects(before.connectMobile('short', new AbortController().signal), /INVALID_ROOM/);
  assert.equal(before.wires.length, 0);
  const backoff = dial();
  backoff.wires[0].open();
  backoff.wires[0].disconnect(ROOM_NOT_FOUND);
  await settled();
  backoff.abort.abort();
  await assert.rejects(backoff.connected, /ABORTED/);
  assert.equal(backoff.timers.size, 0);
  assert.equal(backoff.wires.length, 1);
  const during = dial();
  const peer = await negotiate(during);
  during.abort.abort();
  await assert.rejects(during.connected, /ABORTED/);
  assert.equal(peer.closed, true);
  assert.equal(during.wires.length, 1);
  assert.equal(during.timers.size, 0);
  const late = dial();
  late.wires[0].open();
  late.abort.abort();
  await assert.rejects(late.connected, /ABORTED/);
  late.wires[0].receive(offer());
  await settled();
  assert.equal(late.peers.length, 0);
  assert.equal(late.timers.size, 0);
});

test('desktop heartbeat loss backs off six times, explicit re-registration recovers and stop cancels a retry', async () => {
  const app = harness(desktop);
  const listener = app.listenMobile(web, () => assert.fail('unexpected channel'), { token });
  listener.update([room]);
  const first = app.wires[0];
  first.open();
  await app.tick(35_000);
  assert.equal(first.readyState, 3);
  for (const ms of [250, 500, 1000, 2000, 4000, 8000]) {
    const before = app.wires.length;
    assert.equal(app.timers.size, 1);
    await app.tick(ms);
    assert.equal(app.wires.length, before + 1);
    app.wires.at(-1).disconnect(1006);
  }
  assert.equal(app.wires.length, 7);
  assert.equal(app.timers.size, 0);
  listener.update([room]);
  const recovered = app.wires.at(-1);
  recovered.open();
  assert.deepEqual(recovered.frames, [{ type: 'listen', rooms: [room] }]);
  await app.tick(10_000);
  recovered.disconnect(1006);
  assert.equal(app.timers.size, 1);
  assert.equal([...app.timers.values()][0].ms, 250);
  listener.update([]);
  assert.equal(app.timers.size, 0);
  listener.close();
  listener.update([room]);
  assert.equal(app.wires.length, 8);
});

test('an established listener retries a longer outage twice more, stops, then registers only current rooms', async () => {
  const app = harness(desktop);
  const listener = app.listenMobile(web, () => assert.fail('unexpected channel'), { token });
  const other = randomBytes(32).toString('hex');
  listener.update([room, other]);
  const first = app.wires[0];
  first.open();
  await app.tick(10_000);
  first.disconnect(1006);
  for (const ms of [250, 500, 1000, 2000, 4000, 8000, 16_000, 32_000]) {
    assert.equal(app.timers.size, 1);
    if (ms === 16_000) listener.update([other]);
    await app.tick(ms);
    app.wires.at(-1).disconnect(1006);
  }
  assert.equal(app.timers.size, 0);
  assert.equal(app.wires.length, 9);
  assert.equal(listener.registration(), 'interrupted');
  listener.update([other]);
  assert.equal(app.wires.length, 10);
  assert.equal(listener.registration(), 'retrying');
  app.wires.at(-1).open();
  assert.equal(listener.registration(), undefined);
  assert.deepEqual(app.wires.at(-1).frames, [{ type: 'listen', rooms: [other] }]);
  listener.close();
  assert.equal(app.timers.size, 0);
});

test('a long gap in the desktop clock checks the last ping and keeps open data channels', async () => {
  const app = harness(desktop);
  let channel;
  const listener = app.listenMobile(web, (_, open) => { channel = open; }, { token });
  listener.update([room]);
  const first = app.wires[0];
  first.open();
  const id = randomUUID();
  first.receive({ type: 'call', id, room });
  await settled();
  first.receive({ type: 'answer', id, sdp: base });
  await settled();
  app.peers[0].channel.onopen();
  assert.ok(channel);
  app.advanceClock(45_000);
  first.emit('ping');
  await app.tick(5000);
  assert.equal(first.readyState, 1);
  app.advanceClock(45_000);
  await app.tick(5000);
  assert.equal(first.readyState, 3);
  assert.equal(app.peers[0].closed, false);
  assert.equal(listener.registration(), 'retrying');
  await app.tick(250);
  app.wires.at(-1).open();
  first.emit('ping');
  assert.equal(app.wires.length, 2);
  listener.close();
  assert.equal(app.peers[0].closed, true);
  assert.equal(app.timers.size, 0);
});
