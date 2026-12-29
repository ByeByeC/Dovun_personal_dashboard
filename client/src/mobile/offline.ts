import {
  mobileResponseSchema, type MobileRequest, type MobileTask,
} from '../../../server/src/mobile-access/protocol.js';
import {
  accept, complete, create, discard, mergeConfirmed, prepare, project, refuse, replace, type ConfirmedTask, type MobileSnapshot,
} from './offline-queue.js';
import {
  ownerKey, transaction, verifiedScope, type GrantInput, type Identity, type Replica, type SavedQuestion,
} from './offline-storage.js';

export { MOBILE_OFFLINE_TTL_MS, type MobileSnapshot } from './offline-queue.js';

type Exchange = (request: MobileRequest) => Promise<unknown>;
type Options = { signal?: AbortSignal; onChange?: () => void };
export interface MobileStore {
  snapshot(): Promise<MobileSnapshot>;
  /** Another tab completed a newer authentication for this browser. */
  superseded(): Promise<boolean>;
  /** A complete, unfiltered list, after all pages have been validated and assembled. */
  replaceList(id: string, name: string, tasks: MobileTask[]): Promise<void>;
  mergeConfirmed(change: ConfirmedTask): Promise<void>;
  saveQuestion(task: MobileTask, draft: string, latest?: SavedQuestion['latest']): Promise<void>;
  create(listId: string, title: string): Promise<string>;
  complete(taskId: string): Promise<void>;
  /** Call only after explicit confirmation. A local creation owns its dependent completion. */
  discard(requestId: string): Promise<void>;
  flush(exchange: Exchange, options?: Options): Promise<void>;
}

/** Call only after the live peer, device, grant and protocol have all been authenticated. */
export async function verifyMobileAccess(identity: Identity, grant: GrantInput): Promise<MobileStore> {
  const verified = verifiedScope(identity, grant);
  const connection = crypto.randomUUID();
  const generation = await transaction(true, current => {
    if (current?.owner === verified.owner && current.grant.revision > verified.grant.revision) {
      throw Error('ACCESS_CHANGED');
    }
    if (current?.scope === verified.scope) {
      return { next: { ...current, ...verified, connection }, value: current.generation };
    }
    const next: Replica = { ...verified, generation: crypto.randomUUID(), connection, lists: [], queue: [], receipts: [] };
    // Adding a list or bringing a session online must not orphan a queued
    // task. A new phone, workspace or revoked/restricted revision never inherits it.
    const access = verified.grant;
    if (current?.owner === verified.owner && current.grant.revision === access.revision &&
        access.lists.length === access.writeLists.length && access.lists.length === access.questionLists.length) {
      const live = new Set(access.lists);
      next.lists = current.lists.filter(list => live.has(list.id));
      next.queue = current.queue.filter(item => live.has(item.listId));
      next.questions = current.questions?.filter(item => live.has(item.listId));
      const ids = new Set(next.lists.flatMap(list => list.tasks.map(task => task.id)));
      next.receipts = current.receipts.filter(item => ids.has(item.taskId));
      // Keep drafts for unchanged native bindings. A replacement thread, a
      // removed list or a removed session invalidates all old in-memory handles.
      if (current.grant.lists.every(id => live.has(id)) &&
          current.grant.sessions.every(old => access.sessions.some(session => session.id === old.id &&
            session.binding === old.binding && session.threadId === old.threadId &&
            session.nodeId === old.nodeId && session.locationId === old.locationId))) {
        next.generation = current.generation;
      }
    }
    return { next, value: next.generation };
  });
  return new Store(generation, connection);
}

/** Reopen only this browser's matching cache. A restored handle cannot transmit. */
export async function restoreMobileAccess(identity: Identity): Promise<MobileStore | null> {
  const owner = ownerKey(identity);
  const existing = await transaction(false, current => ({
    value: current?.owner === owner && current.scope === verifiedScope(identity, current.grant).scope
      ? { generation: current.generation, connection: current.connection } : undefined,
  }));
  return existing ? new Store(existing.generation, existing.connection, false) : null;
}

/** A stale tab cannot revoke a different computer's currently active cache. */
export async function sealMobileAccess(identity: Identity): Promise<void> {
  const owner = ownerKey(identity);
  await transaction(true, current => ({ next: current?.owner === owner ? undefined : current, value: undefined }));
}

class Store implements MobileStore {
  private lastError: string | null = null;
  private sending?: string;
  private running?: Promise<void>;

  constructor(private readonly generation: string, private readonly connection: string, private online = true) {}

  superseded(): Promise<boolean> {
    // Keep the last verified connection ID even if a failed send made this
    // handle read-only. A new authentication rotates it in the same transaction.
    return transaction(false, current => ({
      value: !!current && (current.generation !== this.generation || current.connection !== this.connection),
    }));
  }

  private async access<T>(mode: 'read' | 'local' | 'online', reduce: (state: Replica) => T) {
    try {
      const value = await transaction(mode !== 'read', state => {
        if (!state || this.generation !== state.generation ||
            (mode === 'online' && (!this.online || this.connection !== state.connection))) {
          throw Error('ACCESS_CHANGED');
        }
        return { next: state, value: reduce(state) };
      });
      if (mode !== 'read') this.lastError = null;
      return value;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : 'STORAGE_UNAVAILABLE';
      throw error;
    }
  }

  snapshot() {
    const sending = this.sending;
    return this.access('read', state => project(state, sending, this.lastError));
  }

  replaceList(id: string, name: string, tasks: MobileTask[]) {
    return this.access('online', state => replace(state, id, name, tasks));
  }

  mergeConfirmed(change: ConfirmedTask) {
    return this.access('online', state => mergeConfirmed(state, change));
  }

  saveQuestion(task: MobileTask, draft: string, latest?: SavedQuestion['latest']) {
    return this.access(latest ? 'online' : 'local', state => {
      const view = project(state, undefined, null);
      if (!view.grant.questionLists.includes(task.listId) || !view.lists.some(list => list.id === task.listId &&
        list.tasks.some(item => item.id === task.id && item.revision === task.revision))) throw Error('ACCESS_CHANGED');
      const questions = state.questions ??= [];
      const existing = questions.find(item => item.taskId === task.id && item.listId === task.listId);
      const entry = existing ?? { taskId: task.id, listId: task.listId, draft };
      if (!existing) questions.push(entry);
      if (latest) entry.latest = latest;
      if (!latest || entry.draft.trim() === latest.question) entry.draft = draft;
    });
  }

  create(listId: string, title: string) {
    return this.access('local', state => create(state, listId, title));
  }

  complete(taskId: string) {
    return this.access('local', state => complete(state, taskId));
  }

  discard(requestId: string) {
    return this.access('local', state => {
      if (this.sending === requestId) throw Error('BUSY');
      discard(state, requestId);
    });
  }

  flush(exchange: Exchange, options: Options = {}) {
    if (!this.running) this.running = this.drain(exchange, options).finally(() => { this.running = undefined; });
    return this.running;
  }

  private async drain(exchange: Exchange, { signal, onChange }: Options) {
    const notify = () => { try { onChange?.(); } catch { /* rendering cannot change the outbox */ } };
    const online = () => { if (signal?.aborted) throw Error('DISCONNECTED'); };
    try {
      online();
      const ids = await this.access('online', state => state.queue.filter(item => !item.problem).map(item => item.requestId));
      for (const id of ids) {
        let missing = false;
        do {
          online();
          // Persist the attempted flag BEFORE handing anything to the network.
          const request = await this.access('online', state => prepare(state, id, missing));
          if (!request) break;
          this.sending = id;
          notify();
          online();
          let response: unknown;
          try { response = await exchange(request); }
          catch { throw Error('DISCONNECTED'); }
          online();
          const parsed = mobileResponseSchema.safeParse(response);
          const result = await this.access('online', state => {
            const item = state.queue.find(row => row.requestId === id);
            if (!item) return 'next';
            const reply = parsed.data;
            if (!reply || reply.requestId !== request.requestId) refuse(state, item, 'INVALID_RESPONSE');
            else if (reply.op === 'receipt.result') accept(state, item, reply);
            else if (reply.op === 'error') {
              if (request.op === 'receipt.read' && reply.code === 'NOT_FOUND') return 'retry';
              if (request.op === 'task.submit' && reply.code === 'WRITES_PAUSED') {
                item.sent = false;
                return 'stop';
              }
              refuse(state, item, reply.code);
            } else refuse(state, item, 'INVALID_RESPONSE');
            return item.problem === 'INVALID_RESPONSE' || item.problem === 'UNSUPPORTED_VERSION' ? 'stop' : 'next';
          });
          this.sending = undefined;
          notify();
          if (result === 'stop') return;
          missing = result === 'retry';
        } while (missing);
      }
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : 'STORAGE_UNAVAILABLE';
      if (this.lastError === 'DISCONNECTED') this.online = false;
      throw error;
    } finally {
      this.sending = undefined;
      notify();
    }
  }
}
