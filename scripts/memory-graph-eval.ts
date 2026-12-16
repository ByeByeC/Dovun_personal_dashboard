// 统一记忆图谱评测（工作项 #128）。只读合成库，拒绝指向真实数据目录。
//
// 用法（在仓库根目录执行）：
//   生成合成库与冻结用例：tsx scripts/memory-graph-eval.ts --synthetic <库路径>
//   写入图谱决议（别名，走产品代码）：tsx scripts/memory-graph-eval.ts --decide <库路径>
//   跑评测：tsx scripts/memory-graph-eval.ts --db <库> --out <结果文件> [--graph on|off]
//
// 三组冻结用例：
//   alias     别名问法：问题里用别名，期望记忆的标题和正文里只有本名，字面召回对不上。
//   control   本名问法：问题里用本名，是改造前就能召回的对照，不得低于基线。
//   personal  个人时间线上的别名问法，走个人助手的记忆入口。
// 每条用例：minHits 条期望记忆进入请求才算命中；extra 是相关记忆里带出的期望外条数（常驻记忆不计）。
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PERSONAL, PERSONAL_TIMELINE, PERSONAL_WORKSPACE, THEMES, TOPICS, personalFactId, workMemoryId, type Scope } from './memory-graph-eval-data.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const STAMP = '2026-11-01T00:00:00.000Z';

type EvalCase = { id: string; set: 'alias' | 'control' | 'personal'; query: string; scope: Scope; expect: string[]; minHits: number };


function parseArgs() {
  const argv = process.argv.slice(2);
  const value = (name: string) => { const index = argv.indexOf(name); return index >= 0 && index + 1 < argv.length ? argv[index + 1] : undefined; };
  return { synthetic: value('--synthetic'), decide: value('--decide'), db: value('--db'), out: value('--out'), graphFlag: value('--graph') ?? 'off' };
}

/** 评测只能指向副本。默认数据目录和 DOVUN_DATA_DIR 下的任何路径都直接拒绝。 */
function guardDatabasePath(raw: string, label: string) {
  const forbidden: Array<{ root: string; why: string }> = [];
  const home = process.env.HOME;
  if (home) forbidden.push({ root: realPath(`${home}/Library/Application Support/dovun`), why: '默认数据目录' });
  if (process.env.DOVUN_DATA_DIR) forbidden.push({ root: realPath(process.env.DOVUN_DATA_DIR), why: 'DOVUN_DATA_DIR' });
  const target = realPath(raw);
  for (const item of forbidden) {
    if (target === item.root || target.startsWith(`${item.root}/`)) {
      console.error(`[拒绝] ${label} 指向${item.why}（${target}）。请使用 sqlite3 只读备份出的副本。`);
      process.exit(1);
    }
  }
  return target;
}
function realPath(value: string) { try { return realpathSync(value); } catch { return resolve(value); } }

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function openDatabase(dbPath: string) {
  process.env.DATABASE_URL = `file:${dbPath}`;
  process.env.DOVUN_SYNC_URL = ''; process.env.DOVUN_SYNC_TOKEN = ''; process.env.DOVUN_SERVER_MODE = '0';
  return import('../server/src/infrastructure/prisma.js');
}

async function buildSynthetic(dbPath: string) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) await rm(dbPath + suffix, { force: true });
  await mkdir(dirname(dbPath), { recursive: true });
  const prismaCli = createRequire(import.meta.url).resolve('prisma/build/index.js');
  const schema = resolve(repoRoot, 'server/prisma/schema.prisma');
  execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy', '--schema', schema], { stdio: 'inherit', env: { ...process.env, DATABASE_URL: `file:${dbPath}` } });
  const { prisma } = await openDatabase(dbPath);

  const rand = mulberry32(20261216);
  const baseTime = Date.parse('2026-09-01T08:00:00.000Z');
  const stamp = (index: number) => new Date(baseTime + index * 60_000).toISOString();
  const importanceOf = () => { const roll = rand(); return roll < 0.1 ? 1 : roll < 0.45 ? 2 : roll < 0.8 ? 3 : roll < 0.95 ? 4 : 5; };
  // 少量约束类和五星记忆占用常驻区，其余都走排序。
  const kindOf = (index: number) => (index % 17 === 0 ? 'constraint' : index % 23 === 0 ? 'decision' : index % 29 === 0 ? 'learning' : 'fact');
  for (const topic of TOPICS) await prisma.topic.create({ data: { id: topic.id, name: topic.name, createdAt: STAMP, updatedAt: STAMP } });

  let index = 0;
  for (const [themeIndex, theme] of THEMES.entries()) {
    for (const [factIndex, fact] of theme.facts.entries()) {
      await prisma.memory.create({ data: {
        id: workMemoryId(themeIndex, factIndex), identityId: 'work', topicId: theme.topicId, kind: kindOf(index),
        title: `${theme.keyword}约定：${fact.slice(0, 24)}`, content: `${fact}。这条是${theme.key}主题的第${factIndex + 1}条记录，用于评测检索。`,
        status: 'active', health: 'current', importance: importanceOf(), labels: JSON.stringify([theme.keyword]), origin: 'manual', revision: 1, evidence: '[]', createdAt: stamp(index), updatedAt: stamp(index),
      } });
      index += 1;
    }
  }
  await prisma.syncWorkspace.create({ data: { id: 'workspace', workspaceId: PERSONAL_WORKSPACE, createdAt: STAMP } });
  await prisma.personalTimeline.create({ data: { id: PERSONAL_TIMELINE, ownerId: 'local-owner', workspaceId: PERSONAL_WORKSPACE } });
  let seq = 0;
  for (const group of PERSONAL) {
    for (const [factIndex, content] of group.facts.entries()) {
      const memoryId = personalFactId(group.key, factIndex);
      await prisma.memory.create({ data: { id: memoryId, identityId: 'personal', kind: 'fact', title: content.slice(0, 80), content, origin: 'manual', evidence: '[]', createdAt: STAMP, updatedAt: STAMP } });
      await prisma.personalFactAccess.create({ data: { memoryId, timelineId: PERSONAL_TIMELINE, sourceSeq: ++seq, work: false, study: false } });
    }
  }

  const scopeOf = (theme: Theme): Scope => ({ kind: theme.topicId ? 'topic' : 'inbox', topicId: theme.topicId });
  const cases: EvalCase[] = [];
  for (const [themeIndex, theme] of THEMES.entries()) {
    const expect = theme.facts.map((_fact, factIndex) => workMemoryId(themeIndex, factIndex));
    cases.push({ id: `g128-alias-${String(themeIndex + 1).padStart(2, '0')}`, set: 'alias', query: `我们${theme.alias}这块是怎么定的？`, scope: scopeOf(theme), expect, minHits: 3 });
    cases.push({ id: `g128-control-${String(themeIndex + 1).padStart(2, '0')}`, set: 'control', query: `我们${theme.keyword}这块是怎么定的？`, scope: scopeOf(theme), expect, minHits: 3 });
  }
  for (const [groupIndex, group] of PERSONAL.entries()) {
    for (const [questionIndex, question] of group.questions.entries()) {
      cases.push({ id: `g128-personal-${groupIndex + 1}-${questionIndex + 1}`, set: 'personal', query: question, scope: { kind: 'inbox', topicId: null }, expect: group.facts.map((_fact, factIndex) => personalFactId(group.key, factIndex)), minHits: group.facts.length });
    }
  }
  const casesPath = `${dbPath}.cases.json`;
  await writeFile(casesPath, `${JSON.stringify(cases, null, 2)}\n`, 'utf8');
  await prisma.$disconnect();
  console.log(`[合成库] ${index} 条工作记忆、${seq} 条个人事实、${cases.length} 个冻结用例（别名 ${THEMES.length}、对照 ${THEMES.length}、个人 ${cases.length - THEMES.length * 2}）→ ${dbPath} / ${casesPath}`);
}

type Result = { set: EvalCase['set']; cases: number; hitCases: number; hitRate: number; meanRecall: number; maxExtra: number; meanExtra: number; missed: string[] };

async function runEval(dbPath: string, outPath: string, graph: boolean) {
  const { prisma } = await openDatabase(dbPath);
  const { buildMemoryContext } = await import('../server/src/application/memory-recall.js');
  const { personalContextFacts, memoryScopeFor } = await import('../server/src/memory-access/entry.js');
  const { ownerActor } = await import('../server/src/application/security.js');
  const cases = JSON.parse(await readFile(`${dbPath}.cases.json`, 'utf8')) as EvalCase[];
  const rows: Array<EvalCase & { injected: string[]; extra: string[]; hit: boolean }> = [];
  for (const item of cases) {
    let injected: string[];
    let brought: string[] | undefined;
    if (item.set === 'personal') {
      const scope = memoryScopeFor({ identityId: 'personal', timelineId: PERSONAL_TIMELINE });
      const range = { scope: { ownerId: ownerActor.id, workspaceId: PERSONAL_WORKSPACE, timelineId: PERSONAL_TIMELINE }, afterSeq: 0, beforeSeq: 1000, cutoffAt: '2099-01-01T00:00:00.000Z', limit: 8, question: item.query };
      const graphOption = graph ? { graph: true } : {};
      injected = await prisma.$transaction((tx: any) => personalContextFacts(tx, scope, range, graphOption)).then((list: any[]) => list.map((row) => row.id));
    } else {
      const topicId = item.scope.kind === 'topic' ? item.scope.topicId ?? null : null;
      const memory = await buildMemoryContext({ topicId, identityId: 'work', userText: item.query, ...(graph ? { graph: true } : {}) });
      // 常驻记忆每次请求都在，不算扩展带出的期望外事实；只数相关记忆里的。
      injected = [...memory.stats.coreIds, ...memory.stats.recallIds];
      brought = memory.stats.recallIds;
    }
    const expected = new Set(item.expect);
    rows.push({ ...item, injected, extra: (brought ?? injected).filter((id) => !expected.has(id)), hit: item.expect.filter((id) => injected.includes(id)).length >= item.minHits });
  }
  await prisma.$disconnect();
  const result: Record<string, Result> = {};
  for (const set of ['alias', 'control', 'personal'] as const) {
    const subset = rows.filter((row) => row.set === set);
    result[set] = {
      set, cases: subset.length, hitCases: subset.filter((row) => row.hit).length,
      hitRate: subset.length ? subset.filter((row) => row.hit).length / subset.length : 0,
      meanRecall: subset.length ? subset.reduce((sum, row) => sum + row.expect.filter((id) => row.injected.includes(id)).length / row.expect.length, 0) / subset.length : 0,
      maxExtra: Math.max(0, ...subset.map((row) => row.extra.length)),
      meanExtra: subset.length ? subset.reduce((sum, row) => sum + row.extra.length, 0) / subset.length : 0,
      missed: subset.filter((row) => !row.hit).map((row) => row.id),
    };
  }
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify({ generatedAt: new Date().toISOString(), db: dbPath, graph, result, rows }, null, 2)}\n`, 'utf8');
  const line = (set: string) => { const r = result[set]; return `${set.padEnd(8)} 命中 ${r.hitCases}/${r.cases}（${(r.hitRate * 100).toFixed(1)}%）  平均召回比例 ${(r.meanRecall * 100).toFixed(1)}%  期望外最多 ${r.maxExtra} 条（均值 ${r.meanExtra.toFixed(2)}）  未命中 ${r.missed.join(', ') || '无'}`; };
  console.log(`[评测] ${rows.length} 个用例，图谱扩展${graph ? '开' : '关'} → ${outPath}`);
  for (const set of ['control', 'alias', 'personal']) console.log(line(set));
}

async function main() {
  const args = parseArgs();
  if (args.synthetic) { await buildSynthetic(guardDatabasePath(args.synthetic, '--synthetic')); return; }
  if (args.decide) {
    const { writeGraphDecisions } = await import('./memory-graph-eval-graph.js');
    await writeGraphDecisions(guardDatabasePath(args.decide, '--decide'));
    return;
  }
  if (!args.db || !args.out) { console.error('用法：--synthetic <库> | --decide <库> | --db <库> --out <结果> [--graph on|off]'); process.exit(1); }
  if (!['on', 'off'].includes(args.graphFlag)) { console.error('--graph 只接受 on 或 off'); process.exit(1); }
  await runEval(guardDatabasePath(args.db, '--db'), args.out, args.graphFlag === 'on');
}

main().catch((error) => { console.error(error); process.exit(1); });
