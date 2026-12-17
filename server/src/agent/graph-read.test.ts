import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { useScratchDatabase } from '../../test/scratch-db.mjs';
import type { ModelStream } from './runs.js';
import type { StoredChatContext } from './chat-context.js';

let scratch: Awaited<ReturnType<typeof useScratchDatabase>>;
let db: typeof import('../infrastructure/prisma.js').prisma;
let setGraph: typeof import('../application/memory-graph/flag.js').setMemoryGraphEnabled;
let syncLabelEntities: typeof import('../application/knowledge.js').syncLabelEntities;
let contextFromRequest: typeof import('./chat-context.js').contextFromRequest;
let executeBuiltinTool: typeof import('./builtin-tools.js').executeBuiltinTool;
let sourcesFromTool: typeof import('./assistant-sources.js').sourcesFromTool;
let startChat: typeof import('./runs.js').startChat;
let scheduleRun: typeof import('./runs.js').scheduleRun;
let resetRunSchedulerState: typeof import('./runs.js').resetRunSchedulerState;
let ContextService: typeof import('../application/conversation.js').ContextService;
let AgentService: typeof import('../agent.js').AgentService;
let buildMemoryContext: typeof import('../application/memory-recall.js').buildMemoryContext;
let owner: typeof import('../application/security.js').ownerActor;

const T1 = 'g137-topic-current';
const T2 = 'g137-topic-hidden';
const STAMP = '2026-12-17T00:00:00.000Z';
let workConversation = '';
let studyConversation = '';

async function seedMemory(input: { id: string; topicId: string | null; title: string; content: string; labels?: string[]; identityId?: string }) {
  const row = { ...input, labels: input.labels ?? [], identityId: input.identityId ?? 'work' };
  await db.memory.create({ data: { id: row.id, topicId: row.topicId, title: row.title, content: row.content, identityId: row.identityId, kind: 'fact', importance: 3, labels: JSON.stringify(row.labels), status: 'active', origin: 'manual', revision: 1, evidence: '[]', createdAt: STAMP, updatedAt: STAMP } });
  if (row.identityId === 'work') await db.$transaction(async tx => { await syncLabelEntities(tx, { ...row, revision: 1 }); });
}

function context(topicId: string | null, identityId = 'work'): StoredChatContext {
  return { ...contextFromRequest({ pageContext: { page: topicId ? 'knowledge' : 'inbox', topicId } }), identityId } as StoredChatContext;
}
function toolRun(conversationId = workConversation) {
  return { id: 'g137-direct-run', leaseToken: 'g137-lease', conversationId, assistantMessageId: 'g137-assistant', sourceUserMessageId: 'g137-user' };
}
async function direct(q: string, extra: Record<string, unknown> = {}, ctx = context(T1), conversationId = workConversation) {
  return executeBuiltinTool({ name: 'graph_read', args: { q, ...extra }, context: ctx, run: toolRun(conversationId), toolCallId: 'g137-direct-call', graphOwnerVerified: true });
}
async function settle(runId: string) {
  for (let i = 0; i < 300; i++) {
    const run = await db.agentRun.findUniqueOrThrow({ where: { id: runId } });
    if (!['queued', 'running'].includes(run.state)) return run;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('synthetic run did not settle');
}
async function dispatch(q: string, expectedActive: 'success' | 'miss' | 'failure') {
  const { timeZoneSource: _timeZoneSource, ...requestContext } = context(T1);
  const started = await startChat({ message: `请查图谱：${q}`, context: requestContext, requestKey: `g137-${randomUUID()}` }, owner);
  let calls = 0;
  const stream: ModelStream = async function* (messages, _signal, _include, tools) {
    calls += 1;
    if (calls === 1) {
      expect(tools?.some(tool => tool.function.name === 'graph_read')).toBe(true);
      yield { toolCalls: [{ id: `call-${q}`, name: 'graph_read', arguments: { q, range: 2, limit: 8 } }] };
      return;
    }
    expect(calls).toBe(2); // graph_read itself must not invoke another model.
    expect(JSON.stringify(messages)).toContain('"role":"tool"');
    yield { text: '已按授权图谱结果回答。' };
  };
  scheduleRun(started.id, stream, new ContextService());
  const settled = await settle(started.id);
  expect(settled.state).toBe('completed');
  const events = await db.agentRunEvent.findMany({ where: { runId: started.id }, orderBy: { seq: 'asc' } });
  const activities = events.filter(event => event.type === 'graph_activity').map(event => JSON.parse(event.dataJson).graphActivity);
  expect(activities.some(activity => activity.active === expectedActive && activity.queries === 1)).toBe(true);
  const toolCall = events.find(event => event.type === 'tool_call');
  const toolResult = events.find(event => event.type === 'tool_result');
  expect(JSON.parse(toolCall!.dataJson).arguments).toEqual({});
  expect(JSON.parse(toolResult!.dataJson).result.data ?? {}).not.toHaveProperty('items');
  for (const event of activities) expect(JSON.stringify(event)).not.toContain(q);
  const snapshot = await new AgentService().snapshot(started.conversationId);
  const activity = snapshot.messages.find(message => message.graphActivity)?.graphActivity;
  expect(activity?.active).toBe(expectedActive);
  expect(activity?.attempts).toHaveLength(2);
  return { started, events, snapshot };
}

beforeAll(async () => {
  scratch = await useScratchDatabase('wwa-g137-graph-');
  db = (await import('../infrastructure/prisma.js')).prisma;
  setGraph = (await import('../application/memory-graph/flag.js')).setMemoryGraphEnabled;
  syncLabelEntities = (await import('../application/knowledge.js')).syncLabelEntities;
  contextFromRequest = (await import('./chat-context.js')).contextFromRequest;
  executeBuiltinTool = (await import('./builtin-tools.js')).executeBuiltinTool;
  sourcesFromTool = (await import('./assistant-sources.js')).sourcesFromTool;
  ({ startChat, scheduleRun, resetRunSchedulerState } = await import('./runs.js'));
  ContextService = (await import('../application/conversation.js')).ContextService;
  AgentService = (await import('../agent.js')).AgentService;
  buildMemoryContext = (await import('../application/memory-recall.js')).buildMemoryContext;
  owner = (await import('../application/security.js')).ownerActor;
  for (const [id, name] of [[T1, '当前合成清单'], [T2, '隐藏合成清单']]) await db.topic.create({ data: { id, name, createdAt: STAMP, updatedAt: STAMP } });
  workConversation = (await db.conversation.create({ data: { identityId: 'work', createdAt: STAMP, updatedAt: STAMP } })).id;
  studyConversation = (await db.conversation.create({ data: { identityId: 'study', createdAt: STAMP, updatedAt: STAMP } })).id;
  await db.syncWorkspace.create({ data: { id: 'workspace', workspaceId: 'g137-workspace', createdAt: STAMP } });
  await db.personalTimeline.create({ data: { id: 'g137-timeline', ownerId: 'local-owner', workspaceId: 'g137-workspace' } });
  await seedMemory({ id: 'g137-work-wang', topicId: T1, title: '报销接口负责人', content: '小王负责报销接口', labels: ['小王'] });
  await seedMemory({ id: 'g137-inbox', topicId: null, title: '收集箱值班安排', content: '收集箱值班在周三', labels: ['值班'] });
  await seedMemory({ id: 'g137-hidden-topic', topicId: T2, title: '其他清单秘密', content: '其他清单的小王秘密', labels: ['小王'] });
  await seedMemory({ id: 'g137-denied', topicId: T1, title: '撤回秘密', content: '已拒绝版本不得出现', labels: ['撤回秘密'] });
  await db.memoryGraphDenial.create({ data: { id: 'g137-denial', memoryId: 'g137-denied', revision: 1, reason: 'revoke', audience: 'work', createdAt: STAMP } });
  await seedMemory({ id: 'g137-personal-private', topicId: null, title: '私有事实', content: '妈妈对青霉素过敏', identityId: 'personal' });
  await seedMemory({ id: 'g137-personal-shared', topicId: null, title: '共享事实', content: '妈妈每周三去社区医院拿药', identityId: 'personal' });
  await db.personalFactAccess.createMany({ data: [
    { memoryId: 'g137-personal-private', timelineId: 'g137-timeline', sourceSeq: 1, work: false, study: false },
    { memoryId: 'g137-personal-shared', timelineId: 'g137-timeline', sourceSeq: 2, work: true, study: false },
  ] });
  setGraph(true);
}, 180_000);

afterAll(async () => {
  setGraph(null);
  resetRunSchedulerState();
  delete process.env.DOVUN_SYNC_URL;
  delete process.env.DOVUN_SYNC_TOKEN;
  await db?.$disconnect();
  await scratch?.close();
});

describe('work assistant graph tool authorization and projection', () => {
  it('uses work scope, current evidence and tombstones with existing citations', async () => {
    const hit = await direct('小王', { range: 2, limit: 8 });
    expect(hit.success).toBe(true);
    const data = hit.data as { items: Array<{ id: string; type: string }>; edges: unknown[] };
    expect(data.items.some(item => item.id === 'g137-work-wang')).toBe(true);
    expect(JSON.stringify(data)).not.toContain('g137-hidden-topic');
    expect(JSON.stringify(data)).not.toContain('其他清单秘密');
    expect(JSON.stringify(data)).not.toContain('撤回秘密');
    const sources = await sourcesFromTool('graph_read', {}, hit);
    expect(sources).toEqual([expect.objectContaining({ kind: 'memory', id: 'g137-work-wang', revision: 1 })]);
    const shared = await direct('共享事实');
    expect(JSON.stringify(shared.data)).toContain('g137-personal-shared');
    expect(JSON.stringify(shared.data)).not.toContain('g137-personal-private');
    expect((await direct('完全不存在')).data).toMatchObject({ matched: 0, items: [] });
    const inbox = await direct('收集箱', {}, context(null));
    expect(JSON.stringify(inbox.data)).toContain('g137-inbox');
    expect(JSON.stringify(inbox.data)).not.toContain('g137-work-wang');
  });

  it('fails closed for view switching, identity, all scope, disabled graph and bound replicas', async () => {
    expect((await direct('小王', { perspective: 'personal' })).code).toBe('INVALID_TOOL_ARGUMENTS');
    expect((await direct('小王', { topicId: T2 })).code).toBe('INVALID_TOOL_ARGUMENTS');
    expect((await direct('小王', { range: 3 })).code).toBe('INVALID_TOOL_ARGUMENTS');
    expect((await direct('小王', { limit: 13 })).code).toBe('INVALID_TOOL_ARGUMENTS');
    expect((await direct('x'.repeat(201))).code).toBe('INVALID_TOOL_ARGUMENTS');
    expect((await direct('小王', {}, context(T1, 'study'), studyConversation)).code).toBe('CAPABILITY_UNAVAILABLE');
    const all = { ...context(T1), scope: { kind: 'all' } } as StoredChatContext;
    const inboxOnly = await direct('小王', {}, all);
    expect(inboxOnly.success).toBe(true);
    expect(JSON.stringify(inboxOnly.data)).not.toContain('g137-work-wang');
    expect((await executeBuiltinTool({ name: 'graph_read', args: { q: '小王' }, context: context(T1), run: toolRun(), toolCallId: 'missing-proof' })).code).toBe('CAPABILITY_UNAVAILABLE');
    setGraph(false);
    expect((await direct('小王')).code).toBe('GRAPH_UNAVAILABLE');
    setGraph(true);
    process.env.DOVUN_SYNC_URL = 'http://127.0.0.1:39815';
    process.env.DOVUN_SYNC_TOKEN = 'g137-synthetic-offline-token';
    expect((await direct('小王')).code).toBe('GRAPH_UNAVAILABLE');
    delete process.env.DOVUN_SYNC_URL;
    delete process.env.DOVUN_SYNC_TOKEN;
  });
});

describe('actual graph tool dispatch and minimal run evidence', () => {
  it('records success with results and citations without telemetry text or IDs', async () => {
    const { snapshot, events } = await dispatch('小王', 'success');
    const assistant = snapshot.messages.find(message => message.role === 'assistant' && message.content.includes('授权图谱'));
    expect(assistant?.citationSources).toEqual([expect.objectContaining({ kind: 'memory', id: 'g137-work-wang' })]);
    const graphTool = snapshot.messages.find(message => message.role === 'tool' && message.content.includes('graph_read'));
    expect(graphTool?.content).toContain('"matched":2');
    expect(graphTool?.content).not.toContain('小王');
    expect(graphTool?.content).not.toContain('g137-work-wang');
    expect(graphTool?.content).not.toContain('edges');
    const callingAssistant = snapshot.messages.find(message => message.role === 'assistant' && message.toolCalls?.includes('graph_read'));
    expect(callingAssistant?.toolCalls).toContain('"arguments":"{}"');
    expect(callingAssistant?.toolCalls).not.toContain('小王');
    const graphEvents = events.filter(event => event.type === 'graph_activity').map(event => event.dataJson).join('\n');
    expect(graphEvents).not.toContain('g137-work-wang');
    expect(graphEvents).not.toContain('小王');
  });
  it('records a miss', async () => { await dispatch('没有这项合成节点', 'miss'); });
  it('records a failure when the toggle is off', async () => {
    setGraph(false);
    try { await dispatch('小王', 'failure'); } finally { setGraph(true); }
  });
});

describe('identity-scoped activity generation', () => {
  it('does not generate graph activity for study runs', async () => {
    const { timeZoneSource: _timeZoneSource, ...base } = context(T1, 'study');
    const started = await startChat({ identityId: 'study', message: '讲解一个合成概念', context: { ...base, identityId: 'study' }, requestKey: `g137-study-${randomUUID()}` }, owner);
    scheduleRun(started.id, async function* () { yield { text: '学习助手回答。' }; }, new ContextService());
    expect((await settle(started.id)).state).toBe('completed');
    expect(await db.agentRunEvent.count({ where: { runId: started.id, type: 'graph_activity' } })).toBe(0);
    const snapshot = await new AgentService().snapshot(started.conversationId);
    expect(snapshot.messages.every(message => message.identityId === 'study')).toBe(true);
    expect(snapshot.messages.every(message => message.graphActivity === undefined)).toBe(true);
  });
});

describe('automatic recall counterfactual contribution', () => {
  async function expansionCase(prefix: string, canonical: string, alias: string, count: number) {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const id = `g137-${prefix}-target-${i}`;
      ids.push(id);
      await seedMemory({ id, topicId: T1, title: `${canonical}交付 ${i}`, content: `${canonical}负责第 ${i} 个交付窗口`, labels: [canonical] });
    }
    for (let i = 0; i < 9; i++) await seedMemory({ id: `g137-${prefix}-filler-${i}`, topicId: T1, title: `无关填充 ${i}`, content: `无关内容 ${i} ${'甲'.repeat(300)}` });
    const entity = await db.entity.findFirstOrThrow({ where: { topicId: T1, name: canonical } });
    await db.entityAlias.create({ data: { id: `g137-${prefix}-alias`, entityId: entity.id, alias, normalized: alias, sourceType: 'derived', evidence: JSON.stringify([{ type: 'memory', id: ids[0], revision: 1 }]), state: 'active', createdAt: STAMP, updatedAt: STAMP } });
    return { ids, entity };
  }

  it('counts only new graph-linked bodies in the final rendered recall', async () => {
    const { ids } = await expansionCase('one', '周明', '周工', 1);
    const result = await buildMemoryContext({ topicId: T1, identityId: 'work', userText: '周工那块活儿啥时候弄完', graph: true });
    expect(result.stats.graph?.activity).toEqual({ status: 'contributed', contributions: 1 });
    expect(result.recallText).toContain(`id=${ids[0]} `);
    const baseline = await buildMemoryContext({ topicId: T1, identityId: 'work', userText: '周工那块活儿啥时候弄完', graph: false });
    expect(baseline.recallText).not.toContain(`id=${ids[0]} `);
  });

  it('ties contributed status to the exact run payload crossing into the model fixture', async () => {
    const { timeZoneSource: _timeZoneSource, ...requestContext } = context(T1);
    const started = await startChat({ message: '周工那块活儿啥时候弄完', context: requestContext, requestKey: `g137-outbound-${randomUUID()}` }, owner);
    let outbound = '';
    const stream: ModelStream = async function* (messages) {
      outbound = JSON.stringify(messages);
      expect(outbound).toContain('id=g137-one-target-0 r1');
      expect(outbound).toContain('周明负责第 0 个交付窗口');
      const events = await db.agentRunEvent.findMany({ where: { runId: started.id, type: 'graph_activity' } });
      const automatic = events.map(event => JSON.parse(event.dataJson).graphActivity).filter(activity => activity.attemptId);
      expect(automatic.at(-1)).toMatchObject({ automatic: 'contributed', contributions: 1 });
      yield { text: '已回答合成问题。' };
    };
    scheduleRun(started.id, stream, new ContextService());
    expect((await settle(started.id)).state).toBe('completed');
    expect(outbound).toContain('id=g137-one-target-0 r1');
  });

  it('distinguishes an index check with no new outbound contribution', async () => {
    const result = await buildMemoryContext({ topicId: T1, identityId: 'work', userText: '周明负责什么交付', graph: true });
    expect(result.stats.graph?.activity.status).toBe('checked_no_contribution');
    expect(result.stats.graph?.activity.contributions).toBe(0);
    expect(result.stats.graph?.reads).toBe(2);
  });

  it('excludes Top-K and budget clipped graph candidates from the contribution count', async () => {
    const { ids } = await expansionCase('clip', '陈实', '陈工', 6);
    const result = await buildMemoryContext({ topicId: T1, identityId: 'work', userText: '陈工啥时候弄完', graph: true });
    const included = ids.filter(id => result.stats.recallIds.includes(id));
    expect(included.length).toBeGreaterThan(0);
    expect(included.length).toBeLessThan(ids.length);
    expect(result.stats.graph?.activity).toEqual({ status: 'contributed', contributions: included.length });
    for (const id of ids.filter(id => !included.includes(id))) expect(result.recallText).not.toContain(`id=${id} `);
  });

  it('falls back without graph candidates when graph expansion fails', async () => {
    const alias = await db.entityAlias.findFirstOrThrow({ where: { id: 'g137-one-alias' } });
    await db.entityAlias.update({ where: { id: alias.id }, data: { evidence: 'not-json' } });
    try {
      const result = await buildMemoryContext({ topicId: T1, identityId: 'work', userText: '周工那块活儿啥时候弄完', graph: true });
      expect(result.stats.graph?.activity).toEqual({ status: 'failure', contributions: 0 });
      expect(result.recallText).not.toContain('id=g137-one-target-0 ');
    } finally { await db.entityAlias.update({ where: { id: alias.id }, data: { evidence: JSON.stringify([{ type: 'memory', id: 'g137-one-target-0', revision: 1 }]) } }); }
  });
});
