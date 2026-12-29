import { existsSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { isDesktopPackage, isServerMode } from '../application/desktop-paths.js';
import { markPairedWorkspaceRequest, ownerActor } from '../application/security.js';
import { syncWorkspaceIdentity } from '../application/sync-log.js';
import { syncBindingPath } from '../application/sync-replica.js';
import { localeFromRequest, translateMessage } from '../i18n/index.js';
import { runtimeEnv } from '../shared/runtime-env.js';
import { suspended } from './suspension.js';
import { workspaceHeaders, workspaceUrl } from './workspace-wire.js';

// Business routes in the existing Web app. Keep infrastructure separate:
// additional devices, credentials, snapshots and bindings stay on the Mac.
const legacy = new Set([
  'topics', 'tasks', 'tags', 'trash', 'plan', 'focus-sessions', 'changes', 'usage', 'stats',
  'chat', 'conversations', 'messages', 'agent', 'skills', 'personal', 'projects', 'project-bindings',
  'orchestrations', 'worktrees', 'worktree-cleanups',
]);
const versioned = new Set([
  'tasks', 'topics', 'tags', 'trash', 'changes', 'plan', 'commands', 'proposals', 'knowledge',
  'library', 'learning', 'reviews', 'assistant', 'handoffs', 'runs', 'artifacts', 'harness-sessions',
  'work-requests', 'work-dispatch-plans', 'work-activities',
]);
const reads = [
  /^\/api\/(?:nodes|push\/config|plugins)$/,
  /^\/api\/settings(?:\/(?:image-search|web-search|reminders|reply-style(?:\/(?:work|study))?|html-blocks|mobile-navigation))?$/,
  /^\/api\/v1\/(?:identity|auth\/session|events|tools|server\/info|desktop\/first-use|runners\/capabilities)$/,
  /^\/api\/v1\/sync\/(?:status|conflicts|archive(?:\/[^/]+)?)$/,
  /^\/api\/v1\/(?:connections(?:\/[^/]+\/check)?|work-dispatch-authority\/desktop-trusts)$/,
];
function permitted(path: string, method: string, read: boolean) {
  if (read && reads.some(route => route.test(path))) return true;
  if (!read && !['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return false;
  const [, , section, child] = path.split('/', 4);
  if (section === 'v1' ? versioned.has(child) : legacy.has(section)) return true;
  if ((read || method === 'POST') && /^\/api\/v1\/desktop\/tasks\/[^/]+\/question$/.test(path)) return true;
  if (method === 'POST' && /^\/api\/nodes\/[^/]+\/inventory$/.test(path)) return true;
  if (/^\/api\/plugins\/(?:calls|grants\/[^/]+\/calls|connections\/[^/]+\/calls)(?:\/|$)/.test(path)) return true;
  // Preferences and selecting a configured model do not mint a credential or
  // redirect existing credentials to a caller-specified URL.
  if (method === 'PUT') return /^\/api\/settings\/(?:mobile-navigation|model-selection\/(?:study|work)|reply-style(?:\/(?:work|study))?)$/.test(path);
  if (method === 'PATCH') return /^\/api\/settings\/(?:html-blocks|reminders|reply-style(?:\/(?:work|study))?)$/.test(path);
  return method === 'POST' && /^\/api\/settings\/profiles\/[^/]+\/activate$/.test(path);
}

function denied(request: Request) {
  const locale = localeFromRequest({ headers: Object.fromEntries(workspaceHeaders(request.headers)) });
  const error = translateMessage('此操作需要本机用户确认', locale);
  return Response.json({ data: null, code: 'SCOPE_DENIED', error }, { status: 403, headers: { 'cache-control': 'no-store' } });
}

function fromDesktop(message: IncomingMessage, request: Request, active: () => boolean) {
  const status = message.statusCode ?? 500;
  if (!active() || (status >= 300 && status < 400)) {
    message.destroy();
    return denied(request);
  }
  const received = new Headers();
  for (const [key, value] of Object.entries(message.headers)) {
    if (typeof value === 'string') received.set(key, value);
  }
  const headers = workspaceHeaders(received, true);
  headers.set('cache-control', 'no-store');
  if (request.method === 'HEAD' || status === 204 || status === 205) {
    message.resume();
    return new Response(null, { status, headers });
  }
  const iterator = message[Symbol.asyncIterator]();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await iterator.next();
      if (!active()) {
        message.destroy();
        controller.error(new Error('DISCONNECTED'));
      } else if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel() { message.destroy(); },
  });
  return new Response(body, { status, headers });
}

/** Called only after a workspace grant has been authenticated. No TCP port,
 * arbitrary upstream, request cookie or new desktop session is involved. */
export async function workspaceApi(request: Request, active: () => boolean): Promise<Response> {
  const url = new URL(request.url);
  const { method, signal } = request;
  const read = method === 'GET' || method === 'HEAD';
  const path = url.pathname;
  try {
    if (url.href.length > 16_384 || url.href !== workspaceUrl(path + url.search).href || !permitted(path, method, read)) return denied(request);
  } catch { return denied(request); }
  const valid = () => !signal.aborted && active() && isDesktopPackage() && !isServerMode() &&
    !runtimeEnv('SYNC_URL') && !runtimeEnv('SYNC_TOKEN') && !existsSync(syncBindingPath()) &&
    (read || (!suspended('writes') && !suspended('execution')));
  if (!valid()) return denied(request);
  const data = (value: unknown) => {
    if (!valid()) return denied(request);
    const headers = { 'cache-control': 'no-store', 'content-type': 'application/json' };
    return method === 'HEAD' ? new Response(null, { headers }) : Response.json({ data: value, error: null }, { headers });
  };
  if (path === '/api/v1/auth/session' || path === '/api/v1/identity') {
    // The Web shell expects an actor and a CSRF marker to initialize its
    // editor. Neither marker is honored by the HTTP server.
    const actor = { ...ownerActor, id: 'paired-workspace' };
    return data(path === '/api/v1/identity' ? { actor } : { authenticated: true, actor, csrfToken: 'paired-workspace' });
  }
  if (path === '/api/v1/sync/status') {
    const { workspaceId } = await syncWorkspaceIdentity();
    return data({ workspaceId, mode: 'local', bound: false, url: null, pending: 0, syncing: false, legacyDraftsImported: false });
  }
  const [{ app }, { duplexPair, Readable }] = await Promise.all([import('../app.js'), import('node:stream')]);
  if (!valid()) return denied(request);
  const headers = Object.fromEntries(workspaceHeaders(request.headers));
  headers.connection = 'close';
  headers.host = '127.0.0.1';
  if (request.body) headers['transfer-encoding'] = 'chunked';

  // Use Node's HTTP parser and stream backpressure on an in-memory pair.
  // Express retains its normal validation, locale, file, and SSE handlers.
  const [browser, desktop] = duplexPair();
  const server = createServer((req, res) => {
    if (!valid()) { res.writeHead(403).end(); return; }
    markPairedWorkspaceRequest(req, valid);
    app(req, res);
  });
  server.emit('connection', desktop);
  return new Promise<Response>((resolve, reject) => {
    const close = () => {
      browser.destroy();
      desktop.destroy();
      signal.removeEventListener('abort', close);
    };
    browser.once('close', close);
    desktop.once('close', close);
    signal.addEventListener('abort', close, { once: true });
    try {
      const outgoing = httpRequest({
        method, headers, signal, path: path + url.search,
        createConnection: () => browser,
      }, message => {
        try { resolve(fromDesktop(message, request, valid)); }
        catch (error) { close(); reject(error); }
      });
      outgoing.on('error', error => { close(); reject(error); });
      if (!request.body) outgoing.end();
      else void pipeline(Readable.fromWeb(request.body as unknown as Parameters<typeof Readable.fromWeb>[0]), outgoing, { signal }).catch(error => {
        close();
        reject(error);
      });
    } catch (error) { close(); reject(error); }
  });
}
