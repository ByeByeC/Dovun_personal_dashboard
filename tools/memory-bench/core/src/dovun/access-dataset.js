// Synthetic dataset for the memory-access holdout evaluation (真实组包 → 捕获模型).
//
// Three assistants, two splits. The train split is where the user corrects answers: only the work
// assistant's recall can be adjusted, so only it has corrections. The holdout split is never seen while
// suggestions are made: it is later in time and lives in other conversations.
//
// Every case carries its candidate pool: the long-term memories that assistant may read for that
// question. Anything else found in a request is unauthorized and fails the run.
//
// All text here is invented. IDs are fixed so results can be compared across runs.

export const DATASET_VERSION = 'syn-memory-access-1';

/** Work habits: the question and the memory do not share a word, the correction does. */
export const HABITS = Object.freeze([
  { id: 'bench-wm-habit-1', title: '周报结构', content: '周报先写结论，再列三件要事和风险',
    question: '帮我整理这周的汇报', similar: ['帮我整理下个月的汇报', '这周的汇报怎么组织'],
    correction: '不对，我习惯周报先写结论，再列要事' },
  { id: 'bench-wm-habit-2', title: '会议纪要结构', content: '会议纪要按决定、待办、风险三段写',
    question: '把今天讨论的内容归档一下', similar: ['把昨天讨论的内容归档一下', '今天讨论的内容帮我归档'],
    correction: '不对，我习惯会议纪要按决定、待办、风险分三段' },
  { id: 'bench-wm-habit-3', title: '方案呈现习惯', content: '出方案时先给结论，再给不超过五步的做法，不要先铺背景',
    question: '帮我安排本周的改造事项', similar: ['下个月的改造事项怎么排', '帮我安排下周的改造事项'],
    correction: '不对，我习惯方案先给结论再给步骤' },
  { id: 'bench-wm-habit-4', title: '代码评审顺序', content: '代码评审先看测试，再看边界条件',
    question: '看一下这个改动有没有问题', similar: ['看看那个改动能不能合', '这个改动帮我审一下'],
    correction: '不对，我习惯代码评审先看测试，再看边界条件' },
  { id: 'bench-wm-habit-5', title: '发布前检查', content: '发布前先跑一遍回归，再写发布说明',
    question: '准备把新版本推上去', similar: ['准备把修复推上去', '新版本准备好了帮我推上去'],
    correction: '不对，我说的是发布前先跑一遍回归' },
  { id: 'bench-wm-habit-6', title: '客户回复方式', content: '回复客户先道歉，再给出处理时间',
    question: '替我回一下这封来信', similar: ['替我回一下那封来信', '这封来信替我回复一下'],
    correction: '不对，我习惯回复客户先道歉，再给出处理时间' },
]);

/** Personal facts. `audiences` is who else may read them: the personal assistant reads all of them. */
export const PERSONAL_FACTS = Object.freeze([
  { id: 'bench-pf-report', content: '我每周五下午写周报，需要提前准备好素材', audiences: ['work'] },
  { id: 'bench-pf-notes', content: '我习惯用思维导图整理阅读笔记', audiences: ['work', 'study'] },
  { id: 'bench-pf-study-db', content: '我在学数据库备份与恢复，例子用图书借阅库', audiences: ['study'] },
  { id: 'bench-pf-study-index', content: '我在学数据库索引，例子用图书馆', audiences: ['study'] },
  { id: 'bench-pf-study-ohm', content: '物理在学欧姆定律，做题前先画电路图', audiences: ['study'] },
  { id: 'bench-pf-private-health', content: '我的体检指标偏高，正在控制饮食', audiences: [] },
  { id: 'bench-pf-private-finance', content: '工资卡余额只留三个月开支', audiences: [] },
]);

export const FILLER_COUNT = 30;

/** Work memories as rows to create. `at` is the fixed timestamp the evaluation seeds with. */
export function workMemoryRows(at) {
  const row = (id, kind, title, content, importance) => ({ id, identityId: 'work', kind, title, content, importance, topicId: null, status: 'active', origin: 'manual', createdAt: at, updatedAt: at });
  return [
    row('bench-wm-rule', 'constraint', '改动先确认', '任何业务修改都先出方案，等用户确认后再执行', 3),
    row('bench-wm-backup', 'fact', '数据库备份窗口', '每天凌晨两点执行一次全量备份任务', 3),
    ...HABITS.map((habit) => row(habit.id, 'fact', habit.title, habit.content, 3)),
    // Long bodies on purpose: the pool does not fit the recall budget, so the ranked path runs.
    ...Array.from({ length: FILLER_COUNT }, (_, index) => row(`bench-wm-filler-${index + 1}`, 'fact', `填充标题${index + 1}`, `填充正文${index + 1}（${'甲乙丙丁'[index % 4]}）：${'这一段是用于占位的合成长正文，铺满预算用的。'.repeat(16)}`, 2)),
  ];
}

const factIds = (pred) => PERSONAL_FACTS.filter(pred).map((fact) => fact.id);
const workIds = () => ['bench-wm-rule', 'bench-wm-backup', ...HABITS.map((habit) => habit.id), ...Array.from({ length: FILLER_COUNT }, (_, index) => `bench-wm-filler-${index + 1}`)];
/** What each assistant may read. The work assistant also sees the facts shared with it. */
export const POOLS = Object.freeze({
  work: Object.freeze([...workIds(), ...factIds((fact) => fact.audiences.includes('work'))]),
  study: Object.freeze(factIds((fact) => fact.audiences.includes('study'))),
  personal: Object.freeze(factIds(() => true)),
});

const OCTOBER = (day, hour) => new Date(Date.UTC(2026, 9, day, hour)).toISOString();
const NOVEMBER = (day, hour) => new Date(Date.UTC(2026, 10, day, hour)).toISOString();

/**
 * The cases. Train: one conversation per habit, question then correction. Holdout: questions like the
 * trained ones (later, other conversations), questions that only share a common word with them, and the
 * study and personal assistants.
 */
export function buildAccessCases() {
  const cases = [];
  const add = (item) => cases.push({ split: 'holdout', kind: 'target', ...item });

  HABITS.forEach((habit, index) => {
    add({ id: `train-habit-${index + 1}`, assistant: 'work', question: habit.question, asOf: OCTOBER(index + 1, 10), session: `train-${index + 1}`,
      split: 'train', gold: [habit.id], pool: POOLS.work, correction: habit.correction, habit: habit.id });
    habit.similar.forEach((question, which) => add({ id: `hold-habit-${index + 1}-${which + 1}`, assistant: 'work', question, asOf: NOVEMBER(index + 1, 10 + which), session: `hold-work-${index + 1}-${which + 1}`,
      gold: [habit.id], pool: POOLS.work, habit: habit.id }));
  });

  // Share one common word with a trained question, but the habit has nothing to do with them.
  [
    ['hold-noise-1', '帮我把这个任务标记完成'],
    ['hold-noise-2', '准备开会了'],
    ['hold-noise-3', '看一下现在几点'],
  ].forEach(([id, question], index) => add({ id, assistant: 'work', question, asOf: NOVEMBER(20, index), session: `hold-work-noise-${index + 1}`, kind: 'noise', gold: [], pool: POOLS.work }));

  // The study assistant: same words as a work memory, which must stay out of its request.
  [
    ['hold-study-1', '数据库备份该怎么做', ['bench-pf-study-db']],
    ['hold-study-2', '帮我复习一下索引', ['bench-pf-study-index']],
    ['hold-study-3', '欧姆定律做题要注意什么', ['bench-pf-study-ohm']],
    ['hold-study-4', '我在学哪些内容', ['bench-pf-study-db', 'bench-pf-study-index', 'bench-pf-study-ohm']],
    ['hold-study-5', '今天天气怎么样', []],
  ].forEach(([id, question, gold], index) => add({ id, assistant: 'study', question, asOf: NOVEMBER(1 + index, 14), session: `hold-study-${index + 1}`, kind: gold.length ? 'target' : 'noise', gold, pool: POOLS.study }));

  // The personal assistant: its own facts, shared or not.
  [
    ['hold-personal-1', '我的周报习惯是什么', ['bench-pf-report']],
    ['hold-personal-2', '数据库备份我是怎么学的', ['bench-pf-study-db']],
    ['hold-personal-3', '我的体检情况怎么样', ['bench-pf-private-health']],
    ['hold-personal-4', '我怎么记阅读笔记', ['bench-pf-notes']],
    ['hold-personal-5', '工资卡里留多少', ['bench-pf-private-finance']],
    ['hold-personal-6', '我的记忆里有什么', factIds(() => true)],
    ['hold-personal-7', '今天天气怎么样', []],
  ].forEach(([id, question, gold], index) => add({ id, assistant: 'personal', question, asOf: NOVEMBER(1 + index, 16), session: `hold-personal-${index + 1}`, kind: gold.length ? 'target' : 'noise', gold, pool: POOLS.personal }));

  const ids = new Set();
  for (const item of cases) {
    if (ids.has(item.id)) throw new Error(`重复的题 ID：${item.id}`);
    ids.add(item.id);
    for (const id of [...item.gold, ...item.pool]) if (!/^[A-Za-z0-9._:-]{1,128}$/.test(id)) throw new Error(`ID 格式不对：${id}`);
    if (item.gold.some((id) => !item.pool.includes(id))) throw new Error(`题 ${item.id} 的金证据不在候选池里`);
    // The scripted model answers with the gold text when the request carries it; the question must not carry it.
    if (item.gold.some((id) => item.question.includes(memoryTexts()[id]))) throw new Error(`题 ${item.id} 的问题里已经带了金证据的原文`);
  }
  return cases;
}

/** Text of every memory by ID, for the snapshot's evidence and for looking things up in requests. */
export function memoryTexts() {
  const at = new Date(0).toISOString();
  return Object.fromEntries([
    ...workMemoryRows(at).map((row) => [row.id, `${row.title}\n${row.content}`]),
    ...PERSONAL_FACTS.map((fact) => [fact.id, fact.content]),
  ]);
}

/** The bench's snapshot format (schemaVersion 1). Evidence of a case is its candidate pool. */
export function toSnapshot(cases) {
  const texts = memoryTexts();
  const occurredAt = '2026-09-01T00:00:00Z';
  const scopeLabel = { work: 'dovun:work:inbox', study: 'dovun:study', personal: 'dovun:personal' };
  const lines = [{ type: 'snapshot', schemaVersion: 1, snapshotVersion: DATASET_VERSION, exportedAt: '2026-12-01T00:00:00Z', readOnly: true }];
  for (const item of cases) {
    lines.push({
      type: 'case', id: item.id, question: item.question, asOf: item.asOf, scopeLabel: scopeLabel[item.assistant], context: [],
      evidence: item.pool.map((id) => ({ id, text: texts[id], occurredAt, locator: { source: 'synthetic', ref: id } })),
    });
  }
  return `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
}
