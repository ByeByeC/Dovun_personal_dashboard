import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { mobileResponseSchema, type MobileResponse } from './mobile-access/protocol.js';
import type { Device } from './mobile-access/trust-store.js';

vi.mock('dotenv', () => ({ default: { config() {} } }));
vi.mock('dotenv/config', () => ({}));

type Grant = Readonly<Device> & { writeLists?: string[] };
const token = () => randomBytes(32).toString('hex');
const device: Device = { id: token(), browser: '04' + token() + token(), lists: ['A'], revision: 1, lastSeen: 0 };
const writable = (...lists: string[]): Grant => ({ ...device, lists, writeLists: lists });
const stamp = '2026-12-01T00:00:00.000Z';
let data: string;
let workspaceId: string;
let prisma: typeof import('./infrastructure/prisma.js')['prisma'];
let writeMobileFrame: typeof import('./mobile-access/desktop-write.js')['writeMobileFrame'];
let workspaceEvents: typeof import('./application/workspace-events.js')['workspaceEvents'];

beforeAll(async () => {
  data = mkdtempSync(join(tmpdir(), 'dovun-mobile-write-'));
  const env = {
    HOME: data, APPDATA: data, LOCALAPPDATA: data, USERPROFILE: data,
    DOVUN_DATA_DIR: data, DATABASE_URL: 'file:' + join(data, 'mobile.db').replaceAll('\\', '/'),
    CHECKPOINT_DISABLE: '1', KNOWLEDGE_STORAGE_ROOT: join(data, 'blobs'),
    DOVUN_PACKAGED: '1', DOVUN_SERVER_MODE: '0', DOVUN_SYNC_URL: '', DOVUN_SYNC_TOKEN: '',
  };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  execFileSync(process.execPath, ['--import', loader, fileURLToPath(new URL('./db-migrate.ts', import.meta.url))], {
    cwd: data, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env },
    timeout: 60_000, stdio: 'pipe',
  });
  ({ prisma } = await import('./infrastructure/prisma.js'));
  ({ writeMobileFrame } = await import('./mobile-access/desktop-write.js'));
  ({ workspaceEvents } = await import('./application/workspace-events.js'));
  const { syncWorkspaceIdentity } = await import('./application/sync-log.js');
  workspaceId = (await syncWorkspaceIdentity()).workspaceId;
  await prisma.topic.createMany({ data: [
    { id: 'A', name: 'Alpha' }, { id: 'B', name: 'Beta' }, { id: 'inbox', name: 'Not the inbox' },
    { id: 'archived', name: 'Archive', archivedAt: stamp },
  ] });
  await prisma.task.createMany({ data: [
    { id: 'private', topicId: 'B', title: 'other list' },
    { id: 'deleted', topicId: 'A', title: 'recycled', deletedAt: stamp },
    { id: 'old', topicId: 'archived', title: 'archived' },
    { id: 'collision', topicId: 'inbox', title: 'not in inbox' },
    { id: 'recurring', topicId: 'A', title: 'recurring', recurrenceRule: '{"unit":"day","step":1}' },
    { id: 'parent', topicId: 'A', title: 'parent' },
    { id: 'child', topicId: 'A', title: 'child', parentId: 'parent' },
  ] });
}, 90_000);

afterAll(async () => {
  await prisma?.$disconnect();
  vi.unstubAllEnvs();
  if (data) rmSync(data, { recursive: true, force: true });
});

const create = (listId = 'A', title = 'mobile note') => ({ action: 'create', listId, title });
const complete = (taskId: string, expectedRevision = 1) => ({ action: 'complete', taskId, expectedRevision });
const submit = (command: unknown, requestId: string = randomUUID()) => ({ v: 1, op: 'task.submit', requestId, command });
const lookup = (submissionId: string) => ({ v: 1, op: 'receipt.read', requestId: randomUUID(), submissionId });
async function send(frame: object, grant = writable('A'), valid = () => true, workspace = workspaceId) {
  return mobileResponseSchema.parse(await writeMobileFrame(JSON.stringify(frame), grant, valid, workspace));
}
function applied(response: MobileResponse) {
  expect(response.op).toBe('receipt.result');
  if (response.op !== 'receipt.result') throw Error('Expected a mobile receipt');
  return response;
}
async function counts() {
  return Promise.all([
    prisma.task.count(), prisma.taskTopicAssignment.count(), prisma.changeRecord.count(),
    prisma.syncOp.count(), prisma.requestReceipt.count(),
  ]);
}

it('defaults to read-only, requires both scopes and refuses non-task actions or injected fields', async () => {
  const before = await counts();
  for (const grant of [device, writable(), { ...device, writeLists: ['B'] }]) {
    for (const list of ['A', 'B']) expect(await send(submit(create(list)), grant)).toMatchObject({ code: 'NOT_ALLOWED' });
    expect(await send(lookup(randomUUID()), grant)).toMatchObject({ code: 'NOT_ALLOWED' });
  }
  for (const list of ['B', 'inbox', 'archived', 'missing']) {
    const grant = ['B', 'inbox'].includes(list) ? writable('A') : writable(list);
    expect(await send(submit(create(list)), grant)).toMatchObject({ code: 'NOT_ALLOWED' });
  }
  expect(await send({ v: 1, op: 'task.read', requestId: randomUUID(), taskId: 'private' })).toMatchObject({ code: 'NOT_ALLOWED' });
  for (const command of [
    { ...create(), actor: 'owner' }, { ...create(), topicId: 'B' }, { ...complete('parent'), completeChildren: true },
    { action: 'delete', taskId: 'private' }, { action: 'approval.accept' },
  ]) expect(await send(submit(command))).toEqual({ v: 1, op: 'error', code: 'INVALID_FRAME', requestId: null });
  expect(await counts()).toEqual(before);
});

it('commits concurrent retries once, recovers lost replies and rejects a reused ID with changed content', async () => {
  const title = 'confidential-' + token();
  const frame = submit(create('A', title));
  const changed = vi.fn();
  workspaceEvents.on('change', changed);
  try {
    const replies = await Promise.all(Array.from({ length: 5 }, () => send(frame)));
    const first = applied(replies[0]);
    const { taskId, submissionId } = first;
    expect(first).toEqual({ v: 1, op: 'receipt.result', submissionId: frame.requestId, requestId: frame.requestId, taskId, revision: 1 });
    for (const reply of replies) expect(reply).toEqual(first);
    const check = lookup(submissionId);
    expect(await send(check)).toEqual({ ...first, requestId: check.requestId });
    expect(await send(lookup(randomUUID()))).toMatchObject({ code: 'NOT_FOUND' });
    expect(await send(submit(create('A', title + '!'), submissionId))).toMatchObject({ code: 'REQUEST_ID_CONFLICT' });
    expect(await send(submit(complete(taskId), submissionId))).toMatchObject({ code: 'REQUEST_ID_CONFLICT' });
    expect(await prisma.task.findMany({ where: { title } })).toMatchObject([{ id: taskId, status: 'todo', topicId: 'A' }]);
    expect(await prisma.taskTopicAssignment.count({ where: { taskId } })).toBe(1);
    const history = await prisma.changeRecord.findMany({ where: { entityId: taskId } });
    expect(history).toMatchObject([{ actorId: expect.stringMatching(/^mobile:/), requestId: submissionId, operation: 'create' }]);
    const rows = await prisma.requestReceipt.findMany({ where: { requestId: submissionId } });
    expect(rows).toMatchObject([{ actorId: history[0].actorId }]);
    for (const secret of [title, device.id, device.browser]) expect(JSON.stringify(rows)).not.toContain(secret);
    expect(await prisma.syncOp.count({ where: { entityId: taskId } })).toBe(1);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalledWith({
      kind: 'applied', changeId: history[0].id, affectedTaskIds: [taskId], syncSeq: expect.any(Number),
    });
  } finally { workspaceEvents.off('change', changed); }
});

it('completes a scheduled task once at the expected revision without changing its list, schedule or neighbours', async () => {
  const fields = {
    id: 'scheduled', topicId: 'A', title: 'work', description: 'private notes',
    dueDate: '2026-12-20', scheduledStart: '2026-12-20T10:00', scheduledEnd: '2026-12-20T10:30',
  };
  const other = await prisma.task.findUniqueOrThrow({ where: { id: 'private' } });
  const task = await prisma.task.create({ data: { ...fields, status: 'doing', revision: 2 } });
  expect(await send(submit(complete(task.id)))).toMatchObject({ code: 'REVISION_CONFLICT' });
  expect(await prisma.task.findUnique({ where: { id: task.id } })).toEqual(task);
  const frame = submit(complete(task.id, task.revision));
  const first = applied(await send(frame));
  expect(first).toMatchObject({ taskId: task.id, revision: 3 });
  expect(await send(frame)).toEqual(first);
  for (const revision of [2, 3]) {
    expect(await send(submit(complete(task.id, revision)))).toMatchObject({ code: 'REVISION_CONFLICT' });
  }
  expect(await prisma.task.findUnique({ where: { id: task.id } })).toMatchObject({
    ...fields, status: 'done', revision: 3, completedAt: expect.any(String),
  });
  expect(await prisma.changeRecord.count({ where: { entityId: task.id } })).toBe(1);
  expect(await prisma.task.findUnique({ where: { id: other.id } })).toEqual(other);
});

it('resolves an inbox create then complete on the original row and returns the first revision on replay', async () => {
  const inbox = writable('inbox');
  const frame = submit(create('inbox'));
  const first = applied(await send(frame, inbox));
  const second = applied(await send(submit(complete(first.taskId, first.revision)), inbox));
  expect(second).toMatchObject({ taskId: first.taskId, revision: 2 });
  expect(await send(frame, inbox)).toEqual(first);
  expect(await prisma.task.findMany({ where: { topicId: null } })).toMatchObject([{ id: first.taskId, status: 'done', revision: 2 }]);
});

it('serializes different submissions racing to complete the same revision and receipts only the winner', async () => {
  const task = await prisma.task.create({ data: { topicId: 'A', title: 'concurrent' } });
  const steps = [submit(complete(task.id)), submit(complete(task.id))];
  const results = await Promise.all(steps.map(frame => send(frame)));
  const winner = applied(results[0]);
  expect(results[1]).toMatchObject({ code: 'REVISION_CONFLICT' });
  expect(await send(lookup(steps[1].requestId))).toMatchObject({ code: 'NOT_FOUND' });
  expect(await prisma.changeRecord.findMany({ where: { entityId: task.id } })).toMatchObject([{ requestId: winner.requestId }]);
  expect(await prisma.task.findUnique({ where: { id: task.id } })).toMatchObject({ status: 'done', revision: 2 });
});

it('cannot touch deleted, archived or foreign tasks, silently complete children, update parents or create a successor', async () => {
  const before = await counts();
  const tasks = await prisma.task.findMany({ orderBy: { id: 'asc' } });
  for (const id of ['private', 'missing', 'deleted', 'old', 'collision', 'recurring', 'parent', 'child']) {
    const frame = submit(complete(id));
    expect(await send(frame, writable('A', 'archived', 'inbox'))).toEqual({
      v: 1, op: 'error', requestId: frame.requestId, code: 'NOT_ALLOWED',
    });
  }
  expect(await prisma.task.findMany({ orderBy: { id: 'asc' } })).toEqual(tasks);
  expect(await counts()).toEqual(before);
});

it('revalidates the device, authorization, workspace, and Hub state on every receipt read and replay', async () => {
  const frame = submit(create());
  const first = applied(await send(frame));
  const check = lookup(first.submissionId);
  const before = await counts();
  expect(await send(check, { ...writable('A'), id: token() })).toMatchObject({ code: 'NOT_FOUND' });
  for (const step of [frame, check, submit(create())]) {
    expect(await send(step, writable('A'), () => false)).toMatchObject({ code: 'NOT_ALLOWED' });
    expect(await send(step, writable('A'), () => true, randomUUID())).toMatchObject({ code: 'NOT_ALLOWED' });
    await prisma.syncState.create({ data: { id: 'local', baselineReady: false } });
    try { expect(await send(step)).toMatchObject({ code: 'NOT_ALLOWED' }); }
    finally { await prisma.syncState.delete({ where: { id: 'local' } }); }
  }
  for (const grant of [
    { ...writable('A'), browser: '04' + token() + token() }, { ...writable('A'), revision: 2 },
    { ...writable('A', 'B'), writeLists: ['B'] }, { ...writable('A', 'B'), lists: ['B'] },
  ]) {
    for (const step of [frame, check]) expect(await send(step, grant)).toMatchObject({ code: 'NOT_ALLOWED' });
  }
  expect(await counts()).toEqual(before);
});

it('hides old receipts if the original task moves, is deleted, or its list is archived', async () => {
  const grant = writable('A', 'B', 'temporary');
  await prisma.topic.create({ data: { id: 'temporary', name: 'temporary' } });
  for (const change of ['move', 'delete', 'archive']) {
    const frame = submit(create('temporary'));
    const first = applied(await send(frame, grant));
    const where = { id: first.taskId };
    if (change === 'move') await prisma.task.update({ where, data: { topicId: 'B', revision: 2 } });
    if (change === 'delete') await prisma.task.update({ where, data: { deletedAt: stamp, revision: 2 } });
    if (change === 'archive') await prisma.topic.update({ where: { id: 'temporary' }, data: { archivedAt: stamp } });
    const before = await counts();
    for (const step of [frame, lookup(first.submissionId)]) {
      expect(await send(step, grant)).toEqual({ v: 1, op: 'error', requestId: step.requestId, code: 'NOT_ALLOWED' });
    }
    expect(await counts()).toEqual(before);
  }
});

it('rolls back tasks, assignments, changes, sync operations and receipts on revocation during the write', async () => {
  const frame = submit(create());
  const before = await counts();
  const commands = await import('./application/commands.js');
  const execute = commands.executeInTransaction;
  let revoked = false;
  const hook = vi.spyOn(commands, 'executeInTransaction').mockImplementationOnce(async (...args) => {
    expect(args[1]).toMatchObject({ kind: 'internal', topicIds: ['A'], includeInbox: false, autoActions: [] });
    const result = await execute(...args);
    revoked = true; // SQL has already executed inside the real SQLite transaction.
    return result;
  });
  const changed = vi.fn();
  workspaceEvents.on('change', changed);
  try {
    expect(await send(frame, writable('A'), () => !revoked)).toMatchObject({ code: 'NOT_ALLOWED' });
    expect(revoked).toBe(true);
    expect(changed).not.toHaveBeenCalled();
    expect(await counts()).toEqual(before);
    expect(await send(lookup(frame.requestId))).toMatchObject({ code: 'NOT_FOUND' });
  } finally {
    workspaceEvents.off('change', changed);
    hook.mockRestore();
  }
});

it('rechecks a queued request after a disconnect before task execution', async () => {
  const commands = await import('./application/commands.js');
  const before = await counts();
  const execute = vi.spyOn(commands, 'executeInTransaction');
  try {
    let connected = true;
    const previous = commands.runSerializedCommand(async () => { connected = false; });
    const pending = send(submit(create()), writable('A'), () => connected);
    await previous;
    expect(await pending).toMatchObject({ code: 'NOT_ALLOWED' });
    expect(execute).not.toHaveBeenCalled();
    expect(await counts()).toEqual(before);
  } finally { execute.mockRestore(); }
});

it('recovers a committed task after the connection drops before delivery, without creating another task or sync device', async () => {
  const title = 'interrupted-' + token();
  const frame = submit(create('A', title));
  let connected = true;
  const disconnect = () => { connected = false; };
  workspaceEvents.once('change', disconnect);
  try {
    expect(await send(frame, writable('A'), () => connected)).toMatchObject({ code: 'NOT_ALLOWED' });
    expect(connected).toBe(false);
    await prisma.$disconnect();
    const query = lookup(frame.requestId);
    const saved = applied(await send(query));
    expect(saved).toMatchObject({ submissionId: frame.requestId, requestId: query.requestId, revision: 1 });
    expect(await send(frame)).toEqual({ ...saved, requestId: frame.requestId });
    expect(await prisma.task.findMany({ where: { title } })).toMatchObject([{ id: saved.taskId }]);
    expect(await prisma.syncDevice.count()).toBe(0);
  } finally { workspaceEvents.off('change', disconnect); }
});
