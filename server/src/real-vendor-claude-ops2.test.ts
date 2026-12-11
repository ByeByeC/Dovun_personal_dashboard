import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { realpath } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { app } from './app.js';
import { prisma } from './infrastructure/prisma.js';
import ownerRequest from './test-auth.js';
import { supportsHarness } from './application/harness-sessions.js';

// Opt-in real Claude Code probe for the remaining 6.3 operations: a native permission mode,
// local rejection of unsupported operations, and a missing native transcript. The synthetic
// project means its transcript can be removed safely; real user projects are never touched.
const real = process.env.DOVUN_REAL_CLAUDE_OPS === '1';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let folder = '';
let origin = '';
let server: Server;
const children: ChildProcess[] = [];
const nodeIds: string[] = [];
const projectIds: string[] = [];

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'dovun-real-claude-ops2-'));
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 30_000);

afterAll(async () => {
  for (const child of children) {
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => { child.once('exit', () => resolve()); setTimeout(resolve, 3_000); });
  }
  await prisma.harnessCommand.deleteMany({ where: { session: { nodeId: { in: nodeIds } } } });
  await prisma.harnessSession.deleteMany({ where: { nodeId: { in: nodeIds } } });
  await prisma.projectLocation.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
  await prisma.agentNode.deleteMany({ where: { id: { in: nodeIds } } });
  server?.closeAllConnections();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 3 });
}, 30_000);

async function spawnAgent(root: string, nodeId: string, token: string, cwd: string) {
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../test/final-result-node-agent-child.mjs', import.meta.url))], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: { ...process.env, DOVUN_CHILD_NODE_CONFIG: JSON.stringify({ server: origin, token, roots: [cwd], dataDir: join(root, 'agent') }) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  children.push(child);
  child.stderr?.on('data', (chunk) => process.stderr.write(`[claude-ops2] ${chunk}`));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const row = await prisma.agentNode.findUnique({ where: { id: nodeId } });
    if (row?.lastSeenAt && supportsHarness(row, 'claude')) return child;
    await sleep(100);
  }
  throw new Error('real Claude NodeAgent did not become ready');
}

const transcriptPath = (cwd: string, threadId: string) =>
  resolve(process.env.CLAUDE_CONFIG_DIR || resolve(homedir(), '.claude'), 'projects', cwd.replace(/[^a-zA-Z0-9-]/g, '-'), threadId + '.jsonl');

it.runIf(real)('real Claude applies a native permission mode, rejects unsupported operations and reports missing history', async () => {
  const owner = ownerRequest(app);
  const paired = await owner.post('/api/nodes').send({ name: 'real-claude-ops2' });
  expect(paired.status).toBe(200);
  const nodeId = paired.body.data.node.id as string;
  const token = paired.body.data.token as string;
  nodeIds.push(nodeId);
  const root = join(folder, 'claude-ops2');
  const cwd = join(root, 'project');
  await mkdir(cwd, { recursive: true });
  const nativeCwd = await realpath(cwd);
  const stamp = new Date().toISOString();
  const project = await prisma.project.create({ data: { id: `ops2-claude-project-${nodeId}`, name: 'ops2 claude project', createdAt: stamp, updatedAt: stamp } });
  projectIds.push(project.id);
  const location = await prisma.projectLocation.create({ data: {
    projectId: project.id, nodeId, path: cwd, status: 'verified', createdAt: stamp, updatedAt: stamp,
  } });
  let child = await spawnAgent(root, nodeId, token, cwd);

  const created = await owner.post('/api/v1/harness-sessions').send({ nodeId, locationId: location.id, harness: 'claude', commandId: 'claude-ops2-start' });
  expect(created.status).toBe(200);
  const sessionId = created.body.data.sessionId as string;
  const base = `/api/v1/harness-sessions/${encodeURIComponent(sessionId)}`;
  const receipt = (id: string) => owner.get(`${base}/commands/${id}`).then((response) => response.body.data);
  const detail = () => owner.get(`${base}?timeline=1&settings=1&permissions=1&workspace=1`).then((response) => response.body.data.snapshot);
  const command = (body: Record<string, unknown>) => owner.post(`${base}/commands`).send(body);
  const waitReceipt = async (id: string, status: string, timeout = 90_000) => {
    const deadline = Date.now() + timeout;
    let last: Record<string, unknown> = {};
    while (Date.now() < deadline) {
      last = await receipt(id);
      if (last.status === status || ['rejected', 'unknown', 'expired'].includes(String(last.status))) return last;
      await sleep(200);
    }
    return last;
  };
  const waitTurn = async (predicate: (turn: { id: string; status: string } | null | undefined) => boolean, timeout = 120_000) => {
    const deadline = Date.now() + timeout;
    let row = await detail();
    while (Date.now() < deadline) {
      row = await detail();
      if (predicate(row.view.turn)) return row;
      await sleep(200);
    }
    return row;
  };
  await waitReceipt('claude-ops2-start', 'accepted');
  let snapshot = await detail();
  for (let i = 0; i < 100 && !snapshot?.epoch; i += 1) { await sleep(200); snapshot = await detail(); }
  expect(snapshot.epoch).toBeGreaterThan(0);
  const threadId = snapshot.threadId;
  const outcome: Record<string, string> = {};
  const settings = snapshot.view.settings;
  const modes = settings?.permissionModes ?? [];

  // ---- native permission mode: acceptEdits must auto-approve a file write.
  if (modes.includes('acceptEdits')) {
    const configured = await command({ operation: 'configure', commandId: 'claude-ops2-mode', expectedEpoch: snapshot.epoch,
      expectedSettingsRevision: settings!.revision, changes: { permissionMode: 'acceptEdits' } });
    const modeReceipt = configured.status === 200 ? await waitReceipt('claude-ops2-mode', 'accepted') : { status: `http_${configured.status}`, error: configured.body?.error };
    const afterMode = await detail();
    const write = await command({ operation: 'send', commandId: 'claude-ops2-write', expectedEpoch: afterMode.epoch,
      text: 'Use the Write tool to create a file named claude-perm-mode.txt in the current project containing PERM_MODE_OK, then reply done.' });
    let approvalSeen = false;
    let done = afterMode;
    if (modeReceipt.status === 'accepted' && write.status === 200) {
      for (let i = 0; i < 200; i += 1) {
        done = await detail();
        if (done.view.approvals.length) { approvalSeen = true; break; }
        if (['completed', 'failed'].includes(done.view.turn?.status ?? '')) break;
        await sleep(200);
      }
      if (!approvalSeen && done.view.turn?.status === 'inProgress') done = await waitTurn((turn) => !!turn && ['completed', 'failed'].includes(turn.status), 120_000);
    }
    const fileName = join(nativeCwd, 'claude-perm-mode.txt');
    const wrote = await stat(fileName).then(() => true, () => false);
    outcome.permissionMode = modeReceipt.status === 'accepted' && afterMode.view.settings?.permissionMode === 'acceptEdits'
      && write.status === 200 && !approvalSeen && done.view.turn?.status === 'completed' && wrote
      ? 'acceptEdits: no approval, file written'
      : `receipt=${modeReceipt.status} mode=${afterMode.view.settings?.permissionMode} approval=${approvalSeen} turn=${done.view.turn?.status} file=${wrote}`;
    if (wrote) await rm(fileName, { force: true });
    snapshot = done;
  } else {
    outcome.permissionMode = `not offered: ${JSON.stringify(modes)}`;
  }

  // ---- unsupported operations are rejected locally, without a native dispatch.
  snapshot = await detail();
  const turnId = snapshot.view.turn?.id ?? 'ops2-no-turn';
  const beforeTurn = snapshot.view.turn?.id ?? null;
  const revision = snapshot.view.settings?.revision ?? 0;
  const unsupported: Array<[string, Record<string, unknown>]> = [
    ['steer', { operation: 'steer', commandId: 'claude-ops2-steer', expectedEpoch: snapshot.epoch, turnId, text: 'noop' }],
    ['rerun', { operation: 'rerun', commandId: 'claude-ops2-rerun', expectedEpoch: snapshot.epoch, turnId, text: 'noop' }],
    ['compact', { operation: 'compact', commandId: 'claude-ops2-compact', expectedEpoch: snapshot.epoch }],
    ['approvePlan', { operation: 'approvePlan', commandId: 'claude-ops2-plan', expectedEpoch: snapshot.epoch, turnId, expectedSettingsRevision: revision }],
    ['fork', { operation: 'fork', commandId: 'claude-ops2-fork', expectedEpoch: snapshot.epoch, turnId }],
  ];
  const rejected: string[] = [];
  const leaked: string[] = [];
  for (const [name, body] of unsupported) {
    const response = await command(body);
    if (response.status !== 200) { leaked.push(`${name}=http_${response.status}`); continue; }
    const row = await waitReceipt(String(body.commandId), 'accepted');
    if (row.status === 'rejected' && String(row.error ?? '').includes('本机不支持这个会话操作')) rejected.push(name);
    else leaked.push(`${name}=${row.status}:${String(row.error ?? '').slice(0, 30)}`);
  }
  const afterUnsupported = await detail();
  outcome.unsupported = rejected.length === unsupported.length && (afterUnsupported.view.turn?.id ?? null) === beforeTurn
    ? `rejected: ${rejected.join(',')}` : `rejected=${rejected.join(',')} leaked=${leaked.join(',')}`;

  // ---- missing native transcript must fail explicitly instead of creating an empty session.
  const transcript = transcriptPath(nativeCwd, threadId);
  const existed = await stat(transcript).then(() => true, () => false);
  expect(existed).toBe(true);
  child.kill('SIGTERM');
  await new Promise<void>((resolve) => { child.once('exit', () => resolve()); setTimeout(resolve, 3_000); });
  await rm(transcript, { force: true });
  child = await spawnAgent(root, nodeId, token, cwd);
  let missing: Record<string, unknown> = {};
  for (let i = 0; i < 150; i += 1) {
    const response = await owner.get(base);
    missing = response.body.data;
    if (missing.status === 'unavailable' && String(missing.error ?? '').includes('找不到 Claude Code 原会话')) break;
    await sleep(400);
  }
  const recreated = await stat(transcript).then(() => true, () => false);
  outcome.missingHistory = missing.status === 'unavailable' && String(missing.error ?? '').includes('找不到 Claude Code 原会话') && !recreated
    ? 'unavailable with explicit missing-session error, no empty transcript'
    : `status=${missing.status} error=${String(missing.error ?? '').slice(0, 60)} recreated=${recreated}`;

  console.log(JSON.stringify({ event: 'real-claude-ops2', version: '2.1.345', threadId, sessionId, modes, outcome }));
  expect(outcome.permissionMode).not.toContain('receipt=http');
  expect(outcome.unsupported).toContain('rejected:');
  expect(outcome.missingHistory).toContain('explicit missing-session error');
}, 600_000);
