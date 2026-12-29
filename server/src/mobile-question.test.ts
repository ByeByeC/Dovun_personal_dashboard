import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { expressMemoryHttp } from '../test/express-memory-http.mjs';

vi.mock('dotenv', () => ({ default: { config() {} } }));
vi.mock('dotenv/config', () => ({}));

const dir = mkdtempSync(join(tmpdir(), 'mobile-question-'));
const random = () => randomBytes(32).toString('hex');
const apiKey = random();
const phone = { id: random(), browser: '04' + random() + random(), revision: 1,
  lists: ['A', 'B', 'archived'], questionLists: ['A', 'archived'], lastSeen: 0 };
const stamp = '2026-12-01T00:00:00.000Z';
const question = 'Summarize the next step.';
const frame = (extra: Record<string, unknown> = {}) => JSON.stringify({
  v: 1, op: 'question.ask', requestId: randomUUID(), taskId: 'chosen', expectedRevision: 3, question, ...extra,
});
let ask: typeof import('./mobile-access/desktop-question.js')['questionMobileFrame'];
let prisma: typeof import('./infrastructure/prisma.js')['prisma'];
let settings: import('./application/settings.js').SettingsService;
let history: (taskId: string) => Promise<unknown[]>;
let workspace: string;
let endpoint: string;
let server: Server;
let behavior = 'ok';
let during: () => Promise<void>;
const observed: Array<{ authenticated: boolean; fields: string[]; roles: string[]; input: object; secret: boolean }> = [];

beforeAll(async () => {
  const env = {
    HOME: dir, APPDATA: dir, LOCALAPPDATA: dir, USERPROFILE: dir,
    DOVUN_DATA_DIR: dir, DATABASE_URL: 'file:' + join(dir, 'fixture.db').replaceAll('\\', '/'),
    KNOWLEDGE_STORAGE_ROOT: join(dir, 'blobs'), CHECKPOINT_DISABLE: '1',
    DOVUN_PACKAGED: '1', DOVUN_SERVER_MODE: '0', DOVUN_SYNC_URL: '', DOVUN_SYNC_TOKEN: '',
  };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  execFileSync(process.execPath, ['--import', loader, fileURLToPath(new URL('./db-migrate.ts', import.meta.url))], {
    cwd: dir, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env }, timeout: 60_000, stdio: 'pipe',
  });
  // Actual loopback Chat Completions SSE, with generated test credentials only.
  server = createServer(async (req, res) => {
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      const value = JSON.parse(body);
      observed.push({
        authenticated: req.method === 'POST' && req.url === '/v1/chat/completions' &&
          req.headers.authorization === 'Bearer ' + apiKey && value.model === 'local-test' && value.stream === true,
        fields: Object.keys(value).sort(),
        roles: value.messages.map((message: { role: string }) => message.role),
        input: JSON.parse(value.messages[1].content),
        secret: body.includes('must-stay-private') || body.includes(apiKey) || body.includes(phone.id),
      });
      await during();
      if (behavior === 'failure') return res.writeHead(503).end('must-stay-private');
      const delta = behavior === 'tool' ? { tool_calls: [
        { index: 0, id: 'action', type: 'function', function: { name: 'create_task', arguments: '{}' } },
      ] } : { content: behavior === 'oversize' ? 'x'.repeat(3001) : behavior === 'leak' ? apiKey : 'Synthetic answer' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] }) + '\n\n');
      res.end(behavior === 'partial' ? '' : 'data: [DONE]\n\n');
    } catch { res.writeHead(500).end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const bound = server.address();
  if (!bound || typeof bound === 'string') throw Error('No loopback server');
  endpoint = 'http://127.0.0.1:' + bound.port + '/v1';
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (url: string, options: RequestInit) => {
    if (url !== endpoint + '/chat/completions') throw Error('Unexpected network destination');
    return realFetch(url, { ...options, redirect: 'error' });
  });
  ({ prisma } = await import('./infrastructure/prisma.js'));
  ({ questionMobileFrame: ask } = await import('./mobile-access/desktop-question.js'));
  const { SettingsService } = await import('./application/settings.js');
  const { syncWorkspaceIdentity } = await import('./application/sync-log.js');
  const { registerDesktopLogin } = await import('./application/security.js');
  const { app } = await import('./app.js');
  settings = new SettingsService();
  workspace = (await syncWorkspaceIdentity()).workspaceId;
  const bootstrapToken = random();
  expect(registerDesktopLogin(bootstrapToken)).toBe(true);
  const auth = await expressMemoryHttp(app, 'POST', '/api/v1/auth/session', { bootstrapToken });
  const cookie = (auth.headers['set-cookie'] as string[])[0].split(';')[0];
  history = async taskId => {
    const reply = await expressMemoryHttp(app, 'GET', '/api/v1/desktop/tasks/' + taskId + '/question', undefined, { cookie });
    expect(reply.status).toBe(200);
    return reply.body.data.answers;
  };
  await prisma.topic.createMany({ data: [
    { id: 'A', name: 'Allowed', description: 'must-stay-private' },
    { id: 'B', name: 'Read only' },
    { id: 'archived', name: 'Archived', archivedAt: stamp },
    { id: 'inbox', name: 'Real topic named inbox' },
  ] });
  await prisma.task.createMany({ data: [
    { id: 'chosen', title: 'Current title', description: 'Chosen note', resultSummary: 'must-stay-private', revision: 3, topicId: 'A' },
    { id: 'deleted', title: 'must-stay-private', revision: 3, topicId: 'A', deletedAt: stamp },
    { id: 'other', title: 'must-stay-private', revision: 3, topicId: 'B' },
    { id: 'archived', title: 'must-stay-private', revision: 3, topicId: 'archived' },
    { id: 'fake-inbox', title: 'must-stay-private', revision: 3, topicId: 'inbox' },
    { id: 'real-inbox', title: 'Inbox', revision: 3 },
  ] });
  await prisma.material.create({ data: {
    id: 'doc', title: 'must-stay-private', taskId: 'chosen', topicId: 'A', kind: 'document', createdAt: stamp, updatedAt: stamp,
    versions: { create: { content: 'must-stay-private', revision: 1, contentHash: random(), createdAt: stamp } },
    taskLinks: { create: { taskId: 'chosen', createdBy: 'local-owner', manual: true, createdAt: stamp } },
  } });
}, 90_000);

beforeEach(async () => {
  observed.length = 0;
  behavior = 'ok';
  during = async () => {};
  await prisma.libraryAnswer.deleteMany();
  await prisma.requestReceipt.deleteMany();
  await prisma.appSetting.deleteMany();
  await settings.save({ baseUrl: endpoint, apiKey, model: 'local-test' }, async () => {});
});

afterAll(async () => {
  if (server?.listening) {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  }
  await prisma?.$disconnect();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const online = () => true;

test('requires a live independent question grant, current workspace, current revision and a visible task', async () => {
  for (const taskId of ['missing', 'deleted', 'archived', 'other', 'real-inbox']) {
    expect(await ask(frame({ taskId, includeNotes: true }), phone, online, workspace)).toMatchObject({ code: 'NOT_ALLOWED' });
  }
  const inbox = { ...phone, lists: ['inbox'], questionLists: ['inbox'] };
  expect(await ask(frame({ taskId: 'fake-inbox' }), inbox, online, workspace)).toMatchObject({ code: 'NOT_ALLOWED' });
  for (const grant of [{ ...phone, questionLists: [] }, { ...phone, lists: ['B'] }, { ...phone, questionLists: undefined }]) {
    expect(await ask(frame(), grant, online, workspace)).toMatchObject({ code: 'NOT_ALLOWED' });
  }
  expect(await ask(frame(), phone, () => false, workspace)).toMatchObject({ code: 'NOT_ALLOWED' });
  expect(await ask(frame(), phone, online, randomUUID())).toMatchObject({ code: 'NOT_ALLOWED' });
  expect(await ask(frame({ expectedRevision: 2, includeNotes: true }), phone, online, workspace)).toMatchObject({ code: 'REVISION_CONFLICT' });
  for (const extra of [{ title: 'override' }, { notes: 'override' }, { tools: [] }, { profileId: 'override' },
    { question: '' }, { question: 'x'.repeat(1001) }, { includeNotes: 'yes' }]) {
    expect(await ask(frame(extra), phone, online, workspace)).toMatchObject({ code: 'INVALID_FRAME' });
  }
  const binding = join(dir, 'sync-device.json');
  writeFileSync(binding, '{}');
  try { expect(await ask(frame(), phone, online, workspace)).toMatchObject({ code: 'NOT_ALLOWED' }); }
  finally { rmSync(binding); }
  expect(observed.length).toBe(0);
  expect(await prisma.requestReceipt.count()).toBe(0);
  expect(await ask(frame({ taskId: 'real-inbox' }), inbox, online, workspace)).toMatchObject({ op: 'question.result' });
});

test('sends exactly the selected title and question, including the current note only on explicit consent', async () => {
  for (const includeNotes of [undefined, false, true]) {
    const requestId = randomUUID();
    const answer = await ask(frame({ requestId, includeNotes }), phone, online, workspace);
    expect(answer).toEqual({ v: 1, op: 'question.result', taskId: 'chosen', requestId, answer: 'Synthetic answer' });
    expect(observed.at(-1)).toEqual({
      authenticated: true, fields: ['messages', 'model', 'stream', 'stream_options'], roles: ['system', 'user'],
      input: { title: 'Current title', question, ...(includeNotes ? { notes: 'Chosen note' } : {}) },
      secret: false,
    });
  }
  expect(observed.length).toBe(3);
  const { readMobileFrame } = await import('./mobile-access/desktop-read.js');
  const read = await readMobileFrame(JSON.stringify({ v: 1, op: 'task.read', taskId: 'chosen', requestId: randomUUID() }), phone);
  expect(read.op).toBe('task.result');
  expect(JSON.stringify(read)).not.toMatch(/Chosen note|Synthetic answer|must-stay-private/);
});

test('keeps one answer on the original desktop task and deduplicates concurrent sends and replays', async () => {
  const text = frame({ requestId: randomUUID() });
  const replies = await Promise.all([ask(text, phone, online, workspace), ask(text, phone, online, workspace)]);
  expect(replies.some(reply => reply.op === 'question.result')).toBe(true);
  expect(await ask(text, phone, online, workspace)).toMatchObject({ answer: 'Synthetic answer' });
  expect(await ask(JSON.stringify({ ...JSON.parse(text), question: 'different' }), phone, online, workspace)).toMatchObject({ code: 'NOT_ALLOWED' });
  expect(await ask(text, { ...phone, revision: 2 }, online, workspace)).toMatchObject({ code: 'NOT_ALLOWED' });
  expect(await ask(text, { ...phone, browser: '04' + random() + random() }, online, workspace)).toMatchObject({ code: 'NOT_ALLOWED' });
  expect(observed.length).toBe(1);
  await prisma.$disconnect();
  expect(await history('chosen')).toMatchObject([{ question, answer: 'Synthetic answer' }]);
  expect(await history('other')).toEqual([]);
  await prisma.syncWorkspace.update({ where: { id: 'workspace' }, data: { workspaceId: randomUUID() } });
  try {
    expect(await history('chosen')).toEqual([]);
    expect(await ask(text, phone, online, workspace)).toMatchObject({ code: 'NOT_ALLOWED' });
  } finally { await prisma.syncWorkspace.update({ where: { id: 'workspace' }, data: { workspaceId: workspace } }); }
});

test('does not fall back to unconfirmed subscriptions or transmit when the model is unavailable', async () => {
  await prisma.appSetting.deleteMany();
  expect(await ask(frame(), phone, online, workspace)).toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  const saved = await settings.saveProfile({
    source: 'kimi-code', name: 'Fixture', baseUrl: 'https://api.kimi.com/coding/v1',
    model: 'kimi-for-coding', apiKey: 'sk-kimi-' + random(),
  }, async () => { throw Error('Unexpected connection check'); });
  expect(await ask(frame(), phone, online, workspace)).toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  await settings.save({ baseUrl: endpoint, apiKey, model: 'local-test' }, async () => {});
  await settings.saveModelSelection('work', { source: 'kimi-code', profileId: saved.profiles[0].id });
  expect(await ask(frame(), phone, online, workspace)).toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  expect(observed.length).toBe(0);
});

test('rechecks live access and model configuration before dispatching any user content', async () => {
  const { SettingsService } = await import('./application/settings.js');
  const original = SettingsService.prototype.resolveAssistantTarget;
  const spy = vi.spyOn(SettingsService.prototype, 'resolveAssistantTarget');
  let live = true;
  try {
    spy.mockImplementationOnce(async function (this: typeof settings, identity) {
      const result = await original.call(this, identity);
      live = false;
      return result;
    });
    expect(await ask(frame({ includeNotes: true }), phone, () => live, workspace)).toMatchObject({ code: 'NOT_ALLOWED' });
    spy.mockImplementationOnce(async function (this: typeof settings, identity) {
      const result = await original.call(this, identity);
      await prisma.appSetting.deleteMany();
      return result;
    });
    expect(await ask(frame({ includeNotes: true }), phone, online, workspace)).toMatchObject({ code: 'MODEL_UNAVAILABLE' });
    expect(observed.length).toBe(0);
  } finally { spy.mockRestore(); }
});

test('does not dispatch, expose provider errors, accept partial output or automatically retry', async () => {
  const before = await prisma.task.count();
  for (behavior of ['tool', 'failure', 'partial', 'oversize', 'leak']) {
    const text = frame({ question: 'Execute a project command and approve it' });
    const count = observed.length;
    for (let i = 0; i < 2; i++) {
      const result = await ask(text, phone, online, workspace);
      expect(result.op === 'error' && result.code === 'QUESTION_FAILED').toBe(true);
    }
    expect(observed.length).toBe(count + 1);
  }
  expect(await prisma.task.count()).toBe(before);
  expect(await prisma.approval.count()).toBe(0);
  expect(await prisma.harnessCommand.count()).toBe(0);
  expect(await prisma.workRequest.count()).toBe(0);
  expect(await prisma.agentRun.count()).toBe(0);
  expect(await prisma.libraryAnswer.count()).toBe(0);
});

test('discards the answer when the grant is revoked or the task changes during the model turn', async () => {
  let live = true;
  during = async () => { live = false; };
  expect(await ask(frame(), phone, () => live, workspace)).toMatchObject({ code: 'NOT_ALLOWED' });
  during = async () => { await prisma.task.update({ where: { id: 'chosen' }, data: { revision: 4 } }); };
  try { expect(await ask(frame(), phone, online, workspace)).toMatchObject({ code: 'REVISION_CONFLICT' }); }
  finally { await prisma.task.update({ where: { id: 'chosen' }, data: { revision: 3 } }); }
  expect(await prisma.libraryAnswer.count()).toBe(0);
  expect(observed.length).toBe(2);
});
