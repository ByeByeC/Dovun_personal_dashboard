import type { PairChannel } from '../../../server/src/mobile-access/handshake.js';
import {
  incomingBody, jsonSize, maxRequests, outgoingBody, uploadLimit, workspaceHeaders,
  workspaceRequest, workspaceUrl, workspaceWire,
} from '../../../server/src/mobile-access/workspace-wire.js';

type Exchange = {
  resolve: (response: Response) => void;
  reject: (error: unknown) => void;
  detach: () => void;
  gzip?: AbortSignal;
  upload?: ReturnType<typeof outgoingBody>;
  download?: ReturnType<typeof incomingBody>;
};
const unavailable = () => new TypeError('WORKSPACE_DISCONNECTED');

function decompress(body: ReadableStream<Uint8Array<ArrayBuffer>>, size: number, request: AbortSignal, link: AbortSignal) {
  let remaining = size;
  return body.pipeThrough(new DecompressionStream('gzip'), { signal: request })
    .pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        remaining -= chunk.byteLength;
        if (remaining < 0) throw Error('WORKSPACE_INVALID_LENGTH');
        controller.enqueue(chunk);
      },
      flush() { if (remaining) throw Error('WORKSPACE_INVALID_LENGTH'); },
    }), { signal: link });
}

// This fetcher belongs to exactly one authenticated link. Never fall back
// to the network or replay a mutation on the next link.
export function workspaceChannel(channel: PairChannel, signal: AbortSignal): (request: Request) => Promise<Response> {
  const pending = new Map<number, Exchange>();
  let closed = false, high = 0;
  const onAbort = () => wire.close();
  function release(id: number, error?: unknown, cancel = false) {
    const item = pending.get(id);
    if (!item) return;
    pending.delete(id);
    item.detach();
    item.upload?.stop();
    if (error !== undefined) {
      item.download?.abort(error);
      item.reject(error);
    }
    if (!wire.discard(id) && cancel) wire.send({ op: 'cancel', id });
  }

  const wire = workspaceWire(channel, () => !signal.aborted, frame => {
    const { id, op } = frame;
    if (id > high || op === 'request' || op === 'cancel') return wire.close();
    const item = pending.get(id);
    // Abort can cross a reply on the wire. Ids are never reused.
    if (!item) return;
    if (op === 'response') {
      if (item.download) return wire.close();
      const headers = new Headers(frame.headers);
      const size = frame.gzip ? jsonSize(frame.status, headers) : 0;
      if (frame.gzip && (!size || !frame.body || !item.gzip)) return wire.close();
      if (frame.body) item.download = incomingBody(id, wire.send, () => release(id, undefined, true),
        size ? size + 64 * 1024 : undefined);
      const stream = size ? decompress(item.download!.stream, size, item.gzip!, signal) : item.download?.stream;
      item.resolve(new Response(stream ?? null, { status: frame.status, headers }));
      if (!frame.body) release(id);
    } else if (op === 'error') {
      release(id, new TypeError('WORKSPACE_REQUEST_FAILED'));
    } else if (op === 'credit') {
      if (!item.upload) return wire.close();
      item.upload.grant(frame.count);
    } else {
      if (!item.download) return wire.close();
      if (op === 'data') item.download.data(frame.bytes);
      else {
        item.download.end();
        release(id);
      }
    }
  }, () => {
    closed = true;
    signal.removeEventListener('abort', onAbort);
    for (const id of pending.keys()) release(id, unavailable());
  });
  if (signal.aborted) wire.close();
  else if (!closed) signal.addEventListener('abort', onAbort, { once: true });

  return async request => {
    if (closed || signal.aborted) throw unavailable();
    if (request.signal.aborted) throw request.signal.reason ?? new DOMException('Aborted', 'AbortError');
    if (pending.size >= maxRequests) throw new TypeError('WORKSPACE_BUSY');
    const url = new URL(request.url);
    if (url.origin !== location.origin || url.username || url.password || url.hash) throw new TypeError('INVALID_WORKSPACE_ORIGIN');
    const id = ++high;
    const path = url.pathname + url.search;
    workspaceUrl(path);
    const headers = workspaceHeaders(request.headers);
    const gzip = request.method === 'GET' && !headers.has('range') && typeof DecompressionStream === 'function';
    const frame = workspaceRequest.parse({ op: 'request', id, method: request.method,
      path, headers: Array.from(headers), body: !!request.body, ...(gzip && { gzip: true }) });
    const upload = request.body ? outgoingBody(id, wire.send, request.body, uploadLimit(headers)) : undefined;
    return new Promise<Response>((resolve, reject) => {
      const abort = () => release(id, request.signal.reason ?? new DOMException('Aborted', 'AbortError'), true);
      const detach = () => request.signal.removeEventListener('abort', abort);
      pending.set(id, { resolve, reject, upload, detach, gzip: gzip ? request.signal : undefined });
      request.signal.addEventListener('abort', abort, { once: true });
      try {
        wire.send(frame);
        if (upload) void upload.pump().catch(error => release(id, error, true));
      } catch (error) { release(id, error); }
    });
  };
}
