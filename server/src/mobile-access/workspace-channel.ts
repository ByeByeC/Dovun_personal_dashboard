import type { PairChannel } from './handshake.js';
import { incomingBody, jsonSize, maxRequests, outgoingBody, responseFrame, uploadLimit, workspaceUrl, workspaceWire } from './workspace-wire.js';

type Route = (request: Request, active: () => boolean) => Promise<Response>;
type Exchange = {
  controller: AbortController;
  // Node links the Request's follower signal weakly to the controller.
  // Keep it reachable until release, even when a handler only awaits abort.
  requestSignal: AbortSignal;
  upload?: ReturnType<typeof incomingBody>;
  download?: ReturnType<typeof outgoingBody>;
};

// Called only after the Mac authenticates the device and grants workspace
// access. Keep the caller's close listener: it owns the lifetime of the grant.
export function serveWorkspace(channel: PairChannel, active: () => boolean, handler: Route): () => void {
  const pending = new Map<number, Exchange>();
  let high = 0;
  function release(id: number) {
    const item = pending.get(id);
    if (!item) return;
    pending.delete(id);
    item.controller.abort();
    item.upload?.abort(item.controller.signal.reason);
    item.download?.stop();
  }
  const wire = workspaceWire(channel, active, frame => {
    const { id, op } = frame;
    if (op === 'request') {
      if (id <= high || pending.size >= maxRequests) return wire.close();
      high = id;
      const url = workspaceUrl(frame.path);
      const controller = new AbortController();
      const headers = new Headers(frame.headers);
      const upload = frame.body ? incomingBody(id, wire.send, () => {}, uploadLimit(headers)) : undefined;
      const init = { method: frame.method, headers, signal: controller.signal, body: upload?.stream,
        redirect: 'error', credentials: 'omit', duplex: 'half' } as const;
      const request = new Request(url, init);
      const item = { controller, requestSignal: request.signal, upload };
      pending.set(id, item);
      void respond(id, request, item, !!frame.gzip && request.method === 'GET' && !headers.has('range'));
      return;
    }
    if (id > high || op === 'response' || op === 'error') return wire.close();
    // The browser may cancel after we have queued the end of the response
    // but before the last packets have been acknowledged.
    if (op === 'cancel') {
      wire.discard(id);
      return release(id);
    }
    const item = pending.get(id);
    // An early response may finish while an upload or credit is in flight.
    if (!item) return;
    if (op === 'credit') {
      if (!item.download) return wire.close();
      item.download.grant(frame.count);
    } else {
      if (!item.upload) return wire.close();
      if (op === 'data') item.upload.data(frame.bytes);
      else item.upload.end();
    }
  }, () => {
    for (const id of pending.keys()) release(id);
  });

  async function respond(id: number, request: Request, item: Exchange, acceptGzip: boolean) {
    const valid = () => !item.controller.signal.aborted && active();
    try {
      const response = await handler(request, valid);
      if (!valid()) {
        void response.body?.cancel().catch(() => {});
        if (!active()) wire.close();
        return;
      }
      const gzip = !!response.body && acceptGzip && typeof CompressionStream === 'function' &&
        !!jsonSize(response.status, response.headers);
      wire.send(responseFrame(id, response, gzip));
      if (response.body) {
        const stream = gzip ? response.body.pipeThrough(new CompressionStream('gzip')) : response.body;
        item.download = outgoingBody(id, wire.send, stream);
        await item.download.pump();
      }
    } catch {
      // Never expose server exceptions, URLs or credentials to the browser.
      if (valid()) {
        wire.discard(id);
        wire.send({ op: 'error', id });
      }
    } finally { release(id); }
  }
  return wire.close;
}
