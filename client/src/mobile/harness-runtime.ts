import {
  mobileHarnessRequestSchema, mobileHarnessResponseSchema,
  type MobileHarnessRequest, type MobileSessionGrant,
} from '../../../server/src/mobile-access/harness-protocol.js';
import type { Conversation } from './identity.js';
import {
  harnessCache, pending, type Action, type HarnessCache, type SessionEntry, type SessionState,
} from './harness-storage.js';

export type SessionView = {
  cache?: HarnessCache;
  ready: Set<string>;
  error?: 'storage' | 'disconnected' | 'changed' | 'denied';
};

export function allowed(grant: MobileSessionGrant, state: SessionState, action: Action) {
  if (state.sessionId !== grant.id) return false;
  if (action === 'send') return grant.send && !state.approval &&
    ['idle', 'completed', 'failed', 'interrupted'].includes(state.status);
  if (action === 'stop') return grant.stop && !!state.turnId && state.status === 'inProgress';
  return grant.approve && state.status === 'inProgress' && !!state.turnId && !!state.approval?.[action];
}

function sameCursor(before: SessionState, after: SessionState) {
  return before.sessionId === after.sessionId && before.epoch === after.epoch &&
    before.seq === after.seq && before.turnId === after.turnId && before.status === after.status &&
    JSON.stringify(before.approval) === JSON.stringify(after.approval);
}

// Every mutation below is driven by an explicit tap. Reconnect, timers and
// session changes can only issue full projection reads and receipt queries.
export class HarnessRuntime {
  private readonly connection = crypto.randomUUID();
  private readonly ready = new Set<string>();
  private cache?: HarnessCache;
  private disposed = false;
  private refreshing = false;
  private timer?: number;
  private busy = false;

  constructor(
    private scope: string, private grants: MobileSessionGrant[], private link: Conversation | undefined,
    private render: (view: SessionView) => void,
  ) {}

  private show(error?: SessionView['error']) {
    if (!this.disposed) this.render({ cache: this.cache, ready: new Set(this.ready), error });
  }

  private failed(error: unknown) {
    this.ready.clear();
    const reason = error instanceof Error ? error.message : '';
    if (reason === 'ACCESS_CHANGED') { this.cache = undefined; this.show('denied'); }
    else this.show(reason === 'STORAGE_UNAVAILABLE' ? 'storage' :
      reason === 'CHANGED' ? 'changed' : 'disconnected');
  }

  private async update(edit?: (data: HarnessCache) => void, initial = false) {
    const data = await harnessCache(this.scope, edit && (cache => {
      if (this.disposed || (!initial && this.link && cache.connection !== this.connection)) throw Error('ACCESS_CHANGED');
      edit(cache);
    }));
    if (this.disposed) return;
    this.cache = data;
    this.show();
  }

  private async change(id: string, edit: (entry: SessionEntry) => void) {
    await this.update(data => {
      const entry = data.entries.find(row => row.id === id);
      if (!entry) throw Error('ACCESS_CHANGED');
      edit(entry);
    });
  }

  async start() {
    try {
      await this.update(this.link ? data => {
        data.connection = this.connection;
        data.entries = this.grants.map(grant => data.entries.find(row => row.id === grant.id) ?? { id: grant.id, draft: '' });
      } : undefined, true);
      if (this.disposed) return;
      void this.refresh(true);
      this.timer = window.setInterval(() => void this.refresh(), this.link ? 5000 : 30_000);
    } catch (error) { this.failed(error); }
  }

  close() {
    this.disposed = true;
    clearInterval(this.timer);
  }

  async select(id: string) {
    if (!this.grants.some(grant => grant.id === id)) return;
    try {
      this.ready.delete(id);
      await this.update(data => { data.selected = id; });
      void this.refresh();
    } catch (error) { this.failed(error); }
  }

  async edit(id: string, draft: string, draftId: string) {
    try {
      await this.change(id, entry => { entry.draft = draft; entry.draftId = draftId; });
      return true;
    } catch (error) { this.failed(error); return false; }
  }

  private async exchange(request: MobileHarnessRequest) {
    const link = this.link;
    if (this.disposed || !link || link.closed || document.hidden) throw Error('DISCONNECTED');
    const raw = await link.request(JSON.stringify(mobileHarnessRequestSchema.parse(request)));
    if (this.disposed || link.closed) throw Error('DISCONNECTED');
    const result = mobileHarnessResponseSchema.parse(raw);
    if (result.requestId !== request.requestId ||
        ('sessionId' in result && result.sessionId !== request.sessionId)) throw Error('INVALID_RESPONSE');
    return result;
  }

  private async read(sessionId: string) {
    const reply = await this.exchange({ v: 1, requestId: crypto.randomUUID(), sessionId, op: 'harness.read' });
    if (reply.op === 'harness.result') throw Error('INVALID_RESPONSE');
    await this.change(sessionId, entry => {
      const previous = entry.state;
      if (reply.op === 'error') {
        this.ready.delete(sessionId);
        entry.notice = reply.code === 'NOT_ALLOWED' ? 'denied' : 'unavailable';
        delete entry.state;
        delete entry.updated;
      } else {
        // Every read is a complete projection. Replace, never append, even
        // when the event cursor has a gap or a new epoch starts.
        if (previous && (reply.epoch < previous.epoch ||
            (reply.epoch === previous.epoch && reply.seq < previous.seq))) return;
        entry.state = reply;
        entry.updated = Date.now();
        delete entry.notice;
        this.ready.add(sessionId);
      }
    });
  }

  private async resolve(request: Exclude<MobileHarnessRequest, { op: 'harness.read' }>) {
    const receipt = request.op === 'harness.receipt';
    const commandId = receipt ? request.commandId : request.requestId;
    const reply = await this.exchange(request);
    await this.change(request.sessionId, entry => {
      const command = entry.command;
      if (!command || command.commandId !== commandId || !pending(entry)) return;
      if (reply.op === 'error') {
        if (!receipt && ['NOT_ALLOWED', 'REVISION_CONFLICT', 'UNAVAILABLE'].includes(reply.code)) {
          command.status = 'rejected';
        }
        if (reply.code === 'NOT_ALLOWED') {
          this.ready.delete(entry.id);
          entry.notice = 'denied';
          delete entry.state;
          delete entry.updated;
        }
        return;
      }
      if (reply.op !== 'harness.result' || reply.commandId !== commandId ||
          reply.epoch !== command.epoch || reply.turnId !== command.turnId) throw Error('INVALID_RESPONSE');
      if (command.status === 'dispatched' && reply.status === 'queued') return;
      command.status = reply.status;
      if (reply.status === 'accepted' && command.action === 'send' && command.draftId === entry.draftId) {
        entry.draft = '';
        delete entry.draftId;
      }
    });
  }

  async refresh(all = false) {
    if (this.disposed || document.hidden || this.refreshing || this.busy || !this.cache) return;
    this.refreshing = true;
    try {
      if (!this.link) return await this.update();
      const active = this.cache.selected ?? this.grants[0].id;
      for (const { id } of this.grants) {
        const entry = this.cache.entries.find(row => row.id === id);
        if (this.busy || !entry || this.disposed) return;
        if (!all && (entry.notice === 'denied' || (id !== active && !pending(entry)))) continue;
        if (pending(entry)) {
          await this.resolve({ v: 1, requestId: crypto.randomUUID(), op: 'harness.receipt',
            sessionId: id, commandId: entry.command!.commandId });
        }
        if (!this.busy) await this.read(id);
      }
    } catch (error) { this.failed(error); }
    finally { this.refreshing = false; }
  }

  async act(action: Action, reviewed: SessionState, draftId?: string) {
    const sessionId = reviewed.sessionId;
    const grant = this.grants.find(row => row.id === sessionId);
    if (!this.link || this.link.closed || document.hidden || this.busy || this.disposed ||
        !grant || !this.ready.has(sessionId) || !allowed(grant, reviewed, action)) return;
    this.busy = true;
    try {
      const requestId = crypto.randomUUID();
      const { turnId, epoch, seq } = reviewed;
      const cursor = { v: 1, requestId, sessionId, turnId, epoch, seq } as const;
      let text = '';
      // Persist only the command number and reviewed cursor. Never store a
      // replayable mutation or a queued approval.
      await this.change(sessionId, entry => {
        if (!entry.state || !sameCursor(reviewed, entry.state) || pending(entry) ||
            (entry.command?.status === 'accepted' && entry.command.epoch === epoch && entry.command.seq === seq) ||
            (action === 'send' && (entry.draftId !== draftId || !entry.draft.trim()))) throw Error('CHANGED');
        text = entry.draft;
        entry.command = { action, commandId: requestId, epoch, seq, turnId, draftId, status: 'unknown' };
        this.ready.delete(sessionId);
      });
      await this.resolve(action === 'send' ? { ...cursor, op: 'harness.send', text } :
        action === 'stop' ? { ...cursor, turnId: turnId!, op: 'harness.stop' } :
        { ...cursor, turnId: turnId!, op: 'harness.approve', approvalId: reviewed.approval!.id, decision: action });
      await this.read(sessionId);
    } catch (error) { this.failed(error); }
    finally { this.busy = false; }
  }
}
