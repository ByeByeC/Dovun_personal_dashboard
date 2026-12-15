export type HarnessTransport = 'wait' | 'socket' | 'sse';

/** Detail is still loading while relayAvailable is null, so neither transport starts. */
export function harnessTransport(relayAvailable: boolean | null, failed: boolean): HarnessTransport {
  if (relayAvailable == null) return 'wait';
  if (!relayAvailable || failed) return 'sse';
  return 'socket';
}

export class HarnessRelayError extends Error {
  readonly code?: string;
  readonly status?: number;
  constructor(message: string, code?: string, status?: number) {
    super(message);
    this.name = 'HarnessRelayError';
    this.code = code;
    this.status = status;
  }
}

export type HarnessRelaySocket = {
  readyState: number;
  bufferedAmount: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: { data?: unknown }) => void): void;
};

type Cursor = { epoch: number; seq: number };
type Waiter = {
  settled: boolean;
  timer: ReturnType<typeof setTimeout>;
  resolve: (value: { receipt: unknown }) => void;
  reject: (error: unknown) => void;
};

export type HarnessRelayOptions = {
  url: string;
  sessionId: string;
  onStream: (event: unknown) => void;
  onFallback: () => void;
  resume: () => Cursor | null;
  /** Already translated. The page owns the locale so this module does not load i18n. */
  closedMessage: () => string;
  failedMessage: () => string;
  openTimeoutMs?: number;
  createSocket?: (url: string) => HarnessRelaySocket;
};

const OPEN = 1;
const BACKPRESSURE = 2_000_000;

export type HarnessRelayClient = {
  sendCommand(body: unknown): Promise<{ receipt: unknown }>;
  queryReceipt(commandId: string): Promise<{ receipt: unknown }>;
  close(): void;
  pause(): void;
  reconnect(): void;
};

export function connectHarnessRelay(options: HarnessRelayOptions): HarnessRelayClient {
  const openTimeoutMs = options.openTimeoutMs ?? 2_000;
  const createSocket = options.createSocket ?? ((url: string) => new WebSocket(url));
  let socket: HarnessRelaySocket | null = null;
  let generation = 0;
  let stopped = false;
  let fellBack = false;
  let everOpened = false;
  let retried = false;
  let sendChain: Promise<void> = Promise.resolve();
  let ping: ReturnType<typeof setTimeout> | null = null;
  let idle: ReturnType<typeof setTimeout> | null = null;
  const waiters = new Map<string, Waiter[]>();

  function clearTimers() {
    if (ping) clearTimeout(ping);
    if (idle) clearTimeout(idle);
    ping = null;
    idle = null;
  }
  function failWaiters() {
    for (const list of waiters.values()) {
      for (const waiter of list) {
        if (waiter.settled) continue;
        waiter.settled = true;
        clearTimeout(waiter.timer);
        waiter.reject(new HarnessRelayError(options.closedMessage()));
      }
    }
    waiters.clear();
  }
  function fallback() {
    if (stopped || fellBack) return;
    fellBack = true;
    generation += 1;
    clearTimers();
    failWaiters();
    try { socket?.close(); } catch { /* already closed */ }
    options.onFallback();
  }
  function armIdle(current: HarnessRelaySocket, currentGeneration: number) {
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => {
      if (generation === currentGeneration) closeUnexpected(current, currentGeneration);
    }, 45_000);
  }
  function armPing(current: HarnessRelaySocket, currentGeneration: number) {
    if (ping) clearTimeout(ping);
    const tick = () => {
      if (generation !== currentGeneration || socket !== current || current.readyState !== OPEN) return;
      if (current.bufferedAmount > BACKPRESSURE) { closeUnexpected(current, currentGeneration); return; }
      current.send(JSON.stringify({ v: 1, sessionId: 'ping', kind: 'ping', body: {} }));
      ping = setTimeout(tick, 15_000);
    };
    ping = setTimeout(tick, 15_000);
  }
  function sendFrame(current: HarnessRelaySocket, kind: string, body: unknown) {
    if (current.bufferedAmount > BACKPRESSURE) {
      closeUnexpected(current, generation);
      return;
    }
    current.send(JSON.stringify({ v: 1, sessionId: kind === 'ping' ? 'ping' : options.sessionId, kind, body }));
  }
  function onMessage(current: HarnessRelaySocket, currentGeneration: number, data: unknown) {
    if (generation !== currentGeneration || socket !== current) return;
    armIdle(current, currentGeneration);
    const text = typeof data === 'string' ? data : '';
    let frame: { v?: unknown; kind?: unknown; body?: unknown };
    try { frame = JSON.parse(text) as typeof frame; }
    catch { closeUnexpected(current, currentGeneration); return; }
    if (frame.v !== 1 || typeof frame.kind !== 'string') { closeUnexpected(current, currentGeneration); return; }
    if (frame.kind === 'ping') return;
    if (frame.kind === 'stream') { options.onStream(frame.body); return; }
    if (frame.kind === 'lease' || frame.kind === 'sync') return;
    const body = frame.body;
    const error = body && typeof body === 'object' && 'error' in body
      ? (body as { error?: { message?: unknown; code?: unknown; status?: unknown } }).error : undefined;
    if (frame.kind === 'resume') {
      if (error && typeof error === 'object') fallback();
      return;
    }
    const waiter = waiters.get(frame.kind)?.shift();
    if (waiter && !waiters.get(frame.kind)?.length) waiters.delete(frame.kind);
    if (!waiter || waiter.settled) return;
    waiter.settled = true;
    clearTimeout(waiter.timer);
    if (error && typeof error === 'object') {
      waiter.reject(new HarnessRelayError(
        typeof error.message === 'string' ? error.message : options.failedMessage(),
        typeof error.code === 'string' ? error.code : undefined,
        typeof error.status === 'number' ? error.status : undefined,
      ));
      return;
    }
    waiter.resolve(body as { receipt: unknown });
  }
  function closeUnexpected(current: HarnessRelaySocket, currentGeneration: number) {
    if (generation !== currentGeneration || stopped || fellBack) return;
    generation += 1;
    clearTimers();
    failWaiters();
    try { current.close(); } catch { /* already closed */ }
    if (!everOpened || retried) { fallback(); return; }
    retried = true;
    open();
  }
  function open() {
    if (stopped || fellBack) return;
    const currentGeneration = ++generation;
    clearTimers();
    const current = createSocket(options.url);
    socket = current;
    const timer = setTimeout(() => {
      if (generation === currentGeneration && !everOpened) closeUnexpected(current, currentGeneration);
      else if (generation === currentGeneration && current.readyState !== OPEN) closeUnexpected(current, currentGeneration);
    }, openTimeoutMs);
    current.addEventListener('open', () => {
      if (generation !== currentGeneration) return;
      clearTimeout(timer);
      everOpened = true;
      armPing(current, currentGeneration);
      armIdle(current, currentGeneration);
      const cursor = options.resume();
      sendFrame(current, 'resume', cursor ?? {});
    });
    current.addEventListener('message', (event) => onMessage(current, currentGeneration, event.data));
    current.addEventListener('error', () => {
      if (generation === currentGeneration && current.readyState !== OPEN) closeUnexpected(current, currentGeneration);
    });
    current.addEventListener('close', () => {
      clearTimeout(timer);
      if (generation !== currentGeneration) return;
      closeUnexpected(current, currentGeneration);
    });
  }
  function call(kind: string, body: unknown) {
    const current = socket;
    const currentGeneration = generation;
    if (!current || current.readyState !== OPEN || stopped || fellBack) {
      return Promise.reject(new HarnessRelayError(options.closedMessage()));
    }
    return new Promise<{ receipt: unknown }>((resolve, reject) => {
      const waiter: Waiter = {
        settled: false, resolve, reject,
        timer: setTimeout(() => {
          if (waiter.settled) return;
          waiter.settled = true;
          const list = waiters.get(kind);
          if (list) {
            const left = list.filter((item) => item !== waiter);
            if (left.length) waiters.set(kind, left);
            else waiters.delete(kind);
          }
          reject(new HarnessRelayError(options.closedMessage()));
          closeUnexpected(current, currentGeneration);
        }, 8_000),
      };
      sendChain = sendChain.then(() => {
        if (waiter.settled || generation !== currentGeneration || socket !== current || current.readyState !== OPEN) {
          if (!waiter.settled) {
            waiter.settled = true;
            clearTimeout(waiter.timer);
            reject(new HarnessRelayError(options.closedMessage()));
          }
          return;
        }
        const list = waiters.get(kind) ?? [];
        list.push(waiter);
        waiters.set(kind, list);
        sendFrame(current, kind, body);
      }).catch((error) => {
        if (waiter.settled) return;
        waiter.settled = true;
        clearTimeout(waiter.timer);
        reject(error instanceof Error ? error : new HarnessRelayError(options.failedMessage()));
      });
    });
  }

  open();
  return {
    sendCommand: (body) => call('command', body),
    queryReceipt: (commandId) => call('receipt-query', { commandId }),
    close() {
      stopped = true;
      generation += 1;
      clearTimers();
      failWaiters();
      try { socket?.close(); } catch { /* already closed */ }
    },
    pause() {
      generation += 1;
      clearTimers();
      failWaiters();
      try { socket?.close(); } catch { /* already closed */ }
    },
    reconnect() {
      if (stopped || fellBack) return;
      retried = false;
      open();
    },
  };
}
