import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { useScratchDatabase } from '../../test/scratch-db.mjs';
import type { MemoryWorld } from '../../test/memory-golden.mjs';

/**
 * 统一记忆图谱发布阻断回归：开关关闭时保持旧工作图，但能力声明不含个人视角、
 * 个人入口不显示，直接请求个人视角明确拒绝而不是静默返回工作记忆；开启态个人视角照旧。
 */

let scratch: Awaited<ReturnType<typeof useScratchDatabase>>;
let app: typeof import('../app.js')['app'];
let db: typeof import('../infrastructure/prisma.js')['personalStore'];
let world: MemoryWorld;
let graph: import('./knowledge-graph.js').KnowledgeGraph;
let owner: typeof import('./security.js')['ownerActor'];
let memoryGraphEnabled: typeof import('./memory-graph/flag.js')['memoryGraphEnabled'];
let setGraph: typeof import('./memory-graph/flag.js')['setMemoryGraphEnabled'];
const configuredGraph = process.env.DOVUN_MEMORY_GRAPH;
const http = (world: MemoryWorld, method: string, path: string, body?: unknown) => (world as unknown as { request: (method: string, path: string, body?: unknown) => Promise<{ status: number; text: string; body: any }> }).request(method, path, body);

const WORK_TITLE = '合成关闭态工作收集箱标题';
const WORK_CONTENT = '合成关闭态工作收集箱正文';
const PERSONAL_CONTENT = '合成关闭态个人私有事实';

beforeAll(async () => {
  scratch = await useScratchDatabase('wwa-memory-graph-flag-');
  app = (await import('../app.js')).app;
  db = (await import('../infrastructure/prisma.js')).personalStore;
  graph = new (await import('./knowledge-graph.js')).KnowledgeGraph();
  owner = (await import('./security.js')).ownerActor;
  const flag = await import('./memory-graph/flag.js');
  memoryGraphEnabled = flag.memoryGraphEnabled;
  setGraph = flag.setMemoryGraphEnabled;
  const { startMemoryWorld } = await import('../../test/memory-golden.mjs');
  const { syncLabelEntities } = await import('./knowledge.js');
  const { STAMP } = await import('../../test/memory-golden.mjs');
  world = await startMemoryWorld({ app, prisma: db, empty: true });
  const work = { id: 'g133-work-memory', topicId: null as string | null, kind: 'fact', title: WORK_TITLE, content: WORK_CONTENT, importance: 3, labels: ['工作收集箱'] };
  await db.memory.create({ data: { ...work, labels: JSON.stringify(work.labels), identityId: 'work', status: 'active', origin: 'manual', revision: 1, evidence: '[]', createdAt: STAMP, updatedAt: STAMP } });
  await db.$transaction(async (tx) => { await syncLabelEntities(tx, { ...work, revision: 1 }); });
  const remembered = await world.personalPost('/api/personal/facts', { requestKey: randomUUID(), action: 'remember', content: PERSONAL_CONTENT, audiences: [] });
  expect(remembered.status, remembered.text).toBe(200);
  await world.drainPersonal();
}, 180_000);

afterEach(() => {
  setGraph(null);
  if (configuredGraph === undefined) delete process.env.DOVUN_MEMORY_GRAPH;
  else process.env.DOVUN_MEMORY_GRAPH = configuredGraph;
});

afterAll(async () => {
  setGraph(null);
  await world?.close();
  await db?.$disconnect();
  await scratch?.close();
});

describe('统一记忆图谱开关解析', () => {
  it('未配置时默认开启', () => {
    delete process.env.DOVUN_MEMORY_GRAPH;
    setGraph(null);
    expect(memoryGraphEnabled()).toBe(true);
  });

  it.each(['1', 'on', 'true', 'ON', 'TRUE'])('显式开启值 %s', (value) => {
    process.env.DOVUN_MEMORY_GRAPH = value;
    setGraph(null);
    expect(memoryGraphEnabled()).toBe(true);
  });

  it.each(['0', 'off', 'false', 'OFF', 'FALSE'])('显式关闭值 %s', (value) => {
    process.env.DOVUN_MEMORY_GRAPH = value;
    setGraph(null);
    expect(memoryGraphEnabled()).toBe(false);
  });

  it('进程级覆盖优先于环境变量，清除后恢复环境值', () => {
    process.env.DOVUN_MEMORY_GRAPH = '0';
    setGraph(true);
    expect(memoryGraphEnabled()).toBe(true);
    setGraph(false);
    expect(memoryGraphEnabled()).toBe(false);
    setGraph(null);
    expect(memoryGraphEnabled()).toBe(false);
  });
});

describe('统一记忆图谱能力声明', () => {
  it('关闭态：能力声明不含个人视角，旧工作图可用，直接请求个人/学习视角明确拒绝且不泄露工作记忆', async () => {
    setGraph(false);
    const capabilities = await http(world, 'GET', '/api/v1/knowledge/graph/capabilities');
    expect(capabilities.status, capabilities.text).toBe(200);
    expect(capabilities.body.data.perspectives).toEqual(['all', 'work']);

    for (const query of ['topicId=inbox', 'topicId=inbox&perspective=all', 'topicId=inbox&perspective=work']) {
      const legacy = await http(world, 'GET', `/api/v1/knowledge/graph?${query}`);
      expect(legacy.status, legacy.text).toBe(200);
      const text = JSON.stringify(legacy.body.data);
      expect(text).toContain(WORK_TITLE);
      expect(text).toContain(WORK_CONTENT);
      expect(text).not.toContain(PERSONAL_CONTENT);
    }

    for (const perspective of ['personal', 'study']) {
      const denied = await http(world, 'GET', `/api/v1/knowledge/graph?topicId=inbox&perspective=${perspective}`);
      expect(denied.status, denied.text).toBe(409);
      expect(denied.body.code).toBe('GRAPH_PERSPECTIVE_UNAVAILABLE');
      const text = JSON.stringify(denied.body);
      expect(text).not.toContain(WORK_TITLE);
      expect(text).not.toContain(WORK_CONTENT);
      expect(text).not.toContain(PERSONAL_CONTENT);
    }

    const ask = await http(world, 'POST', '/api/v1/knowledge/graph/ask', { topicId: null, question: '合成问题', perspective: 'personal' });
    expect(ask.status, ask.text).toBe(409);
    expect(ask.body.code).toBe('GRAPH_PERSPECTIVE_UNAVAILABLE');
    expect(JSON.stringify(ask.body)).not.toContain(WORK_CONTENT);

    await expect(graph.read(owner, { topicId: null, perspective: 'personal' })).rejects.toMatchObject({ code: 'GRAPH_PERSPECTIVE_UNAVAILABLE' });
    const connectionActor = { id: 'connection:g133', kind: 'connection' as const, connectionId: 'g133', topicIds: ['all'], includeInbox: true, autoActions: [], revision: 1 };
    expect(await graph.capabilities(connectionActor)).toEqual({ perspectives: ['all', 'work'] });
    await expect(graph.read(connectionActor, { topicId: null, perspective: 'personal' })).rejects.toMatchObject({ code: 'GRAPH_PERSPECTIVE_UNAVAILABLE' });
  });

  it('默认开启态：能力声明包含个人视角，个人图谱只返回个人记忆，旧调用者权限不变', async () => {
    delete process.env.DOVUN_MEMORY_GRAPH;
    setGraph(null);
    const capabilities = await http(world, 'GET', '/api/v1/knowledge/graph/capabilities');
    expect(capabilities.status, capabilities.text).toBe(200);
    expect(capabilities.body.data.perspectives).toEqual(['all', 'work', 'study', 'personal']);
    const connectionActor = { id: 'connection:g133', kind: 'connection' as const, connectionId: 'g133', topicIds: ['all'], includeInbox: true, autoActions: [], revision: 1 };
    expect(await graph.capabilities(connectionActor)).toEqual({ perspectives: ['all', 'work'] });

    const personal = await http(world, 'GET', '/api/v1/knowledge/graph?topicId=inbox&perspective=personal');
    expect(personal.status, personal.text).toBe(200);
    expect(personal.body.data.perspective).toBe('personal');
    const text = JSON.stringify(personal.body.data);
    expect(text).toContain(PERSONAL_CONTENT);
    expect(text).not.toContain(WORK_TITLE);
    expect(text).not.toContain(WORK_CONTENT);

    const workGraph = await http(world, 'GET', '/api/v1/knowledge/graph?topicId=inbox&perspective=work');
    expect(workGraph.status, workGraph.text).toBe(200);
    expect(JSON.stringify(workGraph.body.data)).toContain(WORK_TITLE);
    expect(JSON.stringify(workGraph.body.data)).not.toContain(PERSONAL_CONTENT);

    await expect(graph.read(connectionActor, { topicId: null, perspective: 'personal' })).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
  });
});
