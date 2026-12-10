import { readFileSync } from 'node:fs';

import { join } from 'node:path';

import { afterAll, beforeAll, expect, it } from 'vitest';
import { useScratchDatabase } from '../../test/scratch-db.mjs';
import type { GoldenCase } from '../../test/memory-golden.mjs';
import type { RecallAdjustment } from './adjustment.js';

/**
 * 等价护航（规格 I1、S2-2）：同一组合成输入下，三类助手实际发送的请求与抽共用入口之前逐字节相同。
 * 基准是 server/test/memory-access-golden.json，在抽入口之前的提交 f758473 上捕获。
 */

let scratch: Awaited<ReturnType<typeof useScratchDatabase>>;
let app: typeof import('../app.js')['app'];
let personalStore: typeof import('../infrastructure/prisma.js')['personalStore'];
// 只在 beforeAll 里动态加载：那组模块一加载就会按当时的 DATABASE_URL 建立 Prisma 客户端。
let captureMemoryGolden: typeof import('../../test/memory-golden.mjs')['captureMemoryGolden'];
let GOLDEN_FACT_CONTENT: Record<'work' | 'both', string>;
// 同样只在 beforeAll 里加载：flags、shadow、store 都会经入口模块带上 Prisma 客户端。
let memoryAccessFlags: typeof import('./flags.js')['memoryAccessFlags'];
let setMemoryAccessFlags: typeof import('./flags.js')['setMemoryAccessFlags'];
let readShadowRecords: typeof import('./shadow.js')['readShadowRecords'];
let memoryAccessDir: typeof import('./store.js')['memoryAccessDir'];
let removeStore: typeof import('./store.js')['removeStore'];
const golden = JSON.parse(readFileSync(new URL('../../test/memory-access-golden.json', import.meta.url), 'utf8')) as { cases: GoldenCase[] };

beforeAll(async () => {
  // 独立 scratch 库：这组用例会重建个人时间线，不与其它套件共用数据。先把环境指过去，再加载任何业务模块。
  scratch = await useScratchDatabase('wwa-memory-golden-');
  app = (await import('../app.js')).app;
  personalStore = (await import('../infrastructure/prisma.js')).personalStore;
  ({ captureMemoryGolden, GOLDEN_FACT_CONTENT } = await import('../../test/memory-golden.mjs'));
  ({ memoryAccessFlags, setMemoryAccessFlags } = await import('./flags.js'));
  ({ readShadowRecords } = await import('./shadow.js'));
  ({ memoryAccessDir, removeStore } = await import('./store.js'));
  removeStore();
}, 180_000);

afterAll(async () => {
  setMemoryAccessFlags(null);
  await personalStore?.$disconnect();
  await scratch?.close();
});

const serialize = (value: unknown) => JSON.stringify(value);

/** The fixed inputs must stay exactly these cases, in this order, or the comparison below means nothing. */
function expectSameAsGolden(cases: GoldenCase[]) {
  expect(cases.map((item) => item.name)).toEqual(golden.cases.map((item) => item.name));
  for (const [index, expected] of golden.cases.entries()) {
    const left = serialize(expected);
    const right = serialize(cases[index]);
    if (left === right) continue;
    let at = 0;
    while (at < Math.min(left.length, right.length) && left[at] === right[at]) at += 1;
    throw new Error([
      `「${expected.name}」的请求与基准不同（第 ${at} 个字符起）。`,
      `基准：${left.slice(Math.max(0, at - 80), at + 160)}`,
      `现在：${right.slice(Math.max(0, at - 80), at + 160)}`,
      '如果这是有意的改动，用 server/test/memory-golden.mjs 重新捕获并复核差异后更新基准。',
    ].join('\n'));
  }
}

it('同一组合成输入下，三类助手实际发送的请求与抽共用入口之前逐字节相同', async () => {
  expect(memoryAccessFlags()).toMatchObject({ diagnostics: false, shadow: false });
  const cases = await captureMemoryGolden({ app, prisma: personalStore });
  expect(cases).toHaveLength(21);
  expect(cases.reduce((sum, item) => sum + item.requests.length, 0)).toBe(27);
  expectSameAsGolden(cases);
}, 120_000);

it('观测和影子评测开启、并且有一条建议被触发时，实际发送的请求仍然逐字节相同', async () => {
  const stamp = '2026-11-01T00:00:00.000Z';
  // In force only for the owner and the workspace the run pipeline reports on this machine.
  const { registeredWorkspaceId } = await import('./entry.js');
  const workspaceId = await registeredWorkspaceId();
  const suggestion: RecallAdjustment = {
    id: 'equivalence-suggestion', ownerId: 'local-owner', workspaceId, scenario: { identityId: 'work', topicId: null, page: 'inbox', section: null },
    targetId: 'syn-wm-style', targetRevision: 1, kind: 'query_expansion', terms: ['结论', '习惯', '先给'], trigger: { anchors: ['改造', '事项'], minHits: 1 },
    evidence: { conversationId: 'conversation', originalUserMessageId: 'question', correctionUserMessageId: 'correction', originalAttemptId: 'attempt', policyVersion: 'policy' },
    version: 1, previousId: null, status: 'shadow', createdAt: stamp, updatedAt: stamp,
  };
  const { openDocument } = await import('./store.js');
  // A rerank suggestion beside the query expansion: same trigger, so both bypass selections run on the same requests.
  const rerank: RecallAdjustment = { ...suggestion, id: 'equivalence-rerank', kind: 'rerank', terms: [], targetId: 'syn-wm-backup' };
  const document = openDocument<{ schemaVersion: 1; adjustments: RecallAdjustment[] }>('adjustments.json', { schemaVersion: 1, adjustments: [] })!;
  document.write({ schemaVersion: 1, adjustments: [suggestion, rerank] });
  // The personal assistant numbers its turns with an autoincrement counter, which a fresh database starts
  // at 1. Replaying in the same database, restart it, so the second run is what a fresh one would be.
  await personalStore.$executeRawUnsafe('DELETE FROM sqlite_sequence');
  setMemoryAccessFlags({ ...memoryAccessFlags(), diagnostics: true, shadow: true });
  try {
    const cases = await captureMemoryGolden({ app, prisma: personalStore });
    expectSameAsGolden(cases);
    // The bypass ran exactly where it should have: beside the two requests that share a word with the original question.
    const records = readShadowRecords();
    expect(records.length).toBeGreaterThanOrEqual(2);
    // Both kinds were compared, each on the same requests, and none of them put an unreadable memory in its candidate.
    expect(new Set(records.map((record) => record.adjustmentId))).toEqual(new Set([suggestion.id, rerank.id]));
    expect(records.filter((record) => record.adjustmentId === suggestion.id).every((record) => record.candidateHit && !record.baselineHit)).toBe(true);
    expect(records.every((record) => !record.unauthorized && record.withheld === 0)).toBe(true);
    expect(records.find((record) => record.kind === 'rerank')).toMatchObject({ kind: 'rerank' });
    expect(cases.find((item) => item.name === 'work-after-revoke')).toBeDefined();
  } finally {
    setMemoryAccessFlags(null);
    removeStore();
  }
  // Evidence of the shadow run is evidence only: nothing of it is left next to the database.
  expect(memoryAccessDir()).toBe(join(scratch.directory, 'memory-access', 'test.db'));
}, 120_000);

it('基准覆盖了三类助手的长期记忆，不是一份空请求', () => {
  const requests = golden.cases.flatMap((item) => item.requests);
  expect(golden.cases).toHaveLength(21);
  const text = (request: GoldenCase['requests'][number]) => request.messages.map((message) => String(message.content ?? '')).join('\n');
  const count = (part: string) => requests.filter((request) => text(request).includes(part)).length;
  expect(count('【常驻记忆】')).toBeGreaterThan(5);
  expect(count('【相关记忆】')).toBeGreaterThan(5);
  expect(count('用户明确共享的长期事实')).toBeGreaterThan(5);
  expect(count(GOLDEN_FACT_CONTENT.work)).toBeGreaterThan(0);
  expect(count('"toolName":"memory_read"')).toBeGreaterThan(0);
  // 撤回之后，那条共享事实不再出现在任何请求里。
  const revokedAt = golden.cases.findIndex((item) => item.name === 'work-after-revoke');
  const after = golden.cases.slice(revokedAt).flatMap((item) => item.requests);
  expect(revokedAt).toBeGreaterThan(0);
  for (const request of after) expect(text(request)).not.toContain(GOLDEN_FACT_CONTENT.both);
  const before = golden.cases.slice(0, revokedAt).flatMap((item) => item.requests);
  expect(before.some((request) => text(request).includes(GOLDEN_FACT_CONTENT.both))).toBe(true);
});
