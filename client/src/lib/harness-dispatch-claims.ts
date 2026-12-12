const storeName = 'operation';
type Claim = { key: string; until: number };

function openClaims(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('dovun-harness-authorization', 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath: 'key' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Dispatch authorization storage is unavailable'));
  });
}

export async function dispatchClaimed(key: string) {
  const db = await openClaims();
  try {
    return await new Promise<boolean>((resolve, reject) => {
      const request = db.transaction(storeName, 'readonly').objectStore(storeName).get(key);
      request.onsuccess = () => resolve(((request.result as Claim | undefined)?.until ?? 0) > Date.now());
      request.onerror = () => reject(request.error);
    });
  } finally { db.close(); }
}

/** One atomic claim for the operation across browser tabs, including browsers without Web Locks.
 * An uncertain authorization stays fenced until the original plan expires. */
export async function reserveDispatchClaim(key: string, until: number) {
  const db = await openClaims();
  try {
    return await new Promise<boolean>((resolve, reject) => {
      const transaction = db.transaction(storeName, 'readwrite');
      const store = transaction.objectStore(storeName);
      let reserved = false;
      const request = store.get(key);
      request.onsuccess = () => {
        const now = Date.now();
        const prior = request.result as Claim | undefined;
        if (until <= now || prior && prior.until > now) return;
        store.put({ key, until } satisfies Claim);
        reserved = true;
      };
      transaction.oncomplete = () => resolve(reserved);
      transaction.onabort = () => reject(transaction.error);
      transaction.onerror = () => reject(transaction.error);
    });
  } finally { db.close(); }
}
