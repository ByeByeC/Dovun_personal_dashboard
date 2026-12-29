import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { chromium, webkit } from '@playwright/test';

// Exercise the real IndexedDB engines, independently of WebRTC and the app
// shell. The test supplies the static JS locally even on an offline reload.
const script = buildSync({
  entryPoints: [join(import.meta.dirname, '../../client/src/mobile/offline.ts')],
  platform: 'browser', format: 'iife', globalName: 'api', bundle: true, write: false,
}).outputFiles[0].text;
const identity = { desktop: '04' + 'a'.repeat(128), workspace: 'b'.repeat(64), device: 'c'.repeat(64) };
const grant = { v: 1, op: 'granted', device: identity.device, revision: 1, lists: ['inbox'], writeLists: ['inbox'] };
const origin = 'https://offline.invalid/';

for (const engine of [chromium, webkit]) {
  test(engine.name() + ' preserves offline changes on reload and sends only after a new verification', async () => {
    const browser = await engine.launch();
    try {
      const context = await browser.newContext({ serviceWorkers: 'block' });
      const unexpected = [];
      await context.route(/^https?:/, route => {
        const url = route.request().url();
        if (url === origin) return route.fulfill({ contentType: 'text/html', body: '<title>Offline test</title>' });
        unexpected.push(route.request().resourceType());
        return route.abort();
      });
      const host = await context.newPage();
      await host.goto(origin);
      // A same-origin srcdoc keeps the test document independent of HTTP and
      // service workers, including in WebKit's offline mode.
      await host.evaluate(source => new Promise(resolve => {
        const frame = document.createElement('iframe');
        frame.onload = () => resolve();
        frame.srcdoc = '<script>' + source + '</script>';
        document.body.append(frame);
      }), script);
      const page = host.frames()[1];
      await page.evaluate(async ({ identity, grant }) => {
        const store = await api.verifyMobileAccess(identity, grant);
        await store.replaceList('inbox', 'Inbox', []);
      }, { identity, grant });
      await context.setOffline(true);
      const pending = await page.evaluate(async identity => {
        if (navigator.onLine) throw Error('expected offline');
        const store = await api.restoreMobileAccess(identity);
        await store.complete(await store.create('inbox', 'offline input'));
        return store.snapshot();
      }, identity);
      assert.equal(pending.pending, 2);
      assert.equal(pending.lists[0].tasks[0].completed, true);
      assert.equal(pending.lists[0].tasks[0].state, 'local');
      await host.evaluate(() => new Promise(resolve => {
        const frame = document.querySelector('iframe');
        frame.onload = () => resolve();
        frame.contentWindow.location.reload();
      }));
      const reopened = await page.evaluate(async identity => {
        if (navigator.onLine) throw Error('expected offline');
        const store = await api.restoreMobileAccess(identity);
        return store.snapshot();
      }, identity);
      assert.deepEqual(reopened, pending);
      await context.setOffline(false);
      const result = await page.evaluate(async ({ identity, grant }) => {
        const restored = await api.restoreMobileAccess(identity);
        const requests = [];
        // Synthetic terminal. Transport and desktop transactions are tested separately.
        async function exchange(request) {
          requests.push(request);
          return { v: 1, requestId: request.requestId, submissionId: request.requestId,
            op: 'receipt.result', taskId: 'server-id', revision: requests.length };
        }
        const blocked = await restored.flush(exchange).then(() => false, e => e.message === 'ACCESS_CHANGED');
        const store = await api.verifyMobileAccess(identity, grant);
        await store.flush(exchange);
        const confirmed = await store.snapshot();
        await api.sealMobileAccess(identity);
        const sealed = await api.restoreMobileAccess(identity);
        return { requests, blocked, confirmed, sealed };
      }, { identity, grant });
      assert.equal(result.blocked, true);
      assert.deepEqual(result.requests.map(row => row.op), ['task.submit', 'task.submit']);
      assert.deepEqual(result.requests.map(row => row.requestId), pending.changes.map(row => row.requestId));
      assert.deepEqual(result.requests[1].command, { action: 'complete', taskId: 'server-id', expectedRevision: 1 });
      assert.equal(result.confirmed.pending, 0);
      assert.deepEqual(result.confirmed.lists[0].tasks, [{
        id: 'server-id', listId: 'inbox', title: 'offline input', completed: true, revision: 2, state: 'confirmed',
      }]);
      assert.equal(result.sealed, null);
      assert.deepEqual(unexpected, []);
    } finally { await browser.close(); }
  });
}
