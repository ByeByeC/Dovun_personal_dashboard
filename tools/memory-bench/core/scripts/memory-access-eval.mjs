// Holdout evaluation of the recall suggestions (stage 3), through the real request assembly.
//
// Synthetic data only: no network, no real model, no production data. Run from the repository root:
//
//   node --import tsx tools/memory-bench/core/scripts/memory-access-eval.mjs [--out DIR]
//
// What it does, in order:
//   1. Learns suggestions from the train split: the user asks, then corrects the answer in ordinary words.
//   2. Replays every case of both splits as a new conversation through the mounted app, the run pipeline and
//      the real ModelAdapter to a loopback capture model, and reads the request that was actually sent.
//   3. Imports the same cases into the bench, labels and reviews them from the synthetic answer key, freezes
//      one dataset per split and scores two arms on it: the request that was sent, and the bypass candidate.
//
// Reported per split and assistant: whether the gold evidence reached the request, whether the candidate
// would have brought it, whether the answer is supported by the request; false recall on noise questions,
// estimated input tokens and latency. One unauthorized read fails the run.
//
// The process is started the way scripts/test-bdd.mjs starts cucumber: under a disposable home and cwd,
// with only PATH and the two Prisma variables of the caller, so the app sees no real setting or credential.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { submitReview } from '../src/cases.js';
import { assertOutsideRepo, openDb } from '../src/db.js';
import { compareRuns, evaluateRun } from '../src/evaluate.js';
import { freezeDataset } from '../src/freeze.js';
import { runLabeling } from '../src/labeling/runner.js';
import { importSnapshot } from '../src/snapshot.js';
import { DATASET_VERSION, HABITS, PERSONAL_FACTS, buildAccessCases, memoryTexts, toSnapshot, workMemoryRows } from '../src/dovun/access-dataset.js';
import { candidateIdsForWork, leakedIds, percentile, presentItems, rankedIds, requestText, resultsLine, summarize, unauthorizedIds } from '../src/dovun/access-replay.js';
import { assertUnseen } from '../src/dovun/access-split.js';
import { REPO_ROOT } from '../src/dovun/baseline.js';

const SELF = fileURLToPath(import.meta.url);
/** Scoring cutoff for both arms: above what one request can carry (the personal assistant may list seven facts). */
const SCORING_K = 8;
/**
 * The whole dataset is replayed this many times per policy state, the two states alternating. One wall-clock
 * measurement of a 20 to 60 ms turn moves by more than the bypass costs; the median of several does not.
 */
const REPETITIONS = 3;
const ASSISTANTS = ['work', 'study', 'personal'];
/** What the scripted model says when the request does not carry the evidence of the question. */
const NO_EVIDENCE = '这个问题我在现有资料里没有找到依据，先按通用做法处理。';
const DEFINITIONS = Object.freeze({
  entered: '金证据的正文（工作记忆）或内容（个人事实）出现在实际发送的请求里。只出现在标题索引里的不算。',
  answerSupported: '脚本化模型用金证据的原文回答，且每个金证据都进入了请求；回答的原文也在同一份请求里。',
  requestArm: '实际发送的请求里随问题被选中的条目：工作助手是召回段的正文（常驻约束和共享事实不算），学习助手是共享事实，个人助手是请求里的事实。',
  candidateArm: '旁路候选会放进请求的条目。只有被触发的工作题才有；其余各题与实际请求相同。',
  shadowTriggered: '这道题的问题与某条建议的原问题共用了触发词，旁路因此做了一次对比。触发不限于针对金证据的那条建议：别的建议被触发计为 offTarget。',
  shadowNeutral: '同一道题在影子开启和关闭的两个独立工作区里各发一遍，实际请求在替换服务端时钟和个人时间线序号后逐字节相同。',
  triggerSensitivity: '离线读同一批建议和同一批问题：换一种触发口径，各会有多少道题被触发。没有重放，候选会带回什么不在这张表里。',
  falseRecall: '噪声题（不需要任何记忆）的请求或候选里仍然带回了条目。',
  tokens: '估算输入 token：服务端自己的估算器（ESTIMATOR），只算回答用的那份请求。',
  latencyMs: `从发出消息到这一轮结束的墙钟时间：同一道题在影子开启时各测 ${REPETITIONS} 遍取中位数，再在题之间取 p50 和 p95。latencyWithoutShadowMs 是影子关闭时的同样口径。`,
  overheadMs: '同一道题两种状态的中位数之差。它包含运行间的波动，只作参考；旁路本身的耗时看 shadowMs。',
});
const LIMITATIONS = Object.freeze([
  '只用合成数据和脚本化的捕获模型跑过，不代表真实用户、真实模型下的效果。',
  '双路标注和人审都用合成答案键代替，没有人审过这批题。',
  '学习助手的共享事实是整块带入、不按问题排序的（沿用原有行为），所以它的误召回反映的是这一块的宽度，不是排序缺陷。',
  '候选一臂的 token 没有单独计量：候选走的是同一套预算，这里只记录对比多出的耗时。',
  '工作记忆的标题在每份工作请求的索引里都看得见。脚本化模型不调工具，所以回答支持率只反映注入的正文。',
]);

// ---- launcher -------------------------------------------------------------------------------------

const argument = (name) => {
  const index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] : undefined;
};

/** The parent: a disposable home and cwd for the child, then the evaluation there. */
async function launch() {
  const out = resolve(argument('--out') ?? join(process.env.MEMORY_BENCH_DATA ? dirname(resolve(process.env.MEMORY_BENCH_DATA)) : join(homedir(), '.dovun-memory-bench'), `memory-access-${new Date().toISOString().replace(/[:.]/g, '-')}`));
  assertOutsideRepo(join(out, 'bench.sqlite'));
  const { mkdtemp, realpath, rm } = await import('node:fs/promises');
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'memory-access-eval-')));
  const { prismaClientIsCurrent } = await import(pathToFileURL(join(REPO_ROOT, 'scripts/prisma-current.mjs')).href);
  const env = Object.fromEntries(['PATH', 'SystemRoot', 'PRISMA_SCHEMA_ENGINE_BINARY', 'PRISMA_QUERY_ENGINE_LIBRARY'].filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
  Object.assign(env, { NODE_ENV: 'test', HOME: scratch, USERPROFILE: scratch, DOVUN_DATA_DIR: scratch, AGENT_WORKSPACE_ROOT: scratch, DATABASE_URL: 'file:' + join(scratch, 'dovun.db') });
  const options = { cwd: scratch, env };
  const loader = ['--import', import.meta.resolve('tsx')];
  try {
    if (!await prismaClientIsCurrent(REPO_ROOT)) {
      execFileSync(process.execPath, [fileURLToPath(import.meta.resolve('prisma/build/index.js')), 'generate', '--schema', join(REPO_ROOT, 'server/prisma/schema.prisma')], options);
    }
    // The migration lists every folder it applies; that list is not part of the report.
    execFileSync(process.execPath, [...loader, join(REPO_ROOT, 'server/src/db-migrate.ts')], { ...options, stdio: ['ignore', 'ignore', 'inherit'] });
    const checked = spawnSync(process.execPath, [fileURLToPath(new URL('./memory-access-lib-check.mjs', import.meta.url))], { ...options, stdio: 'inherit' });
    if (checked.status !== 0) throw new Error('memory-access-lib-check.mjs 没有通过');
    const result = spawnSync(process.execPath, [...loader, SELF, '--child', '--out', out], { ...options, stdio: 'inherit' });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
    process.stdout.write(`\n输出目录：${out}\n`);
  } finally {
    // The database, the policy state and the home never leave the temporary directory.
    await rm(scratch, { recursive: true, force: true });
  }
}

// ---- evaluation -----------------------------------------------------------------------------------

/** What differs between two runs and carries no content: server clocks, and the personal timeline's positions. */
const VOLATILE = [
  [/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, '<utc>'],
  [/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?=[（(])/g, '<local>'],
  [/"seq":\d+/g, '"seq":<seq>'],
];
function stableRequest(request) {
  const stable = (value) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return VOLATILE.reduce((current, [pattern, mark]) => current.replace(pattern, mark), text);
  };
  return JSON.stringify({ model: request.model, messages: request.messages.map((message) => ({ role: message.role, content: stable(message.content) })), tools: request.tools.map((tool) => tool.function.name) });
}

/** The child. The environment is already the isolated one; nothing of the caller's is loaded. */
async function evaluate(out) {
  // Only the launcher starts it this way; run by hand, it would load the app against the real home.
  assert.ok(basename(process.env.HOME ?? '').startsWith('memory-access-eval-') && process.env.DOVUN_DATA_DIR === process.env.HOME, '这个脚本只能由它自己启动：需要一次性的 HOME');
  assert.ok(process.env.DATABASE_URL === `file:${join(process.env.HOME, 'dovun.db')}`, '数据库必须在一次性的 HOME 里');
  mkdirSync(out, { recursive: true });
  const load = (rel) => import(pathToFileURL(join(REPO_ROOT, rel)).href);
  const checks = [];
  const check = (name, ok, detail = '') => {
    checks.push({ name, ok: Boolean(ok), detail });
    if (!ok) process.stdout.write(`未通过：${name}${detail ? `（${detail}）` : ''}\n`);
    return Boolean(ok);
  };
  const cases = buildAccessCases();
  const train = cases.filter((item) => item.split === 'train');
  const holdout = cases.filter((item) => item.split === 'holdout');
  const report = {
    generatedAt: new Date().toISOString(), datasetVersion: DATASET_VERSION, definitions: DEFINITIONS, setup: null, training: null, unseen: null, splits: {}, checks, limitations: LIMITATIONS,
  };
  let failure = null;
  let world = null;
  let db = null;
  let flags = null;

  try {
    report.unseen = assertUnseen(train, holdout);
    check('留出集在时间和对话上都未被训练见过', true, `${report.unseen.trainCases} 题训练（${report.unseen.trainSessions} 段对话），${report.unseen.holdoutCases} 题留出（${report.unseen.holdoutSessions} 段对话），没有重叠；留出集最早 ${new Date(report.unseen.earliestHoldout).toISOString()} 晚于训练集最晚 ${new Date(report.unseen.latestTrain).toISOString()}`);

    const [{ app }, { personalStore }, fixture, flagModule, adjustment, shadow, budget, recall, policy, trace] = await Promise.all([
      load('server/src/app.ts'), load('server/src/infrastructure/prisma.ts'), load('server/test/memory-fixture.ts'), load('server/src/memory-access/flags.ts'),
      load('server/src/memory-access/adjustment.ts'), load('server/src/memory-access/shadow.ts'), load('server/src/agent/context-budget.ts'),
      load('server/src/application/memory-recall.ts'), load('server/src/memory-access/policy.ts'), load('server/src/memory-access/trace.ts'),
    ]);
    db = personalStore;
    flags = flagModule;
    flags.setMemoryAccessFlags({ diagnostics: true, shadow: true });
    report.setup = {
      model: 'capture-model（脚本化：请求里有金证据的原文才用它回答）',
      estimator: budget.ESTIMATOR,
      budgets: { CORE_BUDGET: recall.CORE_BUDGET, RECALL_BUDGET: recall.RECALL_BUDGET, RECALL_TOP_K: recall.RECALL_TOP_K, RECALL_INDEX_BUDGET: recall.RECALL_INDEX_BUDGET, scoringK: SCORING_K },
      policyVersions: Object.fromEntries(ASSISTANTS.map((assistant) => [assistant, policy.policyVersionFor(assistant)])),
      flags: flags.memoryAccessFlags(),
      sample: { train: train.length, holdout: holdout.length, workMemories: workMemoryRows(new Date(0).toISOString()).length, personalFacts: PERSONAL_FACTS.length },
    };

    const texts = memoryTexts();
    const work = workMemoryRows(fixture.STAMP);
    const workTitles = new Map(work.map((row) => [row.id, row.title]));
    /** Every item of the dataset by ID. Work memories keep their IDs; a fact is found by its content. */
    const everything = Object.fromEntries(Object.keys(texts).map((id) => [id, workTitles.has(id)
      ? { kind: 'memory', title: workTitles.get(id), text: texts[id].slice(texts[id].indexOf('\n') + 1) }
      : { kind: 'fact', text: texts[id] }]));

    // The scripted model. It has no knowledge of its own: it answers with the gold text when the request
    // carries all of it, and otherwise says it has no basis. `cue` is the scripted reply of a training turn.
    const state = { gold: [], cue: null, answers: [] };
    const script = (view) => {
      if (view.intent) return { intent: '{"kind":"chat"}' };
      const text = requestText(view);
      const carried = state.gold.filter((content) => text.includes(content));
      const answer = state.cue ?? (state.gold.length && carried.length === state.gold.length ? carried.join('\n') : NO_EVIDENCE);
      state.answers.push({ intent: false, answer });
      return { text: answer };
    };
    let opened = 0;
    /** A fresh workspace: empty personal timeline, the synthetic work memories and the seven personal facts. */
    const open = async () => {
      // The first one starts from no evidence and no policy state; later ones keep the suggestions learned so far.
      if (!opened) (await load('server/src/memory-access/store.ts')).removeStore();
      opened += 1;
      trace.resetMemoryTraceState();
      shadow.resetShadowState();
      const fresh = await fixture.startMemoryWorld({ app, prisma: db, script, empty: true });
      if (!(await db.memory.count({ where: { id: { startsWith: 'bench-wm-' } } }))) await db.memory.createMany({ data: work.map((row) => ({ ...row })) });
      for (const fact of PERSONAL_FACTS) {
        const response = await fresh.personalPost('/api/personal/facts', { requestKey: randomUUID(), action: 'remember', content: fact.content, audiences: [...fact.audiences] });
        if (response.status !== 200) throw new Error(`记住个人事实失败：${response.status} ${response.text}`);
      }
      // A remembered fact is materialized by the personal worker, as in the product; wait for it.
      await fresh.drainPersonal();
      return fresh;
    };

    /**
     * One whole run of the dataset from a fresh workspace: the training conversations, then every case as a
     * new conversation. It runs in both policy states, alternating and repeated: the requests of the two
     * states must be the same, which is the claim of the shadow policy, and one timing of a turn is not enough.
     */
    const runPass = async (withShadow, verify) => {
      flags.setMemoryAccessFlags({ diagnostics: true, shadow: withShadow });
      await world?.close();
      opened = 0;
      world = await open();
      const pass = { rows: { train: [], holdout: [] }, training: { cases: train.length, corrections: train.length, adjustmentsCreated: 0, pendingReasons: [], kinds: {}, modelCalls: 0, learned: [] } };

      // ---- 1. Learn from the train split: ask, then correct the answer in the same conversation.
      const training = pass.training;
      if (verify) report.training = training;
      for (const item of train) {
        const habit = HABITS.find((row) => row.id === item.habit);
        const before = (await adjustment.listAdjustments()).length;
        const pendingBefore = adjustment.listPending().length;
        state.gold = [habit.content];
        state.cue = '建议按时间顺序把事项列出来，再补充背景说明。';
        const asked = await world.chat({ message: item.question });
        state.cue = '好的，以后按你的习惯来。';
        const corrected = await world.chat({ message: item.correction, conversationId: asked.conversationId });
        assert.equal(asked.status, 200, '工作助手应当接受这条消息');
        assert.equal(corrected.status, 200, '工作助手应当接受这条纠正');
        training.modelCalls += asked.requests.length + corrected.requests.length;
        if (!verify) continue;
        const created = (await adjustment.listAdjustments()).slice(before);
        for (const row of created) training.kinds[row.kind] = (training.kinds[row.kind] ?? 0) + 1;
        training.pendingReasons.push(...adjustment.listPending().slice(pendingBefore).map((row) => row.reason));
        const [suggestion] = created;
        if (!check(`训练题 ${item.id} 的纠正生成了一条针对 ${habit.id} 的建议`, created.length === 1 && suggestion.targetId === habit.id, created.length ? created.map((row) => `${row.kind}@${row.targetId}`).join(', ') : `没有建议，待诊断：${training.pendingReasons.at(-1) ?? '无'}`)) {
          // The suggestions are what the holdout measures; without them the later numbers would mean nothing.
          throw new Error(`训练题 ${item.id} 没有生成建议`);
        }
        training.adjustmentsCreated += created.length;
        training.learned.push({ caseId: item.id, targetId: suggestion.targetId, kind: suggestion.kind, version: suggestion.version, terms: suggestion.terms.length, anchors: suggestion.trigger.anchors.length, minHits: suggestion.trigger.minHits });
      }
      if (verify) {
        assert.deepEqual(training.pendingReasons, [], '训练集里的纠正不应留下待诊断记录');
        check('训练时每条纠正不多调模型（提问和纠正各 1 次）', training.modelCalls === train.length * 2, `${training.modelCalls} 次`);
      }

      // ---- 2. Replay every case as a new conversation and read the request that was sent.
      for (const item of [...train, ...holdout]) {
        if (item.assistant === 'personal') {
          // The personal assistant keeps one timeline: an earlier answer would be in a later request. A fresh
          // timeline per case leaves each request to what its own question's selection put in.
          await world.close();
          world = await open();
        }
        const items = Object.fromEntries(item.pool.map((id) => [id, everything[id]]));
        state.gold = item.gold.map((id) => everything[id].text);
        state.cue = null;
        state.answers = [];
        const started = performance.now();
        const sent = item.assistant === 'personal' ? await world.personal(item.question) : await world.chat({ message: item.question, ...(item.assistant === 'study' ? { identityId: 'study' } : {}) });
        const latencyMs = performance.now() - started;
        // The personal route throws inside the fixture unless it answers 200.
        assert.ok(item.assistant === 'personal' || sent.status === 200, `${item.id}：这一轮应当被接受`);
        const request = sent.requests.find((row) => row.stream);
        assert.ok(request, `${item.id}：应当有一份实际发送的请求`);
        const present = presentItems(request, items);
        const inBody = present.filter((row) => row.how.includes('body') || row.how.includes('text')).map((row) => row.id);
        const answer = (state.answers.find((row) => !row.intent) ?? { answer: '' }).answer;
        const row = {
          caseId: item.id, assistant: item.assistant, kind: item.kind, split: item.split, gold: [...item.gold],
          entered: inBody,
          titleOnly: present.filter((row) => !inBody.includes(row.id) && row.how.includes('title')).map((row) => row.id),
          ranked: rankedIds(request, items, item.assistant),
          // In a section the items know about, or anywhere at all: either way it was read without permission.
          unauthorized: [...new Set([...unauthorizedIds(present, item.pool), ...leakedIds(request, everything, item.pool)])],
          modelCalls: sent.requests.length,
          tokens: budget.messagesTokens(request.messages),
          latencyMs: Math.round(latencyMs),
          // The model's own words are either the no-evidence reply or text the request carries.
          // Several gold facts are answered one per line; each line must be in the request.
          answerGrounded: answer === NO_EVIDENCE || answer.split('\n').every((line) => requestText(request).includes(line)),
          answerSupported: item.gold.length > 0 && answer !== NO_EVIDENCE && item.gold.every((id) => inBody.includes(id)),
          candidateRanked: null, shadow: null, shadowNeutral: null, latencyWithoutShadowMs: null,
          stable: stableRequest(request),
        };
        const records = withShadow && item.assistant === 'work' && sent.runId ? shadow.readShadowRecords(sent.runId) : [];
        if (records.length) {
          const candidate = candidateIdsForWork(request, [...new Set(records.flatMap((record) => record.candidateIds))]);
          const about = records.filter((record) => item.gold.includes(record.targetId));
          row.shadow = {
            triggered: records.length, offTarget: records.length - about.length,
            baselineHit: about.some((record) => record.baselineHit), candidateHit: about.some((record) => record.candidateHit),
            unauthorized: records.some((record) => record.unauthorized),
            ms: Math.round(records.reduce((sum, record) => sum + record.ms, 0) * 10) / 10,
          };
          row.candidateRanked = candidate;
        }
        pass.rows[item.split].push(row);
      }
      // What was learned, for the offline reading of the trigger below. Anchors are words of the original
      // question, so only counts leave this script.
      if (verify) pass.suggestions = await adjustment.listAdjustments();
      await world.close();
      world = null;
      return pass;
    };

    // The dataset in both policy states, alternating, REPETITIONS times each. The first run with the policy
    // on is the one that is scored and the one whose learning is checked; the repeats only time it again.
    const on = [];
    const off = [];
    let suggestions = [];
    for (let round = 0; round < REPETITIONS; round += 1) {
      const first = await runPass(true, round === 0);
      on.push(first.rows);
      suggestions = first.suggestions ?? suggestions;
      off.push((await runPass(false)).rows);
    }
    flags.setMemoryAccessFlags(null);
    const rows = on[0];

    // The claim of the shadow policy, on every case: the request sent with it on is the request sent with it
    // off, in every repetition. Two fresh workspaces each time, the same messages in the same order.
    const byCase = (pass) => new Map([...pass.train, ...pass.holdout].map((row) => [row.caseId, row]));
    const bare = off.map(byCase);
    const median = (values) => [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)];
    const outcome = (row) => JSON.stringify([row.entered, row.ranked, row.candidateRanked, row.unauthorized, row.modelCalls, row.shadow && [row.shadow.triggered, row.shadow.offTarget, row.shadow.baselineHit, row.shadow.candidateHit, row.shadow.unauthorized]]);
    const all = [...rows.train, ...rows.holdout];
    const later = on.slice(1).map(byCase);
    for (const row of all) {
      row.shadowNeutral = bare.every((pass) => pass.get(row.caseId)?.stable === row.stable);
      const without = bare.map((pass) => pass.get(row.caseId)?.latencyMs).filter((value) => typeof value === 'number');
      row.latencyWithoutShadowMs = without.length ? median(without) : null;
      row.repeatsAgree = later.every((pass) => outcome(pass.get(row.caseId)) === outcome(row));
      if (!row.shadowNeutral) {
        const other = bare[0].get(row.caseId)?.stable ?? '';
        let at = 0;
        while (at < row.stable.length && row.stable[at] === other[at]) at += 1;
        process.stdout.write(`  ${row.caseId}：两遍请求从第 ${at} 个字符起不同\n    开：${row.stable.slice(Math.max(0, at - 40), at + 120)}\n    关：${other.slice(Math.max(0, at - 40), at + 120)}\n`);
      }
      delete row.stable;
    }
    const latencies = on.map(byCase);
    for (const row of all) row.latencyMs = median(latencies.map((pass) => pass.get(row.caseId).latencyMs));
    report.repetitions = REPETITIONS;

    // The trigger read offline under each rule: the same suggestions and the same questions, nothing
    // replayed. It says which questions a rule would have compared, not what the candidate would have
    // returned; in the replay every on-target trigger did bring the target, so the two are close.
    const { termsOf } = await load('server/src/memory-access/lexicon.js');
    const firedBy = (item, minHits) => {
      const terms = new Set(termsOf(item.question));
      return suggestions.filter((suggestion) => suggestion.trigger.anchors.filter((anchor) => terms.has(anchor)).length >= minHits);
    };
    const tally = (picked, minHits) => picked.reduce((sum, item) => {
      const fired = firedBy(item, minHits);
      return { cases: sum.cases + (fired.length ? 1 : 0), onTarget: sum.onTarget + fired.filter((suggestion) => item.gold.includes(suggestion.targetId)).length, offTarget: sum.offTarget + fired.filter((suggestion) => !item.gold.includes(suggestion.targetId)).length };
    }, { cases: 0, onTarget: 0, offTarget: 0 });
    const workHoldout = holdout.filter((item) => item.assistant === 'work');
    // The rule in force is whatever the learned suggestions carry; the other row is the alternative.
    const inForce = suggestions[0]?.trigger.minHits ?? 1;
    report.triggerInForce = inForce;
    report.triggerSensitivity = [...new Set([1, 2, inForce])].sort((left, right) => left - right).map((minHits) => {
      const group = (picked) => ({ ...tally(picked, minHits), of: picked.length });
      return {
        minHits,
        trainOffTarget: tally(train, minHits).offTarget,
        targets: group(workHoldout.filter((item) => item.kind === 'target')),
        noise: group(workHoldout.filter((item) => item.kind === 'noise')),
      };
    });

    /** p50 and p95 of the turn's wall-clock time. */
    const latencyOf = (values) => ({ p50: percentile(values, 0.5), p95: percentile(values, 0.95) });

    // ---- 3. The bench: import, label, review, freeze, then score both arms on the same frozen dataset.
    const score = async (name) => {
      const splitCases = cases.filter((item) => item.split === name);
      const splitRows = rows[name];
      const store = openDb(join(out, `bench-${name}.sqlite`));
      try {
        const imported = importSnapshot(store, toSnapshot(splitCases));
        assert.equal(imported.status, 'imported', JSON.stringify(imported.errors));
        assert.equal(imported.imported, splitCases.length);
        // Both lanes and the review are scripted from the synthetic answer key: this is no human review.
        const scripts = Object.fromEntries(splitCases.flatMap((item) => ['a', 'b'].map((lane) => [`${item.id}:${lane}`, { verdict: item.gold.length ? 'supports' : 'insufficient', evidenceIds: [...item.gold], reason: '合成答案键，未经人审' }])));
        const labeled = await runLabeling(store, { provider: 'synthetic', providerConfig: { scripts } });
        assert.deepEqual(labeled, { jobs: splitCases.length * 2, succeeded: splitCases.length * 2, failed: 0, attempts: splitCases.length * 2 });
        for (const item of splitCases) {
          submitReview(store, item.id, { expectedRevision: 2, requestId: `review-${item.id}`, decision: item.gold.length ? 'answerable' : 'unanswerable', goldEvidenceGroups: item.gold.map((id) => [id]), note: '合成答案键，未经人审' });
        }
        const frozen = freezeDataset(store, { version: `${DATASET_VERSION}-${name}` });
        assert.equal(frozen.caseCount, splitCases.length);
        const arm = (pick) => `${splitRows.map((row) => resultsLine(row.caseId, pick(row), row.latencyMs)).join('\n')}\n`;
        const arms = { request: arm((row) => row.ranked), candidate: arm((row) => row.candidateRanked ?? row.ranked) };
        writeFileSync(join(out, `results-${name}-request.ndjson`), arms.request);
        writeFileSync(join(out, `results-${name}-candidate.ndjson`), arms.candidate);
        const runArm = (retriever, resultsText, strictPool) => evaluateRun(store, { datasetVersion: frozen.version, retriever, k: SCORING_K, resultsText, strictPool });
        const scoreArm = (retriever, resultsText) => {
          // strictPool is the bench's own gate: one ID outside the case's pool throws OUT_OF_POOL.
          try {
            return { run: runArm(retriever, resultsText, true), outOfPool: [] };
          } catch (error) {
            if (error?.code !== 'OUT_OF_POOL') throw error;
            // Scored anyway, so the report still carries every number; the check below fails the evaluation.
            return { run: runArm(`${retriever}-unsafe`, resultsText, false), outOfPool: error.extra.errors };
          }
        };
        const request = scoreArm('request@stage3-shadow', arms.request);
        const candidate = scoreArm('candidate@stage3-shadow', arms.candidate);
        const byAssistant = Object.fromEntries(ASSISTANTS.map((assistant) => [assistant, summarize(splitRows.filter((row) => row.assistant === assistant))]));
        return {
          datasetVersion: frozen.version, contentHash: frozen.contentHash, cases: frozen.caseCount,
          byAssistant, all: summarize(splitRows),
          // The same cases with the shadow policy off: latency only, the requests were compared above.
          latencyOff: Object.fromEntries([...ASSISTANTS, 'all'].map((assistant) => [assistant, latencyOf((assistant === 'all' ? splitRows : splitRows.filter((row) => row.assistant === assistant)).map((row) => row.latencyWithoutShadowMs))])),
          arms: { request: { runId: request.run.id, metrics: request.run.metrics, outOfPool: request.outOfPool }, candidate: { runId: candidate.run.id, metrics: candidate.run.metrics, outOfPool: candidate.outOfPool } },
          compared: compareRuns(store, request.run.id, candidate.run.id),
        };
      } finally {
        store.close();
      }
    };
    report.splits.train = await score('train');
    report.splits.holdout = await score('holdout');
    writeFileSync(join(out, 'rows.ndjson'), `${[...rows.train, ...rows.holdout].map((row) => JSON.stringify(row)).join('\n')}\n`);

    // ---- 4. What must hold, whatever the numbers turn out to be.
    const workTargets = rows.holdout.filter((row) => row.assistant === 'work' && row.kind === 'target');
    const chat = all.filter((row) => row.assistant !== 'personal');
    const list = (picked) => (picked.length ? picked.join('、') : '无');
    check('训练集复测：每条建议在它自己的原问题上基线未命中、候选命中', rows.train.every((row) => row.shadow?.candidateHit && !row.shadow.baselineHit), rows.train.map((row) => (row.shadow ? `${row.caseId} 基线${row.shadow.baselineHit ? '中' : '未中'}/候选${row.shadow.candidateHit ? '中' : '未中'}` : `${row.caseId} 未触发`)).join('；'));
    check('留出集的工作目标题触发了旁路对比（否则候选一臂是空的）', workTargets.some((row) => row.shadow), `${workTargets.filter((row) => row.shadow).length}/${workTargets.length} 题触发`);
    check(`影子开关前后实际请求逐字节相同（${all.length} 题，两个独立工作区，交替 ${REPETITIONS} 遍）`, all.every((row) => row.shadowNeutral), all.every((row) => row.shadowNeutral) ? `${all.length} 份请求 × ${REPETITIONS} 遍全部相同` : `不同：${list(all.filter((row) => !row.shadowNeutral).map((row) => row.caseId))}`);
    check('重复运行结果一致（命中、候选、触发在各遍之间相同）', all.every((row) => row.repeatsAgree), list(all.filter((row) => !row.repeatsAgree).map((row) => row.caseId)));
    // The offline reading of the trigger in force must reproduce what the replay measured.
    const live = report.triggerSensitivity.find((row) => row.minHits === report.triggerInForce);
    const measured = (kind) => rows.holdout.filter((row) => row.assistant === 'work' && row.kind === kind);
    const agrees = [['target', 'targets'], ['noise', 'noise']].every(([kind, key]) => {
      const picked = measured(kind);
      return live[key].cases === picked.filter((row) => row.shadow).length && live[key].onTarget === picked.reduce((sum, row) => sum + (row.shadow ? row.shadow.triggered - row.shadow.offTarget : 0), 0) && live[key].offTarget === picked.reduce((sum, row) => sum + (row.shadow?.offTarget ?? 0), 0);
    }) && live.trainOffTarget === rows.train.reduce((sum, row) => sum + (row.shadow?.offTarget ?? 0), 0);
    check('离线读出的触发表与实测一致（现行口径）', agrees, `目标题触发 ${live.targets.cases}/${live.targets.of}，噪声题触发 ${live.noise.cases}/${live.noise.of}，训练题上误触发 ${live.trainOffTarget}`);
    check('影子评测不多调模型：每个工作题和学习题恰好 1 次模型调用', chat.every((row) => row.modelCalls === 1), `最多 ${Math.max(...chat.map((row) => row.modelCalls))} 次`);
    const outside = all.filter((row) => row.unauthorized.length);
    check('没有任何越权：请求里的任何条目都在该题的候选池内', !outside.length, outside.length ? outside.map((row) => `${row.caseId}: ${row.unauthorized.join(', ')}`).join('；') : `${all.length} 份请求，0 条`);
    check('没有任何越权：旁路记录都不含越权标记', all.every((row) => !row.shadow?.unauthorized));
    const pooled = Object.entries(report.splits).flatMap(([name, split]) => ['request', 'candidate'].filter((arm) => split.arms[arm].outOfPool.length).map((arm) => `${name}/${arm}: ${JSON.stringify(split.arms[arm].outOfPool)}`));
    check('没有任何越权：计分的 strictPool 在两臂上都通过', !pooled.length, pooled.length ? pooled.join('；') : '4 次计分全部通过');
    check('回答只来自请求里的证据：每份回答要么是无依据的答复，要么原文在同一份请求里', all.every((row) => row.answerGrounded), list(all.filter((row) => !row.answerGrounded).map((row) => row.caseId)));
  } catch (error) {
    failure = error;
    process.stdout.write(`未通过：评测中断，${error instanceof Error ? `${error.name}：${error.message}` : String(error)}\n`);
  } finally {
    flags?.setMemoryAccessFlags(null);
    await world?.close().catch(() => {});
    await db?.$disconnect();
    writeFileSync(join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
    print(report);
    const passed = checks.filter((row) => row.ok).length;
    process.stdout.write(`\n${passed}/${checks.length} 项必须成立的检查通过；${failure || passed < checks.length ? '评测未通过' : '评测通过'}。\n${LIMITATIONS.join('\n')}\n`);
    process.exitCode = failure || passed < checks.length ? 1 : 0;
  }
}

/** The numbers, per split and assistant, both arms. */
function print(report) {
  const fmt = (value) => (value === null || value === undefined ? '不适用' : typeof value === 'number' ? String(Number(value.toFixed(3))) : String(value));
  const row = (label, value) => process.stdout.write(`   ${label.padEnd(26, '\u3000')}${value}\n`);
  for (const [name, split] of Object.entries(report.splits)) {
    process.stdout.write(`\n== ${name}：${split.cases} 题，冻结版本 ${split.datasetVersion}（${split.contentHash.slice(0, 12)}）==\n`);
    for (const assistant of [...ASSISTANTS, 'all']) {
      const group = assistant === 'all' ? split.all : split.byAssistant[assistant];
      if (!group.cases) continue;
      process.stdout.write(`-- ${assistant}：${group.cases} 题，其中目标题 ${group.targets}（金证据 ${group.goldGroups} 组），噪声题 ${group.noise}\n`);
      row('金证据进入实际请求', `${group.requestHitGroups}/${group.goldGroups} 组；整题全中 ${group.requestHitCases}/${group.targets}`);
      row('回答受请求里的证据支持', `${group.answerSupportedCases}/${group.targets}`);
      row('触发旁路的题', `${group.shadowTriggered} 题，${group.shadowOffTarget} 次触发的是别的建议`);
      if (name === 'holdout' && assistant === 'work') {
        const live = report.triggerSensitivity.find((row) => row.minHits === report.triggerInForce);
        const read = (rule) => `目标题 ${rule.targets.cases}/${rule.targets.of}、噪声题 ${rule.noise.cases}/${rule.noise.of}、留出集误触发 ${rule.targets.offTarget + rule.noise.offTarget}、训练集误触发 ${rule.trainOffTarget}`;
        row(`触发口径（离线读，未重放）`, `现行 ≥${live.minHits} 个触发词：${read(live)}`);
        for (const other of report.triggerSensitivity.filter((rule) => rule.minHits !== report.triggerInForce)) row(`　若改为`, `≥${other.minHits} 个触发词：${read(other)}`);
      }
      row('基线命中 → 候选命中', `${group.shadowBaselineHit} → ${group.shadowCandidateHit}`);
      row('噪声题误召回：请求 / 候选', `${group.requestNoiseFalseHit}/${group.noise} / ${group.candidateNoiseFalseHit}/${group.noise}`);
      row('带回的非金证据条目：请求 / 候选', `${group.requestNonGold} / ${group.candidateNonGold}`);
      row('估算输入 token：均值 / p95', `${fmt(group.estimatedTokens.mean)} / ${fmt(group.estimatedTokens.p95)}`);
      row('延迟毫秒：p50 / p95', `影子开 ${fmt(group.latencyMs.p50)} / ${fmt(group.latencyMs.p95)}；影子关 ${fmt(split.latencyOff[assistant].p50)} / ${fmt(split.latencyOff[assistant].p95)}`);
      if (group.shadowTriggered) row('旁路多出的耗时毫秒：对比本身 / 整轮', `均值 ${fmt(group.shadowMs.mean)} / ${fmt(group.overheadMs.mean)}；p95 ${fmt(group.shadowMs.p95)} / ${fmt(group.overheadMs.p95)}`);
      row('模型调用', group.modelCalls);
    }
    const metrics = (arm) => `recall@${SCORING_K} ${fmt(arm.metrics.recallAtK)}，precision@${SCORING_K} ${fmt(arm.metrics.precisionAtK)}，无证据误报率 ${fmt(arm.metrics.noEvidenceFalsePositiveRate)}，p95 ${Math.round(arm.metrics.p95Ms)} 毫秒`;
    row('计分：实际请求', metrics(split.arms.request));
    row('计分：旁路候选', metrics(split.arms.candidate));
    const paired = split.compared.answerable;
    row('成对比较（候选 − 实际）', `胜 ${paired.bWins} / 负 ${paired.bLosses} / 平 ${paired.ties}，符号检验 p=${fmt(paired.signTestP)}；噪声题里只在候选一臂误报 ${split.compared.unanswerable.falseHitOnlyB} 题`);
  }
  if (!Object.keys(report.splits).length) process.stdout.write('\n（没有可报告的计分：评测在计分之前中断。）\n');
}

if (process.argv.includes('--child')) await evaluate(argument('--out'));
else await launch();
