import { readFileSync, readdirSync } from 'node:fs';

import { join } from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { useScratchDatabase } from '../../test/scratch-db.mjs';
import type { Prisma } from '@prisma/client';
import type { MemoryTrimReason } from '../application/memory-recall.js';
import type { RecallAdjustment, RecallScenario } from './adjustment.js';

/**
 * 自然纠正 → 版本化调整建议（规格 §7）。证据行直接写入观测存储，模拟“原问题出站时留下的召回记录”。
 * 不调用模型；建议和待诊断记录都在数据库旁的本地文件里。
 */

type Scenario = RecallScenario;

let scratch: Awaited<ReturnType<typeof useScratchDatabase>>;
let adjustment: typeof import('./adjustment.js');
let trace: typeof import('./trace.js');
let flags: typeof import('./flags.js');
let policy: typeof import('./policy.js');
let store: typeof import('./store.js');
let db: typeof import('../infrastructure/prisma.js')['personalStore'];
let owner: typeof import('../application/security.js')['ownerActor'];

const QUESTION = '帮我安排本周的改造事项';
const CORRECTION = '不对，我习惯方案先给结论再给步骤';
const SECOND_CORRECTION = '说了先给结论，别再铺背景';
const SCENARIO: Scenario = { identityId: 'work', topicId: null, page: 'inbox', section: null };
const OTHER_PAGE: Scenario = { ...SCENARIO, page: 'focus' };

let clock = 0;
/** Strictly increasing timestamps, so message order never depends on the wall clock. */
const at = () => new Date(Date.UTC(2026, 10, 1, 0, 0, (clock += 1))).toISOString();

const STYLE = { identityId: 'work', kind: 'fact', title: '方案呈现习惯', content: '出方案时先给结论，再给不超过五步的做法，不要先铺背景', importance: 3, topicId: null, status: 'active', origin: 'manual' };
const createMemory = (row: object) => db.memory.create({ data: { revision: 1, labels: '[]', evidence: '[]', health: 'current', ...STYLE, createdAt: at(), updatedAt: at(), ...row } as Prisma.MemoryCreateInput });

async function seed() {
  flags.setMemoryAccessFlags({ ...flags.memoryAccessFlags(), shadow: true });
  store.removeStore();
  trace.resetMemoryTraceState();
  clock = 0;
  await db.conversation.deleteMany({});
  await db.memoryVersion.deleteMany({ where: { memory: { id: { startsWith: 'adj-' } } } });
  await db.memory.deleteMany({ where: { id: { startsWith: 'adj-' } } });
  for (const row of [
    { id: 'adj-confirm', kind: 'constraint', title: '改动先确认', content: '任何业务修改都先出方案，等用户确认后再执行' },
    { id: 'adj-backup', title: '数据库备份窗口', content: '每天凌晨两点执行一次全量备份任务' },
    { id: 'adj-style' },
  ]) await createMemory(row);
}

type Evidence = { sent?: string[]; trimmed?: Array<{ id: string; reason: MemoryTrimReason }>; recorded?: boolean };

/** A user message that got a completed run, with the evidence that run left behind. */
async function answeredTurn(conversationId: string, content: string, evidence: Evidence = {}) {
  const question = await db.message.create({ data: { conversationId, role: 'user', content, status: 'completed', createdAt: at() } });
  const run = await db.agentRun.create({ data: {
    conversationId, sourceUserMessageId: question.id, requestKey: `req-${question.id}`, requestHash: 'hash', state: 'completed',
    contextJson: '{}', modelMessagesJson: '[]', cursorJson: '{}', createdAt: at(), updatedAt: at(), completedAt: at(),
  } });
  if (evidence.recorded === false) return { question, run };
  const sent = evidence.sent ?? ['adj-confirm', 'adj-backup'];
  const item = (id: string) => ({ id, revision: 1, source: 'work-memory' as const, placement: 'recall' as const });
  const common = { runId: run.id, turnId: question.id, round: 0, attemptId: 'attempt-1', identityId: 'work', now: new Date('2099-06-01T10:00:00.000Z') };
  await trace.writeMemoryTrace({ ...common, stage: 'selected', items: sent.map(item), trimmed: (evidence.trimmed ?? [{ id: 'adj-style', reason: 'index_budget' as const }]).map((entry) => ({ ...entry, revision: 1 })) });
  await trace.writeMemoryTrace({ ...common, stage: 'loaded', items: sent.map(item), trimmed: [] });
  await trace.writeMemoryTrace({ ...common, stage: 'sent', items: sent.map(item), trimmed: [] });
  return { question, run };
}

const say = (conversationId: string, content: string) => db.message.create({ data: { conversationId, role: 'user', content, status: 'completed', createdAt: at() } });
const conversation = () => db.conversation.create({ data: { identityId: 'work', createdAt: at(), updatedAt: at() } });
const detect = (talk: { id: string }, reply: { id: string }, scenario: Scenario = SCENARIO) =>
  adjustment.detectMemoryCorrection({ conversationId: talk.id, correctionUserMessageId: reply.id, scenario, workspaceId: null, ownerId: owner.id });

/** The usual setup: a question with evidence, then a correction of its answer. */
async function corrected(evidence: Evidence = {}, correction = CORRECTION, scenario: Scenario = SCENARIO) {
  const talk = await conversation();
  const { question, run } = await answeredTurn(talk.id, QUESTION, evidence);
  const reply = await say(talk.id, correction);
  const outcome = await detect(talk, reply, scenario);
  return { talk, question, run, reply, outcome, originalUserMessageId: question.id, correctionUserMessageId: reply.id };
}

type Outcome = Awaited<ReturnType<typeof corrected>>['outcome'];
function suggestion(outcome: Outcome) {
  if (outcome.kind !== 'adjustment') throw new Error(`应当生成建议，实际是 ${outcome.kind}`);
  return outcome.adjustment;
}

beforeAll(async () => {
  scratch = await useScratchDatabase('wwa-memory-adjustment-');
  adjustment = await import('./adjustment.js');
  trace = await import('./trace.js');
  flags = await import('./flags.js');
  policy = await import('./policy.js');
  store = await import('./store.js');
  db = (await import('../infrastructure/prisma.js')).personalStore;
  owner = (await import('../application/security.js')).ownerActor;
}, 180_000);

beforeEach(seed);

afterAll(async () => {
  flags?.setMemoryAccessFlags(null);
  await db?.$disconnect();
  await scratch?.close();
});

describe('纠正检测', () => {
  it('普通的追问不是纠正：不生成建议，也不留待诊断', async () => {
    const { outcome } = await corrected({}, '那下周呢');
    expect(outcome).toEqual({ kind: 'none' });
    expect(await adjustment.listAdjustments()).toEqual([]);
    expect(adjustment.listPending()).toEqual([]);
  });

  it('三要素齐全时生成查询扩展建议，证据指向原问题、当时的召回记录和当前可读的来源', async () => {
    const { talk, question, reply, outcome } = await corrected();
    const created = suggestion(outcome);
    expect(outcome).toMatchObject({ kind: 'adjustment', created: true });
    expect(created).toMatchObject({
      targetId: 'adj-style', targetRevision: 1, kind: 'query_expansion', status: 'shadow', version: 1, previousId: null,
      ownerId: owner.id, workspaceId: null, scenario: SCENARIO,
      evidence: { conversationId: talk.id, originalUserMessageId: question.id, correctionUserMessageId: reply.id, originalAttemptId: 'attempt-1', policyVersion: policy.memoryPolicyVersion() },
    });
    // 扩展词是纠正里命中目标、而原问题里没有的词。
    expect(created.terms.length).toBeGreaterThanOrEqual(2);
    for (const term of ['结论', '习惯', '先给']) expect(created.terms).toContain(term);
    // 触发词是原问题里目标标题之外的词。
    expect(created.trigger.anchors).toContain('改造');
    expect(created.trigger.anchors).not.toContain('习惯');
    // 一个共用的词不够：「帮我」出现在各种问题里。
    expect(created.trigger.minHits).toBe(2);
    expect(adjustment.listPending()).toEqual([]);
  });

  it.each(['recall_budget', 'top_k', 'score_floor'] as const)('目标已在候选池里、只因 %s 没进请求时生成重排建议，不带任何扩展词', async (reason) => {
    const created = suggestion((await corrected({ trimmed: [{ id: 'adj-style', reason }] })).outcome);
    expect(created).toMatchObject({ kind: 'rerank', targetId: 'adj-style' });
    // 重排只把目标排到前面，不往查询里加词：加词会把标题相近的别的记忆一起带进来。
    expect(created.terms).toEqual([]);
  });

  it('只以标题出现在索引里的目标不算在候选池里', async () => {
    expect(suggestion((await corrected({ trimmed: [{ id: 'adj-style', reason: 'below_gate' }] })).outcome).kind).toBe('query_expansion');
  });

  it('关闭时不检测，也不留下证据', async () => {
    flags.setMemoryAccessFlags(null);
    const { run, outcome } = await corrected();
    expect(outcome).toEqual({ kind: 'none' });
    expect(await adjustment.listAdjustments()).toEqual([]);
    expect(adjustment.listPending()).toEqual([]);
    expect(await trace.readMemoryTraceRows(run.id)).toEqual([]);
  });
});

describe('证据不全只记待诊断', () => {
  type Detected = { outcome: unknown; originalUserMessageId?: string; correctionUserMessageId?: string };
  async function expectPending(result: Detected, reason: string) {
    expect(result.outcome).toEqual({ kind: 'pending', reason });
    expect(await adjustment.listAdjustments()).toEqual([]);
    const pending = adjustment.listPending();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ reason, originalUserMessageId: result.originalUserMessageId ?? null, correctionUserMessageId: result.correctionUserMessageId });
    // Identifiers and a reason only.
    expect(Object.keys(pending[0]!).sort()).toEqual(['conversationId', 'correctionUserMessageId', 'createdAt', 'expiresAt', 'id', 'originalUserMessageId', 'reason']);
  }

  it('这段对话里没有它所针对的问题', async () => {
    const talk = await conversation();
    const reply = await say(talk.id, CORRECTION);
    await expectPending({ outcome: await detect(talk, reply), correctionUserMessageId: reply.id }, 'no_original_question');
  });

  it('原问题出站时没有留下召回记录', async () => {
    await expectPending(await corrected({ recorded: false }), 'no_recall_record');
  });

  it('纠正内容对不上任何记忆，或重合的词太少', async () => {
    await expectPending(await corrected({}, '不对，不是我说的那个意思'), 'no_matching_source');
    await seed();
    // 只有一个共同的词不够。
    await expectPending(await corrected({}, '不对，再给我就行'), 'no_matching_source');
  });

  it('同时对上两条，分不清指哪条', async () => {
    await createMemory({ id: 'adj-twin', title: '呈现习惯', content: '方案要先给结论，再给不超过五步的做法，不要先铺背景' });
    await expectPending(await corrected(), 'ambiguous_target');
  });

  it('那条记忆当时就在请求里，问题不在召回', async () => {
    await expectPending(await corrected({ sent: ['adj-confirm', 'adj-backup', 'adj-style'] }), 'already_in_request');
  });

  it('目标已退役', async () => {
    await db.memory.update({ where: { id: 'adj-style' }, data: { status: 'retired' } });
    await expectPending(await corrected(), 'source_unavailable');
  });

  it('目标在别的清单里，建议不能扩范围', async () => {
    await db.memory.update({ where: { id: 'adj-style' }, data: { topicId: 'adj-other-list' } });
    await expectPending(await corrected(), 'out_of_scope');
    // 在那个清单自己的场景里，它是可读的来源。
    await seed();
    await db.memory.update({ where: { id: 'adj-style' }, data: { topicId: 'adj-other-list' } });
    expect(suggestion((await corrected({}, CORRECTION, { ...SCENARIO, topicId: 'adj-other-list' })).outcome).targetId).toBe('adj-style');
  });

  it('每一种待诊断原因都在清单里', () => {
    expect(adjustment.pendingReasons()).toEqual(['no_original_question', 'no_recall_record', 'no_matching_source', 'ambiguous_target', 'already_in_request', 'source_unavailable', 'out_of_scope']);
  });
});

describe('版本化', () => {
  it('对同一个回答的第二次纠正生成第二版并指向第一版；与生效版本相同的建议不重复记版', async () => {
    const { talk, outcome } = await corrected();
    const initial = suggestion(outcome);
    // 第一次纠正自己也得到了回答，但原问题仍是同一个。
    const second = await say(talk.id, SECOND_CORRECTION);
    const next = await detect(talk, second);
    const updated = suggestion(next);
    expect(next).toMatchObject({ kind: 'adjustment', created: true });
    expect(updated).toMatchObject({ version: 2, previousId: initial.id, kind: 'query_expansion' });
    expect(updated.terms).not.toEqual(initial.terms);
    expect(updated.evidence.originalUserMessageId).toBe(initial.evidence.originalUserMessageId);
    expect(updated.trigger.anchors).toEqual(initial.trigger.anchors);
    // 一字不差再纠正一次：生效的已经是这条，不记新版本。
    const repeat = await say(talk.id, SECOND_CORRECTION);
    expect(await detect(talk, repeat)).toEqual({ kind: 'adjustment', adjustment: updated, created: false });
    expect(await adjustment.listAdjustments()).toHaveLength(2);
  });

  it('建议只在做出它的场景里生效', async () => {
    const created = suggestion((await corrected()).outcome);
    const mine = (scenario: Scenario) => ({ ownerId: owner.id, workspaceId: null, scenario });
    expect(await adjustment.effectiveAdjustments(mine(SCENARIO))).toEqual([created]);
    expect(await adjustment.effectiveAdjustments(mine(OTHER_PAGE))).toEqual([]);
    expect(await adjustment.effectiveAdjustments(mine({ ...SCENARIO, topicId: 'adj-other-list' }))).toEqual([]);
  });

  it('与原问题有共同词的后续问题才触发', async () => {
    const created = suggestion((await corrected()).outcome);
    expect(adjustment.triggeredBy(created, '下个月的改造事项怎么排')).toBe(true);
    expect(adjustment.triggeredBy(created, '今天天气怎么样')).toBe(false);
    // 只共用「帮我」的问题不是同类；共用「帮我」「安排」的才是。
    expect(adjustment.triggeredBy(created, '帮我订一间会议室')).toBe(false);
    expect(adjustment.triggeredBy(created, '帮我安排下周的旅行')).toBe(true);
  });
});

describe('关闭与退回', () => {
  async function twoVersions() {
    const { talk, outcome } = await corrected();
    const initial = suggestion(outcome);
    const second = await say(talk.id, SECOND_CORRECTION);
    return [initial, suggestion(await detect(talk, second))] as const;
  }

  it('关闭某一版后整条建议不生效；退回后生效上一版；都不动记忆本身', async () => {
    const [first, second] = await twoVersions();
    const before = await db.memory.findMany({ where: { id: { startsWith: 'adj-' } }, orderBy: { id: 'asc' } });
    const versionsBefore = await db.memoryVersion.count();

    const mine = { ownerId: owner.id, workspaceId: null, scenario: SCENARIO };
    expect(await adjustment.disableAdjustment(second.id, mine)).toMatchObject({ status: 'disabled' });
    expect(await adjustment.effectiveAdjustments(mine)).toEqual([]);
    // 关闭不是退回：更早的版本还在，但也不生效。
    expect(await adjustment.findAdjustment(first.id)).toMatchObject({ status: 'shadow' });

    const rolled = await adjustment.rollbackAdjustment(second.id, mine);
    expect(rolled?.rolledBack).toMatchObject({ status: 'rolled_back' });
    expect(rolled?.effective).toMatchObject({ id: first.id, version: 1 });
    expect(await adjustment.effectiveAdjustments(mine)).toEqual([first]);

    expect((await adjustment.rollbackAdjustment(first.id, mine))?.effective).toBe(null);
    expect(await adjustment.effectiveAdjustments(mine)).toEqual([]);

    expect(await db.memory.findMany({ where: { id: { startsWith: 'adj-' } }, orderBy: { id: 'asc' } })).toEqual(before);
    expect(await db.memoryVersion.count()).toBe(versionsBefore);
    expect(await adjustment.disableAdjustment('missing', mine)).toBe(null);
    expect(await adjustment.rollbackAdjustment('missing', mine)).toBe(null);
  });
});

describe('有界，不保存正文', () => {
  it('建议文件只存扩展词和触发词，不存原问题和纠正的正文', async () => {
    await corrected();
    const stored = readFileSync(join(store.memoryAccessDir()!, 'adjustments.json'), 'utf8');
    for (const text of [QUESTION, CORRECTION, STYLE.content, '帮我安排', '改造事项']) expect(stored).not.toContain(text);
  });

  it('扩展词最多 8 个、每个不超过 8 字', async () => {
    await createMemory({ id: 'adj-many', title: '多种写法', content: '甲乙丙丁戊己庚辛壬癸 extraordinarily 子丑寅卯辰巳午未申酉戌亥' });
    const created = suggestion((await corrected({}, '不对，我说的是 甲乙丙丁戊己庚辛壬癸 extraordinarily 子丑寅卯辰巳午未申酉戌亥')).outcome);
    expect(created.targetId).toBe('adj-many');
    expect(created.terms).toHaveLength(8);
    expect(created.terms.every((term) => [...term].length <= 8)).toBe(true);
    expect(created.terms).not.toContain('extraordinarily');
  });

  it('到期的待诊断记录被清理', async () => {
    await corrected({ recorded: false });
    expect(adjustment.listPending()).toHaveLength(1);
    adjustment.purgePending(new Date(Date.now() + 8 * 24 * 3_600_000));
    expect(adjustment.listPending()).toEqual([]);
  });

  it('建议总数有上限，超出时最旧的先丢', async () => {
    const first = suggestion((await corrected()).outcome);
    const document = store.openDocument<{ schemaVersion: 1; adjustments: unknown[] }>('adjustments.json', { schemaVersion: 1, adjustments: [] })!;
    document.write({ schemaVersion: 1, adjustments: Array.from({ length: 500 }, (_, index) => ({ ...first, id: `old-${index}`, targetId: `old-target-${index}`, scenario: { ...SCENARIO, page: `page-${index}` } })) });
    const next = suggestion((await corrected()).outcome);
    const kept = await adjustment.listAdjustments();
    expect(kept).toHaveLength(500);
    expect(kept.at(-1)?.id).toBe(next.id);
    expect(kept.some((item) => item.id === 'old-0')).toBe(false);
  });

  it('换一个数据库就换一份建议，旧文件不留下', async () => {
    await corrected();
    expect(readdirSync(store.memoryAccessDir()!)).toContain('adjustments.json');
    store.removeStore();
    expect(await adjustment.listAdjustments()).toEqual([]);
  });
});

// ---- CR 回归（MEMORY-CR-4f4975a）-------------------------------------------------------------------
describe('CR-2 版本链和召回按所有者、工作区、身份和场景分开', () => {
  type Who = { ownerId: string; workspaceId: string | null | undefined; scenario: Scenario };
  const for_ = (who: Who) => adjustment.effectiveAdjustments(who);
  const detectAs = (talk: { id: string }, reply: { id: string }, over: Partial<Parameters<typeof adjustment.detectMemoryCorrection>[0]> = {}) =>
    adjustment.detectMemoryCorrection({ conversationId: talk.id, correctionUserMessageId: reply.id, scenario: SCENARIO, workspaceId: null, ownerId: owner.id, ...over });
  /** Another correction of the same question in `talk`. */
  async function correctAgain(talk: { id: string }, over: Partial<Parameters<typeof adjustment.detectMemoryCorrection>[0]> = {}) {
    const reply = await say(talk.id, SECOND_CORRECTION);
    return suggestion(await detectAs(talk, reply, over));
  }

  it('别的所有者在同一场景、同一目标上的建议：不生效，也不接成同一条版本链', async () => {
    const { talk } = await corrected();
    const mine = await correctAgain(talk);
    expect(mine).toMatchObject({ ownerId: owner.id, version: 2 });
    const theirTalk = await conversation();
    await answeredTurn(theirTalk.id, QUESTION);
    const theirReply = await say(theirTalk.id, CORRECTION);
    const theirs = suggestion(await detectAs(theirTalk, theirReply, { ownerId: 'someone-else' }));
    // 同一个场景、同一个目标，但不是同一个人：从第一版起算，不指向本机所有者的任何一版。
    expect(theirs).toMatchObject({ ownerId: 'someone-else', version: 1, previousId: null, targetId: mine.targetId });
    expect(await for_({ ownerId: owner.id, workspaceId: null, scenario: SCENARIO })).toEqual([mine]);
    expect(await for_({ ownerId: 'someone-else', workspaceId: null, scenario: SCENARIO })).toEqual([theirs]);
    expect(await for_({ ownerId: 'unknown-owner', workspaceId: null, scenario: SCENARIO })).toEqual([]);
  });

  it('本机未绑定和已绑定是两个状态：一边留下的建议不在另一边生效，也不接成同一条链', async () => {
    const unbound = suggestion((await corrected()).outcome);
    const boundTalk = await conversation();
    await answeredTurn(boundTalk.id, QUESTION);
    const boundReply = await say(boundTalk.id, CORRECTION);
    const bound = suggestion(await detectAs(boundTalk, boundReply, { workspaceId: 'ws-bound' }));
    expect(bound).toMatchObject({ workspaceId: 'ws-bound', version: 1, previousId: null });
    expect(unbound).toMatchObject({ workspaceId: null, version: 1, previousId: null });
    expect(await for_({ ownerId: owner.id, workspaceId: null, scenario: SCENARIO })).toEqual([unbound]);
    expect(await for_({ ownerId: owner.id, workspaceId: 'ws-bound', scenario: SCENARIO })).toEqual([bound]);
    // 没有说明本机是否绑定了工作区：什么都不生效。
    expect(await for_({ ownerId: owner.id, workspaceId: undefined, scenario: SCENARIO })).toEqual([]);
  });

  it('文件里身份不是工作助手、或所有者缺失的建议不生效', async () => {
    const created = suggestion((await corrected()).outcome);
    const document = store.openDocument<{ schemaVersion: 1; adjustments: RecallAdjustment[] }>('adjustments.json', { schemaVersion: 1, adjustments: [] })!;
    const write = (adjustments: unknown) => document.write({ schemaVersion: 1, adjustments } as { schemaVersion: 1; adjustments: RecallAdjustment[] });
    write([{ ...created, scenario: { ...SCENARIO, identityId: 'study' } } as unknown as RecallAdjustment]);
    expect(await for_({ ownerId: owner.id, workspaceId: null, scenario: SCENARIO })).toEqual([]);
    write([{ ...created, ownerId: undefined } as unknown as RecallAdjustment]);
    expect(await for_({ ownerId: owner.id, workspaceId: null, scenario: SCENARIO })).toEqual([]);
    write([{ ...created, workspaceId: undefined } as unknown as RecallAdjustment]);
    expect(await for_({ ownerId: owner.id, workspaceId: null, scenario: SCENARIO })).toEqual([]);
    write([created]);
    expect(await for_({ ownerId: owner.id, workspaceId: null, scenario: SCENARIO })).toEqual([created]);
  });

  it('关闭和退回只作用于本机所有者、当前工作区的那一版', async () => {
    const { talk } = await corrected();
    const latest = await correctAgain(talk);
    const theirTalk = await conversation();
    await answeredTurn(theirTalk.id, QUESTION);
    const theirReply = await say(theirTalk.id, CORRECTION);
    const theirs = suggestion(await detectAs(theirTalk, theirReply, { ownerId: 'someone-else' }));
    expect(await adjustment.disableAdjustment(theirs.id, { ownerId: owner.id, workspaceId: null })).toBeNull();
    expect(await adjustment.rollbackAdjustment(theirs.id, { ownerId: owner.id, workspaceId: null })).toBeNull();
    expect((await adjustment.findAdjustment(theirs.id))?.status).toBe('shadow');
    expect(await adjustment.disableAdjustment(latest.id, { ownerId: owner.id, workspaceId: 'ws-bound' })).toBeNull();
    expect(await adjustment.disableAdjustment(latest.id, { ownerId: owner.id, workspaceId: null })).toMatchObject({ id: latest.id, status: 'disabled' });
  });
});
