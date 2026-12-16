import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { useScratchDatabase } from '../../test/scratch-db.mjs';
import type { MemoryWorld, STAMP as StampType } from '../../test/memory-golden.mjs';

/**
 * 统一记忆图谱 #128 复审回归（CR #130 B1–B3）：合成数据、独立 scratch 库。
 * B1 连接/MCP 调用者的视角与清单授权；B2 合并/别名的证据版本、状态、时间线与授权复核；
 * B3 写入版本/状态校验、陈旧 verify/reject/alias.remove 与并发写不互相覆盖。
 */

let scratch: Awaited<ReturnType<typeof useScratchDatabase>>;
let app: typeof import('../app.js')['app'];
let db: typeof import('../infrastructure/prisma.js')['personalStore'];
let world: MemoryWorld;
let STAMP: typeof StampType;
let graph: import('./knowledge-graph.js').KnowledgeGraph;
let commands: typeof import('./commands.js')['CommandService'];
let owner: typeof import('./security.js')['ownerActor'];
let setGraph: typeof import('./memory-graph/flag.js')['setMemoryGraphEnabled'];
let syncLabelEntities: typeof import('./knowledge.js')['syncLabelEntities'];
let createOwnerBootstrapToken: typeof import('./security.js')['createOwnerBootstrapToken'];
let startMemoryWorld: typeof import('../../test/memory-golden.mjs')['startMemoryWorld'];

const T1 = 'g128-sec-topic';
const submit = (command: Record<string, unknown>, actor = owner) => new commands().submit(actor, { requestId: `g128-sec-${randomUUID()}`, commands: [command as never] });
const workEntity = async (name: string) => db.entity.findFirstOrThrow({ where: { name, timelineId: null } });
const remember = async (content: string, audiences: string[] = []) => {
  const response = await world.personalPost('/api/personal/facts', { requestKey: randomUUID(), action: 'remember', content, audiences });
  if (response.status !== 200) throw new Error(`记住个人事实失败：${response.status} ${response.text}`);
  await world.drainPersonal();
  return db.memory.findFirstOrThrow({ where: { content } });
};

let memorySeq = 0;
async function seedWorkMemory(input: { id: string; title: string; content: string; labels: string[] }) {
  const row = { ...input, topicId: T1, kind: 'fact', importance: 3 };
  await db.memory.create({ data: { ...row, labels: JSON.stringify(row.labels), identityId: 'work', status: 'active', origin: 'manual', revision: 1, evidence: '[]', createdAt: STAMP, updatedAt: STAMP } });
  await db.$transaction(async (tx) => { await syncLabelEntities(tx, { ...row, revision: 1 }); });
  return row;
}

beforeAll(async () => {
  scratch = await useScratchDatabase('wwa-memory-graph-security-');
  app = (await import('../app.js')).app;
  db = (await import('../infrastructure/prisma.js')).personalStore;
  owner = (await import('./security.js')).ownerActor;
  ({ createOwnerBootstrapToken } = await import('./security.js'));
  graph = new (await import('./knowledge-graph.js')).KnowledgeGraph();
  commands = (await import('./commands.js')).CommandService;
  setGraph = (await import('./memory-graph/flag.js')).setMemoryGraphEnabled;
  ({ syncLabelEntities } = await import('./knowledge.js'));
  ({ startMemoryWorld, STAMP } = await import('../../test/memory-golden.mjs'));
  world = await startMemoryWorld({ app, prisma: db, empty: true });
  await db.topic.upsert({ where: { id: T1 }, create: { id: T1, name: '合成-权限回归', createdAt: STAMP, updatedAt: STAMP }, update: {} });
  await seedWorkMemory({ id: 'g128-sec-xiaowang', title: '报销接口负责人', content: '小王负责报销接口', labels: ['小王'] });
}, 180_000);

afterAll(async () => {
  setGraph(null);
  await world?.close();
  await db?.$disconnect();
  await scratch?.close();
});

describe('统一记忆图谱复审回归', () => {
  it('B1 连接/MCP 调用者的默认与显式视角只返回自己清单内获授权的证据', async () => {
    setGraph(true);
    await submit({ kind: 'personal.entity.create', input: { name: '妈妈', aliases: ['我妈'] } });
    const privateFact = await remember('妈妈对青霉素过敏');
    const sharedWorkFact = await remember('妈妈每周三去社区医院拿药', ['work']);
    await remember('妈妈习惯早上六点散步', ['study']);
    // 个人实体与工作实体合并：合并产生的别名同时带工作和私有个人证据，连接视角既看不到别名也不应把它计入记忆数。
    await submit({ kind: 'personal.entity.create', input: { name: '老王', aliases: ['王叔'] } });
    await remember('老王下周三生日');
    const wang = await db.entity.findFirstOrThrow({ where: { name: '老王' } });
    const xiaowang = await workEntity('小王');
    expect((await submit({ kind: 'entity.merge', targetId: wang.id, expectedRevision: wang.revision, input: { survivorId: xiaowang.id, survivorRevision: xiaowang.revision } })).status).toBe('applied');

    const login = await request(app).post('/api/v1/auth/session').send({ bootstrapToken: createOwnerBootstrapToken() });
    const cookie = String(login.headers['set-cookie']![0]).split(';')[0];
    const csrf = login.body.data.csrfToken as string;
    const created = await request(app).post('/api/v1/connections').set('Cookie', cookie).set('X-CSRF-Token', csrf).send({ name: '合成连接', host: 'codex', topicIds: [T1], autoActions: [], includeInbox: false });
    expect(created.status).toBe(200);
    const connectionId = created.body.data.id as string;
    const token = created.body.data.token as string;
    const connectionActor = (await import('./security.js')).actorFromConnection(await db.connection.findUniqueOrThrow({ where: { id: connectionId } }));
    const hidden = [privateFact.id, privateFact.content, sharedWorkFact.content, '妈妈', '老王', '王叔', '我妈', '老王下周三生日'];

    const get = (query: string, bearer = token) => request(app).get(`/api/v1/knowledge/graph?${query}`).set('Authorization', `Bearer ${bearer}`);
    const defaultView = await get(`topicId=${T1}`);
    expect(defaultView.status, JSON.stringify(defaultView.body)).toBe(200);
    const data = defaultView.body.data;
    expect(data.nodes.some((node: { rawId: string }) => node.rawId === 'g128-sec-xiaowang')).toBe(true);
    expect(data.nodes.some((node: { rawId: string }) => node.rawId === xiaowang.id)).toBe(true);
    for (const marker of hidden) expect(JSON.stringify(data)).not.toContain(marker);
    expect(data.nodes.some((node: { rawId: string }) => node.rawId === privateFact.id)).toBe(false);
    expect(data.mergeCandidates).toEqual([]);
    expect(data.pendingLinks).toEqual([]);
    expect(data.perspectives).toEqual(['all', 'work']);
    const xiaowangNode = data.nodes.find((node: { rawId: string }) => node.rawId === xiaowang.id);
    expect(xiaowangNode.aliases ?? []).not.toContain('老王');
    expect(xiaowangNode.aliases ?? []).not.toContain('王叔');
    expect(xiaowangNode.memoryCount).toBe(1);

    const workView = await get(`topicId=${T1}&perspective=work`);
    expect(workView.status).toBe(200);
    for (const marker of hidden) expect(JSON.stringify(workView.body.data)).not.toContain(marker);

    // 显式个人/学习视角对连接直接拒绝；未授权清单仍由原有范围校验拒绝；省略 topicId 也不能读收集箱。
    for (const perspective of ['personal', 'study']) {
      const denied = await get(`topicId=${T1}&perspective=${perspective}`);
      expect(denied.status).toBe(403);
      expect(denied.body.code).toBe('SCOPE_DENIED');
    }
    expect((await get(`topicId=g128-sec-other`)).status).toBe(403);
    expect((await get('')).status).toBe(403);
    // 直接走应用的图谱读取同样受限，不能把连接 actor 当所有者。
    const direct = await graph.read(connectionActor, { topicId: T1, range: 5 }) as unknown as { nodes: Array<{ rawId: string }>; perspectives: string[] };
    for (const marker of hidden) expect(JSON.stringify(direct)).not.toContain(marker);
    expect(direct.nodes.some((node) => node.rawId === privateFact.id)).toBe(false);
    expect(direct.perspectives).toEqual(['all', 'work']);
    await expect(graph.read(connectionActor, { topicId: T1, perspective: 'personal' })).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
    await expect(graph.read(connectionActor, { topicId: T1, perspective: 'study' })).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
  });

  it('B2 退役、旧版本、坏登记和失去时间线授权的证据不能支撑别名或合并', async () => {
    setGraph(true);
    const retireMe = await seedWorkMemory({ id: 'g128-sec-lisi', title: '旧负责人', content: '李四负责旧接口', labels: ['李四'] });
    const lisi = await workEntity('李四');
    expect((await submit({ kind: 'memory.retire', targetId: retireMe.id, expectedRevision: 1, input: { reason: '不再适用' } })).status).toBe('applied');
    const before = {
      lisi: await db.entity.findUniqueOrThrow({ where: { id: lisi.id } }),
      aliases: await db.entityAlias.count({ where: { entityId: lisi.id } }),
      changes: await db.changeRecord.count(),
    };
    await expect(submit({ kind: 'entity.alias.add', targetId: lisi.id, expectedRevision: lisi.revision, input: { entityId: lisi.id, alias: '李工' } })).rejects.toMatchObject({ code: 'EVIDENCE_STALE' });
    expect(await db.entityAlias.count({ where: { entityId: lisi.id } })).toBe(0);
    expect(await db.entity.findUniqueOrThrow({ where: { id: lisi.id } })).toMatchObject({ revision: before.lisi.revision, state: 'active' });
    expect(await db.changeRecord.count()).toBe(before.changes);

    await seedWorkMemory({ id: 'g128-sec-wangwu', title: '新负责人', content: '王五负责新接口', labels: ['王五'] });
    const wangwu = await workEntity('王五');
    await expect(submit({ kind: 'entity.merge', targetId: lisi.id, expectedRevision: lisi.revision, input: { survivorId: wangwu.id, survivorRevision: wangwu.revision } })).rejects.toMatchObject({ code: 'EVIDENCE_STALE' });
    expect(await db.entity.findUniqueOrThrow({ where: { id: lisi.id } })).toMatchObject({ state: 'active', revision: lisi.revision });
    expect(await db.entity.findUniqueOrThrow({ where: { id: wangwu.id } })).toMatchObject({ state: 'active', revision: wangwu.revision, mergedIntoId: null });
    expect(await db.changeRecord.count()).toBe(before.changes);

    // 边登记在旧版本：即使记忆行有效且 active，也不能用旧版本快照写入。
    const oldVersion = await seedWorkMemory({ id: 'g128-sec-zhaoliu', title: '赵六负责接口', content: '赵六负责退款接口', labels: ['赵六'] });
    const zhaoliu = await workEntity('赵六');
    await db.graphLink.updateMany({ where: { fromType: 'memory', fromId: oldVersion.id, toId: zhaoliu.id }, data: { evidence: JSON.stringify([{ type: 'memory', id: oldVersion.id, revision: 99 }]) } });
    await expect(submit({ kind: 'entity.alias.add', targetId: zhaoliu.id, expectedRevision: zhaoliu.revision, input: { entityId: zhaoliu.id, alias: '赵工' } })).rejects.toMatchObject({ code: 'EVIDENCE_STALE' });
    expect(await db.entityAlias.count({ where: { entityId: zhaoliu.id } })).toBe(0);
    expect(await db.entity.findUniqueOrThrow({ where: { id: zhaoliu.id } })).toMatchObject({ revision: zhaoliu.revision, state: 'active' });

    // 个人事实仍在 Memory 里但已不在当前所有者时间线的授权范围内：同样不能用于个人实体决议。
    await submit({ kind: 'personal.entity.create', input: { name: '爸爸', aliases: ['我爸'] } });
    const dadFact = await remember('爸爸下月生日');
    const dad = await db.entity.findFirstOrThrow({ where: { name: '爸爸' } });
    await db.personalFactAccess.deleteMany({ where: { memoryId: dadFact.id } });
    await expect(submit({ kind: 'entity.alias.add', targetId: dad.id, expectedRevision: dad.revision, input: { entityId: dad.id, alias: '老爸' } })).rejects.toMatchObject({ code: 'EVIDENCE_STALE' });
    expect(await db.entityAlias.count({ where: { entityId: dad.id, alias: '老爸' } })).toBe(0);
    expect(await db.entity.findUniqueOrThrow({ where: { id: dad.id } })).toMatchObject({ revision: dad.revision, state: 'active' });
  });

  it('B3 省略或过时版本、陈旧 alias.remove 和 verify/reject 都必须冲突且不覆盖先写', async () => {
    setGraph(true);
    const aMem = await seedWorkMemory({ id: `g128-sec-a-${++memorySeq}`, title: '甲负责接口', content: '甲负责登录接口', labels: ['甲'] });
    const jia = await workEntity('甲');
    const aliasInput = { entityId: jia.id, alias: '小甲' };
    await expect(submit({ kind: 'entity.alias.add', targetId: jia.id, input: aliasInput })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    await expect(submit({ kind: 'entity.alias.add', targetId: jia.id, expectedRevision: jia.revision + 1, input: aliasInput })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(await db.entityAlias.count({ where: { entityId: jia.id } })).toBe(0);
    expect((await submit({ kind: 'entity.alias.add', targetId: jia.id, expectedRevision: jia.revision, input: aliasInput })).status).toBe('applied');
    const afterAdd = await db.entity.findUniqueOrThrow({ where: { id: jia.id } });
    const alias = await db.entityAlias.findFirstOrThrow({ where: { entityId: jia.id, alias: '小甲' } });
    expect(afterAdd.revision).toBe(jia.revision + 1);
    await expect(submit({ kind: 'entity.alias.remove', targetId: alias.id, input: {} })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    await expect(submit({ kind: 'entity.alias.remove', targetId: alias.id, expectedRevision: jia.revision, input: {} })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect((await db.entityAlias.findUniqueOrThrow({ where: { id: alias.id } })).state).toBe('active');
    expect((await submit({ kind: 'entity.alias.remove', targetId: alias.id, expectedRevision: afterAdd.revision, input: {} })).status).toBe('applied');
    expect((await db.entityAlias.findUniqueOrThrow({ where: { id: alias.id } })).state).toBe('rejected');
    await expect(submit({ kind: 'entity.alias.remove', targetId: alias.id, expectedRevision: afterAdd.revision + 1, input: {} })).rejects.toMatchObject({ code: 'ALIAS_NOT_ACTIVE' });
    expect((await db.entityAlias.findUniqueOrThrow({ where: { id: alias.id } })).state).toBe('rejected');

    // 合并：被合并实体和幸存者的版本都强制；陈旧或缺失时不写任何一方。
    await seedWorkMemory({ id: `g128-sec-b-${++memorySeq}`, title: '乙负责接口', content: '乙负责订单接口', labels: ['乙'] });
    await seedWorkMemory({ id: `g128-sec-c-${++memorySeq}`, title: '丙负责接口', content: '丙负责支付接口', labels: ['丙'] });
    const yi = await workEntity('乙');
    const bing = await workEntity('丙');
    await expect(submit({ kind: 'entity.merge', targetId: yi.id, input: { survivorId: bing.id, survivorRevision: bing.revision } })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    await expect(submit({ kind: 'entity.merge', targetId: yi.id, expectedRevision: yi.revision, input: { survivorId: bing.id, survivorRevision: bing.revision + 1 } })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(await db.entity.findUniqueOrThrow({ where: { id: yi.id } })).toMatchObject({ state: 'active', revision: yi.revision });
    expect(await db.entity.findUniqueOrThrow({ where: { id: bing.id } })).toMatchObject({ state: 'active', revision: bing.revision });
    expect((await submit({ kind: 'entity.merge', targetId: yi.id, expectedRevision: yi.revision, input: { survivorId: bing.id, survivorRevision: bing.revision } })).status).toBe('applied');
    const merged = await db.entity.findUniqueOrThrow({ where: { id: yi.id } });
    const survivor = await db.entity.findUniqueOrThrow({ where: { id: bing.id } });
    expect(merged).toMatchObject({ state: 'merged', mergedIntoId: bing.id });
    await expect(submit({ kind: 'entity.merge', targetId: yi.id, expectedRevision: yi.revision, input: { survivorId: bing.id, survivorRevision: bing.revision } })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(await db.entity.findUniqueOrThrow({ where: { id: yi.id } })).toMatchObject({ state: 'merged', revision: merged.revision, mergedIntoId: bing.id });
    expect(await db.entity.findUniqueOrThrow({ where: { id: bing.id } })).toMatchObject({ state: 'active', revision: survivor.revision });

    // 个人实体改名、退役同样强制版本与状态。
    await submit({ kind: 'personal.entity.create', input: { name: '小姨', aliases: ['姨'] } });
    const aunt = await db.entity.findFirstOrThrow({ where: { name: '小姨' } });
    await expect(submit({ kind: 'personal.entity.rename', targetId: aunt.id, input: { name: '姨妈' } })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect((await db.entity.findUniqueOrThrow({ where: { id: aunt.id } })).name).toBe('小姨');
    expect((await submit({ kind: 'personal.entity.rename', targetId: aunt.id, expectedRevision: aunt.revision, input: { name: '姨妈' } })).status).toBe('applied');
    const renamed = await db.entity.findUniqueOrThrow({ where: { id: aunt.id } });
    await expect(submit({ kind: 'personal.entity.retire', targetId: aunt.id, input: {} })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    await expect(submit({ kind: 'personal.entity.retire', targetId: aunt.id, expectedRevision: aunt.revision, input: {} })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect((await submit({ kind: 'personal.entity.retire', targetId: aunt.id, expectedRevision: renamed.revision, input: {} })).status).toBe('applied');
    expect((await db.entity.findUniqueOrThrow({ where: { id: aunt.id } })).state).toBe('retired');
    await expect(submit({ kind: 'personal.entity.rename', targetId: aunt.id, expectedRevision: renamed.revision + 1, input: { name: '姨妈妈' } })).rejects.toMatchObject({ code: 'ENTITY_NOT_ACTIVE' });

    // 旧手工边：缺失或过时版本、陈旧 verify/reject 冲突，且保持先到的核验/拒绝状态。
    const makePending = async (relation: 'related' | 'about' | 'contrasts' = 'related') => db.graphLink.create({ data: { id: `g128-sec-link-${++memorySeq}`, topicId: T1, fromType: 'memory', fromId: aMem.id, toType: 'memory', toId: 'g128-sec-xiaowang', relation, note: '', createdAt: STAMP, sourceType: 'manual', verification: 'pending', verifiedScope: null, evidence: '[]' } });
    const rejectedLink = await makePending();
    await expect(submit({ kind: 'graph.link.verify', targetId: rejectedLink.id, input: {} })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(await db.graphLink.findUniqueOrThrow({ where: { id: rejectedLink.id } })).toMatchObject({ verification: 'pending', sourceType: 'manual', revision: 1 });
    expect((await submit({ kind: 'graph.link.reject', targetId: rejectedLink.id, expectedRevision: 1, input: {} })).status).toBe('applied');
    expect(await db.graphLink.findUniqueOrThrow({ where: { id: rejectedLink.id } })).toMatchObject({ sourceType: 'rejected', verification: 'not_required', revision: 2 });
    await expect(submit({ kind: 'graph.link.verify', targetId: rejectedLink.id, expectedRevision: 1, input: {} })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    await expect(submit({ kind: 'graph.link.verify', targetId: rejectedLink.id, expectedRevision: 2, input: {} })).rejects.toMatchObject({ code: 'LINK_NOT_PENDING' });
    expect(await db.graphLink.findUniqueOrThrow({ where: { id: rejectedLink.id } })).toMatchObject({ sourceType: 'rejected', verification: 'not_required', revision: 2 });

    const verifiedLink = await makePending('about');
    await expect(submit({ kind: 'graph.link.reject', targetId: verifiedLink.id, expectedRevision: 99, input: {} })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect((await submit({ kind: 'graph.link.verify', targetId: verifiedLink.id, expectedRevision: 1, input: {} })).status).toBe('applied');
    expect(await db.graphLink.findUniqueOrThrow({ where: { id: verifiedLink.id } })).toMatchObject({ sourceType: 'manual', verification: 'verified', verifiedScope: `topic:${T1}`, revision: 2 });
    await expect(submit({ kind: 'graph.link.reject', targetId: verifiedLink.id, expectedRevision: 1, input: {} })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    await expect(submit({ kind: 'graph.link.reject', targetId: verifiedLink.id, expectedRevision: 2, input: {} })).rejects.toMatchObject({ code: 'LINK_NOT_PENDING' });
    expect(await db.graphLink.findUniqueOrThrow({ where: { id: verifiedLink.id } })).toMatchObject({ sourceType: 'manual', verification: 'verified', verifiedScope: `topic:${T1}`, revision: 2 });

    // 并发提交两个都基于同一版本号的别名写入：一个成功，另一个必须版本冲突，最终只留下一条别名。
    await seedWorkMemory({ id: `g128-sec-d-${++memorySeq}`, title: '丁负责接口', content: '丁负责通知接口', labels: ['丁'] });
    const ding = await workEntity('丁');
    const results = await Promise.allSettled([
      submit({ kind: 'entity.alias.add', targetId: ding.id, expectedRevision: ding.revision, input: { entityId: ding.id, alias: '小丁' } }),
      submit({ kind: 'entity.alias.add', targetId: ding.id, expectedRevision: ding.revision, input: { entityId: ding.id, alias: '丁工' } }),
    ]);
    expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
    const failed = results.find((item): item is PromiseRejectedResult => item.status === 'rejected');
    expect(failed?.reason).toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(await db.entityAlias.count({ where: { entityId: ding.id } })).toBe(1);
    expect((await db.entity.findUniqueOrThrow({ where: { id: ding.id } })).revision).toBe(ding.revision + 1);
  });
});
