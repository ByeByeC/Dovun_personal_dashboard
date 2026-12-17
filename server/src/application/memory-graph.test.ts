import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { useScratchDatabase } from '../../test/scratch-db.mjs';
import type { CapturedRequest, MemoryWorld } from '../../test/memory-golden.mjs';
import type { UnifiedGraph } from './memory-graph/read.js';

/**
 * 统一记忆图谱（工作项 #128）的负向验收 N1–N12。独立 scratch 库，数据全部合成；
 * 请求断言针对捕获模型收到的线上请求，图断言针对带视角的读取。开关只在需要的用例里打开。
 */

let scratch: Awaited<ReturnType<typeof useScratchDatabase>>;
// 夹具只在 useScratchDatabase() 之后动态加载：它经 security 静态带入 Prisma 客户端，提前加载会写进共用测试库。
let bulkMemories: typeof import('../../test/memory-golden.mjs')['bulkMemories'];
let requestText: typeof import('../../test/memory-golden.mjs')['requestText'];
let stableRequest: typeof import('../../test/memory-golden.mjs')['stableRequest'];
let startMemoryWorld: typeof import('../../test/memory-golden.mjs')['startMemoryWorld'];
let STAMP: typeof import('../../test/memory-golden.mjs')['STAMP'];
let app: typeof import('../app.js')['app'];
let db: typeof import('../infrastructure/prisma.js')['personalStore'];
let world: MemoryWorld;
let graph: import('./knowledge-graph.js').KnowledgeGraph;
let entry: typeof import('../memory-access/entry.js');
let commands: typeof import('./commands.js')['CommandService'];
let owner: typeof import('./security.js')['ownerActor'];
let internal: typeof import('./security.js')['internalActor'];
let setGraph: typeof import('./memory-graph/flag.js')['setMemoryGraphEnabled'];
let backfill: typeof import('./memory-graph/backfill.js')['backfillMemoryGraph'];
let purgeMemory: typeof import('./memory-graph/denial.js')['purgeMemory'];

const T1 = 'g128-topic-reimburse';
const T2 = 'g128-topic-other';
const WORK = {
  xiaowang: { id: 'g128-w-xiaowang', topicId: T1, title: '报销接口负责人', content: '小王负责报销接口', labels: ['小王'] },
  zhouming: { id: 'g128-w-zhouming', topicId: T1, title: '接口交付时间', content: '周明负责的接口在 3 月 1 日交付', labels: ['周明'] },
  backup: { id: 'g128-w-backup', topicId: null, title: '数据库备份窗口', content: '每天凌晨两点执行一次全量备份任务', labels: ['备份'] },
} as const;
type Captured = CapturedRequest[];
const workEntity = async (name: string) => db.entity.findFirstOrThrow({ where: { name, timelineId: null } });
const submit = (command: Record<string, unknown>, actor = owner) => new commands().submit(actor, { requestId: `g128-${randomUUID()}`, commands: [command as never] });
const text = (requests: Captured) => requests.map((request) => requestText(request)).join('\n');
/** 某个字符串在请求里出现几次；用户问题原文本身出现一次不算泄露。 */
const occurrences = (requests: Captured, needle: string) => text(requests).split(needle).length - 1;
/** 带视角的读取。开关打开时 read 走统一图谱，这里把类型收窄到它。 */
const readGraph = async (input: { topicId: string | null; perspective: 'all' | 'work' | 'study' | 'personal'; range?: number; q?: string; includeHistory?: boolean }) => (await graph.read(owner, { ...input, range: input.range ?? 5 })) as UnifiedGraph;
/** 受限视角的可观察结果：节点、别名、边，外加它不该带的附加信息。 */
const graphState = async (perspective: 'all' | 'work' | 'study' | 'personal', topicId: string | null = T1) => {
  const data = await readGraph({ topicId, perspective });
  return JSON.stringify({
    nodes: data.nodes.map((node) => `${node.type}:${node.rawId}`).sort(),
    aliases: data.nodes.filter((node) => node.type === 'entity').map((node) => `${node.rawId}:${(node.aliases ?? []).join(',')}`).sort(),
    edges: data.edges.map((edge) => `${edge.relation}:${edge.from}>${edge.to}`).sort(),
    extra: [data.mergeCandidates.length, data.pendingLinks.length],
  });
};
const remember = async (content: string, audiences: string[] = []) => {
  const response = await world.personalPost('/api/personal/facts', { requestKey: randomUUID(), action: 'remember', content, audiences });
  if (response.status !== 200) throw new Error(`记住个人事实失败：${response.status} ${response.text}`);
  await world.drainPersonal();
  return db.memory.findFirstOrThrow({ where: { content } });
};

beforeAll(async () => {
  scratch = await useScratchDatabase('wwa-memory-graph-');
  ({ bulkMemories, requestText, stableRequest, startMemoryWorld, STAMP } = await import('../../test/memory-golden.mjs'));
  app = (await import('../app.js')).app;
  db = (await import('../infrastructure/prisma.js')).personalStore;
  owner = (await import('./security.js')).ownerActor;
  internal = (await import('./security.js')).internalActor;
  graph = new (await import('./knowledge-graph.js')).KnowledgeGraph();
  entry = await import('../memory-access/entry.js');
  commands = (await import('./commands.js')).CommandService;
  setGraph = (await import('./memory-graph/flag.js')).setMemoryGraphEnabled;
  backfill = (await import('./memory-graph/backfill.js')).backfillMemoryGraph;
  purgeMemory = (await import('./memory-graph/denial.js')).purgeMemory;
  world = await startMemoryWorld({ app, prisma: db, empty: true });
  for (const topic of [T1, T2]) await db.topic.upsert({ where: { id: topic }, create: { id: topic, name: topic === T1 ? '合成-报销' : '合成-其他', createdAt: STAMP, updatedAt: STAMP }, update: {} });
  const { syncLabelEntities } = await import('./knowledge.js');
  const rows: Array<{ id: string; kind: string; topicId: string | null; title: string; content: string; importance: number; labels: string[] }> = [
    ...[...Object.values(WORK), ...bulkMemories()].map((memory) => ({ ...memory, kind: 'fact', importance: 3, labels: 'labels' in memory ? [...memory.labels] : [] })),
  ];
  await db.memory.createMany({ data: rows.map((row) => ({ ...row, labels: JSON.stringify(row.labels), identityId: 'work', status: 'active', origin: 'manual', revision: 1, evidence: '[]', createdAt: STAMP, updatedAt: STAMP })) });
  await db.$transaction(async (tx) => { for (const row of rows) await syncLabelEntities(tx, { ...row, revision: 1 }); });
}, 180_000);

afterAll(async () => {
  setGraph(null);
  await world?.close();
  await db?.$disconnect();
  await scratch?.close();
});

describe('统一记忆图谱负向验收', () => {
  it('N1 个人实体、别名、边不进入工作或学习的请求', async () => {
    setGraph(true);
    await submit({ kind: 'personal.entity.create', input: { name: '妈妈', aliases: ['我妈'] } });
    await remember('妈妈对青霉素过敏');
    await remember('妈妈每周三去社区医院拿药', ['work']);
    await remember('妈妈习惯早上六点散步', ['study']);

    const work = await world.chat({ message: '我妈药物过敏要注意什么', topicId: T1 });
    expect(work.status).toBe(200);
    expect(text(work.requests)).not.toContain('妈妈对青霉素过敏');
    // 共享给工作的事实照旧整条进入；个人实体、别名不随之进入，也没有任何实体引用或候选。
    expect(text(work.requests)).toContain('妈妈每周三去社区医院拿药');
    for (const marker of ['entity:', '"aliases"', '合并候选', 'mentions', 'label']) expect(text(work.requests)).not.toContain(marker);
    // 用户自己的问题原文里有「我妈」，别名不应在别处再被注入一次。
    expect(occurrences(work.requests, '我妈')).toBe(1);
    const study = await world.chat({ message: '我妈药物过敏要注意什么', identityId: 'study' });
    expect(text(study.requests)).not.toContain('妈妈对青霉素过敏');
    expect(text(study.requests)).not.toContain('妈妈每周三去社区医院拿药');
    expect(text(study.requests)).toContain('妈妈习惯早上六点散步');
    for (const marker of ['entity:', '"aliases"', '合并候选']) expect(text(study.requests)).not.toContain(marker);
    expect(occurrences(study.requests, '我妈')).toBe(1);
    // 学习请求里从来没有工作记忆。
    for (const memory of Object.values(WORK)) expect(text(study.requests)).not.toContain(memory.content);

    // 个人助手：别名命中实体，同一条时间线上的事实进入请求；工作记忆从不进入。
    const personal = await world.personal('我妈药物过敏要注意什么');
    // 个人助手按自己的格式带出同一条时间线上的事实（含共享给别处的），但不带实体引用或别名。
    expect(text(personal.requests)).toContain('妈妈对青霉素过敏');
    expect(text(personal.requests)).toContain('妈妈每周三去社区医院拿药');
    for (const memory of Object.values(WORK)) expect(text(personal.requests)).not.toContain(memory.content);
    for (const marker of ['entity:', '"aliases"', '合并候选']) expect(text(personal.requests)).not.toContain(marker);
  });

  it('N3 助手和外部连接不能确认合并、加别名或建个人实体，候选不进任何请求', async () => {
    const xiaowang = await workEntity('小王');
    const zhouming = await workEntity('周明');
    const before = await db.entityAlias.count();
    for (const command of [
      { kind: 'entity.alias.add', targetId: zhouming.id, expectedRevision: zhouming.revision, input: { entityId: zhouming.id, alias: '周工' } },
      { kind: 'entity.merge', targetId: xiaowang.id, expectedRevision: xiaowang.revision, input: { survivorId: zhouming.id, survivorRevision: zhouming.revision } },
      { kind: 'personal.entity.create', input: { name: '爸爸', aliases: ['我爸'] } },
      { kind: 'entity.alias.remove', targetId: 'missing', input: {} },
    ]) await expect(submit(command, internal)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await db.entityAlias.count()).toBe(before);
    expect(await db.entity.count({ where: { name: '爸爸' } })).toBe(0);
    expect(await db.entity.count({ where: { state: 'merged' } })).toBe(0);
    expect(await db.proposal.count({ where: { commands: { contains: 'entity.merge' } } })).toBe(0);
    // 合并候选和待核对清单只属于所有者的「我的全部」；受限视角的响应里是空的。
    const work = await readGraph({ topicId: T1, perspective: 'work' });
    expect(work.perspective).toBe('work');
    expect(work.mergeCandidates).toEqual([]);
    expect(work.pendingLinks).toEqual([]);
    const all = await readGraph({ topicId: T1, perspective: 'all' });
    expect(Array.isArray(all.mergeCandidates)).toBe(true);
  });

  it('N2/N10 跨范围合并与撤销前后，受限视角的别名、路径、节点和引用完全不变', async () => {
    await submit({ kind: 'personal.entity.create', input: { name: '老王', aliases: ['王叔'] } });
    await remember('老王下周三生日');
    const xiaowang = await workEntity('小王');
    const wang = await db.entity.findFirstOrThrow({ where: { name: '老王' } });
    const beforeWork = await graphState('work');
    const beforeStudy = await graphState('study');
    const beforePersonal = await graphState('personal');
    // 请求比对只看与记忆有关的消息：去掉随真实时钟变化的当前时间和自然增长的近期对话列表。
    const sanitize = (requests: Captured) => requests.map((request) => {
      const stable = stableRequest(request) as { model: string; stream: boolean; messages: Array<{ role: string; content: unknown }>; tools: string[] };
      return {
        ...stable,
        messages: stable.messages
          .filter((message) => !(typeof message.content === 'string' && (message.content.startsWith('{"recent":') || message.content.includes('"kind":"recent"'))))
          .map((message) => ({ ...message, content: typeof message.content === 'string' ? message.content.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3}Z)?/g, '<utc>') : message.content })),
      };
    });
    const requestOf = async () => ({
      work: sanitize((await world.chat({ message: '王叔生日是哪天，小王那块活儿啥时候完', topicId: T1 })).requests.slice(0, 1)),
      study: sanitize((await world.chat({ message: '王叔生日是哪天', identityId: 'study' })).requests.slice(0, 1)),
      personal: sanitize((await world.personal('王叔生日是哪天')).requests),
    });
    const before = await requestOf();
    expect(text((await world.chat({ message: '王叔生日是哪天', topicId: T1 })).requests)).not.toContain('老王下周三生日');
    // 合并前个人视角能用自己的别名带出生日事实。
    expect(text((await world.personal('王叔生日是哪天')).requests)).toContain('老王下周三生日');

    // 所有者在一张图里确认同一实体：工作侧「小王」与个人侧「老王」合并。
    expect((await submit({ kind: 'entity.merge', targetId: wang.id, expectedRevision: wang.revision, input: { survivorId: xiaowang.id, survivorRevision: xiaowang.revision } })).status).toBe('applied');
    expect((await db.entity.findUniqueOrThrow({ where: { id: wang.id } })).state).toBe('merged');
    // N2：合并产生的别名带着个人一侧的证据，工作视角看不到它，也不被匹配。
    const workView = await readGraph({ topicId: T1, perspective: 'work' });
    const node = workView.nodes.find((item) => item.rawId === xiaowang.id)!;
    expect(node.aliases ?? []).not.toContain('老王');
    expect(node.aliases ?? []).not.toContain('王叔');
    expect(workView.nodes.some((item) => item.rawId === wang.id)).toBe(false);
    expect(workView.nodes.some((item) => item.title === '妈妈')).toBe(false);
    expect(await graphState('work')).toBe(beforeWork);
    expect(await graphState('study')).toBe(beforeStudy);
    // 个人视角：幸存者（工作实体）在这里不可见，被并入的实体保持原样。
    const personalView = await readGraph({ topicId: T1, perspective: 'personal' });
    expect(personalView.nodes.some((item) => item.rawId === xiaowang.id)).toBe(false);
    expect(personalView.nodes.find((item) => item.rawId === wang.id)).toMatchObject({ state: 'active', aliases: ['王叔'] });
    expect(await graphState('personal')).toBe(beforePersonal);
    // 所有者视角：两个实体折成一个，别名是两侧的并集。
    const ownerView = await readGraph({ topicId: T1, perspective: 'all' });
    expect(ownerView.nodes.filter((item) => item.type === 'entity' && [xiaowang.id, wang.id].includes(item.rawId))).toHaveLength(1);
    expect(ownerView.nodes.find((item) => item.rawId === xiaowang.id)!.aliases).toEqual(expect.arrayContaining(['王叔', '老王']));
    // N10：三个助手的请求前后逐字节相同。
    expect(await requestOf()).toEqual(before);

    // 撤销合并：版本都没被改过才成功，之后各视角与合并前一致。
    const record = await db.changeRecord.findFirstOrThrow({ where: { entityId: wang.id, operation: 'merge', undoneAt: null } });
    await submit({ kind: 'change.undo', targetId: record.id, input: {} });
    expect((await db.entity.findUniqueOrThrow({ where: { id: wang.id } })).state).toBe('active');
    expect(await graphState('work')).toBe(beforeWork);
    expect(await graphState('study')).toBe(beforeStudy);
    expect(await graphState('personal')).toBe(beforePersonal);
    expect(await requestOf()).toEqual(before);
  });

  it('N8 跨范围合并不改写记忆行和共享位，撤销也不改', async () => {
    const snapshot = async () => JSON.stringify({
      memories: await db.memory.findMany({ orderBy: { id: 'asc' } }),
      access: await db.personalFactAccess.findMany({ orderBy: { memoryId: 'asc' } }),
      versions: await db.memoryVersion.count(),
    });
    const before = await snapshot();
    const xiaowang = await workEntity('小王');
    const wang = await db.entity.findFirstOrThrow({ where: { name: '老王' } });
    await submit({ kind: 'entity.merge', targetId: wang.id, expectedRevision: wang.revision, input: { survivorId: xiaowang.id, survivorRevision: xiaowang.revision } });
    expect(await snapshot()).toBe(before);
    const record = await db.changeRecord.findFirstOrThrow({ where: { entityId: wang.id, operation: 'merge', undoneAt: null } });
    await submit({ kind: 'change.undo', targetId: record.id, input: {} });
    expect(await snapshot()).toBe(before);
    expect(await db.changeRecord.count({ where: { reversalOf: record.id } })).toBe(1);
    // 证据已经变化的实体不能合并：整次失败，不写任何行。
    const stale = await db.entityAlias.create({ data: { entityId: wang.id, alias: '王先生', normalized: '王先生', sourceType: 'manual', evidence: JSON.stringify([{ type: 'memory', id: 'g128-gone', revision: 1 }]), createdAt: STAMP, updatedAt: STAMP } });
    await expect(submit({ kind: 'entity.merge', targetId: wang.id, expectedRevision: wang.revision + 2, input: { survivorId: xiaowang.id, survivorRevision: xiaowang.revision + 2 } })).rejects.toMatchObject({ code: 'EVIDENCE_STALE' });
    expect((await db.entity.findUniqueOrThrow({ where: { id: wang.id } })).state).toBe('active');
    await db.entityAlias.delete({ where: { id: stale.id } });
  });

  it('N4 撤回共享后新请求不含该事实，带旧引用的续跑被拒，它支撑的节点对该受众消失', async () => {
    const fact = await db.memory.findFirstOrThrow({ where: { content: '妈妈每周三去社区医院拿药' } });
    const scope = entry.memoryScopeFor({ identityId: 'work' });
    const conversation = await db.conversation.create({ data: { identityId: 'work', createdAt: STAMP, updatedAt: STAMP } });
    const source = await db.message.create({ data: { conversationId: conversation.id, role: 'user', content: '问题', status: 'completed', createdAt: STAMP } });
    const messages = [{ role: 'system' as const, content: '系统' }, { role: 'user' as const, content: '问题' }];
    expect((await entry.projectSharedFacts(scope, messages, source.id)).facts.some((item) => item.id === fact.id)).toBe(true);
    const marked = JSON.parse((await db.message.findUniqueOrThrow({ where: { id: source.id } })).partsJson).find((part: { type: string }) => part.type === 'personal_shared_reference');
    expect(marked.revisions.map((item: unknown[]) => item[0])).toContain(fact.id);
    const workBefore = await readGraph({ topicId: T1, perspective: 'work' });
    expect(workBefore.nodes.some((node) => node.rawId === fact.id)).toBe(true);

    // 撤回对工作的共享：带当前版本号提交，受众位去掉 work。
    const revoked = await world.personalPost('/api/personal/facts', { requestKey: '00000000-0000-4000-8000-00000000a128', action: 'correct', memoryId: fact.id, revision: fact.revision, content: fact.content, audiences: [] });
    expect(revoked.status).toBe(200);
    await world.drainPersonal();
    expect(await db.memoryGraphDenial.findMany({ where: { memoryId: fact.id, reason: 'revoke', audience: 'work' } })).toHaveLength(1);
    expect((await entry.projectSharedFacts(scope, messages)).facts.some((item) => item.id === fact.id)).toBe(false);
    await expect(entry.projectSharedFacts(scope, messages, source.id)).rejects.toMatchObject({ code: 'SHARED_REFERENCE_CHANGED' });
    const work = await world.chat({ message: '我妈平常去哪拿药', topicId: T1 });
    expect(text(work.requests)).not.toContain('妈妈每周三去社区医院拿药');
    const workAfter = await readGraph({ topicId: T1, perspective: 'work' });
    expect(workAfter.nodes.some((node) => node.rawId === fact.id)).toBe(false);
    // 所有者视角里它还在（含历史可查），只是对工作受众不再可读。
    expect((await readGraph({ topicId: T1, perspective: 'all' })).nodes.some((node) => node.rawId === fact.id)).toBe(true);
  });

  it('N5 更正或退役后旧版本的派生边不再可见，没有可见证据的节点不以空壳返回', async () => {
    const zhouming = await workEntity('周明');
    const backup = await workEntity('备份');
    // 伪造一条停在别的版本证据上的派生边，就像滞后回填或旧副本会带来的那样。
    await db.graphLink.updateMany({ where: { fromId: WORK.zhouming.id }, data: { evidence: JSON.stringify([{ type: 'memory', id: WORK.zhouming.id, revision: 99 }]) } });
    let view = await readGraph({ topicId: T1, perspective: 'work' });
    // 证据版本对不上的派生边不可见；只剩这条边的实体也不以空壳返回，记忆本身仍然可见。
    expect(view.nodes.some((node) => node.rawId === zhouming.id)).toBe(false);
    expect(view.nodes.some((node) => node.rawId === WORK.zhouming.id)).toBe(true);
    expect(view.edges.some((edge) => edge.relation === 'label' && edge.to === `entity:${zhouming.id}`)).toBe(false);
    // 记忆更正后，同一条边换成新版本的证据，重新可见。
    expect((await submit({ kind: 'memory.update', targetId: WORK.zhouming.id, expectedRevision: 1, input: { content: '周明负责的接口在 3 月 8 日交付', reason: '更正日期' } })).status).toBe('applied');
    view = await readGraph({ topicId: T1, perspective: 'work' });
    expect(view.nodes.some((node) => node.rawId === zhouming.id)).toBe(true);
    expect(view.edges.some((edge) => edge.relation === 'label' && edge.to === `entity:${zhouming.id}`)).toBe(true);
    // 退役只有一条证据的记忆：靠这条证据出现的实体不再返回，也不是空节点；拒绝记录已登记。
    expect((await submit({ kind: 'memory.retire', targetId: WORK.backup.id, expectedRevision: 1, input: { reason: '不再适用' } })).status).toBe('applied');
    expect(await db.memoryGraphDenial.findMany({ where: { memoryId: WORK.backup.id, reason: 'retire' } })).toHaveLength(1);
    const inbox = await readGraph({ topicId: null, perspective: 'all' });
    expect(inbox.nodes.some((node) => node.rawId === backup.id)).toBe(false);
    expect(inbox.nodes.some((node) => node.rawId === WORK.backup.id)).toBe(false);
    // 个人事实退役：提及边随之清除；只剩所有者决议支撑的实体对学习视角不可见，也不以空壳出现。
    const shared = await db.memory.findFirstOrThrow({ where: { content: '妈妈习惯早上六点散步' } });
    const retired = await world.personalPost('/api/personal/facts', { requestKey: '00000000-0000-4000-8000-00000000a129', action: 'retire', memoryId: shared.id, revision: shared.revision });
    expect(retired.status).toBe(200);
    await world.drainPersonal();
    expect(await db.graphLink.count({ where: { fromId: shared.id } })).toBe(0);
    const study = await readGraph({ topicId: T1, perspective: 'study' });
    expect(study.nodes.some((node) => node.title === '妈妈')).toBe(false);
    expect(study.nodes.some((node) => node.title === '老王')).toBe(false);
    expect(study.nodes.filter((node) => node.type === 'entity').every((node) => (node.memoryCount ?? 0) > 0)).toBe(true);
  });

  it('N7/N12 回填重跑幂等：记忆行零改动，用户决议不被改写，手工边不带补造证据', async () => {
    const xiaowang = await workEntity('小王');
    const zhouming = await workEntity('周明');
    const legacy = (data: Record<string, unknown>) => db.graphLink.create({ data: { id: `g128-legacy-${randomUUID()}`, topicId: T1, fromType: 'entity', fromId: xiaowang.id, toType: 'entity', toId: zhouming.id, relation: 'related', note: '', createdAt: STAMP, sourceType: 'legacy', verification: 'pending', evidence: '[]', ...data } as never });
    const verified = await legacy({});
    const dangling = await legacy({ fromId: 'g128-missing-entity', relation: 'about' });
    const decided = await legacy({ relation: 'contrasts', sourceType: 'rejected' });
    await submit({ kind: 'entity.alias.add', targetId: zhouming.id, expectedRevision: zhouming.revision, input: { entityId: zhouming.id, alias: '周工' } });
    const memoriesBefore = JSON.stringify(await db.memory.findMany({ orderBy: { id: 'asc' } }));
    const versionsBefore = await db.memoryVersion.count();
    const aliasBefore = JSON.stringify(await db.entityAlias.findMany({ orderBy: { id: 'asc' } }));
    expect(await backfill(db)).toEqual({ derived: 0, manualVerified: 1, manualPending: 1 });
    expect(await db.graphLink.findUniqueOrThrow({ where: { id: verified.id } })).toMatchObject({ sourceType: 'manual', verification: 'verified', verifiedScope: `topic:${T1}`, evidence: '[]' });
    expect(await db.graphLink.findUniqueOrThrow({ where: { id: dangling.id } })).toMatchObject({ sourceType: 'manual', verification: 'pending', verifiedScope: null, evidence: '[]' });
    expect(await db.graphLink.findUniqueOrThrow({ where: { id: decided.id } })).toMatchObject({ sourceType: 'rejected', evidence: '[]' });
    expect(await backfill(db)).toEqual({ derived: 0, manualVerified: 0, manualPending: 0 });
    expect(JSON.stringify(await db.memory.findMany({ orderBy: { id: 'asc' } }))).toBe(memoriesBefore);
    expect(await db.memoryVersion.count()).toBe(versionsBefore);
    expect(JSON.stringify(await db.entityAlias.findMany({ orderBy: { id: 'asc' } }))).toBe(aliasBefore);
    // N12：任何手工边都不带记忆证据，并且要么有已核验的清单授权，要么在待核对里。
    const manual = await db.graphLink.findMany({ where: { sourceType: { in: ['manual', 'confirmed'] } } });
    expect(manual.length).toBeGreaterThanOrEqual(2);
    for (const link of manual) {
      expect(link.evidence).toBe('[]');
      expect(link.verification === 'verified' ? Boolean(link.verifiedScope) : link.verification === 'pending').toBe(true);
    }
    // 待核对的边不画在图上，也不参与召回；核验不过可以拒绝。
    const view = await readGraph({ topicId: T1, perspective: 'all' });
    expect(view.edges.some((edge) => edge.id === dangling.id)).toBe(false);
    expect(view.pendingLinks.map((link) => link.id)).toContain(dangling.id);
    const danglingCurrent = await db.graphLink.findUniqueOrThrow({ where: { id: dangling.id } });
    await expect(submit({ kind: 'graph.link.verify', targetId: dangling.id, expectedRevision: danglingCurrent.revision, input: {} })).rejects.toMatchObject({ code: 'LINK_UNVERIFIABLE' });
    expect((await submit({ kind: 'graph.link.reject', targetId: dangling.id, expectedRevision: danglingCurrent.revision, input: {} })).status).toBe('applied');
    expect((await readGraph({ topicId: T1, perspective: 'all' })).pendingLinks.map((link) => link.id)).not.toContain(dangling.id);
  });

  it('N9 已绑定的设备不做实体扩展；图谱读取不进离线缓存', async () => {
    const { graphRecallAvailable } = await import('./memory-graph/recall.js');
    const { canCache } = await import('./workspace-relay.js');
    setGraph(true);
    expect(graphRecallAvailable()).toBe(true);
    expect(canCache('/api/v1/knowledge/graph?topicId=x&mode=fast')).toBe(false);
    expect(canCache('/api/v1/knowledge/graph/ask')).toBe(false);
    expect(canCache('/api/v1/knowledge/memories?topicId=x')).toBe(true);
    const zhouming = await workEntity('周明');
    expect(await db.entityAlias.findFirst({ where: { entityId: zhouming.id, alias: '周工' } })).not.toBeNull();
    const work = entry.memoryScopeFor({ identityId: 'work', topicId: T1 });
    const timeline = (await db.personalTimeline.findFirstOrThrow({ select: { id: true, workspaceId: true } }));
    const personal = entry.memoryScopeFor({ identityId: 'personal', timelineId: timeline.id });
    const range = { scope: { ownerId: owner.id, workspaceId: timeline.workspaceId, timelineId: timeline.id }, afterSeq: 0, beforeSeq: 1_000_000, cutoffAt: '2099-01-01T00:00:00.000Z', limit: 8, question: '王叔有什么安排' };
    const free = {
      work: await entry.selectWorkMemory(work, { userText: '周工那块活儿啥时候弄完' }),
      personal: await db.$transaction((tx) => entry.personalContextFacts(tx, personal, range, { graph: true })),
    };
    expect(free.work.stats.graph?.reads).toBe(2);
    expect(free.work.recallText).toContain(`id=${WORK.zhouming.id} r`);
    expect(free.personal.some((row) => row.content === '老王下周三生日')).toBe(true);
    process.env.DOVUN_SYNC_URL = 'http://127.0.0.1:1';
    process.env.DOVUN_SYNC_TOKEN = 'g128-synthetic-binding-token';
    try {
      expect(graphRecallAvailable()).toBe(false);
      const bound = {
        work: await entry.selectWorkMemory(work, { userText: '周工那块活儿啥时候弄完' }),
        personal: await db.$transaction((tx) => entry.personalContextFacts(tx, personal, range, { graph: true })),
      };
      // 绑定后回退到今天的召回：没有实体扩展的索引读，别名不生效。
      expect(bound.work.stats.graph).toBeUndefined();
      expect(bound.work.recallText).not.toContain(`id=${WORK.zhouming.id} r`);
      expect(bound.personal.some((row) => row.content === '老王下周三生日')).toBe(false);
    } finally {
      delete process.env.DOVUN_SYNC_URL;
      delete process.env.DOVUN_SYNC_TOKEN;
    }
    expect(graphRecallAvailable()).toBe(true);
  });

  it('N11 重连后旧回填或旧快照不让已退役、已硬删除的对象复活', async () => {
    setGraph(true);
    const fact = await remember('社区医院周六上午人最少');
    // 快照：硬删除之前的一份完整副本。
    const incoming = `${scratch.directory}/incoming.db`;
    await db.$executeRawUnsafe(`VACUUM INTO '${incoming.replaceAll("'", "''")}'`);
    await db.$transaction(async (tx) => purgeMemory(tx, fact.id));
    expect(await db.memory.findUnique({ where: { id: fact.id } })).toBeNull();
    expect(await db.memoryVersion.count({ where: { memoryId: fact.id } })).toBe(0);
    expect(await db.personalFactAccess.findUnique({ where: { memoryId: fact.id } })).toBeNull();
    expect(await db.memoryGraphDenial.findMany({ where: { memoryId: fact.id, reason: 'delete' } })).toHaveLength(1);
    // 滞后的回填带来一条停在旧版本上的派生边：读不到。
    const mom = await db.entity.findFirstOrThrow({ where: { name: '妈妈' } });
    const stale = await db.graphLink.create({ data: { topicId: null, fromType: 'memory', fromId: fact.id, toType: 'entity', toId: mom.id, relation: 'mentions', createdAt: STAMP, sourceType: 'legacy', verification: 'pending', evidence: JSON.stringify([{ type: 'memory', id: fact.id, revision: fact.revision }]) } as never });
    await backfill(db);
    let view = await readGraph({ topicId: T1, perspective: 'all' });
    expect(view.nodes.some((node) => node.rawId === fact.id)).toBe(false);
    expect(view.edges.some((edge) => edge.id === stale.id)).toBe(false);
    await db.graphLink.delete({ where: { id: stale.id } });
    // 旧快照并入活库：被拒的记忆、版本、授权行和以它为来源的行都丢弃。
    const linksBefore = await db.graphLink.count();
    const { mergeSnapshotDatabase } = await import('./snapshot-merge.js');
    await mergeSnapshotDatabase(scratch.url.slice('file:'.length), incoming);
    expect(await db.memory.findUnique({ where: { id: fact.id } })).toBeNull();
    expect(await db.memoryVersion.count({ where: { memoryId: fact.id } })).toBe(0);
    expect(await db.personalFactAccess.findUnique({ where: { memoryId: fact.id } })).toBeNull();
    expect(await db.graphLink.count({ where: { OR: [{ fromId: fact.id }, { toId: fact.id }] } })).toBe(0);
    expect(await db.graphLink.count()).toBe(linksBefore);
    // 退役同理：旧快照里退役前的版本不会盖回活库。
    expect((await db.memory.findUniqueOrThrow({ where: { id: WORK.backup.id } })).status).toBe('retired');
    view = await readGraph({ topicId: T1, perspective: 'all' });
    expect(view.nodes.some((node) => node.rawId === fact.id)).toBe(false);
    // 个人助手也召回不到它。
    expect(text((await world.personal('社区医院什么时候人少')).requests)).not.toContain('社区医院周六上午人最少');
  });
});
