import { readFileSync, readdirSync } from 'node:fs';

import { join } from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useScratchDatabase } from '../../test/scratch-db.mjs';
import type { Prisma } from '@prisma/client';
import type { MemoryContext } from '../application/memory-recall.js';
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
  id: `suggestion-${serial += 1}`, ownerId: 'owner', workspaceId: null, scenario: SCENARIO, targetId: TARGET, targetRevision: 1, kind: 'query_expansion',
  terms: ['结论', '习惯', '先给'], trigger: { anchors: ['改造', '事项'], minHits: 1 },
  evidence: { conversationId: 'conversation', originalUserMessageId: 'question', correctionUserMessageId: 'correction', originalAttemptId: 'attempt', policyVersion: 'policy' },
  version: 1, previousId: null, status: 'shadow', createdAt: stamp, updatedAt: stamp, ...over,
});
const storeSuggestions = (adjustments: RecallAdjustment[]) =>
  store.openDocument<{ schemaVersion: 1; adjustments: RecallAdjustment[] }>('adjustments.json', { schemaVersion: 1, adjustments: [] })!.write({ schemaVersion: 1, adjustments });

// Prisma 的查询事件没有取消订阅：一个常驻监听转发给当前这次调用。
let memoryQueries: string[] | null = null;
async function withMemoryReads(run: () => Promise<unknown>) {
  memoryQueries = [];
  let error: unknown;
  try { await run(); } catch (caught) { error = caught; }
  const reads = memoryQueries;
  memoryQueries = null;
  return { reads, error };
}

/** Runs the real selection for `question`, then the shadow comparison beside it. */
async function compare(question = QUESTION, select?: typeof entry.selectWorkMemory) {
  const scope = entry.memoryScopeFor({ identityId: 'work' });
  const baseline = await entry.selectWorkMemory(scope, { userText: question });
  const before = structuredClone(baseline);
  await shadow.compareShadowSuggestions({ runId: 'run-1', attemptId: 'attempt-1', scenario: SCENARIO, scope, question, baseline }, select);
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
  scratch = await useScratchDatabase('wwa-memory-shadow-');
  shadow = await import('./shadow.js');
  entry = await import('./entry.js');
  flags = await import('./flags.js');
  trace = await import('./trace.js');
  store = await import('./store.js');
  policy = await import('./policy.js');
  db = (await import('../infrastructure/prisma.js')).personalStore;
  db.$on('query', (event: { query: string }) => { if (memoryQueries && /(?:FROM|JOIN)\s+"?Memory"?/i.test(event.query)) memoryQueries.push(event.query); });
}, 180_000);

beforeEach(seed);

afterAll(async () => {
  flags?.setMemoryAccessFlags(null);
  await db?.$disconnect();
  await scratch?.close();
});

describe('影子评测', () => {
  it('关闭时既不比较，也不读记忆表，也不写记录', async () => {
    storeSuggestions([suggestion()]);
    flags.setMemoryAccessFlags(null);
    const { reads, error } = await withMemoryReads(async () => { const scope = entry.memoryScopeFor({ identityId: 'work' }); await shadow.compareShadowSuggestions({ runId: 'run-1', attemptId: 'attempt-1', scenario: SCENARIO, scope, question: QUESTION, baseline: await entry.selectWorkMemory(scope, { userText: QUESTION }) }); });
    expect(error).toBeUndefined();
    expect(reads).toEqual([]);
    expect(shadow.readShadowRecords()).toEqual([]);
    expect(readdirSync(store.memoryAccessDir()!)).not.toContain('shadow.jsonl');
  });

  it('没有生效的建议时不比较，也不读记忆表', async () => {
    const { reads, error } = await withMemoryReads(() => compare());
    expect(error).toBeUndefined();
    expect(reads).toEqual([]);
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
      await expect(shadow.compareShadowSuggestions({ runId: 'run-1', attemptId: 'attempt-1', scenario: SCENARIO, scope, question: QUESTION, baseline }, async () => { throw new Error('boom'); })).resolves.toBeUndefined();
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
      'policyVersion', 'runId', 'scenario', 'targetId', 'unauthorized', 'version', 'workspaceId',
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
