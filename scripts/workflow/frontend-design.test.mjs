import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const source = await readFile(new URL('./odw-templates/frontend-design.js', import.meta.url), 'utf8');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const workflow = new AsyncFunction('args', 'agent', 'checkpoint', 'phase', 'parallel', source.split('// workflow body\n', 2)[1]);
const code = { file: 'client/src/App.tsx', line: 651, fact: 'Desktop rail gates on task rail' };
const assertion = { file: 'e2e/plan-assistant-rail.spec.ts', scenario: 'desktop inbox', assertion: 'one resize handle resizes the existing rail', status: 'existing' };
const plan = {
  owner: { component: 'WorkRailResizeHandle', behaviorRule: 'desktop task-rail role', code },
  entryPoints: ['Today', 'Inbox'].map(name => ({ name, status: 'reuses', code, test: assertion })),
  routeExceptions: [], routeSearch: code, steps: ['preserve role condition'], tests: [assertion],
};
const passing = { verdict: 'pass', evidence: [code], findings: [] };
const blocked = { verdict: 'rework', evidence: [code], findings: [{ issue: 'a test is missing', requiredChange: 'add it', code }] };

async function exercise({ decisions = {}, omit = null, firstCrossFails = false, missingEntry = false } = {}) {
  const trace = [];
  const turns = {};
  const decisionCounts = {};
  const task = workflow({ brief: 'Task rail resize', model: 'test' }, async (prompt, { label, permissions }) => {
    assert.equal(permissions, 'read');
    trace.push(label);
    turns[label] = (turns[label] || 0) + 1;
    if (label === omit) return null;
    if (label.startsWith('Align')) return { outcome: 'resize', inScope: ['desktop'], outOfScope: ['mobile'], acceptance: ['drag once'], journeys: ['Today', 'Inbox'] };
    if (label.startsWith('Produce')) return { notes: ['desktop drag'], html: '<!doctype html><title>demo</title>' };
    if (label.startsWith('Draft')) {
      if (turns[label] === 2) assert.match(prompt, /a test is missing|needs a better plan/);
      return missingEntry ? { ...plan, entryPoints: plan.entryPoints.slice(0, 1) } : plan;
    }
    return firstCrossFails && label.startsWith('Architecture challenges') && turns[label] === 1 ? blocked : passing;
  }, async (_title, { payload }) => {
    const stage = payload.stage;
    trace.push('gate:' + stage);
    const count = decisionCounts[stage] ?? 0;
    decisionCounts[stage] = count + 1;
    return decisions[stage]?.[count] ?? { approved: true, by: 'cli' };
  }, () => {}, calls => Promise.all(calls.map(x => x().catch(() => null))));
  return { task, trace };
}

test('requires three gates, then returns a design with both independent reviews and rebuttals', async () => {
  const { task, trace } = await exercise();
  const result = await task;
  assert.equal(result.outcome, 'design_approved');
  assert.equal(result.implementationStarted, false);
  assert.deepEqual(trace, [
    'Align product requirements', 'gate:requirements', 'Produce isolated frontend demo', 'gate:demo', 'Draft construction plan',
    'Architecture and reuse adversary', 'Product and verification adversary', 'Architecture challenges verification review',
    'Verification challenges architecture review', 'gate:plan',
  ]);
});
test('unapproved inputs and demo are regenerated before any plan', async () => {
  const no = { approved: false, by: 'cli', note: 'redo' };
  const { task, trace } = await exercise({ decisions: { requirements: [no], demo: [no] } });
  await task;
  assert.deepEqual(trace.slice(0, 9), ['Align product requirements', 'gate:requirements', 'Align product requirements', 'gate:requirements',
    'Produce isolated frontend demo', 'gate:demo', 'Produce isolated frontend demo', 'gate:demo', 'Draft construction plan']);
});
test('blocking rebuttal forces plan rework even if coordinator clicks approve', async () => {
  const { task, trace } = await exercise({ firstCrossFails: true });
  await task;
  assert.equal(trace.filter(x => x === 'Draft construction plan').length, 2);
  assert.equal(trace.filter(x => x === 'Produce isolated frontend demo').length, 1);
});
test('coordinator can send the plan back even when both reviews pass', async () => {
  const { task, trace } = await exercise({ decisions: { plan: [{ approved: false, by: 'cli', note: 'needs a better plan' }] } });
  await task;
  assert.equal(trace.filter(x => x === 'gate:plan').length, 2);
});
test('missing approved entry point or missing independent reviewer cannot proceed', async () => {
  const one = await exercise({ missingEntry: true });
  await assert.rejects(one.task, /omitted an approved entry point/);
  assert.ok(!one.trace.includes('gate:plan'));
  const two = await exercise({ omit: 'Architecture and reuse adversary' });
  await assert.rejects(two.task, /Both independent/);
  assert.ok(!two.trace.includes('gate:plan'));
});
