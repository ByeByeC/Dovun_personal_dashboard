import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import supertest from 'supertest';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  mobileHarnessResponseSchema, mobileSessionGrantsSchema, type MobileSessionGrant,
} from './mobile-access/harness-protocol.js';
import {
  HARNESS_FEATURE, HARNESS_LIBRARY_FEATURE, HARNESS_RELAY_FEATURE, HARNESS_WORKSPACE_FEATURE,
  type HarnessLease, type HarnessSync, type HarnessView,
} from './node-agent/harness-protocol.js';
import { NODE_PROTOCOL_VERSION } from './node-agent/protocol.js';

vi.mock('dotenv', () => ({ default: { config() {} } }));
vi.mock('dotenv/config', () => ({}));

let home: string;
let server: Server;
let origin: string;
let workspaceId: string;
let app: typeof import('./app.js')['app'];
let prisma: typeof import('./infrastructure/prisma.js')['prisma'];
let mobile: typeof import('./mobile-access/desktop-harness.js');
const active: string[] = [];
const token = () => randomBytes(32).toString('hex');
const now = () => new Date().toISOString();
const read = () => ({ op: 'harness.read' });
const send = () => ({ op: 'harness.send', epoch: 1, seq: 1, turnId: null, text: 'continue here', requestId: randomUUID() });
const query = (commandId: string) => ({ op: 'harness.receipt', commandId });
const stop = { op: 'harness.stop', epoch: 1, seq: 2, turnId: 'current' };
const idle: HarnessView = {
  turn: null, messages: [{ id: 'm1', role: 'assistant', turnId: 't1', text: 'visible progress' }],
  approvals: [], error: 'private error', tools: [{ id: 'tool', turnId: 't1', kind: 'command',
    title: 'private command', output: 'private output', status: 'completed' }],
};
const running: HarnessView = {
  ...idle, turn: { id: 'current', status: 'inProgress' },
  approvals: [{ id: 'native-approval', kind: 'command', turnId: 'current', details: 'check files',
    canAccept: true, decisions: ['accept', 'acceptForSession', 'decline'] }],
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'dovun-mobile-harness-'));
  const env = {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, DOVUN_DATA_DIR: home,
    DATABASE_URL: 'file:' + join(home, 'harness.db').replaceAll('\\', '/'), CHECKPOINT_DISABLE: '1',
    DOVUN_SYNC_URL: '', DOVUN_SYNC_TOKEN: '', DOVUN_SERVER_MODE: '0', DOVUN_PACKAGED: '1',
    KNOWLEDGE_STORAGE_ROOT: join(home, 'blobs'),
  };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  execFileSync(process.execPath, ['--import', loader, fileURLToPath(new URL('./db-migrate.ts', import.meta.url))], {
    cwd: home, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env }, timeout: 60_000, stdio: 'pipe',
  });
  ({ prisma } = await import('./infrastructure/prisma.js'));
  mobile = await import('./mobile-access/desktop-harness.js');
  ({ app } = await import('./app.js'));
  const { syncWorkspaceIdentity } = await import('./application/sync-log.js');
  workspaceId = (await syncWorkspaceIdentity()).workspaceId;
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Loopback unavailable');
  origin = 'http://127.0.0.1:' + address.port;
}, 90_000);

afterEach(async () => {
  mobile.setMobileHarnessAuthorizer(undefined);
  await prisma.harnessSession.updateMany({ where: { id: { in: active.splice(0) } }, data: { archivedAt: now() } });
});
afterAll(async () => {
  if (server?.listening) {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  }
  await prisma?.$disconnect();
  vi.unstubAllEnvs();
  if (home) rmSync(home, { recursive: true, force: true });
});

async function fixture(library = false) {
  const { NodeService } = await import('./application/orchestration/nodes.js');
  const { node, token: secret } = await new NodeService().create({ name: 'Executor' }, origin);
  const nodeId = node.id;
  const headers = {
    Authorization: 'Node ' + secret, 'X-Dovun-Node-Features': HARNESS_FEATURE,
    'X-Dovun-Harness-Relay': HARNESS_RELAY_FEATURE,
    ...(library && { 'X-Dovun-Harness-Library': HARNESS_LIBRARY_FEATURE, 'X-Dovun-Harness-Workspace': HARNESS_WORKSPACE_FEATURE }),
  };
  async function lease(): Promise<HarnessLease | undefined> {
    const response = await supertest(app).post('/api/v1/node/lease').set(headers).send({
      capabilities: {
        protocol: NODE_PROTOCOL_VERSION, version: 'test', platform: 'test', providers: [],
        harnessSessions: HARNESS_FEATURE, allowedRoots: [],
        ...(library && { harnessLibrary: HARNESS_LIBRARY_FEATURE, harnessWorkspace: HARNESS_WORKSPACE_FEATURE, harnessKinds: ['codex'] }),
      }, activeJobIds: [], max: 0,
    });
    expect(response.status).toBe(200);
    return response.body.data.harness ?? response.body.data.harnesses?.[0];
  }
  await lease();
  const cwd = join(home, 'not-a-shared-root', nodeId);
  const location = await prisma.harnessDirectory.create({ data: { nodeId, path: cwd, name: 'Allowed project' } });
  const row = await prisma.harnessSession.create({ data: {
    nodeId, activeNodeId: nodeId, locationId: location.id, cwd, library, harness: 'codex',
    status: 'ready', epoch: 1, nativeTitle: 'Allowed thread', projectName: 'Allowed project',
    startCommandId: randomUUID(), threadId: randomUUID(), createdAt: now(), updatedAt: now(),
  } });
  active.push(row.id);
  async function sync(frame: HarnessSync) {
    const response = await supertest(app).post('/api/v1/node/harness-sessions/' + row.id + '/sync').set(headers).send(frame);
    expect(response.status).toBe(200);
  }
  const snapshot = (seq: number, view = idle, epoch = 1) =>
    sync({ type: 'snapshot', seq, epoch, view, threadId: row.threadId! });
  await snapshot(1);
  const option = (await mobile.availableMobileSessions()).find(item => item.id === row.id)!;
  expect(option).toMatchObject({ title: 'Allowed thread', projectName: 'Allowed project', nodeId, threadId: row.threadId });
  expect(JSON.stringify(option)).not.toContain(home);
  const grant: MobileSessionGrant = {
    id: row.id, nodeId, locationId: location.id, threadId: row.threadId!, binding: option.binding,
    send: true, stop: true, approve: true,
  };
  const device = { id: token(), browser: '04' + token() + token(), lastSeen: 0, revision: 1, lists: ['A'], sessions: [grant] };
  let revoked = false;
  const authorize = () => mobile.setMobileHarnessAuthorizer((digest, revision, scope, workspace) => !revoked &&
    workspace === workspaceId && revision === device.revision && digest === mobile.mobileHarnessDeviceDigest(workspaceId, device.id) &&
    device.sessions.some(value => Object.entries(scope).every(([key, field]) => value[key as keyof MobileSessionGrant] === field)));
  authorize();
  const call = async (input: object, valid = () => true, workspace = workspaceId) => {
    const raw = JSON.stringify({ v: 1, sessionId: row.id, requestId: randomUUID(), ...input });
    return mobileHarnessResponseSchema.parse(await mobile.mobileHarnessFrame(raw, device, valid, workspace));
  };
  const commands = () => prisma.harnessCommand.findMany({ where: { sessionId: row.id } });
  return { row, device, call, commands, sync, snapshot, lease, headers, authorize, revoke: () => { revoked = true; } };
}

it('only exposes authorized progress and never grants operations to a read-only or task-only device', async () => {
  const f = await fixture();
  const other = await fixture(true);
  f.authorize();
  const [grant] = f.device.sessions;
  f.device.sessions = [];
  expect(await f.call(read())).toMatchObject({ code: 'NOT_ALLOWED' });
  f.device.sessions = [{ ...grant, send: false, stop: false, approve: false }];
  const visible = await f.call(read());
  expect(visible).toMatchObject({ op: 'harness.state', status: 'idle', epoch: 1, seq: 1, sessionId: f.row.id,
    messages: [{ role: 'assistant', text: 'visible progress' }], approval: null });
  for (const privateField of ['private', home, f.row.nodeId, f.row.threadId!, other.row.id]) {
    expect(JSON.stringify(visible)).not.toContain(privateField);
  }
  expect(await f.call({ ...read(), sessionId: other.row.id })).toMatchObject({ code: 'NOT_ALLOWED' });
  expect(await f.call(send())).toMatchObject({ code: 'NOT_ALLOWED' });
  await f.snapshot(2, running);
  expect(await f.call(read())).toMatchObject({ approval: { details: '', accept: false, decline: false } });
  expect(await f.call(stop)).toMatchObject({ code: 'NOT_ALLOWED' });
  expect(await f.call({ ...stop, op: 'harness.approve', approvalId: 'native-approval', decision: 'accept' })).toMatchObject({ code: 'NOT_ALLOWED' });
  for (const input of [{ ...send(), attachments: [] }, { ...send(), op: 'harness.configure' }, { ...read(), nodeId: grant.nodeId },
    { ...stop, op: 'harness.approve', approvalId: 'a', decision: 'acceptForSession' }]) {
    expect(await f.call(input)).toEqual({ op: 'error', v: 1, requestId: null, code: 'INVALID_FRAME' });
  }
  expect(await f.commands()).toHaveLength(0);
});

it('checks the exact native directory, thread, node pairing and workspace with no shared-root fallback', async () => {
  const f = await fixture(true);
  const [grant] = f.device.sessions;
  expect(await mobile.validMobileSessions([grant])).toBe(true);
  expect(mobileSessionGrantsSchema.safeParse([grant, grant]).success).toBe(false);
  for (const field of ['nodeId', 'locationId', 'threadId', 'binding']) {
    expect(await mobile.validMobileSessions([{ ...grant, [field]: token() }])).toBe(false);
  }
  expect(await f.call(read(), () => true, randomUUID())).toMatchObject({ code: 'NOT_ALLOWED' });
  expect(await f.call(send(), () => false)).toMatchObject({ code: 'NOT_ALLOWED' });
  await prisma.syncState.create({ data: { id: 'local' } });
  try { expect(await f.call(send())).toMatchObject({ code: 'NOT_ALLOWED' }); }
  finally { await prisma.syncState.delete({ where: { id: 'local' } }); }
  const where = { id: grant.locationId };
  await prisma.harnessDirectory.update({ where, data: { path: join(home, 'different-project') } });
  expect(await f.call(read())).toMatchObject({ code: 'NOT_ALLOWED' });
  expect(await mobile.availableMobileSessions()).toEqual([]);
  await prisma.harnessDirectory.update({ where, data: { path: f.row.cwd! } });
  await prisma.agentNode.update({ where: { id: grant.nodeId }, data: { pairingRevision: { increment: 1 } } });
  expect(await f.call(read())).toMatchObject({ code: 'NOT_ALLOWED' });
  await prisma.agentNode.update({ where: { id: grant.nodeId }, data: { status: 'revoked' } });
  expect(await mobile.availableMobileSessions()).toEqual([]);
  expect(await f.commands()).toHaveLength(0);
});

it('submits text once, queries the same native receipt and never reveals it to a replaced device or scope', async () => {
  const f = await fixture();
  const action = send();
  const replies = await Promise.all([f.call(action), f.call(action)]);
  expect(replies[0]).toEqual(replies[1]);
  expect(replies[0]).toMatchObject({ op: 'harness.result', commandId: action.requestId, status: 'queued', epoch: 1, turnId: null });
  expect(await f.call({ ...action, text: 'substituted' })).toMatchObject({ code: 'REQUEST_ID_CONFLICT' });
  const assignment = await f.lease();
  expect(assignment).toMatchObject({ sessionId: f.row.id, threadId: f.row.threadId, commands: [
    { command: { operation: 'send', text: action.text, expectedEpoch: 1 } },
  ] });
  expect(await f.call(query(action.requestId))).toMatchObject({ status: 'dispatched' });
  const commandId = assignment!.commands[0].command.commandId;
  await f.sync({ type: 'receipt', commandId, status: 'accepted' });
  await f.snapshot(2, running);
  expect(await f.call(query(action.requestId))).toMatchObject({ status: 'accepted', turnId: null, epoch: 1 });
  expect(await f.call(action)).toMatchObject({ status: 'accepted' });
  const stored = await prisma.requestReceipt.findMany({ where: { requestId: action.requestId } });
  expect(stored).toHaveLength(1);
  for (const secret of [f.device.id, f.device.browser, action.text]) expect(JSON.stringify(stored)).not.toContain(secret);
  const previous = { ...f.device };
  f.device.id = token();
  expect(await f.call(query(action.requestId))).toMatchObject({ code: 'NOT_FOUND' });
  f.device.id = previous.id;
  f.device.revision++;
  expect(await f.call(query(action.requestId))).toMatchObject({ code: 'NOT_ALLOWED' });
  f.device.revision--;
  f.device.sessions = [{ ...previous.sessions[0], send: false }];
  expect(await f.call(query(action.requestId))).toMatchObject({ code: 'NOT_ALLOWED' });
  expect(await f.commands()).toHaveLength(1);
});

it('binds approval to a current turn, exact prompt and once-only native decision', async () => {
  const f = await fixture();
  await f.snapshot(2, running);
  const state = await f.call(read());
  if (state.op !== 'harness.state' || !state.approval) throw Error('Missing approval');
  const action = { ...stop, op: 'harness.approve', decision: 'accept', approvalId: state.approval.id };
  for (const invalid of [{ ...action, turnId: 'other' }, { ...action, epoch: 2 }, { ...action, seq: 1 }]) {
    expect(await f.call(invalid)).toMatchObject({ code: 'REVISION_CONFLICT' });
  }
  await f.snapshot(2, { ...running, approvals: [{ ...running.approvals[0], details: 'different command' }] });
  expect(await f.call(action)).toMatchObject({ code: 'REVISION_CONFLICT' });
  await f.snapshot(2, { ...running, approvals: [{ ...running.approvals[0], details: 'secret=hidden' }] });
  expect(await f.call(read())).toMatchObject({ approval: { details: '', accept: false, decline: false } });
  await f.snapshot(2, { ...running, approvals: [{ ...running.approvals[0], details: 'check files\n' + f.row.cwd }] });
  expect(await f.call(read())).toMatchObject({ approval: { details: 'check files\n.', accept: true } });
  await f.snapshot(2, running);
  expect(await f.call(action)).toMatchObject({ status: 'queued' });
  expect(await f.call({ ...action, decision: 'decline' })).toMatchObject({ code: 'REVISION_CONFLICT' });
  expect((await f.lease())?.commands).toMatchObject([{ command: { operation: 'resolveApproval',
    requestId: 'native-approval', decision: 'accept', expectedEpoch: 1 } }]);
  await f.snapshot(3, { ...running, approvals: [] });
  expect(await f.call({ ...action, seq: 3 })).toMatchObject({ code: 'REVISION_CONFLICT' });
  expect(await f.commands()).toHaveLength(1);
});

it('stops only a live turn and blocks stale commands before the executor lease', async () => {
  const f = await fixture();
  await f.snapshot(2, running);
  expect(await f.call({ ...stop, turnId: 'previous' })).toMatchObject({ code: 'REVISION_CONFLICT' });
  expect(await f.call(stop)).toMatchObject({ status: 'queued' });
  await f.snapshot(3, { ...running, turn: { id: 'new-turn', status: 'inProgress' } });
  expect((await f.lease())?.commands).toEqual([]);
  expect(await f.commands()).toMatchObject([{ status: 'rejected' }]);
  expect(await f.call({ ...stop, seq: 3, turnId: 'new-turn' })).toMatchObject({ status: 'queued' });
  expect((await f.lease())?.commands).toMatchObject([{ command: { operation: 'interrupt', turnId: 'new-turn' } }]);
});

it.each(['revoked', 'restarted', 'moved'])('never dispatches an unclaimed command after authority changed (%s)', async reason => {
  const f = await fixture(true);
  expect(await f.call(send())).toMatchObject({ status: 'queued' });
  if (reason === 'revoked') f.revoke();
  if (reason === 'restarted') mobile.setMobileHarnessAuthorizer(undefined);
  if (reason === 'moved') await prisma.harnessDirectory.update({
    where: { id: f.row.locationId }, data: { path: join(home, 'moved') },
  });
  expect((await f.lease())?.commands).toEqual([]);
  expect(await f.commands()).toMatchObject([{ status: 'rejected', dispatchedAt: null }]);
});

async function relayLease(f: Awaited<ReturnType<typeof fixture>>) {
  const socket = new WebSocket(origin.replace('http:', 'ws:') + '/api/v1/node/harness-relay', { headers: f.headers });
  try {
    const [data] = await once(socket, 'message', { signal: AbortSignal.timeout(4000) });
    const frame = JSON.parse(String(data));
    expect(frame).toMatchObject({ kind: 'lease', sessionId: f.row.id });
    return frame.body as HarnessLease;
  } finally { socket.terminate(); }
}

it('blocks an unclaimed command on the relay after revocation and leaves ordinary desktop commands usable', async () => {
  const f = await fixture(true);
  expect(await f.call(send())).toMatchObject({ status: 'queued' });
  f.revoke();
  const { queueHarnessCommand } = await import('./application/harness-sessions.js');
  const command = { operation: 'send', commandId: randomUUID(), expectedEpoch: 1, text: 'desktop' };
  await queueHarnessCommand(f.row.id, command);
  expect((await relayLease(f)).commands).toMatchObject([{ command }]);
  expect((await f.commands()).filter(row => row.commandId !== command.commandId)).toMatchObject([
    { status: 'rejected', dispatchedAt: null },
  ]);
});

it('guards actual relay delivery, suppresses retries after revocation and preserves the native result', async () => {
  const f = await fixture();
  const action = send();
  expect(await f.call(action)).toMatchObject({ status: 'queued' });
  const attached = await relayLease(f);
  expect(attached.commands).toMatchObject([{ command: { operation: 'send', text: action.text } }]);
  const commandId = attached.commands[0].command.commandId;
  await f.snapshot(2, running);
  f.revoke();
  expect((await relayLease(f)).commands).toEqual([]);
  expect(await f.call(query(action.requestId))).toMatchObject({ code: 'NOT_ALLOWED' });
  expect(await f.commands()).toMatchObject([{ status: 'unknown' }]);
  await f.sync({ type: 'receipt', commandId, status: 'accepted' });
  expect(await f.commands()).toMatchObject([{ status: 'accepted' }]);
  const { harnessProjection } = await import('./application/harness-sessions.js');
  expect(harnessProjection(f.row.id)).toMatchObject({ turn: { id: 'current', status: 'inProgress' } });
});
