import { isDeepStrictEqual } from 'node:util';
import { existsSync } from 'node:fs';
import { Router } from 'express';
import { desktopDataDir, isDesktopPackage, isServerMode } from '../application/desktop-paths.js';
import { isReplicaRequest } from '../application/replica-identity.js';
import { ownerMiddleware } from '../application/security.js';
import { syncBindingPath } from '../application/sync-replica.js';
import { syncWorkspaceIdentity } from '../application/sync-log.js';
import { workspaceEvents } from '../application/workspace-events.js';
import { prisma } from '../infrastructure/prisma.js';
import { runtimeEnv } from '../shared/runtime-env.js';
import { MobileAuthority, actionSchema } from './authority.js';
import { mobileEndpoint, type Endpoint } from './endpoint.js';
import { TrustStore } from './trust-store.js';
import { digest, resumeRoom } from './handshake.js';
import { suspended } from './suspension.js';
import { decodeMobileRequest, mobileError } from './protocol.js';
import {
  availableMobileSessions, validMobileSessions, mobileHarnessFrame, mobileHarnessDeviceDigest, setMobileHarnessAuthorizer,
} from './desktop-harness.js';
import { decodeMobileHarnessRequest, harnessError } from './harness-protocol.js';
import { questionMobileFrame } from './desktop-question.js';
import { writeMobileFrame } from './desktop-write.js';
import { readMobileFrame, validLists, listFingerprint } from './desktop-read.js';

// A provisioned phone relay is not necessarily co-hosted with a Web app.
// Keep its address (and therefore its trust namespace) stable across upgrades.
function workspaceEntry(endpoint: Endpoint) {
  if (!endpoint.network && !endpoint.automatic) return;
  const { origin, hostname } = new URL(endpoint.web);
  if (origin === 'https://wwa.cby.red' || (hostname === '127.0.0.1' && runtimeEnv('PAIRED_WEB') === '1')) return origin + '/';
}

// Resolve on the Mac at approval and every authenticated resume. Never use a
// list or session selection sent by the scanning browser or a stale UI query.
async function fullAccess() {
  const [topics, available] = await Promise.all([
    prisma.topic.findMany({ where: { archivedAt: null }, select: { id: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    availableMobileSessions(),
  ]);
  const sessions = available.map(({ id, nodeId, locationId, threadId, binding }) =>
    ({ id, nodeId, locationId, threadId, binding, send: true, stop: true, approve: true }));
  return { lists: ['inbox', ...topics.map(row => row.id)], sessions };
}

function excludedWorkspace() {
  if (!isDesktopPackage() || isServerMode()) return 'web';
  if (runtimeEnv('SYNC_URL') || runtimeEnv('SYNC_TOKEN') || existsSync(syncBindingPath())) return 'hub';
}

function access() {
  const mode = excludedWorkspace();
  if (mode) return { mode } as const;
  const endpoint = mobileEndpoint();
  return endpoint ? { mode: 'local', endpoint } as const : { mode: 'unavailable' } as const;
}

let instance: Promise<MobileAuthority> | undefined;
let generation = 0;
export function stopMobileAccess() {
  generation++;
  setMobileHarnessAuthorizer(undefined);
  const previous = instance;
  instance = undefined;
  void previous?.then(manager => manager.close()).catch(() => {});
}
workspaceEvents.on('sync-bound', stopMobileAccess);
workspaceEvents.on('sync-unbound', stopMobileAccess);

let notify: NodeJS.Timeout | undefined;
workspaceEvents.on('change', () => {
  if (!instance || notify) return;
  notify = setTimeout(() => {
    notify = undefined;
    void instance?.then(manager => manager.changed()).catch(() => {});
  }, 120).unref();
});

async function load() {
  const { endpoint } = access();
  if (!endpoint) throw Error('UNAVAILABLE');
  const web = endpoint.web, data = desktopDataDir(), epoch = generation;
  const { workspaceId } = await syncWorkspaceIdentity();
  const scope = endpoint.automatic ? JSON.stringify(['phone.auto.v1', web, workspaceId])
    : endpoint.network ? JSON.stringify(['phone.v1', web, workspaceId]) : workspaceId;
  const state = await TrustStore.load(data, await digest(scope), endpoint.automatic);
  const network = state.routingKey ? { token: state.routingKey, automatic: true } : endpoint.network;
  const route = state.routingKey && await digest('dovun-route-v1:' + state.routingKey);
  const { listenMobile } = await import('./desktop-transport.js');
  const same = () => generation === epoch && desktopDataDir() === data && isDeepStrictEqual(access().endpoint, endpoint);
  async function valid() {
    if (!same()) return false;
    const record = await prisma.syncWorkspace.findUnique({ where: { id: 'workspace' }, select: { workspaceId: true } });
    return same() && record?.workspaceId === workspaceId;
  }
  if (!await valid()) throw Error('IDENTITY_CHANGED');
  const entryUrl = workspaceEntry(endpoint);
  const paired = entryUrl ? await Promise.all([import('./workspace-channel.js'), import('./workspace-api.js')]) : undefined;
  const manager = new MobileAuthority(state, web, (entry, open) => listenMobile(entry, open, network), valid, (frame, device, active) => {
    const request = decodeMobileRequest(frame);
    if (request.op === 'error') {
      const harness = decodeMobileHarnessRequest(frame);
      if (harness.op === 'error') return Promise.resolve(request);
      const read = harness.op === 'harness.read' || harness.op === 'harness.receipt';
      if (!read && suspended('execution')) return Promise.resolve(harnessError('UNAVAILABLE', harness.requestId));
      return mobileHarnessFrame(frame, device, () => same() && active() && (read || !suspended('execution')), workspaceId);
    }
    if (request.op === 'question.ask') {
      if (suspended('execution')) return Promise.resolve(mobileError('MODEL_UNAVAILABLE', request.requestId));
      return questionMobileFrame(frame, device, () => same() && active() && !suspended('execution'), workspaceId);
    }
    if (request.op === 'task.submit' || request.op === 'receipt.read') {
      const lookup = request.op === 'receipt.read';
      if (!lookup && suspended('writes')) return Promise.resolve(mobileError('WRITES_PAUSED', request.requestId));
      return writeMobileFrame(frame, device, () => same() && active() && (lookup || !suspended('writes')), workspaceId);
    }
    return readMobileFrame(frame, device);
  }, Date.now, await resumeRoom(state.desktop), listFingerprint, fullAccess, entryUrl && paired ? {
    url: entryUrl, route,
    serve(channel, authorized, device) {
      const [{ serveWorkspace }, { workspaceApi }] = paired;
      const active = () => generation === epoch && authorized();
      const cleanup = serveWorkspace(channel, active, async (request, open) => {
        if (!open() || !await valid() || !open()) {
          channel.close();
          return new Response(null, { status: 403 });
        }
        // Background refresh of the existing offline task cache uses exactly
        // the same filtered, bounded list replies as the previous phone build.
        if (request.url === 'https://workspace.invalid/api/v1/paired/offline' && request.method === 'POST') {
          const frame = await request.text();
          if (decodeMobileRequest(frame).op !== 'tasks.list' || !open()) return new Response(null, { status: 400 });
          const data = await readMobileFrame(frame, device);
          return open() ? Response.json(data) : new Response(null, { status: 403 });
        }
        return workspaceApi(request, () => open() && same());
      });
      // Long-lived streams must close even when no new requests arrive.
      const check = setInterval(() => {
        if (!active() || !same()) channel.close();
        else void valid().then(ok => { if (!ok) channel.close(); }, () => channel.close());
      }, 5000).unref();
      return () => { clearInterval(check); cleanup(); };
    },
  } : undefined);
  if (!same()) { manager.close(); throw Error('IDENTITY_CHANGED'); }
  setMobileHarnessAuthorizer((digest, revision, session, workspace) =>
    same() && workspaceId === workspace && manager.canDispatch(device =>
      device.revision === revision && mobileHarnessDeviceDigest(workspaceId, device.id) === digest &&
      !!device.sessions?.some(grant => isDeepStrictEqual(grant, session))));
  return manager;
}

function authority() {
  return instance ??= load();
}

// An unavailable phone transport must never delay local startup.
export function resumeMobileAccess() {
  if (!excludedWorkspace() && existsSync(TrustStore.path(desktopDataDir())) && mobileEndpoint()) {
    void authority().catch(() => { /* fail closed; the owner sees unavailable in Settings */ });
  }
}

export const mobileAccessRouter = Router();
mobileAccessRouter.use(ownerMiddleware, (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (isReplicaRequest(req)) { res.status(403).json({ error: { code: 'SCOPE_DENIED' } }); return; }
  next();
});
mobileAccessRouter.get('/', async (_req, res) => {
  const { mode: current, endpoint } = access();
  const inactive = { mode: current, enabled: false, devices: [], ...(endpoint && (endpoint.network || endpoint.automatic) && {
    entryUrl: workspaceEntry(endpoint) ?? endpoint.web, ...(workspaceEntry(endpoint) && { workspaceMode: true }),
  }) };
  if (current !== 'local') {
    stopMobileAccess();
    res.json({ data: inactive, error: null });
    return;
  }
  if (!instance && !existsSync(TrustStore.path(desktopDataDir()))) {
    res.json({ data: inactive, error: null });
    return;
  }
  try {
    const manager = await authority();
    if (!await manager.current()) throw Error('IDENTITY_CHANGED');
    res.json({ data: manager.status(), error: null });
  } catch { res.json({ data: { ...inactive, mode: 'unavailable' }, error: null }); }
});
mobileAccessRouter.get('/sessions', async (_req, res) => {
  try {
    if (access().mode !== 'local') throw Error('UNAVAILABLE');
    const manager = await authority();
    if (!manager.status().enabled || !await manager.current()) throw Error('UNAVAILABLE');
    const sessions = await availableMobileSessions();
    if (!manager.status().enabled || !await manager.current()) throw Error('UNAVAILABLE');
    res.json({ data: sessions, error: null });
  } catch { res.status(409).json({ error: { code: 'MOBILE_ACCESS_UNAVAILABLE' } }); }
});
mobileAccessRouter.post('/', async (req, res) => {
  if (access().mode !== 'local') {
    stopMobileAccess();
    res.status(403).json({ error: { code: 'SCOPE_DENIED' } });
    return;
  }
  try {
    const action = actionSchema.parse(req.body);
    if (action.op === 'approve' && action.sessions?.length &&
        !await validMobileSessions(action.sessions)) throw Error('SESSION_UNAVAILABLE');
    if ('lists' in action && !await validLists(action.lists)) throw Error('LIST_UNAVAILABLE');
    const manager = await authority();
    res.json({ data: await manager.act(action), error: null });
  } catch {
    // No Zod issue, invite, signature or provider response goes to diagnostics.
    res.status(409).json({ error: { code: 'MOBILE_ACCESS_UNAVAILABLE' } });
  }
});
