// @vitest-environment node
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync(fileURLToPath(new URL('../offline-worker.js', import.meta.url)), 'utf8');
const origin = 'https://app.example.test';

type Client = { url: string; focus: () => Promise<void>; postMessage: (message: unknown) => void };

function loadWorker(clients: Client[], fetch = vi.fn(), caches = {}) {
  const handlers = new Map<string, (event: any) => void>();
  const shown: Array<{ title: string; options: any }> = [];
  const opened: string[] = [];
  const self = {
    location: { origin },
    addEventListener: (name: string, handler: (event: any) => void) => handlers.set(name, handler),
    registration: { showNotification: async (title: string, options: any) => { shown.push({ title, options }); } },
    clients: {
      matchAll: async () => clients,
      openWindow: async (url: string) => { opened.push(url); return null; },
    },
  };
  vm.runInContext(source, vm.createContext({ self, URL, URLSearchParams, TextEncoder, Response, Headers, crypto, caches, console, fetch, Promise, SHELL: 'private', ASSETS: [] }));
  return { handlers, shown, opened };
}

describe('workspace navigation before the mobile worker takes control', () => {
  function navigate(path: string, fetch: ReturnType<typeof vi.fn>, open = vi.fn()) {
    const worker = loadWorker([], fetch, { open });
    const request = { url: origin + path, mode: 'navigate', method: 'GET' };
    const respondWith = vi.fn();
    worker.handlers.get('fetch')!({ request, respondWith, waitUntil: vi.fn() });
    expect(respondWith).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(request);
    return respondWith.mock.calls[0][0] as Promise<Response>;
  }

  it.each(['/phone/mobile.html', '/mobile.html', '/preview/mobile.html?from=bookmark'])(
    'never serves a private cached document at %s', async path => {
      const open = vi.fn();
      const offline = await navigate(path, vi.fn().mockRejectedValue(Error('offline')), open);
      expect(open).not.toHaveBeenCalled();
      expect(offline.status).toBe(503);
      expect(offline.headers.get('cache-control')).toBe('no-store');
      expect(offline.headers.get('content-type')).toMatch(/^text\/plain/);
      expect(await offline.text()).toMatch(/联网后重新打开.*reopen/is);
    });

  it('preserves the online phone response and the offline private home', async () => {
    const mobile = new Response('mobile');
    expect(await navigate('/phone/mobile.html', vi.fn().mockResolvedValue(mobile))).toBe(mobile);
    const home = new Response('private');
    const match = vi.fn().mockResolvedValue(home);
    const open = vi.fn().mockResolvedValue({ match });
    expect(await navigate('/', vi.fn().mockRejectedValue(Error('offline')), open)).toBe(home);
    expect(match).toHaveBeenCalledWith('/index.html');
  });

  it.each(['evicted', 'unreadable'])('explains how to reopen an %s private shell without leaking either workspace', async mode => {
    const open = mode === 'evicted' ? vi.fn().mockResolvedValue({ match: async () => undefined })
      : vi.fn().mockRejectedValue(Error('unavailable'));
    const result = await navigate('/', vi.fn().mockRejectedValue(Error('offline')), open);
    expect(result.status).toBe(503);
    expect(result.headers.get('cache-control')).toBe('no-store');
    expect(result.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(result.headers.get('content-security-policy')).toBe("default-src 'none'");
    const text = await result.text();
    expect(text).toMatch(/工作区.*联网后刷新.*不要清除站点数据.*refresh/is);
    expect(text).not.toMatch(/手机|<script/);
  });
});

async function dispatch(handlers: Map<string, (event: any) => void>, name: string, event: any) {
  let waiting: Promise<unknown> | undefined;
  handlers.get(name)?.({ ...event, waitUntil: (promise: Promise<unknown>) => { waiting = promise; } });
  await waiting;
  expect(waiting).toBeTruthy();
}

describe('service worker push navigation', () => {
  it('shows the generic payload and posts a same-origin round to an already open window', async () => {
    const focus = vi.fn(async () => {});
    const postMessage = vi.fn();
    const worker = loadWorker([{ url: `${origin}/#/today`, focus, postMessage }]);
    await dispatch(worker.handlers, 'push', {
      data: { json: () => ({ title: 'Dovun · 编排待验收', body: '有一轮编排已完成，等待验收。', tag: 'round-1', url: '/#/runs?orchestration=orch_123' }) },
    });
    expect(worker.shown).toEqual([{ title: 'Dovun · 编排待验收', options: expect.objectContaining({ body: '有一轮编排已完成，等待验收。', data: { url: '/#/runs?orchestration=orch_123' } }) }]);
    expect(worker.opened).toEqual([]);

    await dispatch(worker.handlers, 'notificationclick', {
      notification: { close: vi.fn(), data: { url: '/#/runs?orchestration=orch_123' } },
    });
    expect(focus).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith({ type: 'dovun-push-open', url: '/#/runs?orchestration=orch_123' });
    expect(worker.opened).toEqual([]);
  });

  it('opens a new window at the exact round when no app window exists', async () => {
    const worker = loadWorker([]);
    await dispatch(worker.handlers, 'notificationclick', {
      notification: { close: vi.fn(), data: { url: '/#/runs?orchestration=orch_123' } },
    });
    expect(worker.opened).toEqual([`${origin}/#/runs?orchestration=orch_123`]);
  });

  it('does not treat a lookalike origin-prefix window as the app', async () => {
    const postMessage = vi.fn();
    const worker = loadWorker([{ url: 'https://app.example.test.evil.example/#/today', focus: vi.fn(async () => {}), postMessage }]);
    await dispatch(worker.handlers, 'notificationclick', {
      notification: { close: vi.fn(), data: { url: '/#/runs?orchestration=orch_123' } },
    });
    expect(postMessage).not.toHaveBeenCalled();
    expect(worker.opened).toEqual([`${origin}/#/runs?orchestration=orch_123`]);
  });

  it('drops other origins and protocol-relative targets before showing or opening them', async () => {
    const worker = loadWorker([]);
    await dispatch(worker.handlers, 'push', {
      data: { json: () => ({ title: 'Dovun', body: 'x', url: '//evil.example/#/runs?orchestration=orch_123' }) },
    });
    expect(worker.shown[0]!.options.data.url).toBe('/');
    await dispatch(worker.handlers, 'notificationclick', {
      notification: { close: vi.fn(), data: { url: 'https://evil.example/#/runs?orchestration=orch_123' } },
    });
    expect(worker.opened).toEqual([`${origin}/`]);
  });
});
