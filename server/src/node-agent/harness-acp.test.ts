import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { AcpConnection } from './harness-acp.js';

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: () => void; pid: number;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => undefined;
  child.pid = 4242;
  return child;
}

/** Reads newline-delimited JSON from a stream without losing a line that arrives with an earlier one. */
function lineReader(stream: PassThrough) {
  const buffered: string[] = [];
  const waiting: Array<(line: string) => void> = [];
  let text = '';
  stream.on('data', (chunk: Buffer) => {
    text += chunk.toString('utf8');
    const rows = text.split('\n');
    text = rows.pop() ?? '';
    for (const row of rows) {
      if (!row) continue;
      const waiter = waiting.shift();
      if (waiter) waiter(row);
      else buffered.push(row);
    }
  });
  return () => new Promise<string>((resolve, reject) => {
    const row = buffered.shift();
    if (row !== undefined) resolve(row);
    else {
      const timer = setTimeout(() => reject(new Error('line timeout')), 500);
      waiting.push((line) => { clearTimeout(timer); resolve(line); });
    }
  });
}

describe('AcpConnection contract', () => {
  it('ignores a malformed frame and rejects a JSON-RPC error response', async () => {
    const child = fakeChild();
    const next = lineReader(child.stdin);
    const connection = new AcpConnection(child as never, () => undefined, 'DSH');
    try {
      const pending = connection.request('session/prompt', { text: 'hello' });
      const request = JSON.parse(await next()) as { id: number };
      child.stdout.write('not json\n');
      child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'denied', data: { reason: 'policy' } } })}\n`);
      await expect(pending).rejects.toMatchObject({ code: -32000, message: 'denied' });
    } finally {
      child.emit('close');
      await connection.exited;
    }
  });

  it('resolves one response and rejects every pending request on disconnect', async () => {
    const child = fakeChild();
    const next = lineReader(child.stdin);
    const connection = new AcpConnection(child as never, () => undefined, 'Kimi Code');
    const first = connection.request('session/prompt', { text: 'a' });
    const firstId = (JSON.parse(await next()) as { id: number }).id;
    const second = connection.request('session/prompt', { text: 'b' });
    JSON.parse(await next());
    child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: firstId, result: { ok: true } })}\n`);
    await expect(first).resolves.toEqual({ ok: true });
    child.emit('close');
    await expect(second).rejects.toThrow('Kimi Code');
  });

  it('times out, closes idempotently and rejects work after close', async () => {
    const child = fakeChild();
    const connection = new AcpConnection(child as never, () => undefined, 'DSH');
    await expect(connection.request('session/prompt', { text: 'slow' }, 20)).rejects.toThrow('超时');
    const pending = connection.request('session/prompt', { text: 'after-close' }, 0);
    const closing = connection.close();
    child.emit('close');
    await expect(closing).resolves.toBeUndefined();
    await expect(connection.close()).resolves.toBeUndefined();
    await expect(pending).rejects.toThrow('DSH');
  });
});
