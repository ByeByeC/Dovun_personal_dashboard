import { z } from 'zod';
import { grantedSchema, publicKey, roomId } from '../../../server/src/mobile-access/handshake.js';
import type { MobileResponse, MobileTask } from '../../../server/src/mobile-access/protocol.js';

// Deliberately separate from both browser sync and the non-exportable identity key.
// A browser has one current pairing. Never search for an older grant by device name.
const identity = z.object({ desktop: publicKey, workspace: roomId, device: roomId });
export type Identity = z.output<typeof identity>;
export type GrantInput = z.input<typeof grantedSchema>;
export type Access = z.output<typeof grantedSchema>;
export type Problem = Extract<MobileResponse, { op: 'error' }>['code'] | 'INVALID_RESPONSE' | 'DEPENDENCY_FAILED';
export type Queued = {
  requestId: string; listId: string; taskId: string; sent: boolean; problem?: Problem;
} & ({ action: 'create'; title: string; expectedRevision?: never } |
  { action: 'complete'; expectedRevision: number | null; title?: never });
export type SavedList = { id: string; name: string; updatedAt: number; tasks: MobileTask[] };
export type SavedQuestion = {
  taskId: string; listId: string; draft: string;
  latest?: { question: string; answer: string };
};
export type Replica = {
  questions?: SavedQuestion[];
  owner: string;
  scope: string;
  generation: string;
  connection: string;
  grant: Access;
  lists: SavedList[];
  queue: Queued[];
  receipts: Array<{ submissionId: string; taskId: string; revision: number; at: number }>;
};
type Projection = Omit<Replica, 'queue'>;
type Drafts = Pick<Replica, 'scope' | 'queue'>;

export function ownerKey(value: Identity) {
  const parsed = identity.safeParse(value);
  if (!parsed.success) throw Error('ACCESS_CHANGED');
  const { desktop, workspace, device } = parsed.data;
  return JSON.stringify([workspace, desktop, device]);
}

export function verifiedScope(value: Identity, input: GrantInput) {
  const owner = ownerKey(value);
  const parsed = grantedSchema.safeParse(input);
  if (!parsed.success || parsed.data.device !== value.device) throw Error('ACCESS_CHANGED');
  const access = parsed.data;
  const scope = JSON.stringify([owner, access.v, access.revision, [...access.lists].sort(), [...access.writeLists].sort(),
    [...access.questionLists].sort(), [...access.sessions].sort((a, b) => a.id.localeCompare(b.id))]);
  return { owner, scope, grant: access };
}

const storageError = () => Error('STORAGE_UNAVAILABLE');
async function open() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    let blocked = false;
    try {
      const request = indexedDB.open('dovun-mobile-tasks', 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('active');
        request.result.createObjectStore('sealed', { autoIncrement: true });
      };
      request.onblocked = () => { blocked = true; reject(storageError()); };
      request.onerror = () => reject(storageError());
      request.onsuccess = () => {
        if (blocked) request.result.close();
        else resolve(request.result);
      };
    } catch { reject(storageError()); }
  });
}

// If activating a new grant or archiving drafts exhausts quota, deleting the
// old projection alone needs no additional space. Never delete a later grant.
async function lockProjection(db: IDBDatabase, generation: string) {
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('active', 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(storageError());
    const active = tx.objectStore('active');
    const read = active.get('current');
    read.onsuccess = () => {
      if (read.result?.generation === generation) active.delete('current');
    };
  }).catch(() => { throw storageError(); });
}

// Keep a read/modify/write cycle in one transaction, including draft isolation.
// No network wait inside the reducer. A successful put alone is not a commit.
export async function transaction<T>(
  write: boolean, reduce: (current?: Replica) => { next?: Replica; value: T },
): Promise<T> {
  const db = await open();
  let superseded: string | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      let result: T;
      let failure: unknown;
      let tx: IDBTransaction;
      try {
        tx = db.transaction(write ? ['active', 'sealed'] : ['active'], write ? 'readwrite' : 'readonly');
        tx.oncomplete = () => resolve(result);
        tx.onabort = () => reject(failure ?? storageError());
        const active = tx.objectStore('active');
        const read = active.get('current');
        const pending = active.get('pending');
        pending.onsuccess = () => {
          const projection = read.result as Projection | undefined;
          const drafts = pending.result as Drafts | undefined;
          if (projection && drafts && projection.scope !== drafts.scope) {
            failure = Error('ACCESS_CHANGED');
            tx.abort();
            return;
          }
          const current = projection && { ...projection, queue: drafts?.queue ?? [] };
          let update;
          try { update = reduce(current); }
          catch (error) { failure = error; tx.abort(); return; }
          result = update.value;
          if (!write) return;
          try {
            // Never archive a task snapshot or a title fetched from the computer.
            // There is intentionally no automatic restore path for sealed changes.
            const next = update.next;
            if (current && current.generation !== next?.generation) superseded = current.generation;
            if (drafts && (!current || superseded)) {
              const narrower = current && next && (current.grant.lists.some(id => !next.grant.lists.includes(id))
                || current.grant.writeLists.some(id => !next.grant.writeLists.includes(id)));
              const reason = !current || !next ? 'revoked' : current.owner !== next.owner ? 'replaced'
                : narrower ? 'grant-narrowed' : 'grant-changed';
              const carried = new Set(next?.queue.map(item => item.requestId));
              const queue = drafts.queue.filter(item => !carried.has(item.requestId));
              if (queue.length) tx.objectStore('sealed').add({ ...drafts, queue, reason });
            }
            if (next) {
              const { queue, ...view } = next;
              active.put(view, 'current');
              if (queue.length) active.put({ scope: view.scope, queue }, 'pending');
              else if (drafts) active.delete('pending');
            } else active.clear();
          } catch { tx.abort(); }
        };
      } catch { reject(storageError()); }
    });
  } catch (error) {
    if (superseded) await lockProjection(db, superseded);
    throw error;
  } finally { db.close(); }
}
