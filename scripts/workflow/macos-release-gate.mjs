import { readFile } from 'node:fs/promises';
import { runPackagedMacSmoke } from '../desktop-packaged-smoke.mjs';
import { deliveryReceiptSchema, deliveryReceipt, sha256, sourceRevision, verifyDeliveryReceipt, writeDeliveryReceipt } from './delivery-receipt.mjs';

export const macosGateKind = 'macos-release';
export const macosCheckId = 'packaged-app-native-login-and-data-restart';

function requireWindowAndData(evidence) {
  if (evidence?.nativeLogin !== true || evidence.expiredLoginRecovered !== true ||
      evidence.syntheticOldDataRead !== true || !/^[a-f0-9]{64}$/.test(evidence.appExecutableSha256)) {
    throw new Error('Packaged app smoke did not prove startup, native login, expired session recovery and old-data recovery');
  }
}

export async function runMacosReleaseGate({ cwd, output, app, dmg, execute = runPackagedMacSmoke }) {
  const revision = await sourceRevision(cwd);
  const artifacts = { dmgSha256: sha256(await readFile(dmg)) };
  try {
    const evidence = await execute({ app, dmg });
    requireWindowAndData(evidence);
    const receipt = deliveryReceipt({
      kind: macosGateKind, revision, artifacts,
      checks: [{ id: macosCheckId, status: 'passed', evidence }],
    });
    await writeDeliveryReceipt(output, receipt);
    return receipt;
  } catch (error) {
    await writeDeliveryReceipt(output, {
      schema: deliveryReceiptSchema, kind: macosGateKind, revision, status: 'failed', conclusion: 'fail',
      checks: [{ id: macosCheckId, status: 'failed', evidence: { message: error.message } }], artifacts,
    });
    throw error;
  }
}

export async function verifyMacosReleaseGate({ cwd, input, dmg }) {
  const receipt = await verifyDeliveryReceipt(input, {
    kind: macosGateKind, revision: await sourceRevision(cwd), checks: [macosCheckId],
  });
  requireWindowAndData(receipt.checks.find(check => check.id === macosCheckId).evidence);
  if (receipt.artifacts?.dmgSha256 !== sha256(await readFile(dmg))) throw new Error('Receipt DMG does not match the upload artifact');
  return receipt;
}
