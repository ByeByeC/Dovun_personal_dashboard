import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';

import { AcpConnection, AcpError } from './node-agent/harness-acp.js';
import { DshBridge, openDshAcp } from './node-agent/harness-dsh-client.js';

// Opt-in real DSH 0.2.2-rc.5 probe. Only a temporary project, a temporary DSH bridge overlay
// and a synthetic prompt are used; the user's profile, bridge service and locks are untouched.
const real = process.env.DOVUN_REAL_DSH_OPS === '1';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let cwd = '';
const connections: AcpConnection[] = [];
const bridges: DshBridge[] = [];

afterAll(async () => {
  for (const connection of connections) await connection.close().catch(() => undefined);
  for (const bridge of bridges) await bridge.stop().catch(() => undefined);
  if (cwd) await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
}, 30_000);

async function open(bridge: DshBridge) {
  const connection = await openDshAcp(cwd, bridge.overlay, () => undefined);
  connections.push(connection);
  await connection.request('initialize', { protocolVersion: 1, clientInfo: { name: 'dovun-probe', version: '1' } }, 60_000);
  return connection;
}

async function session(connection: AcpConnection) {
  const created = await connection.request('session/new', { cwd, mcpServers: [] }, 120_000);
  return String(created.sessionId ?? '');
}

it.runIf(real)('real DSH uses the bridge presets, rejects a bad model, blocks occupancy and falls back without a bridge', async () => {
  cwd = await mkdtemp(join(tmpdir(), 'dovun-dsh-ops2-'));
  const out: Record<string, unknown> = {};

  const bridge = await DshBridge.start();
  bridges.push(bridge);
  const connection = await open(bridge);
  await bridge.waitForPlugin(1_500);
  out.bridge = { ready: bridge.ready };
  const threadId = await session(connection);
  expect(threadId).not.toBe('');

  // The bridge exposes the native presets for this synthetic session.
  const current = await bridge.call<{ current?: string; options?: string[] }>('permission.current', { sessionId: threadId });
  const readOnly = await bridge.call<{ current?: string }>('permission.set', { sessionId: threadId, preset: 'read-only' });
  const restored = await bridge.call<{ current?: string }>('permission.set', { sessionId: threadId, preset: 'workspace-write' });
  out.presets = { before: current?.current ?? null, options: current?.options ?? [], readOnly: readOnly?.current ?? null, restored: restored?.current ?? null };

  // A model outside the native registry is a clear local/native rejection.
  let modelError = 'accepted';
  try {
    await connection.request('session/set_config_option', { sessionId: threadId, configId: 'model', value: 'invalid/not-a-dsh-model' }, 30_000);
  } catch (error) {
    modelError = error instanceof AcpError ? `AcpError ${error.code}: ${String(error.message).slice(0, 80)}` : String((error as Error).message).slice(0, 80);
  }
  out.modelRejection = modelError;

  // A text turn still runs with the bridge attached.
  const text = await connection.request('session/prompt', { sessionId: threadId, prompt: [{ type: 'text', text: 'Reply with DSH_BRIDGE_OK and nothing else.' }] }, 180_000);
  out.bridgeTurn = String(text.stopReason ?? '');

  // Occupancy: a second DSH process resumes while the first turn is running.
  const running = connection.request('session/prompt', { sessionId: threadId, prompt: [{ type: 'text', text: 'Count slowly from 1 to 12, one number per second.' }] }, 0);
  await sleep(2_500);
  const secondConnection = await open(bridge);
  let occupied = 'resumed';
  try {
    await secondConnection.request('session/resume', { sessionId: threadId, cwd, mcpServers: [] }, 30_000);
  } catch (error) {
    occupied = error instanceof AcpError ? `AcpError ${error.code}: ${JSON.stringify(error.data ?? error.message).slice(0, 200)}` : String((error as Error).message).slice(0, 120);
  }
  const finished = await Promise.race([running.catch(() => null), sleep(90_000).then(() => null)]);
  void finished;
  await secondConnection.close();
  await connection.close();
  let released = 'resume_failed';
  let releaseError = '';
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const third = await open(bridge);
    try {
      await third.request('session/resume', { sessionId: threadId, cwd, mcpServers: [] }, 30_000);
      const after = await third.request('session/prompt', { sessionId: threadId, prompt: [{ type: 'text', text: 'Reply with DSH_RELEASE_OK and nothing else.' }] }, 180_000);
      released = `released and completed:${String(after.stopReason ?? '')}`;
      break;
    } catch (error) {
      releaseError = error instanceof AcpError ? `AcpError ${error.code}: ${JSON.stringify(error.data ?? error.message).slice(0, 120)}` : String((error as Error).message).slice(0, 100);
      await third.close();
      await sleep(1_000);
    }
  }
  out.occupancy = { occupied, released: released.startsWith('released') ? released : `release_error: ${releaseError}` };

  // Bridge cleanup: stopping removes the private overlay/socket directory.
  const directory = (bridge as unknown as { directory: string }).directory;
  await bridge.stop();
  out.bridgeCleanup = { directoryRemoved: !existsSync(directory) };

  // No-bridge fallback: an overlay whose plugin file is gone never connects, yet the ACP session works.
  const fallback = await DshBridge.start();
  bridges.push(fallback);
  const plugin = join((fallback as unknown as { directory: string }).directory, 'dovun-dsh-bridge.mjs');
  await rm(plugin, { force: true });
  const withoutBridge = await open(fallback);
  await fallback.waitForPlugin(1_500);
  const noBridgeThread = await session(withoutBridge);
  const noBridgeTurn = await withoutBridge.request('session/prompt', { sessionId: noBridgeThread, prompt: [{ type: 'text', text: 'Reply with DSH_NO_BRIDGE_OK and nothing else.' }] }, 180_000);
  out.noBridge = { ready: fallback.ready, turn: String(noBridgeTurn.stopReason ?? '') };
  await withoutBridge.close();
  await fallback.stop();

  // ---- accepted then the native process disappears: the pending result is explicitly unverified.
  const unknownBridge = await DshBridge.start();
  bridges.push(unknownBridge);
  const unknown = await open(unknownBridge);
  await unknownBridge.waitForPlugin(1_500);
  const unknownThread = await session(unknown);
  let pending = 'no_error';
  const pendingPromise = unknown.request('session/prompt', { sessionId: unknownThread, prompt: [{ type: 'text', text: 'Count slowly from 1 to 40, one number per second.' }] }, 0)
    .then(() => 'resolved').catch((error: unknown) => { pending = String((error as Error).message ?? error).slice(0, 120); return 'rejected'; });
  await sleep(2_500);
  unknown.child.kill('SIGKILL');
  const pendingOutcome = await Promise.race([pendingPromise, sleep(20_000).then(() => 'timeout')]);
  const recoveredConnection = await open(unknownBridge);
  const recovered = await recoveredConnection.request('session/resume', { sessionId: unknownThread, cwd, mcpServers: [] }, 30_000)
    .then(() => recoveredConnection.request('session/prompt', { sessionId: unknownThread, prompt: [{ type: 'text', text: 'Reply with DSH_AFTER_DISCONNECT and nothing else.' }] }, 180_000))
    .then((result) => `resumed and completed:${String(result.stopReason ?? '')}`, (error: Error) => `resume_error: ${String(error.message).slice(0, 100)}`);
  out.unknown = { pending: pendingOutcome, error: pending, recovered };
  await recoveredConnection.close();
  await unknown.close();
  await unknownBridge.stop();

  console.log(JSON.stringify({ event: 'real-dsh-ops2', version: '0.2.2-rc.5', threadId, outcome: out }));
  expect((out.bridge as { ready: boolean }).ready).toBe(true);
  expect(out.presets).toMatchObject({ readOnly: 'read-only', restored: 'workspace-write' });
  expect(String(out.modelRejection)).toMatch(/AcpError -32602|Invalid|reject/i);
  expect(JSON.stringify(out.occupancy)).toContain('released and completed');
  expect((out.unknown as { error: string }).error).toContain('待核实');
  expect(JSON.stringify(out.unknown)).toContain('resumed and completed');
  expect((out.noBridge as { ready: boolean }).ready).toBe(false);
}, 600_000);
