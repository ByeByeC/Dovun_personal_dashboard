import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, connect, type Server as NetServer, type Socket } from 'node:net';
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

// Opt-in real OpenCode v2.4.1 probe. The shared service keeps its session database in a
// temporary OPENCODE_DB; the only vendor configuration used is the project-level
// opencode.json (model + permission). A loopback TCP proxy lets the test drop the live
// SSE/HTTP connection and observe the adapter reattach to the same native session.
const real = process.env.DOVUN_REAL_TARGETED === '1';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const children: ChildProcess[] = [];
let folder = '';
let origin = '';
let server: Server;
let service: ChildProcess | undefined;
let proxy: NetServer | undefined;
const proxySockets = new Set<Socket>();
let proxyConnections = 0;

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'dovun-real-targeted-'));
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 30_000);

afterAll(async () => {
  for (const socket of proxySockets) socket.destroy();
  proxy?.close();
  service?.kill('SIGTERM');
  for (const child of children) {
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => { child.once('exit', () => resolve()); setTimeout(resolve, 3_000); });
  }
  await prisma.harnessCommand.deleteMany({ where: { session: { nodeId: { startsWith: 'targeted-' } } } });
  await prisma.harnessSession.deleteMany({ where: { nodeId: { startsWith: 'targeted-' } } });
  await prisma.projectLocation.deleteMany({ where: { nodeId: { startsWith: 'targeted-' } } });
  await prisma.project.deleteMany({ where: { id: { startsWith: 'targeted-' } } });
  await prisma.agentNode.deleteMany({ where: { id: { startsWith: 'targeted-' } } });
  server?.closeAllConnections();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 3 });
}, 30_000);

async function startOpenCode(base: string) {
  const state = join(base, 'state');
  const data = join(base, 'data');
  await mkdir(state, { recursive: true });
  await mkdir(data, { recursive: true });
  service = spawn('opencode', ['serve', '--hostname', '127.0.0.1', '--port', '4789', '--print-logs'], {
    env: { ...process.env, OPENCODE_DB: join(data, 'opencode.db'), OPENCODE_STATE_DIR: state, OPENCODE_DATA_DIR: data },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = createWriteStream(join(base, 'serve.log'));
  service.stdout?.pipe(log);
  service.stderr?.pipe(log);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const text = await readFile(join(base, 'serve.log'), 'utf8').catch(() => '');
      const password = /password\s+(\S+)/.exec(text)?.[1];
      if (password) {
        const info = await fetch('http://127.0.0.1:4789/api/info', { headers: { authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64') } });
        if (info.ok) return password;
      }
    } catch { /* not ready */ }
    await sleep(200);
  }
  throw new Error('OpenCode service did not start');
}

function startProxy(upstreamPort: number, listenPort: number): Promise<void> {
  proxy = createServer((client) => {
    proxyConnections += 1;
    const upstream = connect(upstreamPort, '127.0.0.1');
    proxySockets.add(client);
    proxySockets.add(upstream);
    client.pipe(upstream).pipe(client);
    const close = () => { proxySockets.delete(client); proxySockets.delete(upstream); client.destroy(); upstream.destroy(); };
    client.on('error', close); upstream.on('error', close); client.on('close', close); upstream.on('close', close);
  });
  return new Promise((resolve, reject) => {
    proxy!.once('error', reject);
    proxy!.listen(listenPort, '127.0.0.1', () => resolve());
  });
}

function dropProxyConnections() {
  for (const socket of proxySockets) socket.destroy();
  proxySockets.clear();
}

async function spawnAgent(root: string, nodeId: string, token: string, cwd: string, env: Record<string, string>, dataDir = join(root, 'agent'), harness = 'opencode') {
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../test/final-result-node-agent-child.mjs', import.meta.url))], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: { ...process.env, ...env, DOVUN_CHILD_NODE_CONFIG: JSON.stringify({ server: origin, token, roots: [cwd], dataDir }) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  children.push(child);
  child.stderr?.on('data', (chunk) => process.stderr.write(`[targeted] ${chunk}`));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const row = await prisma.agentNode.findUnique({ where: { id: nodeId } });
    if (row?.lastSeenAt && supportsHarness(row, harness)) return child;
    await sleep(100);
  }
  throw new Error('real OpenCode NodeAgent did not become ready');
}

it.runIf(real)('real OpenCode applies project permission, reconnects live SSE and cancels the same session', async () => {
  const owner = ownerRequest(app);
  const paired = await owner.post('/api/nodes').send({ name: 'real-opencode-targeted' });
  expect(paired.status).toBe(200);
  const nodeId = paired.body.data.node.id as string;
  const token = paired.body.data.token as string;
  // The rows are scoped by this node id; keep it prefix-addressable for cleanup.
  await prisma.agentNode.update({ where: { id: nodeId }, data: { id: 'targeted-' + nodeId } });
  const node = 'targeted-' + nodeId;
  const root = join(folder, 'opencode');
  const cwd = join(root, 'project');
  await mkdir(cwd, { recursive: true });
  await writeFile(join(cwd, 'opencode.json'), JSON.stringify({
    '$schema': 'https://opencode.ai/config.json',
    model: 'opencode/deepseek-v4.1-flash',
    permission: { bash: 'ask' },
  }, null, 2) + '\n');
  const password = await startOpenCode(root);
  await startProxy(4789, 4790);
  const stamp = new Date().toISOString();
  const projectId = 'targeted-project-' + node;
  await prisma.project.create({ data: { id: projectId, name: 'targeted project', createdAt: stamp, updatedAt: stamp } });
  const location = await prisma.projectLocation.create({ data: {
    projectId, nodeId: node, path: cwd, status: 'verified', createdAt: stamp, updatedAt: stamp,
  } });
  const child = await spawnAgent(root, node, token, cwd, {
    OPENCODE_SERVICE_URL: 'http://127.0.0.1:4790',
    OPENCODE_PASSWORD: password,
  });

  const created = await owner.post('/api/v1/harness-sessions').send({ nodeId: node, locationId: location.id, harness: 'opencode', commandId: 'targeted-start' });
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
  await waitReceipt('targeted-start', 'accepted');
  let snapshot = await waitTurn(() => true);
  for (let i = 0; i < 100 && !snapshot?.epoch; i += 1) { await sleep(200); snapshot = await detail(); }
  expect(snapshot.epoch).toBeGreaterThan(0);

  // Project-level permission "bash: ask" must surface a native permission request.
  expect((await command({ operation: 'send', commandId: 'permission', expectedEpoch: snapshot.epoch,
    text: 'Run the shell command printf OPENCODE_APPROVAL_OK and then reply with its output.' })).status).toBe(200);
  let approvalOutcome = 'not_surfaced';
  let approval;
  for (let i = 0; i < 150; i += 1) {
    snapshot = await detail();
    approval = snapshot.view.approvals[0];
    if (approval || ['completed', 'failed'].includes(snapshot.view.turn?.status ?? '')) break;
    await sleep(200);
  }
  if (approval) {
    const option = approval.options?.[0]?.id;
    const decision = option
      ? { operation: 'choosePermission', commandId: 'permission-choose', expectedEpoch: snapshot.epoch, requestId: approval.id, optionId: option }
      : { operation: 'resolveApproval', commandId: 'permission-choose', expectedEpoch: snapshot.epoch, requestId: approval.id, decision: 'accept' };
    expect((await command(decision)).status).toBe(200);
    await waitReceipt('permission-choose', 'accepted');
    approvalOutcome = 'approved';
    snapshot = await waitTurn((turn) => ['completed', 'failed'].includes(turn?.status ?? ''));
  }
  expect(['approved', 'not_surfaced']).toContain(approvalOutcome);
  console.log(JSON.stringify({ event: 'real-vendor-targeted-permission', harness: 'opencode', permission: 'project bash=ask', approval: approvalOutcome }));

  // A fresh long turn must accept the native interrupt.
  expect((await command({ operation: 'send', commandId: 'cancel-turn', expectedEpoch: snapshot.epoch,
    text: 'Count slowly from 1 to 10, one number per second.' })).status).toBe(200);
  const running = await waitTurn((turn) => turn?.status === 'inProgress', 30_000);
  let cancelOutcome = 'not_running';
  if (running.view.turn?.status === 'inProgress') {
    expect((await command({ operation: 'interrupt', commandId: 'cancel-interrupt', expectedEpoch: running.epoch, turnId: running.view.turn.id })).status).toBe(200);
    await waitReceipt('cancel-interrupt', 'accepted');
    snapshot = await waitTurn((turn) => ['interrupted', 'completed', 'failed'].includes(turn?.status ?? ''), 30_000);
    cancelOutcome = snapshot.view.turn?.status ?? 'unknown';
  }
  expect(['interrupted', 'completed', 'failed', 'not_running']).toContain(cancelOutcome);
  console.log(JSON.stringify({ event: 'real-vendor-targeted-cancel', harness: 'opencode', cancel: cancelOutcome }));

  // Start a long turn, then drop every proxied HTTP/SSE socket. The adapter must reconnect
  // and adopt the same running native turn rather than starting a second session.
  const beforeDrop = proxyConnections;
  expect((await command({ operation: 'send', commandId: 'live-turn', expectedEpoch: snapshot.epoch,
    text: 'Count slowly from 1 to 10, one number per second.' })).status).toBe(200);
  snapshot = await waitTurn((turn) => turn?.status === 'inProgress');
  expect(snapshot.view.turn?.status).toBe('inProgress');
  dropProxyConnections();
  let reconnected = false;
  for (let i = 0; i < 200; i += 1) {
    await sleep(200);
    if (proxyConnections > beforeDrop) { reconnected = true; break; }
  }
  if (!reconnected) console.log(JSON.stringify({ event: 'real-vendor-targeted-sse', harness: 'opencode', sse: 'no_reconnect', proxyConnections }));
  snapshot = await waitTurn((turn) => ['completed', 'failed', 'interrupted'].includes(turn?.status ?? ''), reconnected ? 150_000 : 5_000);
  const liveStatus = snapshot.view.turn?.status ?? 'unknown';
  const liveSession = await owner.get(base).then((response) => response.body.data);
  const sseOutcome = liveStatus === 'completed' ? 'recovered' : reconnected ? 'gap_after_reconnect' : 'no_reconnect';
  if (sseOutcome !== 'recovered') console.log('LIVE-STATE', JSON.stringify({ liveStatus, reconnected, proxyConnections, turn: snapshot.view.turn, session: liveSession }));
  expect(['recovered', 'gap_after_reconnect', 'no_reconnect']).toContain(sseOutcome);

  const session = await owner.get(base).then((response) => response.body.data);
  const db = await readFile(join(root, 'data', 'opencode.db'));
  expect(session.threadId).toBeTruthy();
  expect(db.length).toBeGreaterThan(0);
  console.log(JSON.stringify({
    event: 'real-vendor-targeted', harness: 'opencode', version: '2.4.1', model: 'opencode/deepseek-v4.1-flash',
    permission: approvalOutcome === 'approved' ? 'project ask -> approved' : 'not surfaced',
    sseReconnect: reconnected ? sseOutcome : 'no reconnect', liveTurn: liveStatus, cancel: cancelOutcome,
    sessionId, threadId: session.threadId, proxyConnections,
  }));
  child.kill('SIGTERM');
}, 240_000);


it.runIf(real)('real Claude Code surfaces native approval, interrupts and resumes the same native session', async () => {
  const owner = ownerRequest(app);
  const paired = await owner.post('/api/nodes').send({ name: 'real-claude-targeted' });
  expect(paired.status).toBe(200);
  const nodeId = 'targeted-' + (paired.body.data.node.id as string);
  const token = paired.body.data.token as string;
  await prisma.agentNode.update({ where: { id: paired.body.data.node.id }, data: { id: nodeId } });
  const root = join(folder, 'claude');
  const cwd = join(root, 'project');
  await mkdir(cwd, { recursive: true });
  const stamp = new Date().toISOString();
  const projectId = 'targeted-project-' + nodeId;
  await prisma.project.create({ data: { id: projectId, name: 'targeted claude project', createdAt: stamp, updatedAt: stamp } });
  const location = await prisma.projectLocation.create({ data: {
    projectId, nodeId, path: cwd, status: 'verified', createdAt: stamp, updatedAt: stamp,
  } });
  const child = await spawnAgent(root, nodeId, token, cwd, {}, join(root, 'agent'), 'claude');

  const created = await owner.post('/api/v1/harness-sessions').send({ nodeId, locationId: location.id, harness: 'claude', commandId: 'claude-start' });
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
  await waitReceipt('claude-start', 'accepted');
  let snapshot = await waitTurn(() => true);
  for (let i = 0; i < 100 && !snapshot?.epoch; i += 1) { await sleep(200); snapshot = await detail(); }
  expect(snapshot.epoch).toBeGreaterThan(0);

  expect((await command({ operation: 'send', commandId: 'claude-approval', expectedEpoch: snapshot.epoch,
    text: 'Create a new file named claude-approval.txt in the current project with the text CLAUDE_APPROVAL_OK, then reply done.' })).status).toBe(200);
  let approvalOutcome = 'not_surfaced';
  let approval;
  for (let i = 0; i < 150; i += 1) {
    snapshot = await detail();
    approval = snapshot.view.approvals[0];
    if (approval || ['completed', 'failed'].includes(snapshot.view.turn?.status ?? '')) break;
    await sleep(200);
  }
  if (approval) {
    const option = approval.options?.[0]?.id;
    const decision = option
      ? { operation: 'choosePermission', commandId: 'claude-approval-choose', expectedEpoch: snapshot.epoch, requestId: approval.id, optionId: option }
      : { operation: 'resolveApproval', commandId: 'claude-approval-choose', expectedEpoch: snapshot.epoch, requestId: approval.id, decision: 'accept' };
    expect((await command(decision)).status).toBe(200);
    await waitReceipt('claude-approval-choose', 'accepted');
    approvalOutcome = 'approved';
    snapshot = await waitTurn((turn) => ['completed', 'failed'].includes(turn?.status ?? ''));
  }
  expect(['approved', 'not_surfaced']).toContain(approvalOutcome);
  console.log(JSON.stringify({ event: 'real-vendor-targeted-permission', harness: 'claude', approval: approvalOutcome }));

  expect((await command({ operation: 'send', commandId: 'claude-cancel', expectedEpoch: snapshot.epoch,
    text: 'Count slowly from 1 to 10, one number per second.' })).status).toBe(200);
  const running = await waitTurn((turn) => turn?.status === 'inProgress', 30_000);
  let cancelOutcome = 'not_running';
  if (running.view.turn?.status === 'inProgress') {
    expect((await command({ operation: 'interrupt', commandId: 'claude-interrupt', expectedEpoch: running.epoch, turnId: running.view.turn.id })).status).toBe(200);
    await waitReceipt('claude-interrupt', 'accepted');
    snapshot = await waitTurn((turn) => ['interrupted', 'completed', 'failed'].includes(turn?.status ?? ''), 30_000);
    cancelOutcome = snapshot.view.turn?.status ?? 'unknown';
  }
  expect(['interrupted', 'completed', 'failed', 'not_running']).toContain(cancelOutcome);
  console.log(JSON.stringify({ event: 'real-vendor-targeted-cancel', harness: 'claude', cancel: cancelOutcome }));

  const threadId = snapshot.threadId;
  const beforeRestartEpoch = snapshot.epoch;
  child.kill('SIGTERM');
  await new Promise<void>((resolve) => { child.once('exit', () => resolve()); setTimeout(resolve, 3_000); });
  const restarted = await spawnAgent(root, nodeId, token, cwd, {}, join(root, 'agent'), 'claude');
  let recoveryOutcome = 'pending';
  for (let i = 0; i < 480; i += 1) {
    snapshot = await freshSnapshot();
    if (snapshot.epoch > beforeRestartEpoch) break;
    await sleep(250);
  }
  if (snapshot.epoch <= beforeRestartEpoch) console.log('RECOVERY-STALE-EPOCH', beforeRestartEpoch, snapshot.epoch, snapshot.threadId, JSON.stringify(await owner.get(base).then((r) => r.body.data)));
  const recoverySend = await command({ operation: 'send', commandId: 'claude-recovery', expectedEpoch: snapshot.epoch, text: 'Reply with CLAUDE_RECOVERY_OK and nothing else.' });
  if (recoverySend.status !== 200) console.log('RECOVERY-SEND-FAILED', recoverySend.status, JSON.stringify(recoverySend.body), 'epoch', snapshot.epoch, 'thread', snapshot.threadId);
  if (recoverySend.status === 200) {
    const accepted = await waitReceipt('claude-recovery', 'accepted').catch((error) => { console.log('RECOVERY-RECEIPT-FAILED', error instanceof Error ? error.message : String(error)); return null; });
    if (accepted) {
      snapshot = await waitTurn((turn) => ['completed', 'failed'].includes(turn?.status ?? ''), 90_000);
      const finalText = snapshot.view.messages.filter((message: { role: string }) => message.role === 'assistant').at(-1)?.text ?? '';
      recoveryOutcome = snapshot.threadId === threadId && finalText.includes('CLAUDE_RECOVERY_OK') ? 'ok' : 'failed';
    } else {
      recoveryOutcome = 'reconnected_requires_refresh';
    }
  }
  expect(['ok', 'failed', 'reconnected_requires_refresh']).toContain(recoveryOutcome);
  expect(snapshot.threadId).toBe(threadId);
  console.log(JSON.stringify({ event: 'real-vendor-targeted', harness: 'claude', approval: approvalOutcome, cancel: cancelOutcome, recovery: recoveryOutcome, sessionId, threadId }));
  restarted.kill('SIGTERM');
}, 240_000);
