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

// Opt-in real OpenCode 2.4.1 probe for the remaining 6.5 cases: project rule scope and the
// unknown/outcome-not-verified path. One isolated OPENCODE_DB, project-level opencode.json per
// project and a loopback proxy that can drop a prompt response after forwarding the request.
const real = process.env.DOVUN_REAL_OPENCODE_UNKNOWN === '1';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const children: ChildProcess[] = [];
let folder = '';
let origin = '';
let server: Server;
let service: ChildProcess | undefined;
let proxy: NetServer | undefined;
const proxySockets = new Set<Socket>();
let dropPromptResponse = false;

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'dovun-opencode-unknown-'));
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
  await prisma.harnessCommand.deleteMany({ where: { session: { nodeId: { startsWith: 'oc6-' } } } });
  await prisma.harnessSession.deleteMany({ where: { nodeId: { startsWith: 'oc6-' } } });
  await prisma.projectLocation.deleteMany({ where: { nodeId: { startsWith: 'oc6-' } } });
  await prisma.project.deleteMany({ where: { id: { startsWith: 'oc6-' } } });
  await prisma.agentNode.deleteMany({ where: { id: { startsWith: 'oc6-' } } });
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
    const text = await readFile(join(base, 'serve.log'), 'utf8').catch(() => '');
    const password = /password\s+(\S+)/.exec(text)?.[1];
    if (password) {
      const info = await fetch('http://127.0.0.1:4789/api/info', {
        headers: { authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64') },
      }).catch(() => null);
      if (info?.ok) return password;
    }
    await sleep(200);
  }
  throw new Error('OpenCode service did not start');
}

function startProxy(upstreamPort: number, listenPort: number): Promise<void> {
  proxy = createServer((client) => {
    const upstream = connect(upstreamPort, '127.0.0.1');
    proxySockets.add(client);
    proxySockets.add(upstream);
    let armed = false;
    let seen = '';
    client.on('data', (chunk) => {
      if (dropPromptResponse && !armed && seen.length < 8_192) {
        seen += chunk.toString('latin1');
        // The request is forwarded normally; only its response is lost below.
        if (/POST \/api\/session\/[^ ]+\/prompt/.test(seen)) { dropPromptResponse = false; armed = true; }
      }
      upstream.write(chunk);
    });
    upstream.on('data', (chunk) => {
      if (armed) {
        armed = false;
        // The native accepted the request; drop the response so the outcome is unknown.
        client.destroy();
        upstream.destroy();
        return;
      }
      client.write(chunk);
    });
    const close = () => { proxySockets.delete(client); proxySockets.delete(upstream); client.destroy(); upstream.destroy(); };
    client.on('error', close); upstream.on('error', close); client.on('close', close); upstream.on('close', close);
  });
  return new Promise((resolve, reject) => {
    proxy!.once('error', reject);
    proxy!.listen(listenPort, '127.0.0.1', () => resolve());
  });
}

async function spawnAgent(root: string, nodeId: string, token: string, cwd: string, env: Record<string, string>) {
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../test/final-result-node-agent-child.mjs', import.meta.url))], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: { ...process.env, ...env, DOVUN_CHILD_NODE_CONFIG: JSON.stringify({ server: origin, token, roots: [cwd], dataDir: join(root, 'agent') }) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  children.push(child);
  child.stderr?.on('data', (chunk) => process.stderr.write(`[oc6] ${chunk}`));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const row = await prisma.agentNode.findUnique({ where: { id: nodeId } });
    if (row?.lastSeenAt && supportsHarness(row, 'opencode')) return child;
    await sleep(100);
  }
  throw new Error('real OpenCode NodeAgent did not become ready');
}

async function openProject(label: string, permission: Record<string, string>, password: string) {
  const owner = ownerRequest(app);
  const paired = await owner.post('/api/nodes').send({ name: `oc6-${label}` });
  expect(paired.status).toBe(200);
  const rawId = paired.body.data.node.id as string;
  const nodeId = 'oc6-' + rawId;
  const token = paired.body.data.token as string;
  await prisma.agentNode.update({ where: { id: rawId }, data: { id: nodeId } });
  const root = join(folder, `oc6-${label}`);
  const cwd = join(root, 'project');
  await mkdir(cwd, { recursive: true });
  await writeFile(join(cwd, 'opencode.json'), JSON.stringify({
    '$schema': 'https://opencode.ai/config.json',
    model: 'opencode/deepseek-v4.1-flash',
    permission,
  }, null, 2) + '\n');
  const stamp = new Date().toISOString();
  const projectId = `oc6-project-${label}-${rawId}`;
  await prisma.project.create({ data: { id: projectId, name: `oc6 ${label}`, createdAt: stamp, updatedAt: stamp } });
  const location = await prisma.projectLocation.create({ data: { projectId, nodeId, path: cwd, status: 'verified', createdAt: stamp, updatedAt: stamp } });
  await spawnAgent(root, nodeId, token, cwd, { OPENCODE_SERVICE_URL: 'http://127.0.0.1:4790', OPENCODE_PASSWORD: password });
  const created = await owner.post('/api/v1/harness-sessions').send({ nodeId, locationId: location.id, harness: 'opencode', commandId: `oc6-${label}-start` });
  expect(created.status).toBe(200);
  const sessionId = created.body.data.sessionId as string;
  const base = `/api/v1/harness-sessions/${encodeURIComponent(sessionId)}`;
  const receipt = (id: string) => owner.get(`${base}/commands/${id}`).then((response) => response.body.data);
  const detail = () => owner.get(`${base}?timeline=1&settings=1&permissions=1`).then((response) => response.body.data.snapshot);
  const command = (body: Record<string, unknown>) => owner.post(`${base}/commands`).send(body);
  const waitReceipt = async (id: string, timeout = 90_000) => {
    const deadline = Date.now() + timeout;
    let last: Record<string, unknown> = {};
    while (Date.now() < deadline) {
      last = await receipt(id);
      if (last.status !== 'queued' && last.status !== 'dispatched') return last;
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
  const triggerRefresh = async () => {
    const { cookie } = await ownerSession(app);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 8_000);
    try {
      const response = await fetch(`${origin}${base}/events?timeline=1&settings=1&workspace=1&permissions=1&after=0:0`,
        { headers: { Cookie: cookie }, signal: abort.signal });
      const reader = response.body?.getReader();
      if (reader) { await reader.read(); void reader.cancel().catch(() => undefined); }
      return true;
    } catch { return false; } finally { clearTimeout(timer); abort.abort(); }
  };
  await waitReceipt(`oc6-${label}-start`, 60_000);
  let snapshot = await detail();
  for (let i = 0; i < 100 && !snapshot?.epoch; i += 1) { await sleep(200); snapshot = await detail(); }
  expect(snapshot.epoch).toBeGreaterThan(0);
  return { label, nodeId, token, cwd, sessionId, base, owner, receipt, detail, command, waitReceipt, waitTurn, triggerRefresh, threadId: snapshot.threadId };
}

async function nativeMessages(threadId: string, password: string) {
  const response = await fetch(`http://127.0.0.1:4789/api/session/${encodeURIComponent(threadId)}/message?limit=50`, {
    headers: { authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64') },
  });
  const text = await response.text();
  expect(response.ok, text).toBe(true);
  const payload = JSON.parse(text) as { data?: Array<Record<string, unknown>> };
  return payload.data ?? [];
}

it.runIf(real)('real OpenCode keeps project bash rules apart and reports an unknown outcome without resending', async () => {
  const password = await startOpenCode(folder);
  await startProxy(4789, 4790);
  const outcome: Record<string, string> = {};

  // ---- project rules: ask vs allow, same service, different synthetic projects.
  const asked = await openProject('ask', { bash: 'ask' }, password);
  const sentAsk = await asked.command({ operation: 'send', commandId: 'oc6-ask-send', expectedEpoch: (await asked.detail()).epoch,
    text: 'Run the shell command printf OC_RULE_ASK and reply with its output.' });
  let askedSnapshot = await asked.waitTurn((turn) => !!turn, 30_000);
  let approval: { id: string; options?: Array<{ id: string }> } | undefined;
  for (let i = 0; i < 150; i += 1) {
    askedSnapshot = await asked.detail();
    approval = askedSnapshot.view.approvals[0];
    if (approval || ['completed', 'failed'].includes(askedSnapshot.view.turn?.status ?? '')) break;
    await sleep(200);
  }
  let askOutcome = 'not_surfaced';
  if (approval) {
    const option = approval.options?.[0]?.id;
    const decision = option
      ? { operation: 'choosePermission', commandId: 'oc6-ask-choose', expectedEpoch: askedSnapshot.epoch, requestId: approval.id, optionId: option }
      : { operation: 'resolveApproval', commandId: 'oc6-ask-choose', expectedEpoch: askedSnapshot.epoch, requestId: approval.id, decision: 'accept' };
    const chosen = await asked.command(decision);
    if (chosen.status === 200) {
      const row = await asked.waitReceipt('oc6-ask-choose');
      if (row.status === 'accepted') {
        await asked.waitTurn((turn) => !!turn && ['completed', 'failed', 'interrupted'].includes(turn.status), 90_000);
        askOutcome = 'approval surfaced and accepted';
      }
    }
  }
  outcome.askRule = sentAsk.status === 200 ? askOutcome : `http_${sentAsk.status}`;

  const allowed = await openProject('allow', { bash: 'allow' }, password);
  const sentAllow = await allowed.command({ operation: 'send', commandId: 'oc6-allow-send', expectedEpoch: (await allowed.detail()).epoch,
    text: 'Run the shell command printf OC_RULE_ALLOW and reply with its output.' });
  let allowApproval = false;
  let allowSnapshot = await allowed.detail();
  for (let i = 0; i < 150; i += 1) {
    allowSnapshot = await allowed.detail();
    if (allowSnapshot.view.approvals.length) { allowApproval = true; break; }
    if (['completed', 'failed'].includes(allowSnapshot.view.turn?.status ?? '')) break;
    await sleep(200);
  }
  const allowText = allowSnapshot.view.messages.filter((message: { role: string }) => message.role === 'assistant').at(-1)?.text ?? '';
  outcome.allowRule = sentAllow.status === 200 && !allowApproval && allowSnapshot.view.turn?.status === 'completed'
    ? 'no approval, completed' : `approval=${allowApproval} turn=${allowSnapshot.view.turn?.status} text=${allowText.slice(0, 30)}`;

  // ---- unknown: the native accepts the prompt, the proxy drops the response.
  const unknown = await openProject('unknown', { bash: 'allow' }, password);
  dropPromptResponse = true;
  const sentUnknown = await unknown.command({ operation: 'send', commandId: 'oc6-unknown-send', expectedEpoch: (await unknown.detail()).epoch,
    text: 'Reply with the exact token OC_UNKNOWN_OK and nothing else.' });
  let unknownReceipt: Record<string, unknown> = {};
  let immediatelyAfter = await unknown.detail();
  for (let i = 0; i < 150; i += 1) {
    unknownReceipt = await Promise.resolve(unknown.receipt('oc6-unknown-send')).catch(() => ({}));
    immediatelyAfter = await unknown.detail();
    if (unknownReceipt.status === 'unknown' || unknownReceipt.status === 'rejected' || unknownReceipt.status === 'accepted') break;
    await sleep(200);
  }
  const nativeAfter = await nativeMessages(unknown.threadId, password);
  // Only the user prompt must exist once; the assistant reply also contains the token.
  const promptEchoes = nativeAfter.filter((row) => row.type === 'user' && JSON.stringify(row).includes('OC_UNKNOWN_OK')).length;

  // The connection loss reconnects the adapter; the native turn is adopted and can be queried.
  const nativeFinal = await nativeMessages(unknown.threadId, password);
  const nativeReply = nativeFinal.some((row) => row.type === 'assistant' && JSON.stringify(row).includes('OC_UNKNOWN_OK'));
  // The adapter lost the response and dropped its app; the controller must restore the session.
  // A query that shows the session again and accepts a new turn is the recovery path.
  const rowOf = () => unknown.owner.get(unknown.base).then((response) => response.body.data as Record<string, unknown>);
  let recovered = 'not_recovered';
  const recoveryTrace: string[] = [];
  // Library sessions are restored on demand; a client opening the timeline is the recovery gate.
  await unknown.triggerRefresh();
  let restored = false;
  for (let i = 0; i < 150; i += 1) {
    const row = await rowOf();
    const snapshot = row.snapshot as { epoch?: number; view?: { turn?: { status?: string } | null; messages?: Array<{ role?: string; text?: string }> } } | null;
    const turn = snapshot?.view?.turn;
    const text = snapshot?.view?.messages?.filter((message) => message.role === 'assistant').at(-1)?.text ?? '';
    if (i % 5 === 0) recoveryTrace.push(`${String(row.status)}:${snapshot?.epoch ?? '-'}:${turn?.status ?? '-'}:${String(row.error ?? '').slice(0, 30)}:${text.slice(0, 16)}`);
    if (row.status === 'ready' && snapshot && !turn && row.error == null) { restored = true; break; }
    if (text.includes('OC_UNKNOWN_OK')) { recovered = 'query shows the original reply'; break; }
    await sleep(400);
  }
  if (recovered !== 'not_recovered' || restored) {
    const current = await unknown.detail();
    const sent = current?.view.turn?.status === 'inProgress' ? { status: 409 } as const
      : await unknown.command({ operation: 'send', commandId: 'oc6-after-unknown', expectedEpoch: current!.epoch,
        text: 'Reply with the exact token OC_AFTER_UNKNOWN_OK and nothing else.' });
    if (sent.status === 200) {
      const follow = await unknown.waitReceipt('oc6-after-unknown', 90_000);
      if (follow.status === 'accepted') {
        const done = await unknown.waitTurn((turn) => !!turn && ['completed', 'failed'].includes(turn.status), 120_000);
        const text = done.view.messages.filter((message: { role: string }) => message.role === 'assistant').at(-1)?.text ?? '';
        if (done.view.turn?.status === 'completed' && text.includes('OC_AFTER_UNKNOWN_OK')) recovered = `${recovered === 'not_recovered' ? 'restored' : recovered}; follow-up completed`;
      }
    }
  }
  const nativeAfterRecovery = await nativeMessages(unknown.threadId, password);
  const originalEchoes = nativeAfterRecovery.filter((row) => row.type === 'user' && JSON.stringify(row).includes('OC_UNKNOWN_OK')).length;
  const nativeReplyAfter = nativeAfterRecovery.some((row) => row.type === 'assistant' && JSON.stringify(row).includes('OC_UNKNOWN_OK'));
  outcome.unknown = sentUnknown.status === 200 && String(unknownReceipt.status) === 'unknown'
    && immediatelyAfter.view.turn?.status !== 'failed' && immediatelyAfter.view.turn?.status !== 'completed'
    && promptEchoes === 1 && recovered !== 'not_recovered' && originalEchoes === 1
    ? `receipt=unknown, native accepted once, ${recovered}${nativeReplyAfter ? '' : ' (original native reply not produced later either)'}`
    : `send=${sentUnknown.status} receipt=${String(unknownReceipt.status)} view=${immediatelyAfter.view.turn?.status} echoes=${promptEchoes} nativeReply=${nativeReply}->${nativeReplyAfter} recovered=${recovered} originalEchoes=${originalEchoes} trace=${recoveryTrace.slice(-4).join('|')}`;

  // A normal session still works after the controlled drop.
  const later = await openProject('later', { bash: 'allow' }, password);
  const sentLater = await later.command({ operation: 'send', commandId: 'oc6-later-send', expectedEpoch: (await later.detail()).epoch,
    text: 'Reply with the exact token OC_LATER_OK and nothing else.' });
  const laterDone = await later.waitTurn((turn) => !!turn && ['completed', 'failed'].includes(turn.status), 120_000);
  outcome.afterDrop = sentLater.status === 200 && laterDone.view.turn?.status === 'completed'
    ? 'normal service still completes' : `send=${sentLater.status} turn=${laterDone.view.turn?.status}`;

  console.log(JSON.stringify({ event: 'real-opencode-unknown', version: '2.4.1', outcome }));
  expect(outcome.askRule).toContain('approval surfaced');
  expect(outcome.allowRule).toContain('no approval, completed');
  expect(outcome.unknown).toContain('receipt=unknown');
  expect(outcome.unknown).toMatch(/query shows the original reply|follow-up completed/);
  expect(outcome.afterDrop).toContain('still completes');
}, 900_000);
