import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, connect, type Server as NetServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { app } from './app.js';
import { prisma } from './infrastructure/prisma.js';
import ownerRequest, { ownerSession } from './test-auth.js';
import { supportsHarness } from './application/harness-sessions.js';

// Opt-in real OpenCode 2.4.1 probe for the remaining 6.5 cases: project rule scope and the
// unknown/outcome-not-verified path. One isolated OPENCODE_DB, project-level opencode.json per
// project and a loopback proxy that can drop a prompt response after forwarding the request.
const real = process.env.DOVUN_REAL_OPENCODE_CONCURRENCY === '1';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const children: ChildProcess[] = [];
let folder = '';
let origin = '';
let server: Server;
let service: ChildProcess | undefined;
let proxy: NetServer | undefined;
const proxySockets = new Set<Socket>();
let dropPromptResponse = false;
let dropPromptSession = '';
let replayEventSession = '';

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
    let replayed = false;
    let seen = '';
    client.on('data', (chunk) => {
      if ((dropPromptResponse || dropPromptSession) && !armed && seen.length < 8_192) {
        seen += chunk.toString('latin1');
        const match = /POST \/api\/session\/([^ /]+)\/prompt/.exec(seen);
        if (dropPromptResponse && /POST \/api\/session\/[^ ]+\/prompt/.test(seen)) { dropPromptResponse = false; armed = true; }
        else if (match && dropPromptSession && decodeURIComponent(match[1]) === dropPromptSession) { dropPromptSession = ''; armed = true; }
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
      const text = chunk.toString('latin1');
      if (!replayed && replayEventSession && text.includes('session.execution.succeeded') && text.includes(replayEventSession)) {
        replayed = true;
        setTimeout(() => { if (!client.destroyed) client.write(chunk); }, 1_200).unref?.();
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


async function prepareNativeProject(label: string, password: string) {
  const owner = ownerRequest(app);
  const paired = await owner.post('/api/nodes').send({ name: `oc6-${label}` });
  expect(paired.status).toBe(200);
  const rawId = paired.body.data.node.id as string;
  const nodeId = 'oc6-' + rawId;
  const token = paired.body.data.token as string;
  await prisma.agentNode.update({ where: { id: rawId }, data: { id: nodeId } });
  const root = join(folder, `oc6-${label}`);
  const rawCwd = join(root, 'project');
  await mkdir(rawCwd, { recursive: true });
  const cwd = await realpath(rawCwd);
  await writeFile(join(cwd, 'opencode.json'), JSON.stringify({
    '$schema': 'https://opencode.ai/config.json', model: 'opencode/deepseek-v4.1-flash', permission: { bash: 'allow' },
  }, null, 2) + '\n');
  const stamp = new Date().toISOString();
  const projectId = `oc6-project-${label}-${rawId}`;
  await prisma.project.create({ data: { id: projectId, name: `oc6 ${label}`, createdAt: stamp, updatedAt: stamp } });
  const location = await prisma.projectLocation.create({ data: { projectId, nodeId, path: cwd, status: 'verified', createdAt: stamp, updatedAt: stamp } });
  await spawnAgent(root, nodeId, token, cwd, { OPENCODE_SERVICE_URL: 'http://127.0.0.1:4790', OPENCODE_PASSWORD: password });
  return { owner, nodeId, locationId: location.id, cwd };
}

it.runIf(real)('real OpenCode runs concurrent projects, isolates a dropped session and imports an old native thread', async () => {
  const password = await startOpenCode(folder);
  await startProxy(4789, 4790);
  const auth = { 'content-type': 'application/json', authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64') };
  const out: Record<string, unknown> = {};
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  // ---- two projects run at the same time; drop only the allow session's prompt response.
  const asked = await openProject('conc-ask', { bash: 'ask' }, password);
  const allowed = await openProject('conc-allow', { bash: 'allow' }, password);
  dropPromptSession = allowed.threadId;
  const sentAsk = await asked.command({ operation: 'send', commandId: 'conc-ask-send', expectedEpoch: (await asked.detail()).epoch,
    text: 'Run the shell command printf CONC_ASK_OK and then reply with its output.' });
  const sentAllow = await allowed.command({ operation: 'send', commandId: 'conc-allow-send', expectedEpoch: (await allowed.detail()).epoch,
    text: 'Run the shell command printf CONC_ALLOW_OK and then reply with its output.' });
  let askSnapshot = await asked.detail();
  let approval: { id: string; options?: Array<{ id: string }> } | undefined;
  for (let i = 0; i < 150; i += 1) {
    askSnapshot = await asked.detail();
    approval = askSnapshot.view.approvals[0];
    if (approval || ['completed', 'failed'].includes(askSnapshot.view.turn?.status ?? '')) break;
    await sleep(200);
  }
  let askApproval = 'not_surfaced';
  if (approval) {
    const options = (approval as { options?: Array<{ id: string; scope?: string }> }).options ?? [];
    const option = (options.find((item) => item.scope !== 'deny') ?? options[0])?.id;
    const chosen = await asked.command(option
      ? { operation: 'choosePermission', commandId: 'conc-ask-choose', expectedEpoch: askSnapshot.epoch, requestId: approval.id, optionId: option }
      : { operation: 'resolveApproval', commandId: 'conc-ask-choose', expectedEpoch: askSnapshot.epoch, requestId: approval.id, decision: 'accept' });
    if (chosen.status === 200) {
      const ack = await asked.waitReceipt('conc-ask-choose');
      if (ack.status === 'accepted') askApproval = 'approved';
    }
  }
  const askDone = await asked.waitTurn((turn) => !!turn && ['completed', 'failed', 'interrupted'].includes(turn.status), 150_000);
  const askText = askDone.view.messages.filter((message: { role: string }) => message.role === 'assistant').at(-1)?.text ?? '';
  let allowReceipt: Record<string, unknown> = {};
  for (let i = 0; i < 150; i += 1) {
    allowReceipt = await Promise.resolve(allowed.receipt('conc-allow-send')).catch(() => ({}));
    if (!['queued', 'dispatched'].includes(String(allowReceipt.status))) break;
    await sleep(200);
  }
  const allowImmediately = await allowed.detail();
  const allowNative = await nativeMessages(allowed.threadId, password);
  const allowEchoes = allowNative.filter((row) => row.type === 'user' && JSON.stringify(row).includes('CONC_ALLOW_OK')).length;
  // The ask project completed while the allow project's response was lost; the allow native
  // service accepted the prompt once and will be re-read after the client refresh below.
  // The dropped session reattaches on a client refresh and does not resend the prompt.
  await allowed.triggerRefresh();
  let recovered = 'not_recovered';
  for (let i = 0; i < 150; i += 1) {
    const row = await allowed.owner.get(allowed.base);
    const snapshot = row.body.data.snapshot as { view?: { messages?: Array<{ role?: string; text?: string }> } } | null;
    const text = snapshot?.view?.messages?.filter((message) => message.role === 'assistant').at(-1)?.text ?? '';
    if (text.includes('CONC_ALLOW_OK')) { recovered = 'original reply visible'; break; }
    if (row.body.data.status === 'ready' && snapshot && !snapshot.view?.messages?.length) {
      const current = await allowed.detail();
      const sent = await allowed.command({ operation: 'send', commandId: 'conc-allow-after', expectedEpoch: current.epoch, text: 'Reply with CONC_ALLOW_AFTER_OK and nothing else.' });
      if (sent.status === 200) {
        const follow = await allowed.waitReceipt('conc-allow-after');
        if (follow.status === 'accepted') {
          const done = await allowed.waitTurn((turn) => !!turn && ['completed', 'failed'].includes(turn.status), 120_000);
          const textAfter = done.view.messages.filter((message: { role: string }) => message.role === 'assistant').at(-1)?.text ?? '';
          if (done.view.turn?.status === 'completed' && textAfter.includes('CONC_ALLOW_AFTER_OK')) recovered = 'follow-up completed';
        }
      }
      break;
    }
    await sleep(400);
  }
  const allowFinalNative = await nativeMessages(allowed.threadId, password);
  const allowFinalEchoes = allowFinalNative.filter((row) => row.type === 'user' && JSON.stringify(row).includes('CONC_ALLOW_OK')).length;
  out.reattach = { recovered, echoes: allowFinalEchoes };
  out.concurrent = {
    ask: sentAsk.status === 200 && askApproval === 'approved' && askDone.view.turn?.status === 'completed' && askText.includes('CONC_ASK_OK'),
    allow: sentAllow.status === 200 && recovered !== 'not_recovered' && allowFinalEchoes === 1,
    distinct: asked.threadId !== allowed.threadId && asked.sessionId !== allowed.sessionId,
    dropped: { status: String(allowReceipt.status), view: allowImmediately.view.turn?.status ?? null },
    detail: { askApproval, askTurn: askDone.view.turn?.status ?? null, askText: askText.slice(0, 40), threads: [asked.threadId, allowed.threadId] },
  };

  // ---- proxy replay of a real terminal event for the allow session.
  const replayProject = await openProject('replay', { bash: 'allow' }, password);
  replayEventSession = replayProject.threadId;
  const replaySend = await replayProject.command({ operation: 'send', commandId: 'replay-send', expectedEpoch: (await replayProject.detail()).epoch,
    text: 'Reply with REPLAY_OK and nothing else.' });
  const replayDone = await replayProject.waitTurn((turn) => !!turn && ['completed', 'failed'].includes(turn.status), 120_000);
  const beforeReplay = await nativeMessages(replayProject.threadId, password);
  await sleep(2_000);
  const afterReplay = await nativeMessages(replayProject.threadId, password);
  const replayText = replayDone.view.messages.filter((message: { role: string }) => message.role === 'assistant').at(-1)?.text ?? '';
  out.replay = {
    send: replaySend.status, turn: replayDone.view.turn?.status, text: replayText,
    messages: `${beforeReplay.length}->${afterReplay.length}`,
    commands: (await replayProject.owner.get(`${replayProject.base}/commands/replay-send`)).body.data.status,
  };

  // ---- an old native session, created before any Dovun row, then imported by the normal entry.
  const old = await prepareNativeProject('old', password);
  const created = await fetch('http://127.0.0.1:4789/api/session', { method: 'POST', headers: auth, body: JSON.stringify({ location: { directory: old.cwd } }) });
  const createdText = await created.text();
  expect(created.ok, createdText).toBe(true);
  const oldThread = String((JSON.parse(createdText) as { data?: { id?: string } }).data?.id ?? '');
  await fetch(`http://127.0.0.1:4789/api/session/${encodeURIComponent(oldThread)}/prompt`, {
    method: 'POST', headers: auth, body: JSON.stringify({ id: 'msg_' + randomUUID(), text: 'Reply with OLD_NATIVE_OK and nothing else.' }),
  });
  let oldNative: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 150; i += 1) {
    oldNative = await nativeMessages(oldThread, password);
    if (oldNative.some((row) => row.type === 'assistant' && JSON.stringify(row).includes('OLD_NATIVE_OK'))) break;
    await sleep(400);
  }
  // The normal project list is the catalog entry (native/index is the global library scan).
  let listed = false;
  for (let i = 0; i < 60; i += 1) {
    const catalog = await old.owner.post('/api/v1/harness-sessions/native').send({ nodeId: old.nodeId, locationId: old.locationId, harness: 'opencode' });
    const threads = (catalog.body.data as { threads?: Array<{ threadId: string }> })?.threads ?? [];
    if (threads.some((thread) => thread.threadId === oldThread)) { listed = true; break; }
    await sleep(500);
  }
  expect(listed, `old thread not in project catalog: ${oldThread}`).toBe(true);
  const opened = await old.owner.post('/api/v1/harness-sessions/native/open').send({ nodeId: old.nodeId, locationId: old.locationId, threadId: oldThread, harness: 'opencode' });
  expect(opened.status, opened.text).toBe(200);
  const importedBase = `/api/v1/harness-sessions/${encodeURIComponent(String(opened.body.data.sessionId))}`;
  const importedDetail = () => old.owner.get(`${importedBase}?timeline=1&settings=1&permissions=1`).then((response) => response.body.data.snapshot);
  const { cookie } = await ownerSession(app);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 10_000);
  try {
    const response = await fetch(`${origin}${importedBase}/events?timeline=1&settings=1&workspace=1&permissions=1&after=0:0`, { headers: { Cookie: cookie }, signal: abort.signal });
    const reader = response.body?.getReader();
    if (reader) { await reader.read().catch(() => undefined); void reader.cancel().catch(() => undefined); }
  } catch { /* the refresh still marks the imported session */ } finally { clearTimeout(timer); abort.abort(); }
  let imported = null as Awaited<ReturnType<typeof importedDetail>>;
  for (let i = 0; i < 120; i += 1) {
    imported = await importedDetail();
    if (imported) break;
    await sleep(400);
  }
  const oldCount = imported?.view.messages.filter((message: { role: string; text: string }) => message.role === 'assistant' && message.text.includes('OLD_NATIVE_OK')).length ?? 0;
  const importedTurnBefore = imported?.view.turn?.id ?? null;
  const importedSend = imported ? await old.owner.post(`${importedBase}/commands`).send({ operation: 'send', commandId: 'imported-send', expectedEpoch: imported.epoch, text: 'Reply with NEW_AFTER_IMPORT_OK and nothing else.' }) : null;
  let importedDone = imported;
  if (importedSend?.status === 200 && imported) {
    for (let i = 0; i < 300; i += 1) {
      const current = await importedDetail();
      if (current && current.view.turn?.id !== importedTurnBefore && current.view.turn?.status && ['completed', 'failed'].includes(current.view.turn.status)) { importedDone = current; break; }
      await sleep(400);
    }
  }
  const importedText = importedDone?.view.messages.filter((message: { role: string }) => message.role === 'assistant').at(-1)?.text ?? '';
  out.oldSession = {
    sameThread: imported?.threadId === oldThread, oldReplyCount: oldCount,
    newTurn: importedDone?.view.turn?.status ?? null, newText: importedText.includes('NEW_AFTER_IMPORT_OK') ? 'NEW_AFTER_IMPORT_OK' : importedText.slice(0, 40),
  };

  console.log(JSON.stringify({ event: 'real-opencode-concurrency', version: '2.4.1', outcome: out }));
  expect((out.concurrent as { ask: boolean }).ask).toBe(true);
  expect((out.concurrent as { allow: boolean }).allow).toBe(true);
  expect((out.concurrent as { distinct: boolean }).distinct).toBe(true);
  expect((out.concurrent as { dropped: { status: string } }).dropped.status).toBe('unknown');
  expect(JSON.stringify(out.reattach)).toMatch(/reply visible|follow-up completed/);
  expect((out.oldSession as { sameThread: boolean }).sameThread).toBe(true);
  expect((out.oldSession as { oldReplyCount: number }).oldReplyCount).toBe(1);
  expect((out.oldSession as { newTurn: string }).newTurn).toBe('completed');
}, 900_000);
