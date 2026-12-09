import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ModelMessage } from '../agent.js';
import type { ContextRange } from '../personal/context/contracts.js';

/**
 * 共用记忆入口（规格 §4、§5）：三类助手只经这里读取长期记忆，范围只来自服务端会话。
 * 独立 scratch 库；个人事实和授权行直接写入，走的是生产读取逻辑。
 */

let scratch = '';
let entry: typeof import('./entry.js');
let recall: typeof import('../application/memory-recall.js');
let db: typeof import('../infrastructure/prisma.js')['personalStore'];
let owner: typeof import('../application/security.js')['ownerActor'];
let tools: typeof import('../agent/builtin-tools.js');
let contextFromRequest: typeof import('../agent/chat-context.js')['contextFromRequest'];
let previous: Record<string, string | undefined> = {};

const stamp = '2026-11-01T00:00:00.000Z';
const WORKSPACE = 'ws-entry-test';
const TIMELINE = 'entry-timeline';
const runtimeScope = () => ({ ownerId: owner.id, workspaceId: WORKSPACE, timelineId: TIMELINE });
const factRange = (question: string, extra: Partial<ContextRange> = {}): ContextRange & { question: string } =>
  ({ scope: runtimeScope(), afterSeq: 0, beforeSeq: 100, cutoffAt: '2099-01-01T00:00:00.000Z', limit: 10, question, ...extra });
/** Memory rows carry their id at the top, context facts inside `ref`. */
const ids = (rows: Array<{ id?: string; ref?: { id: string } }>) => rows.map((row) => row.id ?? row.ref!.id).sort();
const request = (): ModelMessage[] => [{ role: 'system', content: '系统提示词' }, { role: 'user', content: '问题' }];

// Prisma 的查询事件没有取消订阅：一个常驻监听转发给当前这次调用。
let memoryQueries: string[] | null = null;
/** Runs `run`, collecting the Memory read queries it issues, and returns what it threw instead of propagating it. */
async function withMemoryReads(run: () => Promise<unknown>) {
  memoryQueries = [];
  let error: unknown;
  try { await run(); } catch (caught) { error = caught; }
  const reads = memoryQueries;
  memoryQueries = null;
  return { reads, error };
}

async function seed() {
  await db.personalFactAccess.deleteMany({ where: { timelineId: TIMELINE } });
  await db.memoryVersion.deleteMany({ where: { memory: { id: { startsWith: 'entry-' } } } });
  await db.memory.deleteMany({ where: { id: { startsWith: 'entry-' } } });
  const memory = (id: string, identityId: string, title: string, content: string, kind = 'fact', topicId: string | null = null) =>
    ({ id, identityId, title, content, kind, topicId, importance: 3, status: 'active', origin: 'manual', createdAt: stamp, updatedAt: stamp });
  await db.memory.createMany({ data: [
    memory('entry-w1', 'work', '改动先确认', '任何业务修改都先出方案，等用户确认后再执行', 'constraint'),
    memory('entry-w2', 'work', '数据库备份窗口', '每天凌晨两点执行一次全量备份任务'),
    memory('entry-w3', 'work', '方案呈现习惯', '出方案时先给结论，再给不超过五步的做法，不要先铺背景'),
    memory('entry-wt', 'work', '清单内约定', '这个清单的任务每周三评审', 'fact', 'entry-topic'),
    memory('entry-s1', 'study', '学习侧记忆', '只属于学习助手的一条记忆'),
    memory('entry-p1', 'personal', '只给个人自己的内容', '只给个人自己的内容，不共享'),
    memory('entry-p2', 'personal', '周报', '我每周五下午写周报，需要提前准备好素材'),
    memory('entry-p3', 'personal', '学习例子', '我在学数据库备份与恢复，例子用图书借阅库'),
    memory('entry-p4', 'personal', '笔记习惯', '我习惯用思维导图整理阅读笔记'),
  ] });
  const access = [
    { memoryId: 'entry-p1', work: false, study: false },
    { memoryId: 'entry-p2', work: true, study: false },
    { memoryId: 'entry-p3', work: false, study: true },
    { memoryId: 'entry-p4', work: true, study: true },
  ];
  for (const [index, row] of access.entries()) await db.personalFactAccess.create({ data: { memoryId: row.memoryId, timelineId: TIMELINE, sourceSeq: index + 1, work: row.work, study: row.study } });
}

beforeAll(async () => {
  for (const key of ['DATABASE_URL', 'DOVUN_DATA_DIR'] as const) previous[key] = process.env[key];
  scratch = mkdtempSync(join(tmpdir(), 'wwa-memory-entry-'));
  process.env.DATABASE_URL = `file:${join(scratch, 'test.db')}`;
  process.env.DOVUN_DATA_DIR = join(scratch, 'data');
  const { migrateDatabase } = await import('../db-migrate.js');
  await migrateDatabase(process.env.DATABASE_URL);
  entry = await import('./entry.js');
  recall = await import('../application/memory-recall.js');
  db = (await import('../infrastructure/prisma.js')).personalStore;
  owner = (await import('../application/security.js')).ownerActor;
  tools = await import('../agent/builtin-tools.js');
  contextFromRequest = (await import('../agent/chat-context.js')).contextFromRequest;
  db.$on('query', (event: { query: string }) => { if (memoryQueries && /(?:FROM|JOIN)\s+"?Memory"?/i.test(event.query)) memoryQueries.push(event.query); });
  // 共享事实挂在已登录工作区的时间线上。
  await db.syncWorkspace.upsert({ where: { id: 'workspace' }, create: { id: 'workspace', workspaceId: WORKSPACE, createdAt: stamp }, update: {} });
  await db.personalTimeline.upsert({ where: { ownerId_workspaceId: { ownerId: owner.id, workspaceId: WORKSPACE } }, create: { ownerId: owner.id, workspaceId: WORKSPACE, id: TIMELINE }, update: {} });
}, 180_000);

beforeEach(seed);

afterAll(async () => {
  await db?.$disconnect();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  for (const key of ['DATABASE_URL', 'DOVUN_DATA_DIR'] as const) {
    if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
  }
});

describe('范围只来自服务端', () => {
  it('工作、学习带清单范围，个人带时间线，所有者取自当前会话', () => {
    expect(entry.memoryScopeFor({ identityId: 'work', topicId: ' entry-topic ' })).toEqual({ identityId: 'work', ownerId: owner.id, topicId: 'entry-topic', timelineId: null });
    expect(entry.memoryScopeFor({ identityId: 'study' })).toEqual({ identityId: 'study', ownerId: owner.id, topicId: null, timelineId: null });
    expect(entry.memoryScopeFor({ identityId: 'personal', timelineId: TIMELINE })).toEqual({ identityId: 'personal', ownerId: owner.id, topicId: null, timelineId: TIMELINE });
  });

  it.each([
    ['未知身份', { identityId: 'assistant' }],
    ['工作助手带时间线', { identityId: 'work', timelineId: TIMELINE }],
    ['学习助手带时间线', { identityId: 'study', timelineId: TIMELINE }],
    ['个人助手没有时间线', { identityId: 'personal' }],
    ['个人助手带清单', { identityId: 'personal', timelineId: TIMELINE, topicId: 'entry-topic' }],
  ])('%s 不是合法范围', (_name, input) => {
    expect(() => entry.memoryScopeFor(input as { identityId: string; topicId?: string | null; timelineId?: string | null })).toThrow(expect.objectContaining({ code: 'MEMORY_SCOPE' }));
  });
});

describe('工作适配器', () => {
  it('选择结果与 buildMemoryContext 完全相同，范围是收集箱加当前清单', async () => {
    const inbox = entry.memoryScopeFor({ identityId: 'work' });
    const topic = entry.memoryScopeFor({ identityId: 'work', topicId: 'entry-topic' });
    for (const question of ['数据库备份窗口在几点', '帮我安排本周的改造事项', '好的']) {
      expect(await entry.selectWorkMemory(inbox, { userText: question })).toEqual(await recall.buildMemoryContext({ topicId: null, identityId: 'work', userText: question }));
    }
    expect((await entry.selectWorkMemory(topic, { userText: '清单内约定是什么' })).recallText).toContain('id=entry-wt');
    expect((await entry.selectWorkMemory(inbox, { userText: '清单内约定是什么' })).recallText).not.toContain('id=entry-wt');
  });

  it('学习和个人助手不能借用工作适配器，拒绝之前不读记忆表', async () => {
    for (const scope of [entry.memoryScopeFor({ identityId: 'study' }), entry.memoryScopeFor({ identityId: 'personal', timelineId: TIMELINE })]) {
      const { reads, error } = await withMemoryReads(() => entry.selectWorkMemory(scope, { userText: '备份' }));
      expect(reads).toEqual([]);
      expect(error).toMatchObject({ code: 'MEMORY_SCOPE' });
    }
  });
});

describe('共享事实出口', () => {
  it('共享事实按受众进入请求，固定排在系统提示词之后，私有事实不出现', async () => {
    const work = await entry.projectSharedFacts(entry.memoryScopeFor({ identityId: 'work' }), request());
    expect(ids(work.facts)).toEqual(['entry-p2', 'entry-p4']);
    expect(work.messages.map((message) => message.role)).toEqual(['system', 'system', 'user']);
    expect(work.messages[0]).toEqual({ role: 'system', content: '系统提示词' });
    expect(work.messages[2]).toEqual({ role: 'user', content: '问题' });
    const study = await entry.projectSharedFacts(entry.memoryScopeFor({ identityId: 'study' }), request());
    expect(ids(study.facts)).toEqual(['entry-p3', 'entry-p4']);
    for (const projected of [work, study]) {
      expect(JSON.stringify(projected.messages)).not.toContain('只给个人自己的内容');
      expect(JSON.stringify(projected.messages)).not.toContain('entry-p');
    }
  });

  it('读到的每条事实都必须授权给当前受众，否则整次拒绝', async () => {
    const scope = entry.memoryScopeFor({ identityId: 'work' });
    const leaked = { facts: [{ id: 'entry-p1', content: '只给个人自己的内容，不共享', revision: 1, sourceSeq: 1, work: false, study: false }], messages: request() };
    await expect(entry.projectSharedFacts(scope, request(), undefined, async () => leaked)).rejects.toMatchObject({ code: 'MEMORY_SCOPE' });
  });

  it('个人助手不走共享事实出口', async () => {
    await expect(entry.projectSharedFacts(entry.memoryScopeFor({ identityId: 'personal', timelineId: TIMELINE }), request())).rejects.toMatchObject({ code: 'MEMORY_SCOPE' });
  });

  it('撤回之后不再出站；带着旧引用的那一轮继续时被拒绝', async () => {
    const scope = entry.memoryScopeFor({ identityId: 'work' });
    const conversation = await db.conversation.create({ data: { identityId: 'work', createdAt: stamp, updatedAt: stamp } });
    const source = await db.message.create({ data: { conversationId: conversation.id, role: 'user', content: '问题', status: 'completed', createdAt: stamp } });
    const first = await entry.projectSharedFacts(scope, request(), source.id);
    expect(ids(first.facts)).toEqual(['entry-p2', 'entry-p4']);
    const marker = JSON.parse((await db.message.findUniqueOrThrow({ where: { id: source.id } })).partsJson).find((part: { type: string }) => part.type === 'personal_shared_reference');
    expect([...marker.revisions].sort()).toEqual([['entry-p2', 1], ['entry-p4', 1]]);

    // 取消对工作的共享：不带旧引用的请求（预览、新的一轮）只是少了它，其它事实照常；
    // 带着旧引用继续的那一轮不会悄悄换一份事实，而是整次拒绝，续跑因此停下。
    await db.personalFactAccess.update({ where: { memoryId: 'entry-p2' }, data: { work: false } });
    expect(ids((await entry.projectSharedFacts(scope, request())).facts)).toEqual(['entry-p4']);
    await expect(entry.projectSharedFacts(scope, request(), source.id)).rejects.toMatchObject({ code: 'SHARED_REFERENCE_CHANGED' });

    // 退役同理：新请求里没有它，原消息原样返回；带着旧引用的那一轮继续时被拒绝。
    await db.memory.update({ where: { id: 'entry-p4' }, data: { status: 'retired' } });
    const plain = request();
    const after = await entry.projectSharedFacts(scope, plain);
    expect(after.facts).toEqual([]);
    expect(after.messages).toBe(plain);
    await expect(entry.projectSharedFacts(scope, request(), source.id)).rejects.toMatchObject({ code: 'SHARED_REFERENCE_CHANGED' });
  });
});

describe('个人适配器', () => {
  const scope = () => entry.memoryScopeFor({ identityId: 'personal', timelineId: TIMELINE });
  const read = (range: ContextRange & { question: string }, at = scope()) => db.$transaction((tx) => entry.personalContextFacts(tx, at, range));

  it('请求上下文里的事实按时间线和个人受众读取，按问题词排序', async () => {
    const rows = await read(factRange('周报'));
    expect(ids(rows)).toEqual(['entry-p2']);
    expect(rows[0]).toMatchObject({ content: '我每周五下午写周报，需要提前准备好素材', revision: 1, seq: 2, ref: { kind: 'memory', id: 'entry-p2', revision: 1 }, scope: runtimeScope() });
    // 问“记忆里有什么”时列出全部个人事实，包括没有共享给任何人的那条；序号窗口照常生效。
    expect(ids(await read(factRange('我的记忆里有什么')))).toEqual(['entry-p1', 'entry-p2', 'entry-p3', 'entry-p4']);
    expect(ids(await read(factRange('我的记忆里有什么', { afterSeq: 2 })))).toEqual(['entry-p3', 'entry-p4']);
    expect(await read(factRange('今天天气如何'))).toEqual([]);
  });

  it('时间线或所有者与服务端会话不一致就拒绝，拒绝之前不读记忆表', async () => {
    for (const mismatch of [{ timelineId: 'another-timeline' }, { ownerId: 'someone-else' }]) {
      const range = factRange('我的记忆里有什么', { scope: { ...runtimeScope(), ...mismatch } });
      const { reads, error } = await withMemoryReads(() => read(range));
      expect(reads).toEqual([]);
      expect(error).toMatchObject({ code: 'MEMORY_SCOPE' });
    }
    await expect(read(factRange('我的记忆里有什么'), entry.memoryScopeFor({ identityId: 'work' }))).rejects.toMatchObject({ code: 'MEMORY_SCOPE' });
  });

  it('清单接口读的是同一份存储', async () => {
    expect(ids(await entry.listPersonalFacts(scope()))).toEqual(['entry-p1', 'entry-p2', 'entry-p3', 'entry-p4']);
    expect(ids(await entry.listPersonalFacts(scope(), 3))).toEqual(['entry-p1', 'entry-p2']);
    await expect(entry.listPersonalFacts(entry.memoryScopeFor({ identityId: 'work' }))).rejects.toMatchObject({ code: 'MEMORY_SCOPE' });
  });
});

describe('按编号读取', () => {
  it('只认当前助手身份的记忆，其它身份按不存在处理', () => {
    const work = entry.memoryScopeFor({ identityId: 'work' });
    expect(() => entry.assertReadableMemory(work, { identityId: 'work' })).not.toThrow();
    for (const identityId of ['study', 'personal']) {
      expect(() => entry.assertReadableMemory(work, { identityId })).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    }
    expect(() => entry.assertReadableMemory(entry.memoryScopeFor({ identityId: 'personal', timelineId: TIMELINE }), { identityId: 'work' })).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
  });

  it('memory_read 读不到别的身份的记忆，工具参数里的身份不起作用', async () => {
    const context = { ...contextFromRequest({}), identityId: 'work' as const };
    const run = { id: 'entry-run', leaseToken: 'token', conversationId: 'entry-conversation', assistantMessageId: 'entry-assistant', sourceUserMessageId: 'entry-user' };
    const call = (args: Record<string, unknown>) => tools.executeBuiltinTool({ name: 'memory_read', args, context, run, toolCallId: 'call' });
    const foreign = await call({ action: 'read', memoryId: 'entry-s1', identityId: 'study' });
    expect(foreign).toMatchObject({ success: false, code: 'NOT_FOUND' });
    expect(JSON.stringify(foreign)).not.toContain('只属于学习助手的一条记忆');
    const own = await call({ action: 'read', memoryId: 'entry-w2' });
    expect(own).toMatchObject({ success: true, data: { id: 'entry-w2', revision: 1 } });
    const search = await call({ action: 'search', scope: 'all', q: '学习侧', identityId: 'study' });
    expect(search).toMatchObject({ success: true });
    expect(JSON.stringify(search)).not.toContain('entry-s1');
    expect(JSON.stringify(search)).not.toContain('只给个人自己的内容');
  });
});
