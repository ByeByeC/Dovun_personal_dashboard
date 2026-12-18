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
let app: typeof import('../app.js').app;
let ownerRequest: typeof import('../test-auth.js').default;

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
  app = (await import('../app.js')).app;
  ownerRequest = (await import('../test-auth.js')).default;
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

describe('public graph pairing and readback privacy boundary', () => {
  it('reuses one safe pairing ID across events, context stats and refreshed history for success and failure', async () => {
    const rawCallId = 'call-小王';
    const { started, events, snapshot } = await dispatch('小王', 'success');
    const graphRow = snapshot.messages.find(message => message.role === 'tool' && message.content.includes('graph_read'))!;
    const publicId = graphRow.toolCallId;
    expect(publicId).toMatch(/^tool_[0-9a-f]{24}$/);
    expect(publicId).toBe(graphRow.id);
    const rowBody = JSON.parse(graphRow.content);
    expect(rowBody.toolCallId).toBe(publicId);
    expect(rowBody.sourceMessageId).toBe(publicId);
    const caller = snapshot.messages.find(message => message.role === 'assistant' && message.toolCalls?.includes('graph_read'))!;
    const graphCall = JSON.parse(caller.toolCalls!).find((call: { function: { name: string } }) => call.function.name === 'graph_read');
    expect(graphCall.id).toBe(publicId);
    expect(JSON.stringify(snapshot)).not.toContain(rawCallId);
    expect(snapshot.contextStats?.toolResults?.some((result: { toolCallId: string | null }) => result.toolCallId === publicId)).toBe(true);
    expect(JSON.stringify(snapshot.contextStats)).not.toContain(rawCallId);
    const callEvent = events.find(event => event.type === 'tool_call')!;
    const resultEvent = events.find(event => event.type === 'tool_result')!;
    expect(JSON.parse(callEvent.dataJson).toolCallId).toBe(publicId);
    expect(JSON.parse(resultEvent.dataJson).toolCallId).toBe(publicId);
    const statsEvents = events.filter(event => event.type === 'context_stats').map(event => event.dataJson);
    expect(statsEvents.length).toBeGreaterThan(0);
    expect(statsEvents.join('\n')).not.toContain(rawCallId);
    expect(statsEvents.some(data => JSON.parse(data).contextStats.toolResults.some((result: { toolCallId: string | null }) => result.toolCallId === publicId))).toBe(true);

    // The same public projection is what HTTP snapshot and run-event consumers receive.
    const httpSnapshot = await ownerRequest(app).get(`/api/conversations/${started.conversationId}/snapshot?limit=40`);
    expect(httpSnapshot.status).toBe(200);
    const httpGraphRow = httpSnapshot.body.data.messages.find((message: { role: string; content: string }) => message.role === 'tool' && message.content.includes('graph_read'));
    expect(httpGraphRow.toolCallId).toBe(publicId);
    expect(JSON.stringify(httpSnapshot.body.data)).not.toContain(rawCallId);
    const httpEvents = await ownerRequest(app).get(`/api/agent/runs/${started.id}/events`);
    expect(httpEvents.status).toBe(200);
    expect(JSON.stringify(httpEvents.body.data)).not.toContain(rawCallId);

    // A new attempt or retry with the same model call ID gets its own safe ID and does not blend counters.
    const retried = await dispatch('小王', 'success');
    const retriedRow = retried.snapshot.messages.find(message => message.role === 'tool' && message.content.includes('graph_read'))!;
    expect(retriedRow.toolCallId).toMatch(/^tool_[0-9a-f]{24}$/);
    expect(retriedRow.toolCallId).not.toBe(publicId);
    expect(retried.snapshot.messages.find(message => message.graphActivity)?.graphActivity?.queries).toBe(1);

    setGraph(false);
    try {
      const failed = await dispatch('小王', 'failure');
      expect(JSON.stringify(failed.snapshot)).not.toContain(rawCallId);
      expect(JSON.stringify(failed.events.map(event => event.dataJson))).not.toContain(rawCallId);
      const failedRow = failed.snapshot.messages.find(message => message.role === 'tool' && message.content.includes('graph_read'))!;
      expect(failedRow.toolCallId).toMatch(/^tool_[0-9a-f]{24}$/);
    } finally { setGraph(true); }
  });

  it('redacts graph-derived read_context_source projections while preserving internal reads, citations and non-graph sources', async () => {
    const { timeZoneSource: _timeZoneSource, ...requestContext } = context(T1);
    const started = await startChat({ message: '先查图谱再回读原文', context: requestContext, requestKey: `g137-b2-${randomUUID()}` }, owner);
    const bodyOf = (raw: string) => JSON.parse(raw) as { sourceMessageId: string; toolCallId: string; content?: string; data?: { content?: string } };
    let calls = 0;
    let graphRowId = '';
    let readRowId = '';
    let internalRead = '';
    const stream: ModelStream = async function* (messages) {
      calls += 1;
      if (calls === 1) {
        yield { toolCalls: [{ id: 'call-小王', name: 'graph_read', arguments: { q: '小王', range: 2, limit: 8 } }] };
        return;
      }
      const lastTool = [...messages].reverse().find(message => message.role === 'tool');
      if (calls === 2) {
        const body = JSON.parse(String(lastTool?.content));
        graphRowId = body.sourceMessageId;
        expect(String(lastTool?.content)).toContain('小王负责报销接口');
        yield { toolCalls: [{ id: 'call-read-graph', name: 'read_context_source', arguments: { messageId: graphRowId, offset: 0, limit: 2000 } }] };
        return;
      }
      if (calls === 3) {
        internalRead = String(lastTool?.content);
        expect(internalRead).toContain('小王负责报销接口');
        const body = JSON.parse(internalRead);
        readRowId = body.sourceMessageId;
        yield { toolCalls: [{ id: 'call-read-again', name: 'read_context_source', arguments: { messageId: readRowId, offset: 0, limit: 2000 } }] };
        return;
      }
      expect(calls).toBe(4);
      expect(String(lastTool?.content)).toContain('小王负责报销接口');
      yield { text: '已核对授权图谱内容。' };
    };
    scheduleRun(started.id, stream, new ContextService());
    expect((await settle(started.id)).state).toBe('completed');
    // The model's own execution history keeps authorized raw content and raw protocol call IDs.
    const internal = await db.agentRun.findUniqueOrThrow({ where: { id: started.id } });
    expect(internal.modelMessagesJson).toContain('小王负责报销接口');
    expect(internal.modelMessagesJson).toContain('"tool_call_id":"call-小王"');
    expect(internal.modelMessagesJson).toContain('"tool_call_id":"call-read-graph"');

    const snapshot = await new AgentService().snapshot(started.conversationId);
    const graphRow = snapshot.messages.find(message => message.role === 'tool' && message.content.includes('graph_read'))!;
    expect(graphRow.toolCallId).toBe(graphRowId);
    expect(graphRow.toolCallId).toMatch(/^tool_[0-9a-f]{24}$/);
    const readRows = snapshot.messages.filter(message => message.role === 'tool' && message.content.includes('read_context_source'));
    expect(readRows).toHaveLength(2);
    for (const row of readRows) {
      expect(row.toolCallId).toMatch(/^tool_[0-9a-f]{24}$/);
      expect(row.toolCallId).not.toBe('call-read-graph');
      expect(row.toolCallId).not.toBe('call-read-again');
      const body = bodyOf(row.content);
      expect(body).toMatchObject({ toolName: 'read_context_source', toolCallId: row.toolCallId, sourceMessageId: row.toolCallId, success: true, data: { redacted: true } });
      expect(body.data?.content).toBeUndefined();
      expect(row.content).not.toContain('小王负责报销接口');
      expect(row.content).not.toContain('g137-work-wang');
      expect(row.content).not.toContain('"items"');
      expect(row.content).not.toContain('"edges"');
    }
    const readCalls = snapshot.messages
      .filter(message => message.role === 'assistant' && message.toolCalls?.includes('read_context_source'))
      .flatMap(message => JSON.parse(message.toolCalls!) as Array<{ id: string; function: { name: string } }>)
      .filter(call => call.function.name === 'read_context_source');
    expect(readCalls.map(call => call.id).sort()).toEqual(readRows.map(row => row.toolCallId).sort());
    expect(snapshot.messages.some(message => message.citationSources?.some(source => source.kind === 'memory' && source.id === 'g137-work-wang'))).toBe(true);

    // Public HTTP snapshot and run events never carry the graph readback body or raw call IDs.
    const httpSnapshot = await ownerRequest(app).get(`/api/conversations/${started.conversationId}/snapshot?limit=40`);
    expect(httpSnapshot.status).toBe(200);
    expect(JSON.stringify(httpSnapshot.body.data)).not.toContain('小王负责报销接口');
    expect(JSON.stringify(httpSnapshot.body.data)).not.toContain('call-小王');
    expect(JSON.stringify(httpSnapshot.body.data)).not.toContain('call-read-graph');
    expect(JSON.stringify(httpSnapshot.body.data)).not.toContain('call-read-again');
    for (const row of readRows) {
      const stats = httpSnapshot.body.data.contextStats?.toolResults ?? [];
      expect(stats.some((result: { toolCallId: string | null }) => result.toolCallId === row.toolCallId)).toBe(true);
    }
    const httpEvents = await ownerRequest(app).get(`/api/agent/runs/${started.id}/events`);
    expect(httpEvents.status).toBe(200);
    expect(JSON.stringify(httpEvents.body.data)).not.toContain('小王负责报销接口');
    expect(JSON.stringify(httpEvents.body.data)).not.toContain('call-小王');
    expect(JSON.stringify(httpEvents.body.data)).not.toContain('call-read-graph');
    expect(JSON.stringify(httpEvents.body.data)).not.toContain('call-read-again');
    const readEvents = httpEvents.body.data.filter((event: { type: string; data: { toolName?: string } }) => event.type === 'tool_result' && event.data.toolName === 'read_context_source');
    expect(readEvents).toHaveLength(2);
    for (const event of readEvents) {
      expect(event.data.toolCallId).toMatch(/^tool_[0-9a-f]{24}$/);
      expect(event.data.result).toMatchObject({ success: true, data: { redacted: true } });
      expect(event.data.result.data.content).toBeUndefined();
      expect(JSON.stringify(event)).not.toContain('小王负责报销接口');
    }

    // Non-graph sources still read and project their content normally, with the same safe pairing ID.
    const plain = await startChat({ message: '普通来源正常回读', context: requestContext, requestKey: `g137-b2-plain-${randomUUID()}` }, owner);
    let plainCalls = 0;
    let seenPlain = '';
    const plainStream: ModelStream = async function* (messages) {
      plainCalls += 1;
      if (plainCalls === 1) {
        yield { toolCalls: [{ id: 'call-read-plain', name: 'read_context_source', arguments: { messageId: plain.sourceUserMessageId, offset: 0, limit: 2000 } }] };
        return;
      }
      seenPlain = String([...messages].reverse().find(message => message.role === 'tool')?.content);
      expect(seenPlain).toContain('普通来源正常回读');
      yield { text: '普通来源已回读。' };
    };
    scheduleRun(plain.id, plainStream, new ContextService());
    expect((await settle(plain.id)).state).toBe('completed');
    const plainSnapshot = await new AgentService().snapshot(plain.conversationId);
    const plainRow = plainSnapshot.messages.find(message => message.role === 'tool' && message.content.includes('read_context_source'))!;
    expect(plainRow.toolCallId).toMatch(/^tool_[0-9a-f]{24}$/);
    expect(plainRow.toolCallId).not.toBe('call-read-plain');
    const plainBody = JSON.parse(plainRow.content);
    expect(plainBody).toMatchObject({ toolName: 'read_context_source', toolCallId: plainRow.toolCallId, data: { messageId: plain.sourceUserMessageId, role: 'user', content: '普通来源正常回读' } });
    expect(plainBody.data.redacted).toBeUndefined();
    const plainEvents = await ownerRequest(app).get(`/api/agent/runs/${plain.id}/events`);
    expect(plainEvents.status).toBe(200);
    const plainResult = plainEvents.body.data.find((event: { type: string; data: { toolName?: string } }) => event.type === 'tool_result' && event.data.toolName === 'read_context_source');
    expect(plainResult.data.toolCallId).toBe(plainRow.toolCallId);
    expect(plainResult.data.result.data.content).toBe('普通来源正常回读');
    expect(JSON.stringify(plainEvents.body.data)).not.toContain('call-read-plain');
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
