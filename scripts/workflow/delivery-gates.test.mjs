import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deliveryReceipt, sourceRevision, validateDeliveryReceipt, verifyDeliveryReceipt } from './delivery-receipt.mjs';
import { attachmentCheckId, prGateKind, runPrGate, verifyPrGate } from './pr-gate.mjs';
import { macosCheckId, runMacosReleaseGate, verifyMacosReleaseGate } from './macos-release-gate.mjs';
import { assertPortFree, waitForPortFree } from '../desktop-packaged-smoke.mjs';
import { verifyWebReleaseGate, webCheckIds, webGateKind } from './web-release-gate.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const evidence = { test: 'controlled attachment barrier', selected: 1, status: 'passed' };

async function fixture(t) {
  const directory = await mkdtemp(resolve(tmpdir(), 'dovun-receipt-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, receipt: resolve(directory, 'receipt.json') };
}

test('passing attachment evidence produces a receipt that an independent consumer accepts', async t => {
  const { receipt } = await fixture(t);
  const revision = await sourceRevision(root);
  await runPrGate({ cwd: root, output: receipt, execute: async () => evidence });
  const verified = await verifyPrGate({ cwd: root, input: receipt });
  assert.equal(verified.kind, prGateKind);
  assert.deepEqual(verified.revision, revision);
  assert.equal(verified.checks[0].evidence.selected, 1);
});

test('a red attachment candidate cannot produce a passing receipt', async t => {
  const { receipt } = await fixture(t);
  await assert.rejects(runPrGate({
    cwd: root, output: receipt,
    execute: async () => { const error = new Error('expected 1 upload, received 0'); error.evidence = { selected: 1, status: 'failed', uploads: 0 }; throw error; },
  }), /received 0/);
  const failed = JSON.parse(await readFile(receipt, 'utf8'));
  assert.equal(failed.conclusion, 'fail');
  await assert.rejects(verifyPrGate({ cwd: root, input: receipt }), /not a passing verification/);
});

test('missing, malformed and unparsed receipts are rejected', async t => {
  const { receipt } = await fixture(t);
  await assert.rejects(verifyPrGate({ cwd: root, input: receipt }), /unavailable or invalid/);
  await writeFile(receipt, '{not json');
  await assert.rejects(verifyPrGate({ cwd: root, input: receipt }), /unavailable or invalid/);
});

test('missing, failed and unexpectedly skipped required checks are rejected', async () => {
  const revision = await sourceRevision(root);
  for (const checks of [[], [{ id: attachmentCheckId, status: 'failed', evidence }], [{ id: attachmentCheckId, status: 'skipped', evidence }]]) {
    const receipt = deliveryReceipt({ kind: prGateKind, revision, checks });
    assert.throws(() => validateDeliveryReceipt(receipt, { kind: prGateKind, revision, checks: [attachmentCheckId] }), /Required receipt check|non-passing/);
  }
});

test('a receipt from another commit, tree or working diff is rejected', async () => {
  const revision = await sourceRevision(root);
  const receipt = deliveryReceipt({ kind: prGateKind, revision, checks: [{ id: attachmentCheckId, status: 'passed', evidence }] });
  for (const changed of [
    { ...revision, commit: '0'.repeat(40) },
    { ...revision, tree: '0'.repeat(40) },
    { ...revision, diffSha256: '0'.repeat(64) },
  ]) {
    assert.throws(
      () => validateDeliveryReceipt(receipt, { kind: prGateKind, revision: changed, checks: [attachmentCheckId] }),
      /does not match the tested source tree/,
    );
  }
});

test('wrong receipt kind and non-object evidence are rejected', async () => {
  const revision = await sourceRevision(root);
  const receipt = deliveryReceipt({ kind: prGateKind, revision, checks: [{ id: attachmentCheckId, status: 'passed', evidence: [] }] });
  assert.throws(() => validateDeliveryReceipt(receipt, { kind: prGateKind, revision, checks: [attachmentCheckId] }), /evidence/);
  assert.throws(() => validateDeliveryReceipt(receipt, { kind: 'web-release', revision, checks: [attachmentCheckId] }), /schema or kind/);
});

test('macOS fixture binds a passing restart receipt to the exact DMG bytes', async t => {
  const { directory, receipt } = await fixture(t);
  const app = resolve(directory, 'Dovun.app');
  const dmg = resolve(directory, 'Dovun.dmg');
  await mkdir(app); await writeFile(dmg, 'synthetic dmg fixture');
  const checked = [];
  await runMacosReleaseGate({
    cwd: root, output: receipt, app, dmg,
    execute: async input => {
      checked.push(input);
      return { nativeLogin: true, expiredLoginRecovered: true, syntheticOldDataRead: true, appExecutableSha256: 'a'.repeat(64) };
    },
  });
  assert.deepEqual(checked, [{ app, dmg }]);
  const verified = await verifyMacosReleaseGate({ cwd: root, input: receipt, dmg });
  assert.equal(verified.checks[0].id, macosCheckId);
  await writeFile(dmg, 'different upload bytes');
  await assert.rejects(verifyMacosReleaseGate({ cwd: root, input: receipt, dmg }), /DMG does not match/);
  await writeFile(dmg, 'synthetic dmg fixture');
  delete verified.checks[0].evidence.nativeLogin;
  await writeFile(receipt, JSON.stringify(verified));
  await assert.rejects(verifyMacosReleaseGate({ cwd: root, input: receipt, dmg }), /native login/);
});

test('macOS fixture rejects a missing or incomplete packaged smoke receipt', async t => {
  const { directory, receipt } = await fixture(t);
  const app = resolve(directory, 'Dovun.app');
  const dmg = resolve(directory, 'Dovun.dmg');
  await mkdir(app); await writeFile(dmg, 'synthetic dmg fixture');
  await assert.rejects(verifyMacosReleaseGate({ cwd: root, input: receipt, dmg }), /unavailable or invalid/);
  const complete = { nativeLogin: true, expiredLoginRecovered: true, syntheticOldDataRead: true, appExecutableSha256: 'a'.repeat(64) };
  for (const field of Object.keys(complete)) {
    await assert.rejects(runMacosReleaseGate({
      cwd: root, output: receipt, app, dmg,
      execute: async () => ({ ...complete, [field]: false }),
    }), /did not prove startup/);
  }
  await assert.rejects(verifyMacosReleaseGate({ cwd: root, input: receipt, dmg }), /not a passing verification/);
});

test('Web fixture accepts only a complete receipt for the current revision', async t => {
  const { receipt } = await fixture(t);
  const revision = await sourceRevision(root);
  const value = deliveryReceipt({
    kind: webGateKind, revision,
    checks: webCheckIds.map(id => ({ id, status: 'passed', evidence: { fixture: true } })),
    artifacts: { staticManifestSha256: 'b'.repeat(64) },
  });
  await writeFile(receipt, JSON.stringify(value));
  assert.equal((await verifyWebReleaseGate({ cwd: root, input: receipt })).kind, webGateKind);
  value.checks = value.checks.filter(check => check.id !== 'public-revision-assets');
  await writeFile(receipt, JSON.stringify(value));
  await assert.rejects(verifyWebReleaseGate({ cwd: root, input: receipt }), /did not run/);
});

test('packaged smoke waits through a transient port release without real sleeps', async () => {
  let probes = 0;
  const sleeps = [];
  await waitForPortFree({
    probe: async () => ++probes >= 3,
    attempts: 5,
    sleep: async milliseconds => sleeps.push(milliseconds),
  });
  assert.equal(probes, 3);
  assert.deepEqual(sleeps, [50, 50]);
});

test('packaged smoke fails after bounded attempts when the port stays occupied', async () => {
  let probes = 0;
  const sleeps = [];
  await assert.rejects(waitForPortFree({
    probe: async () => { probes += 1; return false; },
    attempts: 3,
    sleep: async milliseconds => sleeps.push(milliseconds),
  }), /did not become free after 3 attempts/);
  assert.equal(probes, 3);
  assert.deepEqual(sleeps, [50, 50]);
});

test('packaged smoke refuses the first occupied port instead of continuing', async () => {
  let probes = 0;
  await assert.rejects(assertPortFree({
    probe: async () => { probes += 1; return false; },
  }), /unused isolated port/);
  assert.equal(probes, 1);
});

test('packaged smoke surfaces a non-conflict probe error without retrying', async () => {
  let probes = 0;
  await assert.rejects(assertPortFree({
    probe: async () => { probes += 1; throw new Error('EACCES'); },
  }), /EACCES/);
  assert.equal(probes, 1);
});

test('Web fixture rejects a missing receipt and a different commit', async t => {
  const { receipt } = await fixture(t);
  await assert.rejects(verifyWebReleaseGate({ cwd: root, input: receipt }), /unavailable or invalid/);
  const revision = await sourceRevision(root);
  const value = deliveryReceipt({
    kind: webGateKind, revision: { ...revision, commit: '0'.repeat(40) },
    checks: webCheckIds.map(id => ({ id, status: 'passed', evidence: { fixture: true } })),
  });
  await writeFile(receipt, JSON.stringify(value));
  await assert.rejects(verifyWebReleaseGate({ cwd: root, input: receipt }), /does not match/);
});
