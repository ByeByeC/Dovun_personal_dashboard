import { z } from 'zod';
import { roomId, type PairChannel } from './handshake.js';
import { MAX_MOBILE_FRAME_BYTES } from './protocol.js';

export type MobileChannel = PairChannel;
export const SIGNAL_LIMIT = 24 * 1024;
export const NEGOTIATION_MS = 15_000;
export const ROOM_NOT_FOUND = 4404;
export const DIRECT_UNAVAILABLE = 4410;
export const CHANNEL = 'dovun-mobile';
export const roomsSchema = z.array(roomId).min(1).max(34).refine(values => new Set(values).size === values.length);
const id = z.string().uuid();
const sdp = z.string().min(1).max(16 * 1024);
const ice = z.object({
  urls: z.string().regex(/^turn:127\.0\.0\.1:\d{1,5}\?transport=udp$/),
  username: z.string().min(1).max(128), credential: z.string().min(1).max(128),
}).strict();
function pilotIp(host: string) {
  const parts = host.split('.');
  if (parts.length !== 4 || parts.some(part => !/^(0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255)) return false;
  const [first, second] = parts.map(Number);
  return first > 0 && first < 224 && first !== 127 && !(first === 169 && second === 254);
}

export function pilotEndpoint(value: string, stun = false) {
  const match = /^(stun|turn|turns):([a-zA-Z0-9.-]{1,253}):([1-9]\d{0,4})(?:\?transport=(udp|tcp))?$/.exec(value);
  if (!match || +match[3] > 65535 || value !== match[0]) return false;
  const [, scheme, host, , protocol] = match;
  if (stun ? scheme !== 'stun' || !!protocol : scheme === 'stun' || !protocol || (scheme === 'turns' && protocol !== 'tcp')) return false;
  return pilotIp(host) || (/\.[a-z]{2,63}$/i.test(host) && !/\.(?:localhost|local)$/i.test(host) &&
    host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)));
}

const pilotIce = ice.extend({
  urls: z.string().refine(value => pilotEndpoint(value)),
  username: z.string().regex(/^[!-~]{1,128}$/), credential: z.string().regex(/^[!-~]{1,128}$/),
});
export const isPilotRelay = (value: unknown) => pilotIce.safeParse(value).success;

function schema(pilot: boolean) {
  return z.discriminatedUnion('type', [
    z.object({ type: z.literal('listen'), rooms: roomsSchema }).strict(),
    z.object({ type: z.literal('dial'), room: roomId, relay: (pilot ? z.literal(true) : z.never()).optional() }).strict(),
    z.object({ type: z.literal('call'), id, room: roomId }).strict(),
    z.object({ type: z.literal('offer'), id, sdp, ice: (pilot ? pilotIce : ice).optional() }).strict(),
    z.object({ type: z.literal('answer'), id, sdp }).strict(),
    z.object({ type: z.literal('cancel'), id, noOffer: z.literal(true).optional() }).strict(),
  ]);
}
const signalSchema = schema(false);
const pilotSchema = schema(true);
export type SignalFrame = z.infer<typeof signalSchema>;
const utf8 = new TextEncoder();
const fits = (value: unknown, bytes: number): value is string =>
  typeof value === 'string' && value.length <= bytes && utf8.encode(value).length <= bytes;

export function parseSignal(text: unknown, pilot = false) {
  if (fits(text, SIGNAL_LIMIT)) {
    try {
      const frame = (pilot ? pilotSchema : signalSchema).safeParse(JSON.parse(text));
      if (frame.success) return frame.data;
    } catch { /* Do not propagate input, parser diagnostics, or SDP. */ }
  }
  throw Error('INVALID_SIGNAL');
}

export const PIPE_PATH = '/phone/mobile.html';
export const pipeRequest = z.object({ type: z.literal('pipe'), id, room: roomId }).strict();

export function signalUrl(webUrl: string, path: 'signal' | 'pipe' = 'signal') {
  const entry = new URL(webUrl);
  const network = entry.protocol === 'https:' && entry.pathname === PIPE_PATH;
  if (!network && path === 'pipe') throw Error('UNSUPPORTED_SIGNAL_ORIGIN');
  const url = new URL(network ? './' + path : '/signal', entry);
  if (url.username || url.password || (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && url.hostname === '127.0.0.1'))) throw Error('UNSUPPORTED_SIGNAL_ORIGIN');
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url;
}

function fingerprint(description: { sdp: string } | null | undefined) {
  const lines = description?.sdp.split(/\r?\n/).filter(line => /^a=fingerprint:/i.test(line)) ?? [];
  const value = /^a=fingerprint:sha-256 ((?:[a-f\d]{2}:){31}[a-f\d]{2})$/i.exec(lines[0])?.[1];
  if (!value || lines.length !== 1) throw Error('INVALID_FINGERPRINT');
  return value.replace(/:/g, '').toLowerCase();
}

type Description = { sdp: string } | null | undefined;
export function binding(desktop: Description, browser: Description) {
  return fingerprint(desktop) + '.' + fingerprint(browser);
}

// This trial accepts one data-only m-section. Never give ICE a non-loopback destination.
export function loopbackSdp(value: string, { local = false, answer = false } = {}) {
  const lines = value.split(/\r?\n/).map(line => local && line.startsWith('c=') ? 'c=IN IP4 0.0.0.0' : line);
  const media = lines.filter(line => line.startsWith('m='));
  if (media.length !== 1 || !/^m=application \d+ UDP\/DTLS\/SCTP webrtc-datachannel$/.test(media[0])) {
    throw Error('INVALID_MEDIA');
  }
  fingerprint({ sdp: value });
  const ports: number[] = [];
  const filtered = lines.filter(line => {
    if (line.includes('\r') || line.includes('\0') || line !== line.trimStart()) throw Error('INVALID_SDP');
    if (line.startsWith('c=') && !/^c=IN IP4 (0\.0\.0\.0|127\.0\.0\.1)$/.test(line)) {
      throw Error('INVALID_CONNECTION');
    }
    if (!/^a=candidate:/i.test(line)) return true;
    const candidate = /^a=candidate:\S+ 1 udp \d+ 127\.0\.0\.1 (\d{1,5}) typ (?:host|relay)(?: \S+)*$/i.exec(line);
    if (!candidate || !Number(candidate[1]) || Number(candidate[1]) > 65535) {
      if (local) return false;
      throw Error('INVALID_CANDIDATE');
    }
    ports.push(Number(candidate[1]));
    return true;
  });
  // Chromium sometimes sends no loopback candidate. It can initiate a connectivity
  // check to the desktop's loopback socket, which learns a peer-reflexive candidate.
  if ((!answer && !ports.length) || ports.length > 8) throw Error('NO_LOOPBACK');
  return { sdp: filtered.join('\r\n'), ports };
}

// For the isolated HTTPS probe only. Strip unsupported local interfaces and
// related addresses. Do not pass hostnames, private ICE extensions or alternate
// candidate lines to the receiver. A browser can initiate checks with no host IP.
export function pilotSdp(value: string, { local = false, answer = false } = {}) {
  if (!fits(value, 16 * 1024)) throw Error('INVALID_SDP');
  const lines = value.split(/\r?\n/);
  const media = lines.filter(line => /^m=/i.test(line));
  const port = /^m=application ([1-9]\d{0,4}) UDP\/DTLS\/SCTP webrtc-datachannel$/.exec(media[0])?.[1];
  if (media.length !== 1 || !port || Number(port) > 65535) {
    throw Error('INVALID_MEDIA');
  }
  fingerprint({ sdp: value });
  const ports: number[] = [];
  const cleaned: string[] = [];
  for (const line of lines) {
    if (/[^\x20-\x7e]/.test(line) || line !== line.trim() ||
        (line && !/^[a-z]=\S/.test(line)) || /^a=(remote-candidates|ice-mismatch|rtcp:|crypto:)/i.test(line)) {
      throw Error('INVALID_SDP');
    }
    if (line.startsWith('c=')) { cleaned.push('c=IN IP4 0.0.0.0'); continue; }
    if (line.startsWith('o=')) {
      const origin = /^o=- (\d+) (\d+) IN IP[46] \S+$/.exec(line);
      if (!origin) throw Error('INVALID_SDP');
      cleaned.push('o=- ' + origin[1] + ' ' + origin[2] + ' IN IP4 0.0.0.0');
      continue;
    }
    if (!/^a=candidate/i.test(line)) { cleaned.push(line); continue; }
    const candidate = /^a=candidate:([a-z0-9+/]{1,64}) 1 udp (\d{1,10}) ([\d.]+) (\d{1,5}) typ (host|srflx|relay)(?: \S+)*$/i.exec(line);
    if (!candidate || !pilotIp(candidate[3]) || +candidate[2] > 4294967295 ||
        +candidate[4] < 1024 || +candidate[4] > 65535) {
      if (local) continue;
      throw Error('INVALID_CANDIDATE');
    }
    const [, foundation, priority, host, port, type] = candidate;
    ports.push(+port);
    cleaned.push('a=candidate:' + foundation + ' 1 udp ' + priority + ' ' + host + ' ' + port + ' typ ' + type.toLowerCase());
  }
  if ((!answer && !ports.length) || ports.length > 16) throw Error('NO_CANDIDATES');
  return { sdp: cleaned.join('\r\n'), ports };
}

interface DataChannel {
  readonly bufferedAmount: number;
  readonly readyState: string;
  send(value: string): void;
}

// Both sides enforce UTF-8 limits. The desktop can deliver its first challenge before
// the browser's awaiting caller attaches its handler, so keep a bounded initial queue.
export function wrapDataChannel(raw: DataChannel, channelBinding: string, stop: () => void) {
  let closed = false;
  let receive: ((text: string) => void) | undefined;
  const queue: string[] = [];
  const listeners = new Set<() => void>();
  function close() {
    if (closed) return;
    closed = true;
    queue.length = 0;
    stop();
    for (const listener of listeners) listener();
    listeners.clear();
  }
  function deliver(text: unknown) {
    if (closed) return;
    if (!fits(text, MAX_MOBILE_FRAME_BYTES)) return close();
    if (receive) receive(text);
    else if (queue.length < 4) queue.push(text);
    else close();
  }
  const channel: MobileChannel = {
    binding: channelBinding,
    send(text) {
      if (!fits(text, MAX_MOBILE_FRAME_BYTES)) throw Error('FRAME_TOO_LARGE');
      if (closed || raw.readyState !== 'open') throw Error('CHANNEL_CLOSED');
      if (raw.bufferedAmount > 4 * MAX_MOBILE_FRAME_BYTES) throw Error('CHANNEL_BUSY');
      raw.send(text);
    },
    onMessage(fn) {
      receive = fn;
      while (queue.length) deliver(queue.shift());
    },
    onClose(fn) {
      if (closed) fn();
      else listeners.add(fn);
    },
    close,
  };
  return { channel, deliver };
}
