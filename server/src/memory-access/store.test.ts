import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { useScratchDatabase } from '../../test/scratch-db.mjs';
import type { RecallAdjustment } from './adjustment.js';

/**
 * 观测和建议的状态文件跟着数据库走（CR-2，MEMORY-CR-4f4975a）。
 * 同一个目录里可以有好几个数据库文件；每一个只能看到自己那一份状态。旧的、没有按库分区的文件不读、不挪、不删。
 */

let scratch: Awaited<ReturnType<typeof useScratchDatabase>>;
let store: typeof import('./store.js');
let trace: typeof import('./trace.js');
let adjustment: typeof import('./adjustment.js');
let flags: typeof import('./flags.js');
const mine = () => process.env.DATABASE_URL!;

const stamp = '2026-11-01T00:00:00.000Z';
const suggestion: RecallAdjustment = {
  id: 'partition-suggestion', ownerId: 'local-owner', workspaceId: null, scenario: { identityId: 'work', topicId: null, page: 'inbox', section: null },
  targetId: 'partition-target', targetRevision: 1, kind: 'query_expansion', terms: ['结论'], trigger: { anchors: ['改造'], minHits: 2 },
  evidence: { conversationId: 'conversation', originalUserMessageId: 'question', correctionUserMessageId: 'correction', originalAttemptId: 'attempt', policyVersion: 'policy' },
  version: 1, previousId: null, status: 'shadow', createdAt: stamp, updatedAt: stamp,
};
const writeSuggestions = (adjustments: RecallAdjustment[]) =>
  store.openDocument<{ schemaVersion: 1; adjustments: RecallAdjustment[] }>('adjustments.json', { schemaVersion: 1, adjustments: [] })!.write({ schemaVersion: 1, adjustments });
const traceWrite = (runId: string) => trace.writeMemoryTrace({
  runId, turnId: 'turn_1', round: 0, attemptId: 'attempt_1', stage: 'sent', identityId: 'work', now: new Date('2099-06-01T10:00:00.000Z'),
  items: [{ id: `item_of_${runId}`, revision: 1, source: 'work-memory', placement: 'recall' }], trimmed: [],
});
async function under(url: string, run: () => Promise<void>) {
  const previous = mine();
  process.env.DATABASE_URL = url;
  try { await run(); } finally { process.env.DATABASE_URL = previous; }
}

beforeAll(async () => {
  scratch = await useScratchDatabase('wwa-memory-store-');
  store = await import('./store.js');
  trace = await import('./trace.js');
  adjustment = await import('./adjustment.js');
  flags = await import('./flags.js');
}, 180_000);
afterAll(async () => {
  flags?.setMemoryAccessFlags(null);
  await (await import('../infrastructure/prisma.js')).personalStore.$disconnect();
  await scratch?.close();
});

describe('CR-2 每个数据库文件各用各的状态', () => {
  it('状态目录按数据库文件分区，不是按目录', async () => {
    expect(mine()).toBe(`file:${join(scratch.directory, 'test.db')}`);
    expect(store.memoryAccessDir()).toBe(join(scratch.directory, 'memory-access', 'test.db'));
  });

  it('同目录下两个数据库：各自的证据、建议和待诊断互相看不到', async () => {
    const other = `file:${join(scratch.directory, 'other.db')}`;
    writeFileSync(join(scratch.directory, 'other.db'), '');
    flags.setMemoryAccessFlags({ diagnostics: true });
    expect(await traceWrite('run_mine')).toBe(true);
    writeSuggestions([{ ...suggestion, id: 'mine' }]);
    await under(other, async () => {
      expect(store.memoryAccessDir()).toBe(join(scratch.directory, 'memory-access', 'other.db'));
      expect(await trace.readMemoryTraceRows()).toEqual([]);
      expect(await adjustment.listAdjustments()).toEqual([]);
      expect(adjustment.listPending()).toEqual([]);
      expect(await traceWrite('run_other')).toBe(true);
      writeSuggestions([{ ...suggestion, id: 'other' }]);
    });
    expect((await trace.readMemoryTraceRows()).map((row) => row.runId)).toEqual(['run_mine']);
    expect((await adjustment.listAdjustments()).map((row) => row.id)).toEqual(['mine']);
    await under(other, async () => {
      expect((await trace.readMemoryTraceRows()).map((row) => row.runId)).toEqual(['run_other']);
      expect((await adjustment.listAdjustments()).map((row) => row.id)).toEqual(['other']);
    });
    expect(readdirSync(join(scratch.directory, 'memory-access')).sort()).toEqual(['other.db', 'test.db']);
    // 清掉一个库的状态，不动另一个库的。
    store.removeStore();
    expect(await trace.readMemoryTraceRows()).toEqual([]);
    expect(existsSync(join(scratch.directory, 'memory-access', 'test.db'))).toBe(false);
    await under(other, async () => {
      expect((await adjustment.listAdjustments()).map((row) => row.id)).toEqual(['other']);
      expect((await trace.readMemoryTraceRows()).map((row) => row.runId)).toEqual(['run_other']);
      store.removeStore();
    });
    flags.setMemoryAccessFlags(null);
    // The parent folder may stay, empty; nothing of either database is left.
    const left = readdirSync(join(scratch.directory, 'memory-access'));
    expect(left).toEqual([]);
  });

  it('文件名不能直接当目录名时用散列：带空格和中文的库名、带查询参数的地址', () => {
    const dir = scratch.directory;
    const look = (url: string) => { const previous = mine(); process.env.DATABASE_URL = url; try { return store.memoryAccessDir(); } finally { process.env.DATABASE_URL = previous; } };
    const odd = look(`file:${join(dir, '我的 工作区.db')}`);
    // 散列名以「~」开头，而可以直接当目录名的文件名必须以字母或数字开头：两者不会撞。
    expect(odd).toMatch(/\/memory-access\/~[0-9a-f]{16}$/u);
    expect(look(`file:${join(dir, 'dovun.db')}`)).toBe(join(dir, 'memory-access', 'dovun.db'));
    expect(look(`file:${join(dir, 'dovun.db')}?connection_limit=1`)).toBe(join(dir, 'memory-access', 'dovun.db'));
    // 相对地址按 Prisma 的基准解析：相对它的 schema 文件所在的目录（server/prisma），不是别的目录。
    const server = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
    expect(look('file:../data/dovun.db')).toBe(join(server, 'data', 'memory-access', 'dovun.db'));
    expect(look('file:./dev.db')).toBe(join(server, 'prisma', 'memory-access', 'dev.db'));
    expect(look(`file:${join(dir, '我的 工作区.db')}?connection_limit=1`)).toBe(odd);
    expect(look(`file:${join(dir, 'another one.db')}`)).not.toBe(odd);
    expect(look('file:')).toBeNull();
    expect(look('postgres://host/db')).toBeNull();
    expect(look('file::memory:')).toBeNull();
  });

  it('旧的未分区文件：读不到，也不会被挪走或删掉', async () => {
    const flat = join(scratch.directory, 'memory-access');
    mkdirSync(flat, { recursive: true });
    const oldTrace = `${JSON.stringify({
      id: 'old-row', runId: 'run_old', turnId: 't', round: 0, attemptId: 'a', stage: 'sent', identityId: 'work', policyVersion: 'p', items: [], trimmed: [], dropped: 0,
      skipped: null, candidates: null, workspaceId: null, timelineId: null, createdAt: '2099-06-01T10:00:00.000Z', expiresAt: '2099-07-01T10:00:00.000Z',
    })}\n`;
    const oldSuggestions = JSON.stringify({ schemaVersion: 1, adjustments: [suggestion] });
    writeFileSync(join(flat, 'traces.jsonl'), oldTrace);
    writeFileSync(join(flat, 'adjustments.json'), oldSuggestions);
    writeFileSync(join(flat, 'recall-pending.jsonl'), `${JSON.stringify({ id: 'old-pending', conversationId: 'c', correctionUserMessageId: 'm', originalUserMessageId: null, reason: 'no_original_question', createdAt: '2099-06-01T10:00:00.000Z', expiresAt: '2099-06-08T10:00:00.000Z' })}\n`);
    // 不自动迁入：这个库里什么都没有。
    expect(await trace.readMemoryTraceRows()).toEqual([]);
    expect(await adjustment.listAdjustments()).toEqual([]);
    expect(adjustment.listPending()).toEqual([]);
    // 过了很久、清理跑过之后，旧文件还在原地，一个字节都没变。
    flags.setMemoryAccessFlags(null);
    trace.resetMemoryTraceState();
    trace.maybePurgeMemoryTraces(new Date('2100-01-01T00:00:00.000Z'));
    store.removeStore();
    expect(readFileSync(join(flat, 'traces.jsonl'), 'utf8')).toBe(oldTrace);
    expect(readFileSync(join(flat, 'adjustments.json'), 'utf8')).toBe(oldSuggestions);
    expect(existsSync(join(flat, 'recall-pending.jsonl'))).toBe(true);
    expect(readdirSync(flat).sort()).toEqual(['adjustments.json', 'recall-pending.jsonl', 'traces.jsonl']);
  });
});
