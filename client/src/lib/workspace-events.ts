import { pairedWorkspace, workspaceFetch } from './paired-workspace.js';

/** EventSource cannot use the authenticated Mac channel. Preserve its named
 * events, cursor and reconnect behavior without opening a second WebSocket. */
export function workspaceEvents(url: string, options?: EventSourceInit): EventSource {
  if (!pairedWorkspace()) return new EventSource(url, options);
  return new PairedEvents(url);
}

// EventTarget handles runtime dispatch. Expose the same typed listener overloads
// as the EventSource returned for a direct workspace.
interface PairedEvents {
  addEventListener: EventSource['addEventListener'];
  removeEventListener: EventSource['removeEventListener'];
}
class PairedEvents extends EventTarget implements EventSource {
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSED = 2;
  readonly withCredentials = false;
  readyState: number = this.CONNECTING;
  onopen: EventSource['onopen'] = null;
  onerror: EventSource['onerror'] = null;
  onmessage: EventSource['onmessage'] = null;
  private cursor = '';
  private delay = 3000;
  private timer?: ReturnType<typeof setTimeout>;
  private controller?: AbortController;

  constructor(readonly url: string) {
    super();
    this.addEventListener('open', e => this.onopen?.(e));
    this.addEventListener('error', e => this.onerror?.(e));
    this.addEventListener('message', e => this.onmessage?.(e as MessageEvent));
    void this.connect();
  }

  close() {
    this.readyState = this.CLOSED;
    clearTimeout(this.timer);
    this.controller?.abort();
  }

  private parse(frame: string) {
    const data: string[] = [];
    let type = '';
    for (const line of frame.split(/\r?\n/)) {
      const colon = line.indexOf(':');
      const name = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (name === 'data') data.push(value);
      else if (name === 'event') type = value;
      else if (name === 'id' && !/[\u0000-\u001f\u007f]/.test(value) && value.length <= 256) this.cursor = value;
      else if (name === 'retry' && /^\d+$/.test(value)) this.delay = Math.min(60_000, Math.max(1000, Number(value)));
    }
    if (data.length) this.dispatchEvent(new MessageEvent(type || 'message', { data: data.join('\n'), lastEventId: this.cursor }));
  }

  private async connect() {
    const controller = this.controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const headers = new Headers({ Accept: 'text/event-stream' });
      if (this.cursor) headers.set('Last-Event-ID', this.cursor);
      const response = await workspaceFetch(this.url, { headers, signal: controller.signal });
      reader = response.body?.getReader();
      if (controller.signal.aborted) return;
      if (response.status !== 200 || !reader || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
        if ([204, 401, 403, 404].includes(response.status)) {
          this.close();
          this.dispatchEvent(new Event('error'));
          return;
        }
        throw new Error('WORKSPACE_EVENTS_UNAVAILABLE');
      }
      this.readyState = this.OPEN;
      this.dispatchEvent(new Event('open'));
      const decoder = new TextDecoder();
      let buffer = '';
      while (!controller.signal.aborted) {
        const { value, done } = await reader.read();
        if (done || controller.signal.aborted) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split(/\r?\n\r?\n/);
        buffer = frames.pop() ?? '';
        if (buffer.length > 24 * 1024 * 1024) throw new Error('WORKSPACE_EVENTS_TOO_LARGE');
        for (const frame of frames) {
          if (controller.signal.aborted) break;
          this.parse(frame);
        }
      }
    } catch { /* Network changes resume with the same authenticated connection. */ }
    finally { void reader?.cancel().catch(() => {}); }
    if (controller.signal.aborted) return;
    this.readyState = this.CONNECTING;
    this.dispatchEvent(new Event('error'));
    if (!controller.signal.aborted) this.timer = setTimeout(() => void this.connect(), this.delay);
  }
}
