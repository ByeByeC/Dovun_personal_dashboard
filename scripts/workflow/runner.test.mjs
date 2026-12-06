import test from 'node:test';
import assert from 'node:assert/strict';
import { runWorkflow } from './runner.mjs';
import { createPostRelease } from './post-release.mjs';

test('post_release executes exactly the i18n node', async () => {
  let calls = 0;
  const workflow = createPostRelease({ i18n: async () => { calls++; return { exitCode: 0 }; } });
  assert.deepEqual(workflow.nodes.map(n => n.id), ['i18n']);
  const result = await runWorkflow(workflow);
  assert.equal(result.ok, true);
  assert.equal(result.nodes.i18n.status, 'passed');
  assert.equal(calls, 1);
});

test('i18n failure fails the workflow with its own diagnostic', async () => {
  const result = await runWorkflow(createPostRelease({ i18n: async () => { throw Error('missing English entry'); } }));
  assert.equal(result.ok, false);
  assert.deepEqual(result.nodes.i18n, { status: 'failed', error: 'missing English entry' });
});

test('generic runner sequences dependencies and preserves independent nodes', async () => {
  const seen = [];
  const result = await runWorkflow({ id: 'fixture', version: 1, nodes: [
    { id: 'blocked', needs: ['failure'], run: async () => assert.fail('cannot run after failed dependency') },
    { id: 'dependent', needs: ['source'], run: async ({ dependencies }) => { seen.push('dependent'); assert.equal(dependencies.source, 42); } },
    { id: 'failure', run: async () => { throw Error('failure'); } },
    { id: 'source', run: async () => { seen.push('source'); return 42; } },
  ] });
  assert.equal(result.ok, false);
  assert.deepEqual(seen, ['source', 'dependent']);
  assert.deepEqual(result.nodes.blocked, { status: 'blocked', blockedBy: ['failure'] });
});

test('invalid graphs fail before a node can execute', async () => {
  const run = async () => assert.fail('graph must be validated before execution');
  const testFlow = nodes => runWorkflow({ id: 'fixture', version: 1, nodes });
  await assert.rejects(testFlow([{ id: 'one', run }, { id: 'two', needs: ['missing'], run }]), /Unknown/);
  await assert.rejects(testFlow([{ id: 'one', needs: ['two'], run }, { id: 'two', needs: ['one'], run }]), /cycle/);
  await assert.rejects(testFlow([{ id: 'one', run }, { id: 'one', run }]), /duplicate/);
});
