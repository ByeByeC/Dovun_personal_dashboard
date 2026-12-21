import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';

import { join } from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useScratchDatabase } from '../../test/scratch-db.mjs';
import type { Prisma } from '@prisma/client';
import type { MemoryContext, MemorySelectionTrace } from '../application/memory-recall.js';
import { setMemoryGraphEnabled } from '../application/memory-graph/flag.js';
import type { RecallAdjustment, RecallScenario } from './adjustment.js';

/**
 * 影子评测（规格 §7 S3-7…S3-9）：旁路再选一次并比较，实际用的那份选择不变，不调用模型。
 * 三十条长正文填充记忆让选择走排序路径（否则全部放得下，目标总会进请求）。
 */

type Shadow = typeof import('./shadow.js');

let scratch: Awaited<ReturnType<typeof useScratchDatabase>>;
let shadow: Shadow;
let entry: typeof import('./entry.js');
let flags: typeof import('./flags.js');
let trace: typeof import('./trace.js');
let store: typeof import('./store.js');
let policy: typeof import('./policy.js');
let db: typeof import('../infrastructure/prisma.js')['personalStore'];

const SCENARIO: RecallScenario = { identityId: 'work', topicId: null, page: 'inbox', section: null };
const QUESTION = '帮我安排本周的改造事项';
const TARGET = 'sh-style';
const TARGET_TEXT = '出方案时先给结论，再给不超过五步的做法，不要先铺背景';
const stamp = '2026-11-01T00:00:00.000Z';

const bulkMemories = () => Array.from({ length: 30 }, (_, index) => ({
  id: `sh-bulk-${index}`, kind: 'fact', title: `填充标题${index}`,
  content: `填充正文：${'这一段是用于占位的合成长正文，铺满预算用的。'.repeat(16)}`, importance: 2, topicId: null,
}));
let serial = 0;
/** A suggestion in force for the scenario, triggered by any question that shares a word with the original one. */
const suggestion = (over: Partial<RecallAdjustment> = {}): RecallAdjustment => ({
  id: `suggestion-${serial += 1}`, ownerId: 'local-owner', workspaceId: null, scenario: SCENARIO, targetId: TARGET, targetRevision: 1, kind: 'query_expansion',
  terms: ['结论', '习惯', '先给'], trigger: { anchors: ['改造', '事项'], minHits: 1 },
  evidence: { conversationId: 'conversation', originalUserMessageId: 'question', correctionUserMessageId: 'correction', originalAttemptId: 'attempt', policyVersion: 'policy' },
  version: 1, previousId: null, status: 'shadow', createdAt: stamp, updatedAt: stamp, ...over,
});
const storeSuggestions = (adjustments: RecallAdjustment[]) =>
  store.openDocument<{ schemaVersion: 1; adjustments: RecallAdjustment[] }>('adjustments.json', { schemaVersion: 1, adjustments: [] })!.write({ schemaVersion: 1, adjustments });

// Prisma 的查询事件没有取消订阅：一个常驻监听转发给当前这次调用。
// Prisma 的查询事件可能晚于调用返回。窗口前后各用一条哨兵查询划界，收到哨兵事件时，
// 同一连接上更早的读取事件已经送达。
let memoryQueries: string[] | null = null;
let markerId = 0;
let observeMarker: ((query: string) => void) | null = null;

async function settleQueryLog() {
  const marker = `"memory-query-log-marker-${++markerId}"`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arrived = new Promise<void>((resolve, reject) => {
    observeMarker = (query) => { if (query.includes(marker)) resolve(); };
    timer = setTimeout(() => reject(new Error(`Prisma did not emit query log marker ${marker} within 2 seconds`)), 2_000);
  });
  try {
    await Promise.all([arrived, db.$queryRawUnsafe(`SELECT 1 AS ${marker}`)]);
  } finally {
    clearTimeout(timer);
    observeMarker = null;
  }
}

async function withMemoryReads(run: () => Promise<unknown>) {
  await settleQueryLog();
  const reads: string[] = [];
  memoryQueries = reads;
  try {
    let error: unknown;
    try { await run(); } catch (caught) { error = caught; }
    await settleQueryLog();
    return { reads, error };
  } finally {
    memoryQueries = null;
  }
}

/** Runs the real selection for `question`, then the shadow comparison beside it. */
/** `workspaceId` is what the run knows about this machine: null while it is not bound to a workspace. */
async function compare(question = QUESTION, select?: typeof entry.selectWorkMemory, workspaceId: string | null = null) {
  const scope = entry.memoryScopeFor({ identityId: 'work' });
  const baseline = await entry.selectWorkMemory(scope, { userText: question });
  const before = structuredClone(baseline);
  await shadow.compareShadowSuggestions({ runId: 'run-1', attemptId: 'attempt-1', scenario: SCENARIO, scope, question, baseline, workspaceId }, select);
  return { baseline, before, records: shadow.readShadowRecords('run-1') };
}

async function seed() {
  flags.setMemoryAccessFlags({ ...flags.memoryAccessFlags(), shadow: true });
  store.removeStore();
  shadow.resetShadowState();
  trace.resetMemoryTraceState();
  serial = 0;
  await db.memory.deleteMany({ where: { OR: [{ id: { startsWith: 'sh-' } }, { id: { startsWith: 'syn-wm-' } }] } });
  const row = { identityId: 'work', status: 'active', origin: 'manual', createdAt: stamp, updatedAt: stamp };
  await db.memory.createMany({ data: [
    { ...row, id: 'sh-confirm', kind: 'constraint', title: '改动先确认', content: '任何业务修改都先出方案，等用户确认后再执行', importance: 3, topicId: null },
    { ...row, id: TARGET, kind: 'fact', title: '方案呈现习惯', content: TARGET_TEXT, importance: 3, topicId: null },
    ...bulkMemories().map((memory) => ({ ...row, ...memory })),
  ] as Prisma.MemoryCreateManyInput[] });
}

beforeAll(async () => {
  setMemoryGraphEnabled(false);
  scratch = await useScratchDatabase('wwa-memory-shadow-');
  shadow = await import('./shadow.js');
  entry = await import('./entry.js');
  flags = await import('./flags.js');
  trace = await import('./trace.js');
  store = await import('./store.js');
  policy = await import('./policy.js');
  db = (await import('../infrastructure/prisma.js')).personalStore;
  db.$on('query', (event: { query: string }) => {
    observeMarker?.(event.query);
    if (memoryQueries && /(?:FROM|JOIN)\s+(?:`[^`]+`\.)?`?Memory`?\b/.test(event.query)) memoryQueries.push(event.query);
  });
}, 180_000);

beforeEach(seed);

afterAll(async () => {
  setMemoryGraphEnabled(null);
  flags?.setMemoryAccessFlags(null);
  await db?.$disconnect();
  await scratch?.close();
});

describe('影子评测', () => {
  it('关闭时既不比较，也不读记忆表，也不写记录', async () => {
    storeSuggestions([suggestion()]);
    flags.setMemoryAccessFlags(null);
    // The request's own selection is made first, as in a run; only the comparison is counted.
    const scope = entry.memoryScopeFor({ identityId: 'work' });
    const baseline = await entry.selectWorkMemory(scope, { userText: QUESTION });
    const { reads, error } = await withMemoryReads(() => shadow.compareShadowSuggestions({ runId: 'run-1', attemptId: 'attempt-1', scenario: SCENARIO, scope, question: QUESTION, baseline }));
    expect(error).toBeUndefined();
    expect(reads).toEqual([]);
    expect(shadow.readShadowRecords()).toEqual([]);
    expect(readdirSync(store.memoryAccessDir()!)).not.toContain('shadow.jsonl');
  });

  it('没有生效的建议时不比较，也不读记忆表', async () => {
    storeSuggestions([]);
    const scope = entry.memoryScopeFor({ identityId: 'work' });
    const baseline = await entry.selectWorkMemory(scope, { userText: QUESTION });
    const { reads, error } = await withMemoryReads(() => shadow.compareShadowSuggestions({ runId: 'run-1', attemptId: 'attempt-1', scenario: SCENARIO, scope, question: QUESTION, baseline }));
    expect(error).toBeUndefined();
    expect(reads).toEqual([]);
  });

  it('这个计数确实数得到记忆表的读取：一次真实的选择是一次', async () => {
    const scope = entry.memoryScopeFor({ identityId: 'work' });
    const { reads } = await withMemoryReads(() => entry.selectWorkMemory(scope, { userText: QUESTION }));
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatch(/FROM\s+`main`\.`Memory`/);
  });

  it('比较时的读取有界：核对目标一次、每个候选的选择一次、核对候选结果一次，与候选带回多少条无关', async () => {
    storeSuggestions([
      suggestion({ id: 'one' }),
      suggestion({ id: 'two', targetId: 'sh-bulk-0' }),
      suggestion({ id: 'three', targetId: 'sh-bulk-1' }),
    ]);
    const scope = entry.memoryScopeFor({ identityId: 'work' });
    const baseline = await entry.selectWorkMemory(scope, { userText: QUESTION });
    const { reads, error } = await withMemoryReads(() => shadow.compareShadowSuggestions({ runId: 'run-1', attemptId: 'attempt-1', scenario: SCENARIO, scope, question: QUESTION, baseline, workspaceId: null }));
    expect(error).toBeUndefined();
    // All three targets were readable, so all three candidates were really selected (a filler target is simply not found by the words).
    expect(shadow.readShadowRecords('run-1').map((record) => [record.adjustmentId, record.reason])).toEqual([['one', null], ['two', null], ['three', null]]);
    expect(reads).toHaveLength(5);
    // 时序：先核对一次目标，再逐个候选选择，落盘前再核对一次。
    expect(reads[0]).toMatch(/^SELECT `main`\.`Memory`\.`id` FROM `main`\.`Memory`/);
    expect(reads[4]).toMatch(/^SELECT `main`\.`Memory`\.`id` FROM `main`\.`Memory`/);
    expect(reads.slice(1, 4).every((read) => read.includes('`main`.`Memory`.`content`'))).toBe(true);
    // 前一次带上三个目标，后一次把候选额外带回的条目也放进同一条 IN。
    expect(reads[0]).toContain('`main`.`Memory`.`id` IN (?,?,?)');
    expect(reads[4]).toContain('`main`.`Memory`.`id` IN (?,?,?,?)');
  });

  it('被同类问题触发时旁路再选一次：基线未命中、候选命中，实际用的那份选择不变', async () => {
    const active = suggestion();
    storeSuggestions([active]);
    const { baseline, before, records } = await compare();
    expect(records).toHaveLength(1);
    const [record] = records;
    expect(record).toMatchObject({
      runId: 'run-1', attemptId: 'attempt-1', adjustmentId: active.id, version: 1, kind: 'query_expansion', targetId: TARGET,
      scenario: { topicId: null, page: 'inbox', section: null }, baselineHit: false, candidateHit: true, unauthorized: false,
      policyVersion: policy.memoryPolicyVersion(), workspaceId: null,
    });
    expect(record!.candidateIds).toContain(TARGET);
    expect(record!.candidateAdded).toEqual(record!.candidateIds.filter((id) => id === TARGET));
    expect(record!.candidateAddedCount).toBe(record!.candidateAdded.length);
    expect(typeof record!.ms).toBe('number');
    // The request keeps the ordinary selection: untouched, and without the target.
    expect(baseline).toEqual(before);
    expect([...baseline.stats.coreIds, ...baseline.stats.recallIds]).not.toContain(TARGET);
  });

  it('与原问题没有共同词的问题不触发', async () => {
    storeSuggestions([suggestion()]);
    expect((await compare('今天天气怎么样')).records).toEqual([]);
  });

  it('同类问题本来就能召回目标时，基线和候选都命中', async () => {
    storeSuggestions([suggestion({ trigger: { anchors: ['方案'], minHits: 1 } })]);
    const { baseline, records } = await compare('改造方案的步骤是什么');
    expect([...baseline.stats.coreIds, ...baseline.stats.recallIds]).toContain(TARGET);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ baselineHit: true, candidateHit: true });
  });

  it('关闭的建议和别的场景里的建议不触发', async () => {
    storeSuggestions([suggestion({ status: 'disabled' }), suggestion({ scenario: { ...SCENARIO, page: 'focus' } })]);
    expect((await compare()).records).toEqual([]);
  });

  it('候选引入这个范围无权读取的记忆时记为越权', async () => {
    storeSuggestions([suggestion()]);
    const outside: MemoryContext = {
      coreText: '', recallText: '', stats: { candidates: 2, coreIds: [], recallIds: [TARGET, 'sh-outside'], indexIds: [], coreChars: 0, recallChars: 0, skipped: null },
    };
    const { records } = await compare(QUESTION, async () => outside);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ candidateHit: true, unauthorized: true });
    expect(records[0]!.candidateIds).toContain(TARGET);
  });

  it('一次请求最多比较八条建议', async () => {
    storeSuggestions(Array.from({ length: 9 }, (_, index) => suggestion({ targetId: index === 0 ? TARGET : `syn-wm-bulk-${String(index).padStart(2, '0')}` })));
    expect((await compare()).records).toHaveLength(8);
  });

  it('任何失败都不会冒到运行里', async () => {
    storeSuggestions([suggestion()]);
    const scope = entry.memoryScopeFor({ identityId: 'work' });
    const baseline = await entry.selectWorkMemory(scope, { userText: QUESTION });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(shadow.compareShadowSuggestions({ runId: 'run-1', attemptId: 'attempt-1', scenario: SCENARIO, scope, question: QUESTION, baseline, workspaceId: null }, async () => { throw new Error('boom'); })).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0])).toContain('[memory-shadow] compare failed (Error)');
      expect(String(warn.mock.calls[0])).not.toContain('boom');
    } finally { warn.mockRestore(); }
  });
});

describe('记录有界，不保存正文', () => {
  it('记录里只有编号和判断，不含问题和记忆正文', async () => {
    storeSuggestions([suggestion()]);
    await compare();
    const stored = readFileSync(join(store.memoryAccessDir()!, 'shadow.jsonl'), 'utf8');
    for (const text of [QUESTION, TARGET_TEXT, '帮我安排', '改造事项']) expect(stored).not.toContain(text);
    expect(Object.keys(shadow.readShadowRecords()[0]!).sort()).toEqual([
      'adjustmentId', 'attemptId', 'baselineHit', 'candidateAdded', 'candidateAddedCount', 'candidateHit', 'candidateIds', 'createdAt', 'expiresAt', 'id', 'kind', 'ms',
      'policyVersion', 'reason', 'runId', 'scenario', 'targetId', 'unauthorized', 'version', 'withheld', 'workspaceId',
    ]);
  });

  it('到期的记录被清理', async () => {
    storeSuggestions([suggestion()]);
    await compare();
    shadow.resetShadowState();
    const far = new Date(Date.now() + 40 * 24 * 3_600_000);
    shadow.maybePurgeShadowState(far);
    expect(shadow.readShadowRecords()).toEqual([]);
    expect(shadow.purgeShadowRecords(far)).toEqual({ removed: 0 });
  });
});

// ---- CR 回归（MEMORY-CR-4f4975a）-------------------------------------------------------------------
const shadowFile = () => join(store.memoryAccessDir()!, 'shadow.jsonl');
const minutes = (count: number) => new Date(Date.now() + count * 60_000);
const days = (count: number) => new Date(Date.now() + count * 24 * 3_600_000);

describe('CR-1 落盘的只有当前有权读取的编号', () => {
  it('候选里这个范围无权读取的记忆：文件里没有它的编号，只记被扣下的数量和越权标记', async () => {
    storeSuggestions([suggestion()]);
    const outside: MemoryContext = {
      coreText: '', recallText: '', stats: { candidates: 2, coreIds: [], recallIds: [TARGET, 'sh-outside'], indexIds: [], coreChars: 0, recallChars: 0, skipped: null },
    };
    const { records } = await compare(QUESTION, async () => outside);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ candidateHit: true, unauthorized: true, withheld: 1, candidateIds: [TARGET], candidateAdded: [TARGET], candidateAddedCount: 1 });
    // 直接看持久化的文件：被扣下的编号一个字符都不在。
    const stored = readFileSync(shadowFile(), 'utf8');
    expect(stored).not.toContain('sh-outside');
    expect(stored).toContain(TARGET);
  });

  it.each([
    ['已退役', { status: 'retired' }],
    ['迁到了别的清单', { topicId: 'sh-other-list' }],
  ] as const)('建议的目标%s：不再为它跑候选，文件里不记目标的编号，只记原因', async (_, change) => {
    storeSuggestions([suggestion()]);
    await db.memory.update({ where: { id: TARGET }, data: change });
    const probed: string[] = [];
    const { records } = await compare(QUESTION, async (scope, input) => { probed.push(input.userText); return entry.selectWorkMemory(scope, input); });
    expect(probed).toEqual([]);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      targetId: null, reason: 'target_unavailable', candidateIds: [], candidateAdded: [], candidateAddedCount: 0, baselineHit: false, candidateHit: false, unauthorized: false, withheld: 0,
    });
    expect(readFileSync(shadowFile(), 'utf8')).not.toContain(TARGET);
  });
});

describe('CR-2 建议只对做出它的所有者、工作区、身份和场景生效', () => {
  it('别的所有者、别的工作区、别的身份、别的页面的建议都不触发', async () => {
    storeSuggestions([
      suggestion({ id: 'other-owner', ownerId: 'someone-else' }),
      suggestion({ id: 'other-workspace', workspaceId: 'ws-other' }),
      suggestion({ id: 'other-page', scenario: { ...SCENARIO, page: 'focus' } }),
      suggestion({ id: 'other-identity', scenario: { ...SCENARIO, identityId: 'study' } as unknown as RecallScenario }),
    ]);
    expect((await compare()).records).toEqual([]);
  });

  it('本机未绑定和已绑定是两个状态：一边学到的建议不在另一边生效', async () => {
    // Records stay in the journal for the run, so each list below is everything compared so far.
    const compared = () => shadow.readShadowRecords('run-1').map((record) => record.adjustmentId);
    storeSuggestions([suggestion({ id: 'unbound', workspaceId: null })]);
    expect((await compare(QUESTION, undefined, 'ws-bound')).records).toEqual([]);
    storeSuggestions([suggestion({ id: 'bound', workspaceId: 'ws-bound' })]);
    expect((await compare()).records).toEqual([]);
    expect((await compare(QUESTION, undefined, 'ws-bound')).records.map((record) => record.adjustmentId)).toEqual(['bound']);
    // 两个工作区的建议都在文件里：每一台机器只比较自己的那一条。
    storeSuggestions([suggestion({ id: 'unbound', workspaceId: null }), suggestion({ id: 'bound', workspaceId: 'ws-bound' })]);
    expect(compared()).toEqual(['bound']);
    await compare();
    expect(compared()).toEqual(['bound', 'unbound']);
    await compare(QUESTION, undefined, 'ws-bound');
    expect(compared()).toEqual(['bound', 'unbound', 'bound']);
  });

  it('运行没有说明本机是否绑定工作区时，不使用任何建议', async () => {
    storeSuggestions([suggestion()]);
    const scope = entry.memoryScopeFor({ identityId: 'work' });
    const baseline = await entry.selectWorkMemory(scope, { userText: QUESTION });
    await shadow.compareShadowSuggestions({ runId: 'run-1', attemptId: 'attempt-1', scenario: SCENARIO, scope, question: QUESTION, baseline });
    expect(shadow.readShadowRecords('run-1')).toEqual([]);
  });
});

describe('CR-3 关闭之后仍按期清理', () => {
  it('影子关着、不重启：到期前记录原样保留，到期后从文件里物理删除，期间不新增一行', async () => {
    storeSuggestions([suggestion()]);
    await compare();
    const written = statSync(shadowFile()).size;
    // Times are taken from the record's own expiry, not from the wall clock.
    const expires = new Date(shadow.readShadowRecords()[0]!.expiresAt);
    expect(expires.getTime() - Date.now()).toBeGreaterThan(29 * 24 * 3_600_000);
    flags.setMemoryAccessFlags(null);
    // 调度里的清理，启动后第一次：离到期还早。
    shadow.maybePurgeShadowState(new Date(expires.getTime() - 24 * 3_600_000));
    expect(shadow.readShadowRecords()).toHaveLength(1);
    // 过了清理间隔、记录到期前一毫秒：再清一次，什么都不该动。
    shadow.maybePurgeShadowState(new Date(expires.getTime() - 1));
    expect(shadow.readShadowRecords()).toHaveLength(1);
    expect(statSync(shadowFile()).size).toBe(written);
    // 记录到期之后，不重启：调度里的清理必须把它删掉。
    shadow.maybePurgeShadowState(new Date(expires.getTime() + 3_600_000));
    expect(shadow.readShadowRecords()).toEqual([]);
    expect(existsSync(shadowFile())).toBe(false);
  });

  it('待诊断记录也一样：影子关着、不重启，到期后从文件里删掉', async () => {
    const talk = await db.conversation.create({ data: { identityId: 'work', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } });
    const correction = await db.message.create({ data: { conversationId: talk.id, role: 'user', content: '不对，不是我说的那个意思', status: 'completed', createdAt: new Date().toISOString() } });
    const { detectMemoryCorrection } = await import('./adjustment.js');
    await detectMemoryCorrection({ conversationId: talk.id, correctionUserMessageId: correction.id, scenario: SCENARIO, workspaceId: null, ownerId: 'local-owner' });
    const pending = join(store.memoryAccessDir()!, 'recall-pending.jsonl');
    expect(existsSync(pending)).toBe(true);
    flags.setMemoryAccessFlags(null);
    shadow.maybePurgeShadowState(days(6));
    expect(existsSync(pending)).toBe(true);
    shadow.maybePurgeShadowState(days(8));
    expect(existsSync(pending)).toBe(false);
  });

  it('关闭期间清理不新增写入：没有记录文件就不会被创建出来', async () => {
    flags.setMemoryAccessFlags(null);
    shadow.resetShadowState();
    expect(existsSync(shadowFile())).toBe(false);
    for (const at of [minutes(1), minutes(11), minutes(21), days(40)]) shadow.maybePurgeShadowState(at);
    expect(existsSync(shadowFile())).toBe(false);
    expect(existsSync(shadowFile() + '.tmp')).toBe(false);
  });
});

describe('CR-4 重排是重排，不是把标题词拼进查询', () => {
  const RERANK_QUESTION = '方案怎么组织';
  const RIVALS = Array.from({ length: 6 }, (_, index) => `sh-rival-${index + 1}`);
  const BASELINE = RIVALS.slice(0, 5);
  const rerankSuggestion = () => suggestion({ kind: 'rerank', terms: [], trigger: { anchors: ['案怎', '么组', '组织'], minHits: 2 } });
  /** Six memories that match the question better than the target, and one that only shares its title words. */
  async function seedRerank() {
    const row = { identityId: 'work', kind: 'fact', importance: 3, topicId: null, status: 'active', origin: 'manual', createdAt: stamp, updatedAt: stamp };
    await db.memory.createMany({ data: [
      { ...row, id: 'sh-twin', title: '呈现习惯', content: '汇报材料要先列要点，再展开说明' },
      ...RIVALS.map((id, index) => ({ ...row, id, title: `周方案写法${index + 1}`, content: `这周的方案怎么写：第${index + 1}种，先列提纲再动笔` })),
    ] as Prisma.MemoryCreateManyInput[] });
  }

  it('目标过了门槛、被前五名挤掉：候选只把目标排到最前，挤掉原本的最后一条，其余不变', async () => {
    await seedRerank();
    storeSuggestions([rerankSuggestion()]);
    const { baseline, before, records } = await compare(RERANK_QUESTION);
    expect(baseline.stats.recallIds).toEqual(BASELINE);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ kind: 'rerank', baselineHit: false, candidateHit: true, unauthorized: false, withheld: 0 });
    expect(records[0]!.candidateIds).toEqual(['sh-confirm', TARGET, ...RIVALS.slice(0, 4)]);
    expect(records[0]!.candidateAdded).toEqual([TARGET]);
    // 实际用的那份选择没有被碰。
    expect(baseline).toEqual(before);
    expect([...baseline.stats.coreIds, ...baseline.stats.recallIds]).not.toContain(TARGET);
  });

  it('同一组数据上，把目标标题词拼进查询得到的是另一份候选：标题相近的那条会被带进来', async () => {
    await seedRerank();
    const scope = entry.memoryScopeFor({ identityId: 'work' });
    const keyword = await entry.selectWorkMemory(scope, { userText: `${RERANK_QUESTION} 方案 案呈 呈现 现习 习惯` });
    expect(keyword.stats.recallIds.slice(0, 3)).toEqual([TARGET, 'sh-twin', RIVALS[0]]);
    const rerank = await entry.selectWorkMemory(scope, { userText: RERANK_QUESTION, promoteFirst: TARGET });
    expect(rerank.stats.recallIds).toEqual([TARGET, ...RIVALS.slice(0, 4)]);
    expect(rerank.stats.recallIds).not.toContain('sh-twin');
    expect(rerank.stats.recallIds).not.toEqual(keyword.stats.recallIds);
  });

  it('不传提升目标时选择与平常完全相同；过了门槛才提升，没过门槛时什么也不变', async () => {
    await seedRerank();
    const scope = entry.memoryScopeFor({ identityId: 'work' });
    const plain = await entry.selectWorkMemory(scope, { userText: RERANK_QUESTION });
    expect(await entry.selectWorkMemory(scope, { userText: RERANK_QUESTION, promoteFirst: '' })).toEqual(plain);
    // 一条没过门槛的记忆：重排不动它。
    expect(await entry.selectWorkMemory(scope, { userText: RERANK_QUESTION, promoteFirst: 'sh-bulk-0' })).toEqual(plain);
    expect(await entry.selectWorkMemory(scope, { userText: RERANK_QUESTION, promoteFirst: 'sh-no-such-memory' })).toEqual(plain);
  });

  it('目标过了门槛、但低于相对分数下限：这也算在候选池里，重排照样把它排到最前', async () => {
    await seedRerank();
    const scope = entry.memoryScopeFor({ identityId: 'work' });
    // 前提：这个问题上目标过了门槛，裁掉它的是相对分数下限，不是前五名。
    let selection: MemorySelectionTrace | undefined;
    const plain = await entry.selectWorkMemory(scope, { userText: '这周的方案怎么写', observe: (trace) => { selection = trace; } });
    expect(selection?.skipped).toBeNull();
    expect(selection?.trimmed).toContainEqual({ id: TARGET, revision: 1, reason: 'score_floor' });
    expect(plain.stats.recallIds).not.toContain(TARGET);
    const rerank = await entry.selectWorkMemory(scope, { userText: '这周的方案怎么写', promoteFirst: TARGET });
    expect(rerank.stats.recallIds).toEqual([TARGET, ...plain.stats.recallIds.slice(0, 4)]);
  });

  it('目标没过门槛时重排无能为力：候选就是基线，不记命中；目标仍有授权，照常记它的编号', async () => {
    await seedRerank();
    storeSuggestions([suggestion({ kind: 'rerank', terms: [], trigger: { anchors: ['天气'], minHits: 1 } })]);
    const { records } = await compare('今天天气怎么样');
    expect(records).toHaveLength(1);
    // The target is readable, so it is named; it is only the candidate that did not bring it in.
    expect(records[0]).toMatchObject({ kind: 'rerank', reason: null, targetId: TARGET, baselineHit: false, candidateHit: false, candidateAdded: [] });
  });
});

// ---- 评审修订 MEMORY-CR-b2a878f：写进记录的每个编号和命中，都以落盘前的最后一轮授权为准 -----------------
describe('落盘前的最后一轮授权决定记录里写什么', () => {
  /** A question that recalls the target in the request itself, so that both hits would be true. */
  const HITTING = '改造方案的步骤是什么';
  const hitting = () => suggestion({ trigger: { anchors: ['方案'], minHits: 1 } });
  /** The real candidate selection, and then one change made on purpose before the comparison writes its record. */
  function selectingThen(change: () => Promise<unknown>, seen?: { ids: string[] }) {
    return async (scope: Parameters<typeof entry.selectWorkMemory>[0], input: Parameters<typeof entry.selectWorkMemory>[1]) => {
      const memory = await entry.selectWorkMemory(scope, input);
      if (seen) seen.ids = [...memory.stats.coreIds, ...memory.stats.recallIds];
      await change();
      return memory;
    };
  }

  it.each([
    ['已退役', { status: 'retired' }],
    ['迁到了别的清单', { topicId: 'sh-other-list' }],
  ] as const)('目标在候选选完之后、记录写入之前%s：不记它的编号，两个命中都不记，只记原因', async (_, change) => {
    storeSuggestions([hitting()]);
    const candidate: { ids: string[] } = { ids: [] };
    const { records, baseline } = await compare(HITTING, selectingThen(() => db.memory.update({ where: { id: TARGET }, data: change }), candidate));
    // 前提：目标还有授权的时候，请求本身和旁路候选都带上了它。否则这个用例说明不了「命中也不能记」。
    expect([...baseline.stats.coreIds, ...baseline.stats.recallIds]).toContain(TARGET);
    expect(candidate.ids).toContain(TARGET);
    // 直接看落盘的那一行。
    const stored = readFileSync(shadowFile(), 'utf8');
    expect(stored.split('\n').filter((line) => line.includes('"runId":"run-1"'))).toHaveLength(1);
    expect(stored).not.toContain(TARGET);
    expect(stored).not.toContain(TARGET_TEXT);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      reason: 'target_unavailable', targetId: null, baselineHit: false, candidateHit: false,
      candidateIds: [], candidateAdded: [], candidateAddedCount: 0, withheld: 0, unauthorized: false,
    });
  });

  it('授权没有变化时照常记下目标和两个命中', async () => {
    storeSuggestions([hitting()]);
    const { records } = await compare(HITTING, selectingThen(() => Promise.resolve()));
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ reason: null, targetId: TARGET, baselineHit: true, candidateHit: true, withheld: 0, unauthorized: false });
    expect(records[0]!.candidateIds).toContain(TARGET);
  });

  it('候选里的常驻条目在落盘前迁出清单：不记它的编号，只计数；目标照常记', async () => {
    storeSuggestions([hitting()]);
    const moved = 'sh-confirm';
    const { records } = await compare(HITTING, selectingThen(() => db.memory.update({ where: { id: moved }, data: { topicId: 'sh-other-list' } })));
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ reason: null, targetId: TARGET, baselineHit: true, candidateHit: true, withheld: 1, unauthorized: true });
    expect(records[0]!.candidateIds).toContain(TARGET);
    expect(records[0]!.candidateIds).not.toContain(moved);
    expect(readFileSync(shadowFile(), 'utf8')).not.toContain(moved);
  });
});
