import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import { createOwnerBootstrapToken } from '../src/application/security.js';
import { expressMemoryHttp } from './express-memory-http.mjs';
import { startCaptureModel } from './capture-model.mjs';

// Shared fixture for the shared-memory-access BDD and integration tests.
// Everything goes through the mounted app, AgentService / personal runtime and the real ModelAdapter to a
// loopback capture model. Synthetic data only, fixed IDs wherever the product allows them.

export type CaptureRequest = { at: number; bytes: number; model: string; stream: boolean; messages: Array<{ role: string; content: unknown }>; tools: Array<{ function: { name: string } }> };
export type CaptureModel = ReturnType<typeof startCaptureModel> extends Promise<infer T> ? T : never;

export const STAMP = '2026-11-01T00:00:00.000Z';

/** Work memories. `style` is the "工作方式" target of the plan scenario; `backup` shares words with the study case. */
export const WORK_MEMORIES = {
  confirm: { id: 'syn-wm-confirm', kind: 'constraint', title: '改动先确认', content: '任何业务修改都先出方案，等用户确认后再执行', importance: 3, topicId: null as string | null },
  style: { id: 'syn-wm-style', kind: 'fact', title: '方案呈现习惯', content: '出方案时先给结论，再给不超过五步的做法，不要先铺背景', importance: 3, topicId: null as string | null },
  backup: { id: 'syn-wm-backup', kind: 'fact', title: '数据库备份窗口', content: '每天凌晨两点执行一次全量备份任务', importance: 3, topicId: null as string | null },
} as const;

/** Thirty long filler memories keep the base dataset on the ranked path: with a small pool everything fits and is injected. */
export const BULK_MEMORY_COUNT = 30;
export const bulkMemoryId = (index: number) => `syn-wm-bulk-${String(index).padStart(2, '0')}`;
export const bulkMemories = () => Array.from({ length: BULK_MEMORY_COUNT }, (_, index) => ({
  id: bulkMemoryId(index + 1), kind: 'fact', title: `批量标题${String(index + 1).padStart(2, '0')}`,
  content: `批量正文${'甲乙丙丁'[index % 4]}：${'这一段是用于占位的合成长正文，铺满预算用的。'.repeat(16)}`, importance: 2, topicId: null as string | null,
}));

/** Personal facts and the audiences the user shared them with. `private` is never shared. */
export const PERSONAL_FACTS = [
  { key: 'private', content: '我的体检指标偏高，正在控制饮食', audiences: [] as string[] },
  { key: 'work', content: '我每周五下午写周报，需要提前准备好素材', audiences: ['work'] },
  { key: 'study', content: '我在学数据库备份与恢复，例子用图书借阅库', audiences: ['study'] },
  { key: 'both', content: '我习惯用思维导图整理阅读笔记', audiences: ['work', 'study'] },
] as const;

export type FactRecord = { key: string; id: string; content: string; revision: number; work: boolean; study: boolean };

const VOLATILE = [
  [/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, '<utc>'],
  [/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?=[（(])/g, '<local>'],
];

/** Replace server clock values so two runs of the same synthetic conversation can be compared byte for byte. */
export function stableText(value: string) {
  return VOLATILE.reduce((text, [pattern, mark]) => text.replace(pattern as RegExp, mark as string), value);
}

export function stableRequest(request: CaptureRequest) {
  return { model: request.model, stream: request.stream, messages: request.messages, tools: request.tools.map((tool) => tool.function.name) };
}

/** Text of every message in a request, for "does the request contain X" assertions. */
export function requestText(request: CaptureRequest) {
  return request.messages.map((message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content))).join('\n');
}

export function parseSse(text: string) {
  const events: Array<{ event: string; data: any }> = [];
  for (const frame of text.split('\n\n')) {
    const event = /^event: (.+)$/m.exec(frame)?.[1];
    const data = /^data: (.+)$/m.exec(frame)?.[1];
    if (event && data) events.push({ event, data: JSON.parse(data) });
  }
  return events;
}

export async function startMemoryWorld(options: { app: Express; prisma: any; script?: (view: any) => any; /** Sign-in, capture model and an empty timeline only; the caller seeds its own data. */ empty?: boolean }) {
  const db = options.prisma;
  const capture = await startCaptureModel({ script: options.script ?? (() => ({ text: '收到。' })) });
  // A failed setup must not leave the capture server's handle behind: it would keep the test process alive.
  try {
  await db.appSetting.upsert({
    where: { id: 'default' },
    create: { id: 'default', openaiBaseUrl: capture.baseUrl, openaiApiKey: 'capture-fake-key', openaiModel: 'capture-model', openaiContextWindow: 128_000, mobileNavigationJson: '[]', createdAt: STAMP, updatedAt: STAMP },
    update: { openaiBaseUrl: capture.baseUrl, openaiApiKey: 'capture-fake-key', openaiModel: 'capture-model', openaiContextWindow: 128_000 },
  });
  // Log in through the real owner session route; the cookie and CSRF token then match a browser session.
  const login = await expressMemoryHttp(options.app, 'POST', '/api/v1/auth/session', { bootstrapToken: createOwnerBootstrapToken() });
  if (login.status !== 200) throw new Error(`本机登录失败：${login.status} ${login.text}`);
  const cookie = String(login.headers['set-cookie']![0]).split(';')[0];
  const csrf = login.body.data.csrfToken as string;
  const http = (method: string, path: string, body?: unknown, personal = false) => expressMemoryHttp(options.app, method, path, body, {
    cookie, 'x-csrf-token': csrf, ...(personal ? { 'x-dovun-personal-contract': '2' } : {}),
  });

  // Every world starts from an empty personal timeline. The caller's database holds synthetic data only.
  for (const model of ['personalRuntimeRun', 'personalInbox', 'personalRuntimeTask', 'personalTerm', 'personalTopicState', 'personalTurn', 'personalFactAccess'] as const) {
    await db[model].deleteMany({});
  }
  await db.memoryVersion.deleteMany({ where: { memory: { identityId: 'personal' } } });
  await db.memory.deleteMany({ where: { identityId: 'personal' } });
  await db.personalTimeline.deleteMany({});
  const timelineId = (await http('GET', '/api/personal', undefined, true)).body.data.timelineId as string;
  const facts: FactRecord[] = [];
  for (const fact of options.empty ? [] : PERSONAL_FACTS) {
    const response = await http('POST', '/api/personal/facts', { requestKey: randomUUID(), action: 'remember', content: fact.content, audiences: [...fact.audiences] }, true);
    if (response.status !== 200) throw new Error(`记住个人事实失败：${response.status} ${response.text}`);
  }
  /** Drain personal turns with the production integration (real context, real ModelAdapter). */
  const drain = async () => {
    const { personalIntegration, personalWorkerScopes } = await import('../src/personal/runtime/integration.js');
    const { runPersonalWork } = await import('../src/personal/runtime/worker.js');
    const scope = (await personalWorkerScopes()).find((item) => item.timelineId === timelineId);
    if (!scope) throw new Error('个人助手时间线不存在');
    // One call claims one unit of work; keep going until the timeline's inbox is empty (bounded).
    for (let round = 0; round < 64 && await runPersonalWork(personalIntegration.runtime, scope, personalIntegration.process, 8_000); round += 1) { /* drain */ }
    return true;
  };
  await drain();
  for (const row of await db.$queryRawUnsafe(`SELECT m.id, m.content, m.revision, a.work, a.study FROM PersonalFactAccess a JOIN Memory m ON m.id = a.memoryId WHERE a.timelineId = '${timelineId}' ORDER BY a.sourceSeq`)) {
    const key = PERSONAL_FACTS.find((fact) => fact.content === row.content)!.key;
    facts.push({ key, id: row.id, content: row.content, revision: row.revision, work: Boolean(row.work), study: Boolean(row.study) });
  }
  // Fixed IDs make requests comparable across runs; each world starts from the same three rows.
  const workMemories = options.empty ? [] : [...Object.values(WORK_MEMORIES), ...bulkMemories()];
  // Also what earlier worlds added under the synthetic prefix (scenario-specific rivals, list memories),
  // with the versions a retirement through the route leaves behind.
  await db.memoryVersion.deleteMany({ where: { memoryId: { startsWith: 'syn-wm-' } } });
  await db.memory.deleteMany({ where: { id: { startsWith: 'syn-wm-' } } });
  await db.memory.createMany({ data: workMemories.map((memory) => ({ ...memory, identityId: 'work', status: 'active', origin: 'manual', createdAt: STAMP, updatedAt: STAMP })) });

  return {
    db,
    capture,
    timelineId,
    facts,
    fact: (key: string) => { const fact = facts.find((item) => item.key === key); if (!fact) throw new Error(`没有个人事实 ${key}`); return fact; },
    /** Send through the mounted chat route; resolves when the run's event stream ends. */
    async chat(input: { message: string; identityId?: 'work' | 'study'; conversationId?: string; topicId?: string | null; page?: string }) {
      const before = capture.requests.length;
      const response = await http('POST', '/api/chat', {
        message: input.message,
        ...(input.identityId ? { identityId: input.identityId } : {}),
        ...(input.conversationId ? { conversationId: input.conversationId } : {}),
        ...(input.page || input.topicId ? { pageContext: { page: input.page ?? 'board', ...(input.topicId ? { topicId: input.topicId } : {}) } } : {}),
      });
      const events = parseSse(response.text);
      const run = events.find((item) => item.event === 'run_state')?.data as { runId: string; conversationId: string } | undefined;
      return { status: response.status, events, runId: run?.runId, conversationId: run?.conversationId, requests: capture.requests.slice(before) };
    },
    async personal(question: string) {
      const before = capture.requests.length;
      const response = await http('POST', '/api/personal/send', { question, requestKey: randomUUID() }, true);
      if (response.status !== 200) throw new Error(`个人助手发送失败：${response.status} ${response.text}`);
      const drained = await drain();
      return { seq: response.body.data.seq as number, drained, requests: capture.requests.slice(before) };
    },
    drainPersonal: drain,
    personalPost: (path: string, body: unknown) => http('POST', path, body, true),
    personalMemory: (key: string) => db.memory.findUnique({ where: { id: facts.find((item) => item.key === key)!.id } }),
    /** The composer's pre-send estimate; read-only, never a substitute for the captured request. */
    async preview(input: { message: string; identityId?: 'work' | 'study'; conversationId?: string }) {
      const response = await http('POST', '/api/chat/context-preview', input);
      if (response.status !== 200) throw new Error(`预览失败：${response.status} ${response.text}`);
      return response.body.data as { estimatedInputTokens: number };
    },
    async post(path: string) { return http('POST', path); },
    /** Any method, with the signed-in owner session (used for the memory routes). */
    request: (method: string, path: string, body?: unknown) => http(method, path, body),
    async close() { await capture.close(); },
  };
  } catch (error) {
    await capture.close();
    throw error;
  }
}

export type MemoryWorld = Awaited<ReturnType<typeof startMemoryWorld>>;
