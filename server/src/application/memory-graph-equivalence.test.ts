import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { useScratchDatabase } from '../../test/scratch-db.mjs';
import type { GoldenCase } from '../../test/memory-golden.mjs';

/**
 * 统一记忆图谱负向验收 N6：开关打开、但没有命中任何实体别名时，21 组输入的 24 份请求必须与基准逐字节相同。
 * 与 equivalence.test.ts 一样使用独立 scratch 库，并且只在 useScratchDatabase() 之后动态加载业务模块。
 */

let scratch: Awaited<ReturnType<typeof useScratchDatabase>>;
let app: typeof import('../app.js')['app'];
let db: typeof import('../infrastructure/prisma.js')['personalStore'];
let setGraph: typeof import('./memory-graph/flag.js')['setMemoryGraphEnabled'];
const golden = JSON.parse(readFileSync(new URL('../../test/memory-access-golden.json', import.meta.url), 'utf8')) as { cases: GoldenCase[] };

beforeAll(async () => {
  scratch = await useScratchDatabase('wwa-memory-graph-n6-');
  app = (await import('../app.js')).app;
  db = (await import('../infrastructure/prisma.js')).personalStore;
  setGraph = (await import('./memory-graph/flag.js')).setMemoryGraphEnabled;
}, 180_000);

afterAll(async () => {
  setGraph(null);
  await db?.$disconnect();
  await scratch?.close();
});

it('N6 开关打开但没有命中别名时，21 组输入的 24 份请求与基准逐字节相同', async () => {
  const { captureMemoryGolden } = await import('../../test/memory-golden.mjs');
  setGraph(true);
  const cases = await captureMemoryGolden({ app, prisma: db });
  expect(cases).toHaveLength(21);
  expect(cases.reduce((sum, item) => sum + item.requests.length, 0)).toBe(24);
  const left = JSON.stringify(golden.cases);
  const right = JSON.stringify(cases);
  if (left !== right) {
    let at = 0;
    while (at < Math.min(left.length, right.length) && left[at] === right[at]) at += 1;
    throw new Error(`开关打开、没有别名命中时请求与基准不同（第 ${at} 个字符起）：基准 ${left.slice(Math.max(0, at - 60), at + 120)}；现在 ${right.slice(Math.max(0, at - 60), at + 120)}`);
  }
}, 120_000);
