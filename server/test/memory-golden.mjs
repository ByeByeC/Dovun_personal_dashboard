import { assemblePreviewMessages } from '../src/agent/assemble.js';
import { contextFromRequest } from '../src/agent/chat-context.js';
import { PERSONAL_FACTS, startMemoryWorld, stableText, STAMP } from './memory-fixture.js';

// 合成环境的类型入口：src 下的 TS 测试从这里拿到带类型的夹具，夹具本身留在 test/ 里。
export { bulkMemories, requestText, stableRequest, startMemoryWorld, STAMP } from './memory-fixture.js';

/**
 * 等价护航用的固定输入：一组覆盖三类助手、多轮工具调用、清单范围、续聊历史、预览和撤回之后的合成对话。
 * 抽共用入口之前（提交 f758473）用它捕获出 memory-access-golden.json；之后每次测试重放同一组输入，
 * 实际发送的请求必须与那份记录逐字节相同。
 */

/** 两次运行之间唯一不同的是服务端时钟和数据库生成的消息编号。换成固定记号，其余逐字节保留。 */
export function stableGoldenContent(value) {
  return typeof value === 'string'
    ? stableText(value).replace(/tool_[0-9a-f]{16,}/g, '<tool-id>').replace(/\bc[a-z0-9]{24}\b/g, '<id>')
    : value;
}

export function stableGoldenRequest(request) {
  return {
    model: request.model,
    stream: request.stream,
    messages: request.messages.map((message) => ({ role: message.role, content: stableGoldenContent(message.content) })),
    tools: request.tools.map((tool) => tool.function.name),
  };
}

/** 脚本按它看到的工具结果数量决定怎么回答，不依赖请求是先记录还是后记录。 */
const plan = { steps: null };
export function goldenScript(view) {
  const step = plan.steps?.[view.messages.filter((message) => message.role === 'tool').length];
  if (!step) return { text: '收到。' };
  return step.toolCalls ? { toolCalls: step.toolCalls } : step;
}

/** 基准里一定会出现的两条个人事实的正文，供测试确认基准不是一份空请求。 */
export const GOLDEN_FACT_CONTENT = Object.fromEntries(PERSONAL_FACTS.filter((fact) => fact.key === 'work' || fact.key === 'both').map((fact) => [fact.key, fact.content]));

/** 重放固定的合成输入，返回捕获模型收到的请求。 */
export async function captureMemoryGolden({ app, prisma }) {
  const world = await startMemoryWorld({ app, prisma, script: goldenScript });
  const captures = [];
  const settle = async (runId) => {
    for (let tick = 0; tick < 500; tick += 1) {
      const run = await world.db.agentRun.findUnique({ where: { id: runId }, select: { state: true } });
      if (run && !['queued', 'running'].includes(run.state)) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`运行 ${runId} 没有结束`);
  };
  const chat = async (name, input) => {
    const sent = await world.chat(input);
    if (sent.status !== 200) throw new Error(`${name}：HTTP ${sent.status}`);
    if (!sent.runId) throw new Error(`${name}：没有产生运行`);
    await settle(sent.runId);
    captures.push({ name, requests: sent.requests.map(stableGoldenRequest) });
    plan.steps = null;
    return sent;
  };
  const preview = async (name, input) => {
    const messages = await assemblePreviewMessages({ ...input, skills: [] });
    captures.push({ name, requests: [{ preview: true, messages: messages.map((message) => ({ role: message.role, content: stableGoldenContent(message.content) })) }] });
  };

  try {
    // 工作助手：每次新开一段对话。
    for (const [name, message] of [
      ['work-backup', '数据库备份窗口在几点'],
      ['work-plan', '帮我安排本周的改造事项'],
      ['work-bulk', '批量正文甲的情况'],
      ['work-trivial', '好的'],
      ['work-style', '帮我出一个把周报自动化的方案'],
    ]) await chat(name, { message });
    // 同一段对话的第二轮：重放第一轮。
    const history = await chat('work-history-1', { message: '数据库备份窗口在几点' });
    await chat('work-history-2', { message: '那全量备份保留多久', conversationId: history.conversationId });
    // 多轮工具：一个与记忆无关的普通工具（不用 get_time，它的结果带真实时钟）、延迟加载、按编号读、全局搜索、指定清单搜索。
    plan.steps = [
      { toolCalls: [{ id: 'call_topics', name: 'query_topics', arguments: {} }] },
      { toolCalls: [{ id: 'call_load', name: 'load_tools', arguments: { groups: ['memory'] } }] },
      { toolCalls: [
        { id: 'call_read', name: 'memory_read', arguments: { action: 'read', memoryId: 'syn-wm-backup' } },
        { id: 'call_search', name: 'memory_read', arguments: { action: 'search', scope: 'all', q: '备份' } },
        { id: 'call_search_topic', name: 'memory_read', arguments: { action: 'search', topicId: 'syn-topic-a', q: '方案' } },
        { id: 'call_search_other', name: 'memory_read', arguments: { action: 'search', q: '' } },
      ] },
      { text: '查到了。' },
    ];
    await chat('work-tools', { message: '数据库备份窗口在几点' });
    // 清单范围：清单里有一条自己的记忆。
    await world.db.topic.upsert({ where: { id: 'syn-topic-a' }, create: { id: 'syn-topic-a', name: '合成清单', createdAt: STAMP, updatedAt: STAMP }, update: {} });
    await world.db.memory.create({ data: { id: 'syn-wm-topic', identityId: 'work', topicId: 'syn-topic-a', kind: 'fact', title: '清单内约定', content: '这个清单的任务每周三评审', importance: 3, status: 'active', origin: 'manual', createdAt: STAMP, updatedAt: STAMP } });
    await chat('work-topic', { message: '这个清单的方案怎么评审', topicId: 'syn-topic-a' });
    // 学习助手。
    await chat('study-1', { message: '数据库备份该怎么做', identityId: 'study' });
    await chat('study-2', { message: '帮我复习一下数据库备份', identityId: 'study' });
    // 个人助手。
    for (const [name, question] of [['personal-1', '我的周报习惯是什么'], ['personal-2', '你还记得什么'], ['personal-3', '今天有什么安排']]) {
      const sent = await world.personal(question);
      captures.push({ name, requests: sent.requests.map(stableGoldenRequest) });
    }
    // 预览：新对话、已有对话、清单页、学习助手。
    const inbox = contextFromRequest({});
    const board = contextFromRequest({ pageContext: { page: 'board', topicId: 'syn-topic-a' } });
    await preview('preview-work-new', { conversationId: null, context: inbox, identityId: 'work', userText: '数据库备份窗口在几点' });
    await preview('preview-work-history', { conversationId: history.conversationId, context: inbox, identityId: 'work', userText: '那全量备份保留多久' });
    await preview('preview-work-topic', { conversationId: null, context: board, identityId: 'work', userText: '这个清单的方案怎么评审' });
    await preview('preview-study-new', { conversationId: null, context: inbox, identityId: 'study', userText: '数据库备份该怎么做' });
    // 撤回一条共享事实之后。
    const fact = world.fact('both');
    const retired = await world.personalPost('/api/personal/facts', { requestKey: '00000000-0000-4000-8000-000000000001', action: 'retire', memoryId: fact.id, revision: fact.revision });
    if (retired.status !== 200) throw new Error(`退役失败：HTTP ${retired.status}`);
    await world.drainPersonal();
    await chat('work-after-revoke', { message: '数据库备份窗口在几点' });
    await chat('study-after-revoke', { message: '数据库备份该怎么做', identityId: 'study' });
    await preview('preview-after-revoke', { conversationId: null, context: inbox, identityId: 'work', userText: '数据库备份窗口在几点' });
    return captures;
  } finally {
    await world.close();
  }
}
