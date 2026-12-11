import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { app } from './app.js';
import { prisma } from './infrastructure/prisma.js';
import ownerRequest, { ownerSession } from './test-auth.js';
import { supportsHarness } from './application/harness-sessions.js';
import type { HarnessKind } from './node-agent/harness-protocol.js';

// Opt-in real probes for ZCode, Grok, DSH and Kimi. Each probe uses the installed CLI,
// a synthetic project and a temporary executor data dir. Results are recorded rather than
// overclaimed: approval/cancel/recovery are only PASS when the native event actually appeared.
const real = process.env.DOVUN_REAL_ZGDK === '1';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let folder = '';
let origin = '';
let server: Server;
const children: ChildProcess[] = [];

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'dovun-real-zgdk-'));
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 30_000);

afterAll(async () => {
  for (const child of children) {
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => { child.once('exit', () => resolve()); setTimeout(resolve, 3_000); });
  }
  await prisma.harnessCommand.deleteMany({ where: { session: { nodeId: { startsWith: 'zgdk-' } } } });
  await prisma.harnessSession.deleteMany({ where: { nodeId: { startsWith: 'zgdk-' } } });
  await prisma.projectLocation.deleteMany({ where: { nodeId: { startsWith: 'zgdk-' } } });
  await prisma.project.deleteMany({ where: { id: { startsWith: 'zgdk-' } } });
  await prisma.agentNode.deleteMany({ where: { id: { startsWith: 'zgdk-' } } });
  server?.closeAllConnections();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 3 });
}, 30_000);

type Target = { harness: HarnessKind; name: string; env: (root: string) => Record<string, string> };

const targets: Target[] = [
  { harness: 'zcode', name: 'ZCode', env: (root) => ({
    ZCODE_SESSION_DB_PATH: join(root, 'native-sessions.db'),
    ZCODE_STORAGE_DIR: join(root, 'zcode-storage'),
  }) },
  { harness: 'grok', name: 'Grok', env: () => ({}) },
  { harness: 'dsh', name: 'DSH', env: () => ({}) },
  { harness: 'kimi', name: 'Kimi Code', env: () => ({}) },
];

async function spawnAgent(root: string, nodeId: string, token: string, cwd: string, harness: HarnessKind, env: Record<string, string>) {
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../test/final-result-node-agent-child.mjs', import.meta.url))], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: { ...process.env, ...env, DOVUN_CHILD_NODE_CONFIG: JSON.stringify({ server: origin, token, roots: [cwd], dataDir: join(root, 'agent') }) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  children.push(child);
  child.stderr?.on('data', (chunk) => process.stderr.write(`[${harness}-ops] ${chunk}`));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const row = await prisma.agentNode.findUnique({ where: { id: nodeId } });
    if (row?.lastSeenAt && supportsHarness(row, harness)) return child;
    await sleep(100);
  }
  throw new Error(`${harness} NodeAgent did not become ready`);
}

async function runNative(target: Target) {
  const owner = ownerRequest(app);
  const paired = await owner.post('/api/nodes').send({ name: `real-${target.harness}` });
  expect(paired.status).toBe(200);
  const rawId = paired.body.data.node.id as string;
  const nodeId = 'zgdk-' + rawId;
  const token = paired.body.data.token as string;
  await prisma.agentNode.update({ where: { id: rawId }, data: { id: nodeId } });
  const root = join(folder, target.harness);
  const cwd = join(root, 'project');
  await mkdir(cwd, { recursive: true });
  const stamp = new Date().toISOString();
  const projectId = 'zgdk-project-' + nodeId;
  await prisma.project.create({ data: { id: projectId, name: `${target.harness} project`, createdAt: stamp, updatedAt: stamp } });
  const location = await prisma.projectLocation.create({ data: {
    projectId, nodeId, path: cwd, status: 'verified', createdAt: stamp, updatedAt: stamp,
  } });
  const env = target.env(root);
  let child = await spawnAgent(root, nodeId, token, cwd, target.harness, env);

  const created = await owner.post('/api/v1/harness-sessions').send({ nodeId, locationId: location.id, harness: target.harness, commandId: `${target.harness}-start` });
  expect(created.status).toBe(200);
  const sessionId = created.body.data.sessionId as string;
  const base = `/api/v1/harness-sessions/${encodeURIComponent(sessionId)}`;
  const receipt = (id: string) => owner.get(`${base}/commands/${id}`).then((response) => response.body.data);
  const detail = () => owner.get(`${base}?timeline=1&settings=1&permissions=1`).then((response) => response.body.data.snapshot);
  const freshSnapshot = async () => {
    const { cookie } = await ownerSession(app);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 15_000);
    try {
      const response = await fetch(`${origin}${base}/events?timeline=1&settings=1&workspace=1&permissions=1`, { headers: { Cookie: cookie }, signal: abort.signal });
      if (!response.ok || !response.body) throw new Error('harness events unavailable');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        for (const frame of buffer.split('\n\n')) {
          const line = frame.split('\n').find((row) => row.startsWith('data: '));
          if (!line) continue;
          const parsed = JSON.parse(line.slice('data: '.length));
          if (parsed?.type === 'snapshot') { void reader.cancel().catch(() => undefined); return parsed as typeof snapshot; }
        }
        buffer = buffer.slice(buffer.lastIndexOf('\n\n') + 2);
      }
      throw new Error('no snapshot frame');
    } finally { clearTimeout(timer); abort.abort(); }
  };
  const command = (body: Record<string, unknown>) => owner.post(`${base}/commands`).send(body);
  const waitReceipt = async (id: string, status: string) => {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const row = await receipt(id);
      if (row.status === status) return row;
      await sleep(200);
    }
    throw new Error(`receipt ${id} did not become ${status}: ${JSON.stringify(await receipt(id))}`);
  };
  const waitTurn = async (predicate: (turn: { id: string; status: string } | null | undefined) => boolean, timeout = 60_000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const snapshot = await detail();
      if (predicate(snapshot.view.turn)) return snapshot;
      await sleep(200);
    }
    return detail();
  };
  await waitReceipt(`${target.harness}-start`, 'accepted');
  let snapshot = await waitTurn(() => true);
  for (let i = 0; i < 100 && !snapshot?.epoch; i += 1) { await sleep(200); snapshot = await detail(); }
  expect(snapshot.epoch).toBeGreaterThan(0);

  if (target.harness === 'zcode') {
    const guard = await command({ operation: 'configure', commandId: 'zcode-guarded', expectedEpoch: snapshot.epoch,
      expectedSettingsRevision: snapshot.view.settings?.revision ?? 0, changes: { permissionMode: 'guarded' } });
    if (guard.status === 200) {
      await waitReceipt('zcode-guarded', 'accepted').catch(() => null);
      await sleep(500);
      snapshot = await detail();
    }
  }
  // A synthetic file write is the smallest side-effect-free native approval trigger.
  let approvalOutcome = 'not_surfaced';
  let approval;
  const approvalSend = await command({ operation: 'send', commandId: `${target.harness}-approval`, expectedEpoch: snapshot.epoch,
    text: target.harness === 'zcode' ? 'Run the shell command printf NATIVE_APPROVAL_OK and then reply with its output.' : 'Create a new file named native-approval.txt in the current project with the text NATIVE_APPROVAL_OK, then reply done.' });
  if (approvalSend.status === 200) {
    for (let i = 0; i < 150; i += 1) {
      snapshot = await detail();
      approval = snapshot.view.approvals[0];
      if (approval || ['completed', 'failed'].includes(snapshot.view.turn?.status ?? '')) break;
      await sleep(200);
    }
    if (approval) {
      const option = approval.options?.[0]?.id;
      const decision = option
        ? { operation: 'choosePermission', commandId: `${target.harness}-approval-choose`, expectedEpoch: snapshot.epoch, requestId: approval.id, optionId: option }
        : { operation: 'resolveApproval', commandId: `${target.harness}-approval-choose`, expectedEpoch: snapshot.epoch, requestId: approval.id, decision: 'accept' };
      const chosen = await command(decision);
      if (chosen.status === 200) {
        await waitReceipt(`${target.harness}-approval-choose`, 'accepted').catch(() => null);
        approvalOutcome = 'approved';
        snapshot = await waitTurn((turn) => ['completed', 'failed'].includes(turn?.status ?? ''), 90_000);
      }
    }
  }

  let cancelOutcome = 'not_running';
  const cancelSend = await command({ operation: 'send', commandId: `${target.harness}-cancel`, expectedEpoch: snapshot.epoch,
    text: 'Count slowly from 1 to 10, one number per second.' });
  if (cancelSend.status === 200) {
    const running = await waitTurn((turn) => turn?.status === 'inProgress', 30_000);
    if (running.view.turn?.status === 'inProgress') {
      const interrupted = await command({ operation: 'interrupt', commandId: `${target.harness}-interrupt`, expectedEpoch: running.epoch, turnId: running.view.turn.id });
      if (interrupted.status === 200) {
        await waitReceipt(`${target.harness}-interrupt`, 'accepted').catch(() => null);
        snapshot = await waitTurn((turn) => ['interrupted', 'completed', 'failed'].includes(turn?.status ?? ''), 30_000);
        cancelOutcome = snapshot.view.turn?.status ?? 'unknown';
      }
    }
  }

  const threadId = snapshot.threadId;
  const beforeRestartEpoch = snapshot.epoch;
  child.kill('SIGTERM');
  await new Promise<void>((resolve) => { child.once('exit', () => resolve()); setTimeout(resolve, 3_000); });
  const restarted = await spawnAgent(root, nodeId, token, cwd, target.harness, env);
  for (let i = 0; i < 480; i += 1) {
    snapshot = await freshSnapshot();
    if (snapshot.epoch > beforeRestartEpoch) break;
    await sleep(250);
  }
  let recoveryOutcome = 'stale_epoch';
  const recoverySend = await command({ operation: 'send', commandId: `${target.harness}-recovery`, expectedEpoch: snapshot.epoch,
    text: 'Reply with NATIVE_RECOVERY_OK and nothing else.' });
  if (recoverySend.status === 200) {
    const accepted = await waitReceipt(`${target.harness}-recovery`, 'accepted').catch(() => null);
    if (accepted) {
      snapshot = await waitTurn((turn) => ['completed', 'failed'].includes(turn?.status ?? ''), 90_000);
      const finalText = snapshot.view.messages.filter((message: { role: string }) => message.role === 'assistant').at(-1)?.text ?? '';
      recoveryOutcome = snapshot.threadId === threadId && finalText.includes('NATIVE_RECOVERY_OK') ? 'ok' : 'failed';
    } else recoveryOutcome = 'reconnected_requires_refresh';
  }
  expect(snapshot.threadId).toBe(threadId);
  console.log(JSON.stringify({
    event: 'real-zgdk-native', harness: target.harness, name: target.name,
    approval: approvalOutcome, cancel: cancelOutcome, recovery: recoveryOutcome,
    sessionId, threadId,
  }));
  restarted.kill('SIGTERM');
}

for (const target of targets) {
  it.runIf(real)(`real ${target.name} native approval, cancel and restart resume`, async () => {
    await runNative(target);
  }, 300_000);
}
