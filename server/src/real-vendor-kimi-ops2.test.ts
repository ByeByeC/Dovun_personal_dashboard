import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';

import { AcpConnection } from './node-agent/harness-acp.js';
import { openKimiAcp } from './node-agent/harness-kimi-client.js';

// Opt-in real Kimi Code 2.9.0 ACP probe. The synthetic cwd is the only project touched; the
// installed login is used normally. No model answer is used as capability evidence: capabilities
// come from initialize and image delivery from the accepted ACP prompt.
const real = process.env.DOVUN_REAL_KIMI_OPS === '1';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
let cwd = '';
const connections: AcpConnection[] = [];

afterAll(async () => {
  for (const connection of connections) await connection.close().catch(() => undefined);
  if (cwd) await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
}, 30_000);

async function open() {
  const connection = await openKimiAcp(cwd, () => undefined);
  connections.push(connection);
  return connection;
}

async function session(connection: AcpConnection) {
  const created = await connection.request('session/new', { cwd, mcpServers: [] }, 120_000);
  expect(typeof created.sessionId).toBe('string');
  return String(created.sessionId);
}

it.runIf(real)('real Kimi Code negotiates ACP capabilities, carries an image, forks and survives occupancy and disconnect', async () => {
  cwd = await mkdtemp(join(tmpdir(), 'dovun-kimi-ops2-'));
  const out: Record<string, unknown> = {};
  const connection = await open();
  const initialized = await connection.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'dovun-probe', version: '1' } }, 60_000);
  const capabilities = initialized.agentCapabilities as Record<string, unknown> | undefined;
  const promptCapabilities = capabilities?.promptCapabilities as Record<string, unknown> | undefined;
  const sessionCapabilities = capabilities?.sessionCapabilities as Record<string, unknown> | undefined;
  out.capabilities = {
    loadSession: capabilities?.loadSession ?? null,
    image: promptCapabilities?.image ?? null,
    session: sessionCapabilities ?? null,
  };

  const threadId = await session(connection);
  // ---- image transport: the ACP prompt includes the image; the native must accept the prompt.
  const imageResult = await connection.request('session/prompt', {
    sessionId: threadId,
    prompt: [
      { type: 'text', text: 'Reply with one word describing the attached 1x1 image.' },
      { type: 'image', mimeType: 'image/png', data: pixel },
    ],
  }, 180_000);
  out.image = { accepted: true, stopReason: String(imageResult.stopReason ?? '') };

  // ---- fork: a child session id, then the parent remains usable; record a native rejection.
  let fork: Record<string, unknown> = {};
  try {
    const forked = await connection.request('session/fork', { sessionId: threadId, cwd, mcpServers: [] }, 120_000);
    const childId = String(forked.sessionId ?? '');
    const parentPrompt = await connection.request('session/prompt', { sessionId: threadId, prompt: [{ type: 'text', text: 'Reply with KIMI_PARENT_OK and nothing else.' }] }, 180_000);
    fork = { childId, different: childId !== threadId, parentStopReason: String(parentPrompt.stopReason ?? '') };
  } catch (error) {
    fork = { rejected: String((error as Error).message ?? error).slice(0, 160) };
  }
  out.fork = fork;

  // ---- occupancy: a second ACP process resumes while the first turn is running.
  const running = connection.request('session/prompt', { sessionId: threadId, prompt: [{ type: 'text', text: 'Count slowly from 1 to 12, one number per second.' }] }, 0);
  await sleep(2_500);
  const second = await open();
  let occupied = 'resumed';
  try {
    await second.request('session/resume', { sessionId: threadId, cwd, mcpServers: [] }, 30_000);
  } catch (error) {
    const detail = error as { message?: string; data?: unknown };
    occupied = `rejected: ${String(detail.message ?? error).slice(0, 120)} ${JSON.stringify(detail.data ?? '').slice(0, 120)}`;
  }
  const finished = await Promise.race([running.catch(() => null), sleep(90_000).then(() => null)]);
  if (!finished) {
    connection.notify('session/cancel', { sessionId: threadId });
    await sleep(2_000);
  }
  // Kimi keeps the session owned until the holding CLI exits; closing it releases the lock,
  // while a stale second process still needs a fresh launch to read the updated session.
  await second.close();
  await connection.close();
  let released = 'resume_failed';
  let lastError = '';
  for (let attempt = 0; attempt < 15; attempt += 1) {
    const third = await open();
    try {
      await third.request('session/resume', { sessionId: threadId, cwd, mcpServers: [] }, 30_000);
      const after = await third.request('session/prompt', { sessionId: threadId, prompt: [{ type: 'text', text: 'Reply with KIMI_RELEASE_OK and nothing else.' }] }, 180_000);
      released = `released and completed:${String(after.stopReason ?? '')}`;
      break;
    } catch (error) {
      lastError = String((error as Error).message ?? error).slice(0, 120);
      await third.close();
      await sleep(1_000);
    }
  }
  if (!released.startsWith('released')) released = `release_error: ${lastError}`;
  out.occupancy = { occupied, released };

  // ---- accepted then the native process disappears: the pending prompt is not silently lost.
  const third = await open();
  const thirdThread = await session(third);
  let pendingError = 'no_error';
  const pending = third.request('session/prompt', { sessionId: thirdThread, prompt: [{ type: 'text', text: 'Count slowly from 1 to 60, one number per second.' }] }, 0)
    .then(() => 'resolved').catch((error: unknown) => { pendingError = String((error as Error).message ?? error).slice(0, 120); return 'rejected'; });
  await sleep(2_500);
  third.child.kill('SIGKILL');
  const pendingOutcome = await Promise.race([pending, new Promise((resolve) => setTimeout(() => resolve('timeout'), 20_000))]);
  const fourth = await open();
  let recovered = 'not_recovered';
  try {
    await fourth.request('session/resume', { sessionId: thirdThread, cwd, mcpServers: [] }, 60_000);
    const after = await fourth.request('session/prompt', { sessionId: thirdThread, prompt: [{ type: 'text', text: 'Reply with KIMI_DISCONNECT_OK and nothing else.' }] }, 180_000);
    recovered = `resumed and completed:${String(after.stopReason ?? '')}`;
  } catch (error) {
    recovered = `resume_error: ${String((error as Error).message ?? error).slice(0, 100)}`;
  }
  out.disconnect = { pending: pendingOutcome, pendingError, recovered };
  await fourth.close();

  console.log(JSON.stringify({ event: 'real-kimi-ops2', version: '2.9.0', threadId, outcome: out }));
  expect(out.capabilities).toMatchObject({ loadSession: true, image: true });
  expect((out.image as { stopReason: string }).stopReason).not.toBe('');
  expect(JSON.stringify(out.fork)).toMatch(/different.*true|rejected/);
  expect(JSON.stringify(out.occupancy)).toContain('released and completed');
  expect((out.disconnect as { pending: string }).pending).toBe('rejected');
}, 600_000);
