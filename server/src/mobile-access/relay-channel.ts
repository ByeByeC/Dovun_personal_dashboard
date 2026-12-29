import { digest, exportPublic, publicKey, roomId, unhex, type PairChannel } from './handshake.js';
import { MAX_MOBILE_FRAME_BYTES } from './protocol.js';

type Side = 'desktop' | 'browser';
type Wire = { send(value: string): void; close(): void };
type Local = { key: CryptoKey; point: string };
type Session = { binding: string; outbound: CryptoKey; inbound: CryptoKey };

const domain = 'dovun-mobile-relay-v1';
const curve = { name: 'ECDH', namedCurve: 'P-256' };
const utf8 = new TextEncoder();
const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const maxWire = 23 * 1024;
const maxQueue = 8;
const maxCounter = 0xffffffff;
const dataFrame = /^r1d\.[0-9a-f]{8}\.[A-Za-z0-9_-]{22,21867}$/;

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function ciphertext(body: string) {
  const binary = atob(body.replace(/-/g, '+').replace(/_/g, '/'));
  if (binary.length < 16 || binary.length > MAX_MOBILE_FRAME_BYTES + 16) throw Error('INVALID_RELAY_FRAME');
  const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
  if (base64url(bytes) !== body) throw Error('INVALID_RELAY_FRAME');
  return bytes;
}

async function establish(room: string, local: Local, remote: string, side: Side, peer: Side): Promise<Session> {
  if (local.point === remote) throw Error('INVALID_RELAY_HELLO');
  const other = await crypto.subtle.importKey('raw', unhex(remote), curve, false, []);
  const fingerprint = (role: Side) => digest([domain, 'binding', room, role, side === role ? local.point : remote].join(':'));
  const binding = (await fingerprint('desktop')) + '.' + (await fingerprint('browser'));
  const salt = await crypto.subtle.digest('SHA-256', utf8.encode(domain + ':salt:' + binding));
  const secret = await crypto.subtle.deriveBits({ name: 'ECDH', public: other }, local.key, 256);
  let source: CryptoKey;
  try { source = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']); }
  finally { new Uint8Array(secret).fill(0); }
  function derive(sender: Side, usage: 'encrypt' | 'decrypt') {
    const info = utf8.encode(domain + ':from:' + sender);
    return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info }, source,
      { name: 'AES-GCM', length: 256 }, false, [usage]);
  }
  return { binding, outbound: await derive(side, 'encrypt'), inbound: await derive(peer, 'decrypt') };
}

// Each direction has a distinct, single-connection key. A counter never
// wraps or resets under that key. Reconnecting always generates a fresh pair.
function parameters(sender: Side, binding: string, counter: number) {
  if (counter > maxCounter) throw Error('RELAY_EXHAUSTED');
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setUint32(8, counter);
  const additionalData = utf8.encode([domain, 'message', binding, sender, counter].join(':'));
  return { name: 'AES-GCM', iv, additionalData, tagLength: 128 };
}

/**
 * An ordered encrypted transport only. opened() is NOT authentication. The
 * caller must run the existing signed challenge / approval flow over this
 * channel using the locally computed binding before exposing any task data.
 */
export function startRelayChannel(
  side: Side, room: string, wire: Wire, opened: (channel: PairChannel) => void,
): { receive(value: string): void; close(): void } {
  const peer: Side = side === 'desktop' ? 'browser' : 'desktop';
  const hello = 'r1h.' + peer + '.';
  const listeners = new Set<() => void>();
  const outgoing: Uint8Array<ArrayBuffer>[] = [];
  const incoming: string[] = [];
  const unread: string[] = [];
  let closed = false;
  let local: Local | undefined;
  let remote: string | undefined;
  let session: Session | undefined;
  let handler: ((text: string) => void) | undefined;
  let sent = 0, received = 0;

  function close() {
    if (closed) return;
    closed = true;
    local = remote = session = handler = undefined;
    for (const bytes of outgoing) bytes.fill(0);
    outgoing.length = incoming.length = unread.length = 0;
    try { wire.close(); } catch { /* Already disconnected. */ }
    for (const fn of listeners) {
      try { fn(); } catch { /* A listener must not interrupt cleanup. */ }
    }
    listeners.clear();
  }

  async function write() {
    while (session && outgoing.length) {
      const counter = sent++;
      const bytes = outgoing[0];
      const sealed = await crypto.subtle.encrypt(parameters(side, session.binding, counter), session.outbound, bytes);
      bytes.fill(0);
      if (closed) return;
      const frame = 'r1d.' + counter.toString(16).padStart(8, '0') + '.' + base64url(new Uint8Array(sealed));
      if (frame.length > maxWire) return close();
      wire.send(frame);
      outgoing.shift();
    }
  }

  function send(text: string) {
    if (closed || !session) throw Error('CHANNEL_CLOSED');
    if (outgoing.length >= maxQueue) { close(); throw Error('CHANNEL_BUSY'); }
    const bytes = typeof text === 'string' && text.length <= MAX_MOBILE_FRAME_BYTES ? utf8.encode(text) : undefined;
    if (!bytes || bytes.length > MAX_MOBILE_FRAME_BYTES) { close(); throw Error('FRAME_TOO_LARGE'); }
    if (decode.decode(bytes) !== text) { close(); throw Error('INVALID_FRAME'); }
    // The head stays in the queue until its asynchronous operation ends.
    if (outgoing.push(bytes) === 1) void write().catch(close);
  }

  async function read() {
    while (session && incoming.length) {
      const [, sequence, body] = incoming[0].split('.');
      if (parseInt(sequence, 16) !== received) return close();
      const plain = await crypto.subtle.decrypt(parameters(peer, session.binding, received++),
        session.inbound, ciphertext(body));
      try {
        if (closed) return;
        const text = decode.decode(plain);
        if (handler) handler(text);
        else if (unread.push(text) > 4) return close();
      } finally { new Uint8Array(plain).fill(0); }
      incoming.shift();
    }
  }

  function onMessage(fn: (value: string) => void) {
    if (closed) return;
    handler = fn;
    try { while (unread.length && !closed) fn(unread.shift()!); }
    catch { close(); }
  }

  async function begin() {
    if (!local || !remote || closed) return;
    const own = local;
    local = undefined;
    const derived = await establish(room, own, remote, side, peer);
    if (closed) return;
    session = derived;
    // A callback can synchronously deliver another wire frame. Only start
    // draining here if the queue was already populated before opening.
    const waiting = incoming.length > 0;
    opened({
      binding: derived.binding, send, close, onMessage,
      onClose(fn) { if (closed) fn(); else listeners.add(fn); },
    });
    if (waiting) await read();
  }

  async function init() {
    const keys = await crypto.subtle.generateKey(curve, false, ['deriveBits']);
    if (closed) return;
    const point = await exportPublic(keys.publicKey);
    if (closed) return;
    local = { key: keys.privateKey, point };
    wire.send('r1h.' + side + '.' + point);
    await begin();
  }

  function receive(value: string) {
    if (closed) return;
    if (typeof value !== 'string' || value.length > maxWire || /[^A-Za-z0-9._-]/.test(value)) return close();
    if (!remote) {
      if (!value.startsWith(hello) || !publicKey.safeParse(value.slice(hello.length)).success) return close();
      remote = value.slice(hello.length);
      void begin().catch(close);
    } else {
      if (incoming.length >= maxQueue || !dataFrame.test(value)) return close();
      if (incoming.push(value) === 1 && session) void read().catch(close);
    }
  }

  if ((side !== 'desktop' && side !== 'browser') || !roomId.safeParse(room).success) close();
  else void init().catch(close);
  return { receive, close };
}
