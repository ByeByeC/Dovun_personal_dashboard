import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { GoldenCase } from '../../test/memory-golden.mjs';

/**
 * 等价护航（规格 I1、S2-2）：同一组合成输入下，三类助手实际发送的请求与抽共用入口之前逐字节相同。
 * 基准是 server/test/memory-access-golden.json，在抽入口之前的提交 f758473 上捕获。
 */

let scratch = '';
let app: typeof import('../app.js')['app'];
let personalStore: typeof import('../infrastructure/prisma.js')['personalStore'];
// 只在 beforeAll 里动态加载：那组模块一加载就会按当时的 DATABASE_URL 建立 Prisma 客户端。
let captureMemoryGolden: typeof import('../../test/memory-golden.mjs')['captureMemoryGolden'];
let GOLDEN_FACT_CONTENT: Record<'work' | 'both', string>;
let previous: Record<string, string | undefined> = {};
const golden = JSON.parse(readFileSync(new URL('../../test/memory-access-golden.json', import.meta.url), 'utf8')) as { cases: GoldenCase[] };

beforeAll(async () => {
  // 独立 scratch 库：这组用例会重建个人时间线，不与其它套件共用数据。先把环境指过去，再加载任何业务模块。
  for (const key of ['DATABASE_URL', 'DOVUN_DATA_DIR']) previous[key] = process.env[key];
  scratch = mkdtempSync(join(tmpdir(), 'wwa-memory-golden-'));
  process.env.DATABASE_URL = `file:${join(scratch, 'test.db')}`;
  process.env.DOVUN_DATA_DIR = join(scratch, 'data');
  const { migrateDatabase } = await import('../db-migrate.js');
  await migrateDatabase(process.env.DATABASE_URL);
  app = (await import('../app.js')).app;
  personalStore = (await import('../infrastructure/prisma.js')).personalStore;
  ({ captureMemoryGolden, GOLDEN_FACT_CONTENT } = await import('../../test/memory-golden.mjs'));
}, 180_000);

afterAll(async () => {
  await personalStore?.$disconnect();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  for (const key of ['DATABASE_URL', 'DOVUN_DATA_DIR'] as const) {
    if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
  }
});

const serialize = (value: unknown) => JSON.stringify(value);

it('同一组合成输入下，三类助手实际发送的请求与抽共用入口之前逐字节相同', async () => {
  const cases = await captureMemoryGolden({ app, prisma: personalStore });
  expect(cases.map((item) => item.name)).toEqual(golden.cases.map((item) => item.name));
  expect(cases).toHaveLength(21);
  expect(cases.reduce((sum, item) => sum + item.requests.length, 0)).toBe(27);
  for (const [index, expected] of golden.cases.entries()) {
    const actual = cases[index]!;
    const left = serialize(expected);
    const right = serialize(actual);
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
}, 120_000);

it('基准覆盖了三类助手的长期记忆，不是一份空请求', () => {
  const requests = golden.cases.flatMap((item) => item.requests);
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
