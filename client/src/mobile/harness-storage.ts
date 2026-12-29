import type { MobileHarnessResponse } from '../../../server/src/mobile-access/harness-protocol.js';

export type SessionState = Extract<MobileHarnessResponse, { op: 'harness.state' }>;
type Result = Extract<MobileHarnessResponse, { op: 'harness.result' }>;
export type Action = 'send' | 'stop' | 'accept' | 'decline';
export type SessionEntry = {
  id: string;
  state?: SessionState;
  updated?: number;
  draft: string;
  draftId?: string;
  notice?: 'denied' | 'unavailable';
  command?: Pick<Result, 'commandId' | 'epoch' | 'turnId' | 'status'> & { action: Action; draftId?: string; seq: number };
};
export type HarnessCache = {
  scope: string;
  connection?: string;
  selected?: string;
  entries: SessionEntry[];
};

export function pending(entry: SessionEntry) {
  return !!entry.command && !['accepted', 'rejected', 'expired'].includes(entry.command.status);
}

// The sole live record is initialized by the authenticated connection. An
// old page has no way to recreate that record or write into a different grant.
async function transact(write: boolean, reduce: (current?: HarnessCache) => HarnessCache | undefined) {
  return new Promise<HarnessCache | undefined>((resolve, reject) => {
    const fail = () => reject(Error('STORAGE_UNAVAILABLE'));
    let opening: IDBOpenDBRequest;
    try { opening = indexedDB.open('dovun-mobile-conversations', 1); }
    catch { return fail(); }
    let blocked = false;
    opening.onblocked = () => { blocked = true; fail(); };
    opening.onerror = fail;
    opening.onupgradeneeded = () => opening.result.createObjectStore('sessions');
    opening.onsuccess = () => {
      const db = opening.result;
      try {
        if (blocked) return;
        const tx = db.transaction('sessions', write ? 'readwrite' : 'readonly');
        const table = tx.objectStore('sessions');
        const read = table.get('active');
        let result: HarnessCache | undefined;
        tx.oncomplete = () => resolve(result);
        tx.onabort = fail;
        read.onsuccess = () => {
          try { result = reduce(read.result); }
          catch (error) { reject(error); tx.abort(); return; }
          if (!write) return;
          try {
            if (result) table.put(result, 'active');
            else table.delete('active');
          } catch { tx.abort(); }
        };
      } catch { fail(); }
      finally { db.close(); }
    };
  });
}

export async function clearHarnessCache(keep?: string) {
  await transact(true, current => !keep ? undefined :
    current?.scope === keep ? current : { scope: keep, entries: [] });
}

export async function harnessCache(scope: string, update?: (cache: HarnessCache) => void) {
  const data = await transact(!!update, current => {
    if (!current || current.scope !== scope) throw Error('ACCESS_CHANGED');
    update?.(current);
    return current;
  });
  return data!;
}
