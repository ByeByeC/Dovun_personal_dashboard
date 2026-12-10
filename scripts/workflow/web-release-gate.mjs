import { sourceRevision, verifyDeliveryReceipt } from './delivery-receipt.mjs';

export const webGateKind = 'web-release';
export const webCheckIds = ['candidate-static-manifest', 'public-revision-assets', 'synthetic-business-probe'];

export async function verifyWebReleaseGate({ cwd, input }) {
  return verifyDeliveryReceipt(input, {
    kind: webGateKind,
    revision: await sourceRevision(cwd),
    checks: webCheckIds,
  });
}
