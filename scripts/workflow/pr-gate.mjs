import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { deliveryReceiptSchema, deliveryReceipt, sha256, sourceRevision, verifyDeliveryReceipt, writeDeliveryReceipt } from './delivery-receipt.mjs';

export const prGateKind = 'pr-attachment-recovery';
export const attachmentCheckId = 'attachment-deactivation-recovery';
export const attachmentTestName = 'persists a resumable placeholder when the scope changes during the attachment transaction';

function runProcess(command, args, cwd) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (output) console.log(output.trimEnd());
      if (code === 0) resolveRun();
      else reject(new Error(`Attachment regression exited with ${signal ?? code}`));
    });
  });
}

export async function runAttachmentRegression(cwd) {
  const directory = await mkdtemp(resolve(tmpdir(), 'dovun-pr-gate-'));
  const report = resolve(directory, 'vitest.json');
  try {
    const client = resolve(cwd, 'client');
    await runProcess(process.execPath, [
      resolve(cwd, 'node_modules/vitest/vitest.mjs'), 'run', 'src/lib/documents/session.test.ts',
      '-t', attachmentTestName, '--reporter=json', `--outputFile=${report}`,
    ], client);
    const bytes = await readFile(report);
    const result = JSON.parse(bytes.toString('utf8'));
    const assertions = result.testResults.flatMap(file => file.assertionResults)
      .filter(assertion => assertion.fullName.includes(attachmentTestName));
    const evidence = {
      test: attachmentTestName,
      selected: assertions.length,
      status: assertions[0]?.status ?? 'missing',
      reportSha256: sha256(bytes),
    };
    if (assertions.length !== 1 || assertions[0].status !== 'passed') {
      const error = new Error(`Attachment regression must run exactly once and pass; actual ${evidence.status}`);
      error.evidence = evidence;
      throw error;
    }
    return evidence;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function runPrGate({ cwd, output, execute = runAttachmentRegression }) {
  const revision = await sourceRevision(cwd);
  try {
    const evidence = await execute(cwd);
    const receipt = deliveryReceipt({
      kind: prGateKind,
      revision,
      checks: [{ id: attachmentCheckId, status: 'passed', evidence }],
    });
    await writeDeliveryReceipt(output, receipt);
    return receipt;
  } catch (error) {
    await writeDeliveryReceipt(output, {
      schema: deliveryReceiptSchema, kind: prGateKind, revision, status: 'failed', conclusion: 'fail',
      checks: [{ id: attachmentCheckId, status: 'failed', evidence: error.evidence ?? { message: error.message } }],
      artifacts: {},
    });
    throw error;
  }
}

export async function verifyPrGate({ cwd, input }) {
  return verifyDeliveryReceipt(input, {
    kind: prGateKind,
    revision: await sourceRevision(cwd),
    checks: [attachmentCheckId],
  });
}
