// The UTC ledger reserves before forwarding. A final reservation can cover
// many more frames, so only the charged bytes can exhaust a live connection.
export const blockSize = 64 * 1024;
export const warnAt = 0.7;
export const pauseAt = 0.9;

export function budgetLevel({ dailyBytes, bytes, reservedBytes }) {
  if (bytes >= dailyBytes) return 'exhausted';
  if (reservedBytes >= dailyBytes * pauseAt) return 'pause-growth';
  return reservedBytes >= dailyBytes * warnAt ? 'warn' : 'normal';
}
