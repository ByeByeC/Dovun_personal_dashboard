// A routing hint must never serve as authentication. The non-exportable
// key and the current grant on the computer are checked for every connection.
const preference = 'dovun.paired-workspace';
export function supportsPairedWeb(): boolean {
  return typeof location !== 'undefined' && location.protocol === 'https:' &&
    (location.origin === 'https://wwa.cby.red' || location.hostname === '127.0.0.1');
}
export function hasPairedWorkspace(): boolean {
  try { return supportsPairedWeb() && localStorage.getItem(preference) === 'yes'; }
  catch { return false; }
}
export function markPairedWorkspace() {
  try { localStorage.setItem(preference, 'yes'); } catch { /* IndexedDB remains authoritative. */ }
}
