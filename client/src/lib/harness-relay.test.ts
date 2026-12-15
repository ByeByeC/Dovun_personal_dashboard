import { expect, it } from 'vitest';
import { connectHarnessRelay, harnessTransport, type HarnessRelaySocket } from './harness-relay.js';

class FakeSocket implements HarnessRelaySocket {
  readyState = 0;
  bufferedAmount = 0;
  sent: string[] = [];
  private listeners = new Map<string, Array<(event: { data?: unknown }) => void>>();
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: { data?: unknown }) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }
  send(data: string) { this.sent.push(data); }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', {});
  }
  open() {
    this.readyState = 1;
    this.emit('open', {});
  }
  receive(data: unknown) { this.emit('message', { data }); }
  private emit(type: string, event: { data?: unknown }) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
}

const messages = { closedMessage: () => 'closed', failedMessage: () => 'failed' };

function frames(socket: FakeSocket) {
  return socket.sent.map((raw) => JSON.parse(raw) as { v: number; sessionId: string; kind: string; body: Record<string, unknown> });
}

it('chooses the page transport from the session detail', () => {
  expect(harnessTransport(null, false)).toBe('wait');
  expect(harnessTransport(false, false)).toBe('sse');
  expect(harnessTransport(true, false)).toBe('socket');
  expect(harnessTransport(true, true)).toBe('sse');
});

it('sends the resume cursor and the caller command id', async () => {
  let socket!: FakeSocket;
  const client = connectHarnessRelay({
    url: 'ws://127.0.0.1/relay', sessionId: 'session-1',
    onStream: () => undefined, onFallback: () => undefined, ...messages,
    resume: () => ({ epoch: 3, seq: 8 }),
    createSocket: () => (socket = new FakeSocket()),
  });
  socket.open();
  expect(frames(socket)[0]).toEqual({ v: 1, sessionId: 'session-1', kind: 'resume', body: { epoch: 3, seq: 8 } });
  const pending = client.sendCommand({ operation: 'choosePermission', commandId: 'perm-1', expectedEpoch: 3, requestId: 'ask', optionId: 'allow' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const command = frames(socket).find((frame) => frame.kind === 'command');
  expect(command).toMatchObject({
    v: 1, sessionId: 'session-1', kind: 'command',
    body: { operation: 'choosePermission', commandId: 'perm-1' },
  });
  socket.receive(JSON.stringify({ v: 1, sessionId: 'session-1', kind: 'command', body: { receipt: { commandId: 'perm-1', status: 'queued' } } }));
  await expect(pending).resolves.toEqual({ receipt: { commandId: 'perm-1', status: 'queued' } });
  client.close();
});

it('falls back when the socket closes before it opens, and not when the page closes it', () => {
  let socket!: FakeSocket;
  let fallbacks = 0;
  const dropped = connectHarnessRelay({
    url: 'ws://127.0.0.1/relay', sessionId: 'session-1',
    onStream: () => undefined, onFallback: () => { fallbacks += 1; }, ...messages,
    resume: () => null,
    createSocket: () => (socket = new FakeSocket()),
  });
  socket.close();
  expect(fallbacks).toBe(1);
  dropped.close();

  fallbacks = 0;
  const closed = connectHarnessRelay({
    url: 'ws://127.0.0.1/relay', sessionId: 'session-1',
    onStream: () => undefined, onFallback: () => { fallbacks += 1; }, ...messages,
    resume: () => null,
    createSocket: () => (socket = new FakeSocket()),
  });
  closed.close();
  expect(fallbacks).toBe(0);
});
