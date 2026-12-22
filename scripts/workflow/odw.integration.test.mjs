import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const enabled = Boolean(process.env.DOVUN_ODW_BIN);
test('ODW detached control and notifications, with no model calls', { skip: !enabled, timeout: 45000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'dovun-odw-test-'));
  const env = { ...process.env, DOVUN_ODW_HOME: home };
  const call = async (...args) => JSON.parse((await exec(process.execPath, ['scripts/workflow/odw.mjs', ...args], { env })).stdout);
  let hold;
  async function waitFor(fn, predicate) {
    const deadline = Date.now() + 12000;
    do {
      const output = await fn();
      if (predicate(output)) return output;
      await setTimeout(120);
    } while (Date.now() < deadline);
    throw new Error('ODW did not settle before the test deadline');
  }
  const seen = async (id, state) => (await call('events', id)).events.some(e => e.runId === id && e.state === state);
  try {
    await assert.rejects(call('start', '../../random.js', 'blocked'));
    await assert.rejects(call('stop', '--config'));
    const pass = await call('start', 'probe', 'same-id', 'pass');
    assert.equal((await call('start', 'probe', 'same-id', 'pass')).runId, pass.runId);
    await assert.rejects(call('start', 'probe', 'same-id', 'fail'));
    await waitFor(() => call('status', pass.runId), r => r.state === 'done');
    assert.deepEqual((await call('result', pass.runId)).result, { ok: true, modelCalls: 0 });
    assert.equal((await call('stop', pass.runId)).stopRequested, false);
    await waitFor(() => seen(pass.runId, 'done'), Boolean);

    const failed = await call('start', 'probe', 'failed-id', 'fail');
    await waitFor(() => call('status', failed.runId), r => r.state === 'failed');
    await assert.rejects(call('result', failed.runId));
    await waitFor(() => seen(failed.runId, 'failed'), Boolean);

    hold = await call('start', 'probe', 'stop-id', 'hold');
    await waitFor(() => call('status', hold.runId), r => r.state === 'waiting');
    await waitFor(() => seen(hold.runId, 'waiting'), Boolean);
    assert.equal((await call('stop', hold.runId)).stopRequested, true);
    await waitFor(() => call('status', hold.runId), r => r.state === 'stopped');
    await waitFor(() => seen(hold.runId, 'stopped'), Boolean);
    const decision = await call('start', 'probe', 'decision-id', 'hold');
    const { pending } = await waitFor(() => call('pending', decision.runId), r => r.pending !== null);
    assert.equal(pending.checkpointId, 1);
    await assert.rejects(call('approve', decision.runId, '2'));
    assert.equal((await call('pending', decision.runId)).pending.checkpointId, 1);
    assert.equal((await call('approve', decision.runId, '1', 'synthetic check')).decisionSubmitted, 'approve');
    await waitFor(() => call('status', decision.runId), r => r.state === 'done');
    await assert.rejects(call('approve', decision.runId, '1'));

  } finally {
    if (hold) {
      await call('stop', hold.runId).catch(() => {});
      await waitFor(() => call('status', hold.runId), r => ['stopped', 'done', 'failed'].includes(r.state)).catch(() => {});
    }
    await rm(home, { recursive: true, force: true });
  }
});
