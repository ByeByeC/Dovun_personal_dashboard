import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  confirmationCode, createChallenge, digest, grantPage, scopes, resumeSchema, validScope, responseSchema, roomId, verifyIdentity,
  type Challenge, type HandshakeContext, type PairChannel,
} from './handshake.js';
import { suspended } from './suspension.js';
import type { Device, TrustStore } from './trust-store.js';
import { MAX_MOBILE_FRAME_BYTES, decodeMobileRequest, mobileError } from './protocol.js';

const claimId = z.string().uuid();
export const actionSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('enable') }).strict(),
  z.object({ op: z.literal('reconnect') }).strict(),
  z.object({ op: z.literal('pause') }).strict(),
  z.object({ op: z.literal('invite') }).strict(),
  z.object({ op: z.literal('cancel') }).strict(),
  z.object({ op: z.literal('approve'), claimId, ...scopes }).strict(),
  z.object({ op: z.literal('approveFull'), claimId }).strict(),
  z.object({ op: z.literal('approveWorkspace'), claimId }).strict(),
  z.object({ op: z.literal('upgradeWorkspace'), id: roomId }).strict(),
  z.object({ op: z.literal('upgrade'), id: roomId }).strict(),
  z.object({ op: z.literal('reject'), claimId }).strict(),
  z.object({ op: z.literal('restrict'), id: roomId, ...scopes }).strict(),
  z.object({ op: z.literal('revoke'), id: roomId }).strict(),
]);
type Action = z.infer<typeof actionSchema>;
type Invitation = {
  secret: string; room: string; expiresAt: number;
  claim?: { link: Link; browser: string; code: string; claimId: string };
};
type Link = {
  channel: PairChannel; room: string; expiresAt: number; busy: boolean;
  closeWorkspace?: () => void;
  paging?: { index: number; list: number; session: number };
  watch?: Map<string, string | null>;
  hello?: Challenge; device?: Pick<Device, 'id' | 'revision'>;
};
export type ReadFrame = (frame: string, device: Readonly<Device>, valid: () => boolean) => Promise<unknown>;
export type Listener = {
  update(rooms: string[]): void;
  stage?(rooms: string[]): void;
  registration?(): 'connecting' | 'retrying' | 'interrupted' | undefined;
  close(): void;
};
export type Listen = (url: string, open: (room: string, channel: PairChannel) => void) => Listener;

const reject = (): never => { throw Error('MOBILE_ACCESS_DENIED'); };
function permissions(grant: Pick<Device, 'lists' | 'writeLists' | 'questionLists' | 'sessions'>) {
  return {
    lists: [...grant.lists], writeLists: [...(grant.writeLists ?? [])], questionLists: [...(grant.questionLists ?? [])],
    sessions: (grant.sessions ?? []).map(session => ({ ...session })),
  };
}
function reduced(action: Extract<Action, { op: 'restrict' }>, device: Device) {
  return action.lists.every(id => device.lists.includes(id)) &&
    (action.writeLists ?? []).every(id => device.writeLists?.includes(id)) &&
    (action.questionLists ?? []).every(id => device.questionLists?.includes(id)) &&
    (action.sessions ?? []).every(next => device.sessions?.some(old =>
      next.id === old.id && next.nodeId === old.nodeId && next.locationId === old.locationId &&
      next.threadId === old.threadId && next.binding === old.binding &&
      (!next.send || old.send) && (!next.stop || old.stop) && (!next.approve || old.approve)));
}
const fresh = () => randomBytes(32).toString('hex');
type WorkspaceAccess = () => Promise<Pick<Device, 'lists' | 'sessions'>>;

export class MobileAuthority {
  private links = new Set<Link>();
  private invitation?: Invitation;
  private transport?: Listener;
  private stopped = false;
  private timer?: NodeJS.Timeout;

  constructor(private readonly store: TrustStore, private readonly web: string,
    private readonly listen: Listen, private readonly valid: () => Promise<boolean>,
    private readonly read: ReadFrame, private readonly clock = Date.now, private readonly resume?: string,
    private readonly fingerprint?: (listId: string, device: Readonly<Device>) => Promise<string | null>,
    private readonly workspaceAccess?: WorkspaceAccess,
    private readonly webWorkspace?: {
      url: string;
      route?: string;
      serve: (channel: PairChannel, active: () => boolean, device: Readonly<Device>) => () => void;
    }) {
    this.publish();
  }

  private publish(retry = false) {
    if (this.stopped || !this.store.enabled) {
      this.transport?.close();
      this.transport = undefined;
      return;
    }
    const rooms = this.store.devices.map(device => device.id);
    if (this.resume) rooms.push(this.resume);
    if (this.invitation && !this.invitation.claim) rooms.push(this.invitation.room);
    this.transport ??= this.listen(this.web, (room, channel) => this.open(room, channel));
    // Expiry, polling and permission changes can also publish. They must not
    // restart a spent retry budget. A retry rebuilds rooms from current grants.
    if (!retry && rooms.length && this.transport.registration?.() === 'interrupted') {
      // An unattended desktop may have a slow reconnect scheduled.
      this.transport.stage?.(rooms);
      return;
    }
    this.transport.update(rooms);
  }

  status() {
    this.expire();
    const invite = this.invitation;
    return {
      ...(this.web.startsWith('https://') && { entryUrl: this.webWorkspace?.url ?? this.web }),
      ...(this.webWorkspace && { workspaceMode: true }),
      mode: 'local', pairingPaused: suspended('pairing'), enabled: this.store.enabled && !this.stopped,
      registration: this.transport?.registration?.(),
      devices: this.store.devices.map(device => ({
        id: device.id, ...(device.fullAccess && { fullAccess: true }), ...permissions(device), lastSeen: device.lastSeen,
        ...(device.workspaceAccess && { workspaceAccess: true }),
        online: [...this.links].some(link => link.device?.id === device.id),
      })),
      ...(invite ? { invite: {
        url: invite.claim ? '' : (this.webWorkspace?.url ?? this.web) + '#invite=' + invite.secret +
          (this.webWorkspace?.route ? '.' + this.webWorkspace.route : ''), expiresAt: invite.expiresAt,
        ...(invite.claim ? { claimId: invite.claim.claimId, code: invite.claim.code } : {}),
      } } : {}),
    };
  }

  private expire() {
    if (this.invitation && this.invitation.expiresAt <= this.clock()) this.cancel();
    for (const link of this.links) if (!link.device && link.expiresAt <= this.clock()) this.disconnect(link);
  }

  private disconnect(link: Link) {
    if (!this.links.delete(link)) return;
    link.closeWorkspace?.();
    if (this.invitation?.claim?.link === link) this.cancel();
    try { link.channel.close(); } catch { /* the grant has already been detached */ }
    if (!this.links.size) { clearInterval(this.timer); this.timer = undefined; }
  }

  private cancel(keep?: Link) {
    const old = this.invitation;
    if (!old) return;
    this.invitation = undefined;
    for (const link of this.links) if (link !== keep && link.room === old.room) this.disconnect(link);
    this.publish();
  }

  private clear() {
    this.invitation = undefined;
    for (const link of this.links) this.disconnect(link);
    this.publish();
  }

  close() {
    this.stopped = true;
    this.clear();
  }

  async current() {
    if (this.stopped) return false;
    if (!this.store.matchesDirectory() || !await this.valid().catch(() => false)) {
      this.close();
      return false;
    }
    return !this.stopped;
  }

  private async completeAccess() {
    if (!this.workspaceAccess) return reject();
    const { lists, sessions = [] } = await this.workspaceAccess();
    if (!await this.current() || !this.store.enabled) return reject();
    return { fullAccess: true as const, lists, writeLists: lists, questionLists: lists, sessions };
  }

  // Only the owner route can reach these actions. One claim, one explicit confirmation.
  async act(action: Action) {
    if (!await this.current()) return reject();
    this.expire();
    const workspace = action.op === 'approveWorkspace' || action.op === 'upgradeWorkspace';
    if (workspace && !this.webWorkspace) return reject();
    const full = workspace || action.op === 'approveFull' || action.op === 'upgrade';
    const pairing = full || action.op === 'invite' || action.op === 'approve' || action.op === 'enable';
    if (pairing && suspended('pairing')) return reject();
    if ((action.op === 'approveFull' || action.op === 'approveWorkspace') && this.invitation?.claim?.claimId !== action.claimId) return reject();
    if (action.op === 'upgrade' && !this.store.devices.some(device => device.id === action.id && !device.fullAccess)) return reject();
    const complete = full ? { ...await this.completeAccess(), ...(workspace && { workspaceAccess: true as const }) } : undefined;
    if (full) {
      this.expire();
      if (suspended('pairing') || this.stopped) return reject();
    }
    if ('lists' in action && (action.lists.length > 32 || (action.sessions?.length ?? 0) > 4 || !validScope(action) ||
        Buffer.byteLength(JSON.stringify(permissions(action))) > MAX_MOBILE_FRAME_BYTES - 256)) return reject();
    if (action.op === 'enable') {
      this.store.commit({ enabled: true });
    } else if (action.op === 'pause') {
      try { this.store.commit({ enabled: false }); }
      catch { this.close(); return reject(); }
      this.clear();
    } else if (!this.store.enabled && action.op !== 'revoke' && action.op !== 'restrict') return reject();
    else if (action.op === 'reconnect') {
      // Re-publish the current rooms only. Never change trust or re-enable access.
      if (this.transport?.registration?.() !== 'interrupted') return reject();
    } else if (action.op === 'invite') {
      const secret = fresh(), room = await digest(secret);
      if (!this.store.enabled || this.stopped || this.store.devices.length >= 32) return reject();
      this.cancel();
      this.invitation = { secret, room, expiresAt: this.clock() + 120_000 };
      const pending = this.invitation;
      setTimeout(() => { if (pending === this.invitation) this.cancel(); }, 120_000).unref();
    } else if (action.op === 'cancel') {
      this.cancel();
    } else if (action.op === 'approve' || action.op === 'approveFull' || action.op === 'approveWorkspace' || action.op === 'reject') {
      const claim = this.invitation?.claim;
      if (!claim || claim.claimId !== action.claimId || !this.links.has(claim.link)) return reject();
      if (action.op === 'reject') this.cancel();
      else {
        const grant = action.op === 'approve' ? permissions(action) : complete ?? reject();
        const device = { id: fresh(), browser: claim.browser, ...grant, lastSeen: this.clock(), revision: 1 };
        this.store.commit({ devices: [...this.store.devices, device] });
        this.cancel(claim.link);
        this.grant(claim.link, device);
      }
    } else {
      const device = this.store.devices.find(it => it.id === action.id);
      if (!device) return reject();
      const devices = this.store.devices.filter(it => it !== device);
      if (action.op === 'restrict') {
        if (!reduced(action, device)) return reject();
        devices.push({ ...device, fullAccess: undefined, workspaceAccess: undefined, ...permissions(action), revision: device.revision + 1 });
      } else if (action.op === 'upgrade' || action.op === 'upgradeWorkspace') {
        if ((workspace ? device.workspaceAccess : device.fullAccess) || !complete) return reject();
        // Same phone, same receipt namespace. Close its old channel so only
        // the freshly authenticated browser can use the expanded access.
        devices.push({ ...device, ...complete });
      }
      try { this.store.commit({ devices }); }
      catch { this.close(); return reject(); }
      for (const link of this.links) if (link.room === device.id || link.device?.id === device.id) this.disconnect(link);
    }
    this.publish(action.op === 'reconnect');
    return this.status();
  }

  private open(room: string, channel: PairChannel) {
    this.expire();
    if (this.stopped || !this.store.enabled || this.links.size >= 64 ||
        (room !== this.resume && this.invitation?.room !== room && !this.store.devices.some(it => it.id === room))) return channel.close();
    const link: Link = { channel, room, expiresAt: this.clock() + 15_000, busy: false };
    this.links.add(link);
    this.timer ??= setInterval(() => this.expire(), 1000).unref();
    channel.onClose(() => this.disconnect(link));
    channel.onMessage(text => {
      if (link.busy || typeof text !== 'string' || Buffer.byteLength(text) > MAX_MOBILE_FRAME_BYTES) return this.disconnect(link);
      link.busy = true;
      void this.receive(link, text).catch(() => this.disconnect(link)).finally(() => { link.busy = false; });
    });
  }

  private grant(link: Link, device: Device) {
    for (const old of this.links) if (old.device?.id === device.id && old !== link) this.disconnect(old);
    link.device = { id: device.id, revision: device.revision };
    link.hello = undefined;
    const frame = JSON.stringify({ v: 1, op: 'granted', device: device.id, ...permissions(device), revision: device.revision,
      ...(suspended('writes') && { writesPaused: true }), ...(suspended('execution') && { executionPaused: true }) });
    if (Buffer.byteLength(frame) <= MAX_MOBILE_FRAME_BYTES) return link.channel.send(frame);
    if (!device.fullAccess) return reject();
    link.paging = { index: 0, list: 0, session: 0 };
    this.sendPage(link, device);
  }

  private sendPage(link: Link, device: Device) {
    const cursor = link.paging!;
    const available = device.sessions ?? [];
    const lists = device.lists.slice(cursor.list, cursor.list + 32);
    const sessions = available.slice(cursor.session, cursor.session + 16);
    // IDs may contain escaped characters. Bound actual UTF-8 bytes rather
    // than using a count as a proxy for the relay's 16 KiB frame limit.
    for (;;) {
      const more = cursor.list + lists.length < device.lists.length || cursor.session + sessions.length < available.length;
      const frame = JSON.stringify(grantPage.parse({
        v: 1, op: 'grant.page', device: device.id, revision: device.revision, page: cursor.index, more, lists, sessions,
        ...(suspended('writes') && { writesPaused: true }), ...(suspended('execution') && { executionPaused: true }),
      }));
      if (Buffer.byteLength(frame) <= MAX_MOBILE_FRAME_BYTES) {
        link.paging = more ? { index: cursor.index + 1, list: cursor.list + lists.length,
          session: cursor.session + sessions.length } : undefined;
        link.channel.send(frame);
        return;
      }
      if (sessions.length <= 1) return reject();
      sessions.splice(Math.ceil(sessions.length / 2));
    }
  }

  canDispatch(check: (device: Device) => boolean) {
    return !this.stopped && this.store.enabled && this.store.matchesDirectory() && this.store.devices.some(check);
  }

  private active(link: Link) {
    return this.store.enabled && this.links.has(link) && !this.stopped && (link.device || link.expiresAt > this.clock());
  }

  private checking = false;
  private dirty = false;
  async changed() {
    if (!this.fingerprint || this.stopped || !this.links.size) return;
    if (this.checking) { this.dirty = true; return; }
    this.checking = true;
    try {
      do {
        this.dirty = false;
        for (const link of this.links) {
          if (!link.watch?.size || !link.device) continue;
          const device = this.store.devices.find(row => row.id === link.device!.id && row.revision === link.device!.revision);
          if (!device) continue;
          try {
            for (const [listId, last] of link.watch) {
              const current = await this.fingerprint(listId, device);
              if (current === last || !this.active(link) || !await this.current() || !this.active(link)) continue;
              // A removed topic changes the workspace, not this phone's trust.
              // Reauthenticate before the client can treat it as a revoked grant.
              if (current === null && device.fullAccess) {
                this.disconnect(link);
                break;
              }
              link.watch.set(listId, current);
              link.channel.send(JSON.stringify({ v: 1, op: 'tasks.changed', listId }));
            }
          } catch { this.disconnect(link); }
        }
      } while (this.dirty && !this.stopped);
    } finally { this.checking = false; }
  }

  private async receive(link: Link, text: string) {
    if (!this.active(link) || !await this.current() || !this.active(link)) return reject();
    if (link.device) {
      const device = this.store.devices.find(it => it.id === link.device!.id && it.revision === link.device!.revision);
      if (!device) return reject();
      if (link.paging) {
        if (text !== 'grant.next.' + link.paging.index) return reject();
        return this.sendPage(link, device);
      }
      const valid = () => !!this.active(link) && this.store.matchesDirectory() &&
        this.store.devices.some(current => current.id === device.id && current.revision === device.revision);
      // Hand off only this authenticated channel. Never let a task grant, a
      // claimed invite, or a browser-provided scope create a workspace session.
      if (text === 'workspace.open.v1' && this.webWorkspace) {
        if (!device.workspaceAccess || !device.fullAccess) {
          return link.channel.send(JSON.stringify({ v: 1, op: 'workspace.upgrade' }));
        }
        const allowed = () => valid() && !suspended('writes') && !suspended('execution');
        if (!allowed() || link.watch?.size || link.closeWorkspace) return reject();
        link.closeWorkspace = this.webWorkspace.serve(link.channel, allowed, device);
        link.channel.send(JSON.stringify({ v: 1, op: 'workspace.ready' }));
        return;
      }
      const req = decodeMobileRequest(text);
      if (req.op === 'tasks.subscribe' && this.fingerprint) {
        const fingerprint = await this.fingerprint(req.listId, device);
        if (!valid() || !await this.current() || !valid()) return reject();
        if (fingerprint === null && device.fullAccess && device.lists.includes(req.listId)) return this.disconnect(link);
        if (!fingerprint) return link.channel.send(JSON.stringify(mobileError('NOT_ALLOWED', req.requestId)));
        (link.watch ??= new Map()).set(req.listId, fingerprint);
        link.channel.send(JSON.stringify({ v: 1, op: 'tasks.subscribed', listId: req.listId, requestId: req.requestId }));
        return;
      }
      const reply = await this.read(text, device, valid);
      if (device.fullAccess && req.op === 'tasks.list' && device.lists.includes(req.listId) &&
          reply && typeof reply === 'object' && 'op' in reply && reply.op === 'error' &&
          await this.fingerprint?.(req.listId, device) === null) return this.disconnect(link);
      const result = JSON.stringify(reply);
      if (Buffer.byteLength(result) > MAX_MOBILE_FRAME_BYTES || !await this.current() || !this.active(link)) return reject();
      link.channel.send(result);
      return;
    }

    const invitation = this.invitation?.room === link.room ? this.invitation : undefined;
    const resume = link.room === this.resume;
    let device = this.store.devices.find(it => it.id === link.room);
    if ((!invitation && !device && !resume) || invitation?.claim) return reject();
    const context: HandshakeContext = { room: link.room, binding: link.channel.binding, secret: invitation?.secret };
    if (!link.hello) {
      if (text !== 'hello.v1') return reject();
      link.hello = await createChallenge(context, this.store.key, this.store.desktop, this.store.workspace);
      if (this.active(link)) link.channel.send(JSON.stringify(link.hello));
      return;
    }

    // A revoked phone must still be able to distinguish denial by its original
    // computer from that computer being asleep. This room grants no fallback identity.
    const identity = (resume ? resumeSchema : responseSchema).parse(JSON.parse(text));
    if ('device' in identity) device = this.store.devices.find(it => it.id === identity.device);
    if (device && device.browser !== identity.browser) return reject();
    if (!await verifyIdentity(context, link.hello, identity)) return reject();
    if (resume && !device) {
      if (this.active(link)) link.channel.send(JSON.stringify({ v: 1, op: 'revoked' }));
      return;
    }
    const code = await confirmationCode(context, link.hello, identity.browser);
    if (!await this.current() || !this.active(link)) return reject();
    if (invitation) {
      if (invitation !== this.invitation || invitation.claim || this.clock() >= invitation.expiresAt) return reject();
      invitation.claim = { link, browser: identity.browser, claimId: randomUUID(), code };
      link.expiresAt = invitation.expiresAt;
      for (const other of this.links) if (other !== link && other.room === link.room) this.disconnect(other);
      this.publish();
      link.channel.send(JSON.stringify({ v: 1, op: 'confirm' }));
      return;
    }
    if (!device || !this.store.devices.some(it => it.id === device.id && it.revision === device.revision)) return reject();
    const refreshed = device.fullAccess ? await this.completeAccess() : undefined;
    if (!this.active(link) || !this.store.devices.some(it => it.id === device!.id && it.revision === device!.revision &&
        it.fullAccess === device!.fullAccess && it.workspaceAccess === device!.workspaceAccess)) return reject();
    const updated = { ...device, ...refreshed, lastSeen: this.clock() };
    this.store.commit({ devices: this.store.devices.map(it => it.id === updated.id ? updated : it) });
    this.grant(link, updated);
  }
}
