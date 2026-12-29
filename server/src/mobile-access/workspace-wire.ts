// Shared by the two ends of an authenticated, ordered PairChannel. The
// relay never sees API URLs, headers, request ids or stream acknowledgments.
import { z } from 'zod';
import type { PairChannel } from './handshake.js';

// Both directions share 4 * 23 KiB of ciphertext backlog. Three 10 KiB
// packets each, including the relay's base64 expansion, leave room for ACKs.
const packetLimit = 10 * 1024;
const packetWindow = 3;
const stallMs = 30_000;
const chunkSize = 7 * 1024;
const streamWindow = 8;
export const maxRequests = 64;
const encoder = new TextEncoder();
const requestHeaders = [
  'content-type', 'accept', 'accept-language', 'x-dovun-language', 'x-request-id',
  'if-match', 'range', 'last-event-id', 'x-dovun-workspace-id', 'x-dovun-personal-contract',
] as const;
const responseHeaders = [
  'content-type', 'content-disposition', 'content-length', 'content-range', 'accept-ranges',
  'x-content-type-options', 'x-dovun-content-format', 'x-dovun-read-only-projection',
  'x-dovun-mime-type', 'etag', 'cache-control', 'retry-after',
] as const;

export function workspaceHeaders(headers: Headers, reply = false) {
  const out = new Headers();
  for (const name of reply ? responseHeaders : requestHeaders) {
    const value = headers.get(name);
    if (value !== null) out.set(name, value);
  }
  return out;
}

const origin = 'https://workspace.invalid';
export function workspaceUrl(path: string) {
  if (!path.startsWith('/api/') || /[\\#\s\x00-\x1f\x7f]/.test(path)) throw Error('INVALID_WORKSPACE_PATH');
  const url = new URL(path, origin);
  if (url.href !== origin + path || /\/\/|%(?:2f|5c|25|23|3f|00|0a|0d)/i.test(url.pathname)) {
    throw Error('INVALID_WORKSPACE_PATH');
  }
  url.searchParams.forEach((_value, key) => {
    if (/^(?:token|access_token|authorization|cookie|csrf|csrfToken|ownerKey|bootstrapToken)$/i.test(key)) {
      throw Error('INVALID_WORKSPACE_PATH');
    }
  });
  return url;
}

const id = z.number().int().positive().safe();
const value = z.string().max(4096).regex(/^[\x20-\x7e\x80-\xff]*$/);
export const workspaceRequest = z.object({
  op: z.literal('request'), id, path: z.string().max(7168),
  method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']),
  headers: z.array(z.tuple([z.enum(requestHeaders), value])).max(requestHeaders.length),
  body: z.boolean(), gzip: z.literal(true).optional(),
}).strict();
const workspaceResponse = z.object({
  op: z.literal('response'), id, status: z.number().int().min(200).max(599),
  headers: z.array(z.tuple([z.enum(responseHeaders), value])).max(responseHeaders.length),
  body: z.boolean(), gzip: z.literal(true).optional(),
}).strict();
const message = z.discriminatedUnion('op', [
  workspaceRequest, workspaceResponse,
  z.object({ op: z.literal('data'), id, bytes: z.string().min(4).max(4 * Math.ceil(chunkSize / 3)) }).strict(),
  z.object({ op: z.literal('end'), id }).strict(),
  z.object({ op: z.literal('credit'), id, count: z.number().int().positive().max(streamWindow) }).strict(),
  z.object({ op: z.literal('cancel'), id }).strict(),
  z.object({ op: z.literal('error'), id }).strict(),
]);
const packet = z.object({
  op: z.literal('workspace.v1'), ack: z.number().int().nonnegative().safe(), frames: z.array(message).max(32),
}).strict();
type Message = z.infer<typeof message>;
type Send = (frame: Message) => void;

export function responseFrame(id: number, response: Response, gzip: boolean) {
  return workspaceResponse.parse({ op: 'response', id, status: response.status, body: !!response.body,
    ...(gzip && { gzip: true }),
    headers: Array.from(workspaceHeaders(response.headers, true)) });
}

// Only compress a single, complete JSON reply. Keep the original Content-Length
// and validate it after decoding. Never change ranges, files or event streams.
export function jsonSize(status: number, headers: Headers) {
  const size = Number(headers.get('content-length'));
  if (status !== 200 || headers.has('content-range') || headers.has('content-encoding') ||
      !/^application\/json(?:;|$)/i.test(headers.get('content-type') ?? '') ||
      !Number.isSafeInteger(size) || size < 32 * 1024 || size > 24 * 1024 * 1024) return 0;
  return size;
}

export function uploadLimit(headers: Headers) {
  return (/^application\/octet-stream(?:;|$)/i.test(headers.get('content-type') ?? '') ? 100 : 12) * 1024 * 1024;
}

// ACKs are cumulative counts of nonempty packets. A busy route can fill only
// its own stream credit. Several small messages can share a single packet.
export function workspaceWire(channel: PairChannel, active: () => boolean,
  receive: (frame: Message) => void, disconnected: () => void) {
  const queue: { id: number; op: Message['op']; json: string; size: number }[] = [];
  let closed = false, scheduled = false;
  let sent = 0, acknowledged = 0, received = 0, confirmed = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    queue.length = 0;
    disconnected();
    channel.close();
  }

  function schedule() {
    if (closed || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      try { drain(); } catch { close(); }
    });
  }

  function drain() {
    while (!closed) {
      const frames: string[] = [];
      let remaining = packetLimit - 80;
      if (sent - acknowledged < packetWindow) {
        while (queue.length && frames.length < 32 && queue[0].size <= remaining) {
          const item = queue.shift()!;
          frames.push(item.json);
          remaining -= item.size;
        }
      }
      if (!frames.length && confirmed === received) return;
      if (!active()) return close();
      confirmed = received;
      if (frames.length) {
        sent++;
        timer ??= setTimeout(close, stallMs);
      }
      channel.send('{"op":"workspace.v1","ack":' + confirmed + ',"frames":[' + frames.join(',') + ']}');
    }
  }

  function send(frame: Message) {
    if (closed) return;
    const json = JSON.stringify(frame);
    const size = encoder.encode(json).byteLength + 1;
    if (size > packetLimit - 80) throw Error('WORKSPACE_FRAME_TOO_LARGE');
    if (queue.length >= maxRequests * (streamWindow + 4)) return close();
    queue.push({ id: frame.id, op: frame.op, json, size });
    schedule();
  }

  // A cancelled request whose header hasn't left the queue is never sent.
  function discard(id: number) {
    let unsent = false;
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].id !== id) continue;
      if (queue[i].op === 'request') unsent = true;
      queue.splice(i, 1);
    }
    return unsent;
  }

  channel.onMessage(text => {
    if (closed) return;
    try {
      if (!active() || text.length > packetLimit || encoder.encode(text).byteLength > packetLimit) return close();
      const { ack, frames } = packet.parse(JSON.parse(text));
      if (ack > sent || ack < acknowledged || (!frames.length && ack === acknowledged)) return close();
      if (ack > acknowledged) {
        acknowledged = ack;
        clearTimeout(timer);
        timer = sent > acknowledged ? setTimeout(close, stallMs) : undefined;
      }
      if (frames.length) {
        if (++received - confirmed > packetWindow) return close();
        for (const frame of frames) {
          if (closed) return;
          receive(frame);
        }
      }
      schedule();
    } catch { close(); }
  });
  return { send, discard, close };
}

// A slow reader must not stall control messages or another concurrent stream.
// Only grant fresh chunks once the consumer has made room for half a window.
export function incomingBody(id: number, send: Send, cancel: () => void, limit = Infinity) {
  let controller: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>;
  let credit = streamWindow, size = 0, done = false;
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(value) { controller = value; },
    pull(value) {
      const count = (value.desiredSize ?? 0) - credit;
      if (!done && count >= streamWindow / 2) {
        credit += count;
        send({ op: 'credit', id, count });
      }
    },
    cancel() { done = true; cancel(); },
  }, { highWaterMark: streamWindow });
  return {
    stream,
    data(bytes: string) {
      if (done || --credit < 0) throw Error('INVALID_WORKSPACE_STREAM');
      const binary = atob(bytes);
      size += binary.length;
      if (!binary.length || binary.length > chunkSize || size > limit || btoa(binary) !== bytes) {
        throw Error('INVALID_WORKSPACE_CHUNK');
      }
      const data = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i);
      controller.enqueue(data);
    },
    end() {
      if (done) throw Error('INVALID_WORKSPACE_STREAM');
      done = true;
      controller.close();
    },
    abort(reason: unknown) {
      if (done) return;
      done = true;
      controller.error(reason);
    },
  };
}

export function outgoingBody(id: number, send: Send, body: ReadableStream<Uint8Array>, limit = Infinity) {
  const reader = body.getReader();
  let credit = streamWindow, size = 0, done = false;
  let wake: (() => void) | undefined;
  return {
    async pump() {
      while (!done) {
        const part = await reader.read();
        if (done) return;
        if (part.done) {
          done = true;
          send({ op: 'end', id });
          return;
        }
        const bytes = part.value;
        if (!(bytes instanceof Uint8Array) || (size += bytes.byteLength) > limit) throw Error('INVALID_WORKSPACE_BODY');
        for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
          if (credit === 0) await new Promise<void>((resolve, reject) => {
            // An abandoned reader may still acknowledge transport packets.
            // Release just this producer if the app stops consuming bytes.
            const timer = setTimeout(() => reject(Error('WORKSPACE_STREAM_STALLED')), stallMs);
            wake = () => { clearTimeout(timer); resolve(); };
          });
          if (done) return;
          credit--;
          const chunk = bytes.subarray(offset, offset + chunkSize);
          send({ op: 'data', id, bytes: btoa(String.fromCharCode(...chunk)) });
        }
      }
    },
    grant(count: number) {
      if (done) return;
      if ((credit += count) > streamWindow) throw Error('INVALID_WORKSPACE_CREDIT');
      wake?.();
      wake = undefined;
    },
    stop() {
      if (done) return;
      done = true;
      wake?.();
      void reader.cancel().catch(() => {});
    },
  };
}
