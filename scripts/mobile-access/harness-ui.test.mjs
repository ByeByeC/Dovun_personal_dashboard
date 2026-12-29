import assert from 'node:assert/strict';
import { test, before } from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, webkit, expect } from '@playwright/test';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// Isolated mobile component, real browser IndexedDB, scripted authenticated
// channel. No owner APIs, CLI, deployment, or persistent browser profile.
const root = join(import.meta.dirname, '../../client');
const origin = 'https://sessions.invalid/';
const files = new Map();
function messages(locale) {
  const json = path => JSON.parse(readFileSync(join(root, 'src', path), 'utf8'));
  return json('i18n/locales/' + locale + '/mobile.json').harness;
}
const en = messages('en');
const zh = messages('zh-CN');
const entry = `
  import { createElement } from 'react';
  import { createRoot } from 'react-dom/client';
  import { flushSync } from 'react-dom';
  import '@/mobile/language.ts';
  import { MobileHarness } from '@/mobile/MobileHarness.tsx';
  import { clearHarnessCache, harnessCache } from '@/mobile/harness-storage.ts';
  import '@/mobile/mobile.css';
  const root = createRoot(document.querySelector('main'));
  if (matchMedia('(prefers-color-scheme: dark)').matches) document.documentElement.classList.add('dark');
  window.inspect = harnessCache;
  window.mount = async ({ scope, sessions, online }) => {
    flushSync(() => root.render(null));
    if (online) await clearHarnessCache(sessions.length ? scope : undefined);
    const view = { scopeId: scope, status: 'ready', grant: { sessions } };
    const link = online ? { closed: false, request: value => window.peer(JSON.parse(value)) } : undefined;
    flushSync(() => root.render(createElement(MobileHarness, { view, link })));
  };
`;

before(async () => {
  const out = await build({
    root, publicDir: false, configFile: false, envFile: false, logLevel: 'error',
    resolve: { alias: { '@': join(root, 'src') } },
    plugins: [react(), tailwindcss(), {
      name: 'isolated-sessions', resolveId: id => id === 'virtual:session' ? id : undefined,
      load: id => id === 'virtual:session' ? entry : undefined,
    }],
    build: { write: false, rollupOptions: { input: 'virtual:session' } },
  });
  for (const asset of out.output) {
    if (asset.type === 'chunk') {
      assert.doesNotMatch(asset.code, /\/api\/v1|owner-token|bootstrapToken/);
      files.set('app.js', { contentType: 'text/javascript', body: asset.code });
    } else if (asset.fileName.endsWith('.css')) files.set('app.css', { contentType: 'text/css', body: asset.source });
  }
  files.set('', { contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="app.css"><main class="mobile-pairing mobile-tasks"></main><script type="module" src="app.js"></script>' });
});

const grant = (id, rights) => ({
  id, nodeId: 'node', locationId: 'location', threadId: 'thread-' + id, binding: 'a'.repeat(64),
  send: false, stop: false, approve: false, ...rights,
});
const snapshot = id => ({
  op: 'harness.state', title: 'Session ' + id, harness: 'Test', projectName: 'Workspace', nodeName: 'Desktop',
  epoch: 1, seq: 2, turnId: 'round', status: 'completed', approval: null,
  messages: [{ role: 'assistant', text: 'Progress ' + id }],
});
const approval = { id: 'gate', kind: 'fileChange', details: 'Review example.txt', accept: true, decline: true };
const result = (request, status, original = request) => ({
  op: 'harness.result', commandId: original.requestId, status, epoch: original.epoch, turnId: original.turnId,
});

async function fixture(t, browserType, locale, width) {
  const browser = await browserType.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width, height: 800 }, locale,
    colorScheme: locale === 'en' ? 'dark' : 'light' });
  const log = [], frames = [];
  page.on('pageerror', () => log.push('exception'));
  page.on('console', event => { if (event.type() === 'error') log.push('error'); });
  await page.route('**/*', route => {
    const url = route.request().url();
    if (url.startsWith(origin) && files.has(url.slice(origin.length))) return route.fulfill(files.get(url.slice(origin.length)));
    log.push('unexpected network');
    return route.abort();
  });
  const backend = {
    states: { A: snapshot('A'), B: snapshot('B') },
    resolve: request => result(request, 'accepted'),
  };
  await page.exposeFunction('peer', async request => {
    frames.push(request);
    const reply = request.op === 'harness.read' ? backend.states[request.sessionId] : await backend.resolve(request);
    return { v: 1, requestId: request.requestId, ...(reply.op === 'error' ? {} : { sessionId: request.sessionId }), ...reply };
  });
  await page.goto(origin);
  page.setDefaultTimeout(3500);
  const mount = (sessions, online = true, scope = 'one') =>
    page.evaluate(options => window.mount(options), { scope, online, sessions });
  const button = name => page.getByRole('button', { name, exact: typeof name === 'string' });
  const waitDraft = text => expect.poll(() => page.evaluate(async value =>
    (await window.inspect('one')).entries.some(row => row.draft === value), text), { timeout: 3500 }).toBe(true);
  const fit = async () => {
    const geometry = await page.evaluate(() => ({
      fits: document.documentElement.scrollWidth <= innerWidth,
      // The shared Button briefly scales its visual during the pressed
      // animation. Measure the untransformed touch layout.
      touch: [...document.querySelectorAll('button')].every(item => item.offsetHeight >= 44 && item.offsetWidth >= 44),
    }));
    assert.deepEqual(geometry, { fits: true, touch: true });
    assert.deepEqual(log, []);
  };
  return { page, mount, frames, button, backend, fit, waitDraft };
}

for (const [engine, locale, width, labels] of [[chromium, 'en', 320, en], [webkit, 'zh-CN', 390, zh]]) {
  test(engine.name() + ' shows only granted sessions and validates a single current approval', async t => {
    const { page, mount, frames, backend, button, fit } = await fixture(t, engine, locale, width);
    await mount([]);
    await expect(page.getByRole('region')).toHaveCount(0);
    assert.equal(frames.length, 0);
    backend.states.A.status = 'inProgress';
    backend.states.A.title = 'A'.repeat(145);
    backend.states.B = { op: 'error', code: 'UNAVAILABLE' };
    await mount([grant('A'), grant('B')]);
    await expect(page.getByText(labels.state.inProgress)).toBeVisible();
    for (const text of [labels.accept, labels.decline, labels.send, labels.stop]) await expect(button(text)).toHaveCount(0);
    await fit();
    await button(new RegExp(labels.switch)).click();
    await page.getByText(labels.unavailableStatus, { exact: false }).click();
    await expect(page.getByText(labels.unavailable)).toBeVisible();
    assert.deepEqual([...new Set(frames.map(frame => frame.sessionId))].sort(), ['A', 'B']);
    backend.states.A.approval = approval;
    await mount([grant('A', { approve: true })], true, 'two');
    await button(labels.accept).click();
    await expect(button(labels.allowOnce)).toBeVisible();
    assert(frames.every(frame => frame.op === 'harness.read'));
    await fit();
    if (process.env.DOVUN_MOBILE_TEST_SCREENSHOT_DIR) await page.screenshot({
      path: join(process.env.DOVUN_MOBILE_TEST_SCREENSHOT_DIR, 'session-' + locale + '.png'),
    });
    backend.states.A.seq = 12;
    backend.states.A.turnId = 'another-round';
    backend.states.A.approval = { ...approval, id: 'later-gate', details: 'Check another.txt', decline: false };
    await button(labels.refresh).click();
    await expect(page.getByText('Check another.txt')).toBeVisible();
    await expect(button(labels.allowOnce)).toHaveCount(0);
    await expect(button(labels.decline)).toHaveCount(0);
    await button(labels.accept).click();
    await button(labels.cancel).click();
    backend.resolve = req => result(req, 'expired');
    await button(labels.accept).click();
    await button(labels.allowOnce).click();
    await expect(page.getByText(labels.receipt.expired)).toBeVisible();
    const approvals = frames.filter(row => row.op === 'harness.approve');
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].seq, 12);
    assert.equal(approvals[0].turnId, 'another-round');
    assert.equal(approvals[0].approvalId, 'later-gate');
    assert.equal(approvals[0].decision, 'accept');
    await fit();
  });

  test(engine.name() + ' keeps offline drafts per session and only checks receipts after transport changes', async t => {
    const { page, mount, frames, backend, button, fit, waitDraft } = await fixture(t, engine, locale, width);
    const sessions = [grant('A', { send: true }), grant('B', { send: true })];
    const editor = page.getByRole('textbox');
    await mount(sessions);
    await expect(page.getByText('Progress A')).toBeVisible();
    await editor.fill('draft A');
    await waitDraft('draft A');
    await button(new RegExp(labels.switch)).click();
    await page.getByText('Session B', { exact: true }).click();
    await expect(page.getByText('Progress B')).toBeVisible();
    await expect(editor).toHaveValue('');
    await mount(sessions, false);
    await expect(page.getByText('Progress B')).toBeVisible();
    await editor.fill('first command');
    await waitDraft('first command');
    await expect(button(labels.send)).toBeDisabled();
    await page.reload();
    await mount(sessions);
    await expect(editor).toHaveValue('first command');
    await expect(button(labels.send)).toBeEnabled();
    assert(frames.every(frame => frame.op === 'harness.read'));
    let original;
    backend.resolve = req => { original = req; throw Error('synthetic lost response'); };
    await button(labels.send).click();
    await expect(page.getByText(labels.disconnected)).toBeVisible();
    assert.equal(original.sessionId, 'B');
    assert.equal(original.text, 'first command');
    await mount(sessions, false);
    await editor.fill('second draft');
    await waitDraft('second draft');
    await page.reload();
    backend.resolve = req => result(req, 'dispatched', original);
    await mount(sessions);
    await expect(page.getByText(labels.receipt.dispatched)).toBeVisible();
    await expect(button(labels.send)).toBeDisabled();
    backend.resolve = req => result(req, 'accepted', original);
    await button(labels.check).click();
    await expect(page.getByText(labels.receipt.accepted)).toBeVisible();
    await expect(editor).toHaveValue('second draft');
    assert.equal(frames.filter(row => row.op === 'harness.send').length, 1);
    const receipts = frames.filter(row => row.op === 'harness.receipt');
    assert(receipts.length >= 2 && receipts.every(row => row.commandId === original.requestId && row.sessionId === 'B'));
    await button(new RegExp(labels.switch)).click();
    await page.getByText('Session A', { exact: true }).click();
    await expect(editor).toHaveValue('draft A');
    await mount([grant('A', { send: true })], true, 'new-workspace');
    await expect(editor).toHaveValue('');
    await expect(page.getByText(labels.receipt.accepted)).toHaveCount(0);
    await fit();
  });
}

test('stop needs its own permission and a durable command number; stale progress never replaces newer state', async t => {
  const { page, mount, frames, backend, button, fit } = await fixture(t, chromium, 'en', 360);
  backend.states.A.status = 'inProgress';
  await mount([grant('A', { send: true })]);
  await expect(page.getByText(en.state.inProgress)).toBeVisible();
  await expect(button(en.stop)).toHaveCount(0);
  await expect(button(en.send)).toHaveCount(0);
  await mount([grant('A', { stop: true })], true, 'two');
  await expect(button(en.stop)).toBeEnabled();
  backend.states.A.seq = 30;
  backend.states.A.messages = [{ role: 'user', text: 'New snapshot' }];
  await button(en.refresh).click();
  await expect(page.getByText('New snapshot')).toBeVisible();
  await page.evaluate(() => {
    window.put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = () => { throw new DOMException('test full', 'QuotaExceededError'); };
  });
  await button(en.stop).click();
  await expect(page.getByText(en.storage)).toBeVisible();
  assert(frames.every(frame => frame.op === 'harness.read'));
  await page.evaluate(() => { IDBObjectStore.prototype.put = window.put; });
  backend.states.A.seq = 4;
  backend.states.A.messages = [{ role: 'user', text: 'Late snapshot' }];
  await button(en.refresh).click();
  await expect(page.getByText(en.storage)).toHaveCount(0);
  await expect(page.getByText('New snapshot')).toBeVisible();
  await expect(page.getByText('Late snapshot')).toHaveCount(0);
  backend.states.A.seq = 31;
  await button(en.refresh).click();
  await button(en.stop).click();
  await expect(page.getByText(en.receipt.accepted)).toBeVisible();
  assert.equal(frames.filter(row => row.op === 'harness.stop').length, 1);
  backend.states.A = { op: 'error', code: 'NOT_ALLOWED' };
  await button(en.refresh).click();
  await expect(page.getByText(en.denied)).toBeVisible();
  await expect(page.getByText('Late snapshot')).toHaveCount(0);
  await expect(button(en.stop)).toHaveCount(0);
  await fit();
});

test('a late reply from a closed connection and a different turn cannot acknowledge an outstanding command', async t => {
  const { page, mount, frames, backend, button, fit, waitDraft } = await fixture(t, chromium, 'en', 360);
  const sessions = [grant('A', { send: true })];
  await mount(sessions);
  await expect(page.getByText('Progress A')).toBeVisible();
  const editor = page.getByRole('textbox');
  await editor.fill('only once');
  await waitDraft('only once');
  const late = Promise.withResolvers();
  const started = Promise.withResolvers();
  backend.resolve = req => { started.resolve(req); return late.promise; };
  await button(en.send).click();
  const original = await started.promise;
  const stored = await page.evaluate(async () => (await window.inspect('one')).entries[0].command);
  assert.equal(stored.commandId, original.requestId);
  assert.equal('text' in stored, false);
  backend.resolve = req => ({ ...result(req, 'accepted', original), turnId: 'wrong-turn' });
  await mount(sessions);
  await expect(page.getByText(en.disconnected)).toBeVisible();
  late.resolve(result(original, 'accepted'));
  await expect(page.getByText(en.receipt.unknown)).toBeVisible();
  await expect(editor).toHaveValue('only once');
  await expect(button(en.send)).toBeDisabled();
  backend.resolve = () => ({ op: 'error', code: 'NOT_FOUND' });
  await button(en.check).click();
  await expect(page.getByText(en.disconnected)).toHaveCount(0);
  await expect(page.getByText(en.receipt.unknown)).toBeVisible();
  backend.resolve = req => result(req, 'accepted', original);
  await button(en.check).click();
  await expect(page.getByText(en.receipt.accepted)).toBeVisible();
  await expect(editor).toHaveValue('');
  assert.equal(frames.filter(frame => frame.op === 'harness.send').length, 1);
  await fit();
});

test('long progress has its own reading position and never overflows the phone', async t => {
  const { page, mount, button, backend, fit } = await fixture(t, webkit, 'zh-CN', 320);
  backend.states.A.messages = Array.from({ length: 4 }, () => ({ role: 'assistant', text: 'a'.repeat(1000) }));
  await mount([grant('A'), grant('B')]);
  const log = page.getByRole('log');
  await expect(log).toBeVisible();
  assert(await log.evaluate(node => node.scrollHeight > node.clientHeight && node.clientHeight <= innerHeight / 2));
  await log.evaluate(node => new Promise(resolve => {
    node.addEventListener('scroll', () => requestAnimationFrame(() => resolve()), { once: true });
    node.scrollTop = 170;
  }));
  await button(new RegExp(zh.switch)).click();
  await page.getByText('Session B', { exact: true }).click();
  await expect(page.getByText('Progress B')).toBeVisible();
  await button(new RegExp(zh.switch)).click();
  await page.getByText('Session A', { exact: true }).click();
  await expect(button(new RegExp('Session A'))).toBeVisible();
  assert.equal(await log.evaluate(node => node.scrollTop), 170);
  await fit();
});
