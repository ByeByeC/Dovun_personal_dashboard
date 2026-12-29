import { z } from 'zod';
import {
  challengeSchema, confirmationCode, digest, generateIdentity, grantedSchema, grantPage, identify,
  publicKey, roomId, resumeRoom, listId, type PairChannel,
} from '../../../server/src/mobile-access/handshake.js';

const savedSchema = z.object({ desktop: publicKey, workspace: roomId, device: roomId, route: roomId.optional() });
export type BrowserIdentity = z.infer<typeof savedSchema> & { keys: CryptoKeyPair };
export type Grant = z.infer<typeof grantedSchema>;

function usableKeys(keys?: CryptoKeyPair) {
  return keys?.privateKey instanceof CryptoKey && !keys.privateKey.extractable &&
    keys.privateKey.type === 'private' && keys.privateKey.usages.includes('sign') &&
    keys.publicKey instanceof CryptoKey && keys.publicKey.type === 'public' && keys.publicKey.usages.includes('verify');
}

async function identityStore(operation?: { probe: CryptoKeyPair; onExisting: () => void } | { save: BrowserIdentity }): Promise<BrowserIdentity | undefined> {
  const probe = operation && 'probe' in operation ? operation.probe : undefined;
  const save = operation && 'save' in operation ? operation.save : undefined;
  return new Promise((resolve, reject) => {
    let failed = false;
    let tx: IDBTransaction | undefined;
    const fail = (reason: string) => {
      if (failed) return;
      failed = true;
      clearTimeout(timer);
      try { tx?.abort(); } catch { /* Already inactive. */ }
      reject(Error(reason));
    };
    const unavailable = () => fail(probe ? 'STORAGE_CHECK_FAILED' : 'STORAGE_UNAVAILABLE');
    // A stalled read is not evidence that this browser lost its identity.
    const timer = setTimeout(operation ? unavailable : () => fail('IDENTITY_READ_TIMEOUT'), 4000);
    let opening: IDBOpenDBRequest;
    try { opening = indexedDB.open('dovun-mobile-v1', 1); }
    catch { return unavailable(); }
    opening.onupgradeneeded = () => {
      if (failed) return opening.transaction?.abort();
      opening.result.createObjectStore('identity');
    };
    opening.onerror = opening.onblocked = unavailable;
    opening.onsuccess = () => {
      const db = opening.result;
      // A blocked open can succeed after the caller has shown a failure.
      // Never overwrite a browser identity in that late callback.
      if (failed) return db.close();
      try {
        tx = db.transaction('identity', operation ? 'readwrite' : 'readonly');
        const table = tx.objectStore('identity');
        // Some browsers can open IndexedDB but cannot persist non-exportable keys.
        // Count the current identity without loading the old key on a fresh scan.
        const existing = probe ? table.count('current') : undefined;
        if (probe) table.put(probe, 'probe');
        const request = save ? table.put(save, 'current') : table.get(probe ? 'probe' : 'current');
        if (probe) table.delete('probe');
        tx.oncomplete = () => {
          if (failed) return;
          if (probe && !usableKeys(request.result)) return unavailable();
          if (existing?.result && operation && 'probe' in operation) operation.onExisting();
          clearTimeout(timer);
          resolve(probe ? undefined : save ?? request.result);
        };
        tx.onerror = tx.onabort = unavailable;
      } catch { unavailable(); }
      finally { db.close(); }
    };
  });
}

export async function browserIdentity() {
  const record = await identityStore();
  if (!record) return;
  if (!savedSchema.safeParse(record).success || !usableKeys(record.keys)) throw Error('REPAIR');
  return record;
}

// Exactly one outstanding request on the ordered data channel. Closing invalidates
// both the pending reply and all future operations, including a late approval.
export function conversation(channel: PairChannel, signal: AbortSignal, onClose: () => void) {
  let pending: { resolve: (data: unknown) => void; reject: (cause: Error) => void } | undefined;
  let closed = false;
  let invalidate: ((id: string) => void) | undefined;
  const changed = z.object({ v: z.literal(1), op: z.literal('tasks.changed'), listId }).strict();
  function end() {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', end);
    pending?.reject(Error('DISCONNECTED'));
    pending = undefined;
    channel.close();
    onClose();
  }
  channel.onClose(end);
  signal.addEventListener('abort', end, { once: true });
  channel.onMessage(text => {
    if (text.length > 16_384) return end();
    try {
      const value = JSON.parse(text);
      if (invalidate && changed.safeParse(value).success) return invalidate(value.listId);
      if (!pending) return end();
      const reply = pending;
      pending = undefined;
      reply.resolve(value);
    } catch { end(); }
  });
  function receive(request?: string, timeout = 12_000) {
    if (pending || closed || signal.aborted) return Promise.reject(Error('DISCONNECTED'));
    const timer = setTimeout(end, timeout);
    return new Promise<unknown>((resolve, reject) => {
      pending = { resolve, reject };
      if (request !== undefined) {
        try { channel.send(request); } catch { end(); }
      }
    }).finally(() => clearTimeout(timer));
  }
  // Non-idempotent operations are never retried, including when the link
  // closes while waiting for an earlier frame to finish.
  let tail = Promise.resolve();
  function request(frame: string, timeout?: number) {
    const reply = tail.then(() => receive(frame, timeout));
    tail = reply.then(() => {}, () => {});
    return reply;
  }
  return { end, receive, request, watch: (fn?: typeof invalidate) => { invalidate = fn; }, get closed() { return closed; }, binding: channel.binding };
}
export type Conversation = ReturnType<typeof conversation>;

// A large workspace can span multiple authenticated frames. Publish nothing
// to IndexedDB or the UI until the entire ordered grant has been validated.
export async function receiveGrant(first: unknown, receive: Conversation['receive']): Promise<Grant> {
  if (!first || typeof first !== 'object' || !('op' in first) || first.op !== 'grant.page') {
    return grantedSchema.parse(first);
  }
  const lists: string[] = [], sessions: Grant['sessions'] = [];
  const start = grantPage.parse(first);
  let part = start;
  for (let page = 0; ; page++) {
    if (part.page !== page || part.device !== start.device || part.revision !== start.revision ||
        part.writesPaused !== start.writesPaused || part.executionPaused !== start.executionPaused) throw Error('INVALID_RESPONSE');
    lists.push(...part.lists);
    sessions.push(...part.sessions);
    if (lists.length > 8192 || sessions.length > 2048) throw Error('INVALID_RESPONSE');
    if (!part.more) break;
    part = grantPage.parse(await receive('grant.next.' + (page + 1)));
  }
  return grantedSchema.parse({
    v: 1, op: 'granted', device: start.device, revision: start.revision, lists, sessions,
    writeLists: lists, questionLists: lists, writesPaused: start.writesPaused, executionPaused: start.executionPaused,
  });
}

export async function authenticateMobile(link: Conversation, secret: string | undefined, trusted: BrowserIdentity | undefined,
  confirm: (code: string, replacing: boolean) => void, fallback = false, route?: string) {
  const room = secret ? await digest(secret) : fallback && trusted ? await resumeRoom(trusted.desktop) : trusted?.device;
  if (!room) throw Error('REPAIR');
  const ctx = { room, secret, binding: link.binding };
  const hello = challengeSchema.parse(await link.receive('hello.v1'));
  const keys = secret ? await generateIdentity(false) : trusted!.keys;
  const identity = await identify(ctx, hello, keys, trusted);
  const code = await confirmationCode(ctx, hello, identity.browser);
  // Only a fresh scan can create a new claim. Reconnects reuse the stored keys.
  let replacing = false;
  if (secret) await identityStore({ probe: keys, onExisting: () => { replacing = true; } });
  let response = await link.receive(JSON.stringify(fallback ? { ...identity, device: trusted?.device } : identity));
  if (fallback && z.object({ v: z.literal(1), op: z.literal('revoked') }).strict().safeParse(response).success) {
    throw Error('REVOKED');
  }
  if (secret) {
    z.object({ v: z.literal(1), op: z.literal('confirm') }).strict().parse(response);
    confirm(code, replacing);
    response = await link.receive(undefined, 120_000);
  }
  const grant = await receiveGrant(response, link.receive);
  if (!secret && trusted?.device !== grant.device) throw Error('REPAIR');
  if (secret && !link.closed) {
    await identityStore({ save: { keys, device: grant.device, desktop: hello.desktop, workspace: hello.workspace,
      ...(route && { route: roomId.parse(route) }) } });
  }
  if (link.closed) throw Error('DISCONNECTED');
  return grant;
}
