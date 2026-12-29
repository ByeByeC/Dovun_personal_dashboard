import { test, expect, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';
import type { TaskTextDraftV1 } from '../client/src/lib/task-editor-types.js';
import type { DocumentDraft } from '../client/src/lib/documents/types.js';

// Synthetic bindings only. The client must never send an unbind to the Hub.
test.use({ trace: 'off', screenshot: 'off', video: 'off' });
test.beforeEach(() => resetE2eDatabase());
test.afterAll(() => e2eDatabase.$disconnect());

const target = 'https://sync.example.test';
const replacement = 'https://replacement.example.test';
const settings = '/#/settings/data';
const editorModule = '/src/lib/task-editor-runtime.tsx';
const labels = {
  'zh-CN': {
    button: '解除绑定', title: '解除这台电脑的同步绑定？', cancel: '取消', confirm: '确认解除绑定',
    safety: /停止同步任务.*保留.*本机.*原网页.*执行端.*不变.*刷新/s,
    restart: /已解除绑定.*退出.*重新打开 Dovun.*后台/,
    pending: '请先同步所有修改，再解除绑定。', address: '服务器地址', retry: '立即重试',
  },
  en: {
    button: 'Unbind', title: 'Unbind this computer?', cancel: 'Cancel', confirm: 'Confirm unbinding',
    safety: /stop syncing tasks.*local data.*original web page.*executor.*unchanged.*reload/is,
    restart: /unbound.*quit and reopen Dovun.*background/i,
    pending: 'Sync all pending changes before unbinding.', address: 'Server address', retry: 'Retry now',
  },
};

async function fixture(page: Page, language: keyof typeof labels, desktop = true) {
  await page.addInitScript(({ language, desktop }) => {
    if (desktop) localStorage.setItem('dovun-desktop-shell', '1');
    localStorage.setItem('dovun.language', language);
  }, { language, desktop });
  const state = {
    mode: 'local', bound: true, url: target, unbindId: 'original', pending: 0,
    baselineReady: true, appliedHubSeq: 10, lastSuccessAt: null, lastError: null, syncing: false,
  };
  const writes: unknown[] = [];
  await page.route('**/api/v1/sync/status', route => route.fulfill({ json: { data: state, error: null } }));
  await page.route('**/api/v1/sync/run', async route => {
    state.pending = 0;
    await route.fulfill({ json: { data: { appliedHubSeq: 11 }, error: null } });
  });
  await page.route('**/api/v1/desktop/sync/unbind', async route => {
    const request = route.request();
    expect(request.method()).toBe('POST');
    expect(new URL(request.url()).hostname).toBe('127.0.0.1');
    const body = request.postDataJSON();
    writes.push(body);
    if (body.unbindId !== state.unbindId) {
      await route.fulfill({ status: 409, json: { data: null, error: { message: 'Binding changed' } } });
      return;
    }
    Object.assign(state, { bound: false, url: null, unbindId: undefined });
    await route.fulfill({ json: { data: { bound: false }, error: null } });
  });
  const text = labels[language];
  const button = page.getByRole('button', { name: text.button, exact: true });
  const dialog = page.getByRole('dialog', { name: text.title, exact: true });
  const confirm = dialog.getByRole('button', { name: text.confirm, exact: true });
  return { state, writes, text, button, dialog, confirm };
}

for (const language of ['zh-CN', 'en'] as const) {
  test(language + ' · 解除绑定前核对地址及数据去向，取消保留，确认后刷新为本机', async ({ page }, info) => {
    if (info.project.name === 'mobile') {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.addInitScript(() => localStorage.setItem('dovun.theme', 'dark'));
    }
    const { button, dialog, confirm, writes, text } = await fixture(page, language);
    await page.goto(settings);
    await button.click();
    await expect(dialog.getByText(target, { exact: true })).toBeVisible();
    await expect(dialog).toContainText(text.safety);
    await expect(confirm).toBeInViewport({ ratio: 1 });
    expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    if (process.env.MOBILE_SETTINGS_SCREENSHOTS) await page.screenshot({
      path: process.env.MOBILE_SETTINGS_SCREENSHOTS + '/' + info.project.name + '-unbind-' + language + '.png',
      scale: 'css', animations: 'disabled',
    });
    await dialog.getByRole('button', { name: text.cancel, exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(button).toBeEnabled();
    expect(writes).toEqual([]);
    await button.click();
    const reload = page.waitForEvent('framenavigated', frame => frame === page.mainFrame());
    await confirm.click();
    await reload;
    await expect(page.getByLabel(text.address, { exact: true })).toBeVisible();
    await expect(page.getByText(text.restart)).toBeVisible();
    await expect(button).toHaveCount(0);
    expect(writes).toEqual([{ unbindId: 'original', confirm: true }]);
  });

  test(language + ' · 有待同步改动时禁止解绑，同步后才能确认', async ({ page }) => {
    const { state, button, dialog, writes, text } = await fixture(page, language);
    state.pending = 2;
    await page.goto(settings);
    await expect(button).toBeDisabled();
    await expect(page.getByText(text.pending, { exact: true })).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await page.getByRole('button', { name: text.retry, exact: true }).click();
    await expect(button).toBeEnabled();
    await expect(page.getByText(text.pending, { exact: true })).toHaveCount(0);
    expect(writes).toEqual([]);
  });

  test(language + ' · 确认期间更换服务器仍发送原标识，拒绝后刷新状态并提示原因', async ({ page }) => {
    const { state, button, dialog, confirm, writes } = await fixture(page, language);
    await page.goto(settings);
    await button.click();
    Object.assign(state, { url: replacement, unbindId: 'changed' });
    // Wait for the real status poll behind the open dialog. A second change
    // before the response lets us distinguish a rejection refresh from a poll.
    await expect(page.locator('#settings-sync-title').locator('..')).toContainText(replacement, { timeout: 10_000 });
    await expect(dialog.getByText(target, { exact: true })).toBeVisible();
    state.url = 'https://latest.example.test';
    await confirm.click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('alert').filter({ hasText: 'Binding changed' })).toBeVisible();
    await expect(page.getByText(/latest\.example\.test/)).toBeVisible({ timeout: 3_000 });
    expect(writes).toEqual([{ unbindId: 'original', confirm: true }]);
    await button.click();
    await expect(dialog.getByText(state.url, { exact: true })).toBeVisible();
  });
}

test('草稿或上传尚未完成时不能解绑，确认时再次检查', async ({ page }) => {
  const { button, dialog, confirm, writes } = await fixture(page, 'zh-CN');
  await page.goto(settings);
  await expect(button).toBeEnabled();
  const module = '/src/lib/task-editor-runtime.tsx';
  const upload = await page.evaluate(async path => {
    const runtime = await import(path) as typeof import('../client/src/lib/task-editor-runtime.js');
    return runtime.enqueueTaskUpload('pending', new File([], 'pending.png'));
  }, module);
  await expect(button).toBeDisabled();
  await expect(page.getByText(/请先保存任务.*上传完成/)).toBeVisible();
  await page.evaluate(async ({ module, upload }) => {
    const runtime = await import(module) as typeof import('../client/src/lib/task-editor-runtime.js');
    runtime.markUpload(upload, { state: 'uploading' });
  }, { module, upload });
  await expect(button).toBeDisabled();
  await page.evaluate(async ({ module, upload }) => {
    const runtime = await import(module) as typeof import('../client/src/lib/task-editor-runtime.js');
    runtime.cancelUpload(upload);
  }, { module, upload });
  await button.click();
  await page.evaluate(async path => {
    const runtime = await import(path) as typeof import('../client/src/lib/task-editor-runtime.js');
    const editor = runtime.EditorRuntime.current()!.coordinator;
    await editor.openTask('pending', { revision: 1, title: 'Task', description: '' });
    editor.setComposing('pending', true);
    editor.onUserEdit('pending', { title: 'Draft', description: '' });
  }, module);
  await confirm.click();
  await expect(dialog).toHaveCount(0);
  await expect(button).toBeDisabled();
  await expect(page.getByText(/请先保存任务.*上传完成/)).toBeVisible();
  expect(writes).toEqual([]);
});

test('普通网页、服务器或缺少当前绑定标识时不可解绑', async ({ page }) => {
  const { state, button, writes } = await fixture(page, 'zh-CN', false);
  await page.goto(settings);
  await expect(page.getByText(/已对齐 https/)).toBeVisible();
  await expect(button).toHaveCount(0);
  await page.evaluate(() => localStorage.setItem('dovun-desktop-shell', '1'));
  state.mode = 'server';
  await page.route('**/api/v1/server/info', route => route.fulfill({ json: { data: { mode: state.mode }, error: null } }));
  await page.reload();
  await expect(page.getByRole('button', { name: '生成同步凭据' })).toBeVisible();
  await expect(button).toHaveCount(0);
  Object.assign(state, { mode: 'local', unbindId: undefined });
  await page.reload();
  await expect(page.getByText(/已对齐 https/)).toBeVisible();
  await expect(button).not.toBeEnabled();
  expect(writes).toEqual([]);
});

test('刷新后未重开的草稿、资料引用及冲突会阻止解绑，干净只读记录和其他工作区不受影响', async ({ page }) => {
  const { button, confirm, dialog, writes, text } = await fixture(page, 'zh-CN');
  await page.goto(settings);
  for (const branchId of ['title', 'description', 'reference', 'conflict']) {
    await expect(button).toBeEnabled();
    await page.evaluate(async ({ path, branchId }) => {
      const { EditorRuntime } = await import(path) as typeof import('../client/src/lib/task-editor-runtime.js');
      const { store, scopeKey } = EditorRuntime.current()!;
      const draft = { title: 'Task', description: '' };
      const base = { ...draft, revision: 1 };
      const clean: TaskTextDraftV1 = {
        schemaVersion: 1, scopeKey, taskId: 'unopened', branchId: 'clean', recordVersion: 3, editSeq: 1,
        base, draft, outbox: null, conflicts: {}, blockedReason: 'readonly', retryCount: 0, nextRetryAt: null, updatedAt: Date.now(),
      };
      await store.put(clean);
      await store.put({ ...clean, scopeKey: JSON.stringify([...JSON.parse(scopeKey), 'another-workspace']), draft: { ...draft, title: 'Other' } });
      if (branchId === 'title') await store.put({ ...clean, branchId, draft: { ...draft, title: 'Task ' } });
      if (branchId === 'description') await store.put({ ...clean, branchId, blockedReason: null, draft: { ...draft, description: 'Unsent' } });
      if (branchId === 'reference') await store.put({ ...clean, branchId, blockedReason: null, outbox: {
        requestId: 'sample', kind: 'reference', method: 'POST', path: '/api/v1/commands', bodyJson: '{}',
        sentText: draft, sentEditSeq: 1, base, createdAt: Date.now(),
      } });
      if (branchId === 'conflict') await store.put({ ...clean, branchId, blockedReason: 'conflict', conflicts: {
        title: { base: 'Earlier', local: 'Task', remote: 'Updated', remoteRevision: 2 },
      } });
    }, { path: editorModule, branchId });
    await page.reload();
    await expect(button).toBeEnabled();
    await button.click();
    await confirm.click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('alert').filter({ hasText: /未处理的任务草稿/ })).toBeVisible();
    expect(writes).toEqual([]);
    const stored = await page.evaluate(async ({ path, branchId }) => {
      const { EditorRuntime } = await import(path) as typeof import('../client/src/lib/task-editor-runtime.js');
      const { coordinator, scopeKey, store } = EditorRuntime.current()!;
      const untouched = !coordinator.getRecord('unopened') && (await store.listScope(scopeKey)).some(item => item.branchId === branchId);
      // Resolve exactly one synthetic branch so each check also runs in isolation.
      await store.deleteBranch(scopeKey, 'unopened', branchId);
      return untouched;
    }, { path: editorModule, branchId });
    expect(stored).toBe(true);
  }
  await button.click();
  await confirm.click();
  await expect(page.getByText(text.restart)).toBeVisible();
  expect(writes).toEqual([{ unbindId: 'original', confirm: true }]);
});

test('未重开的资料草稿、待确认操作、恢复内容和附件会阻止解绑，空白新建与只读基线除外', async ({ page }) => {
  const { button, confirm, dialog, writes, text } = await fixture(page, 'zh-CN');
  await page.goto(settings);
  const paths = { editor: editorModule, documents: '/src/lib/documents/draft-store.ts' };
  for (const kind of ['recovery', 'pending', 'organization', 'sequence', 'title', 'conflict', 'attachment'] as const) {
    await expect(button).toBeEnabled();
    await page.evaluate(async ({ paths, kind }) => {
      const { EditorRuntime } = await import(paths.editor) as typeof import('../client/src/lib/task-editor-runtime.js');
      const { DocumentDraftStore } = await import(paths.documents) as typeof import('../client/src/lib/documents/draft-store.js');
      const { scopeKey } = EditorRuntime.current()!;
      const store = new DocumentDraftStore();
      const base = { content: '', revision: 1, contentHash: 'sample' };
      const clean: DocumentDraft = {
        schemaVersion: 1, scopeKey, deviceId: 'earlier-device', localId: 'doc', resourceId: 'doc', sessionId: 'clean',
        recordVersion: 1, editSeq: 1, confirmedSeq: 1, title: 'Document', confirmedTitle: 'Document', updatedAt: Date.now(),
        organizationRevision: 1, organizationPending: null, format: 'text', contentSchemaVersion: null, topicId: null, folderId: null,
        content: '', base, readOnly: true, pending: null, conflict: null, blocked: null, uploads: [],
      };
      await store.put(clean);
      await store.put({ ...clean, localId: 'blank', resourceId: null, blank: true, readOnly: false, confirmedSeq: 0 });
      await store.put({ ...clean, scopeKey: JSON.stringify([...JSON.parse(scopeKey), 'other']), title: 'Other scope' });
      const record = { ...clean, sessionId: 'unopened', readOnly: false };
      if (kind === 'recovery') record.editorRecovery = [{ viewKey: 'notes', capturedAt: Date.now(), message: 'error', editorJson: {} }];
      if (kind === 'pending') record.pending = { requestId: '1', resourceId: 'doc', expectedRevision: 1, bodyJson: '{}', content: '', editSeq: 1, state: 'unknown' };
      if (kind === 'organization') record.organizationPending = { requestId: '2', resourceId: 'doc', expectedOrganizationRevision: 1, title: 'Document', bodyJson: '{}', state: 'prepared' };
      if (kind === 'sequence') record.editSeq++;
      if (kind === 'title') record.title = 'Unsaved title';
      if (kind === 'conflict') record.conflict = { base, local: '', remote: {
        ...base, id: 'doc', title: 'Remote', format: 'text', kind: 'text', schemaVersion: null, currentRevision: 1, organizationRevision: 1, readOnly: false,
      } };
      if (kind === 'attachment') record.uploads = [{ id: 'file', nodeId: 'block', fileName: 'sample.txt', mimeType: 'text/plain', size: 0, kind: 'file', requestId: '3', state: 'failed', durable: true }];
      await store.put(record);
    }, { paths, kind });
    if (kind === 'recovery') await page.reload();
    await button.click();
    await confirm.click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('alert').filter({ hasText: /未处理的资料草稿/ })).toBeVisible();
    expect(writes).toEqual([]);
  }
  await page.evaluate(async paths => {
    const { EditorRuntime } = await import(paths.editor) as typeof import('../client/src/lib/task-editor-runtime.js');
    const { DocumentDraftStore } = await import(paths.documents) as typeof import('../client/src/lib/documents/draft-store.js');
    const store = new DocumentDraftStore();
    const dirty = (await store.listScope(EditorRuntime.current()!.scopeKey)).find(row => row.sessionId === 'unopened')!;
    await store.discard(dirty);
  }, paths);
  await button.click();
  await confirm.click();
  await expect(page.getByText(text.restart)).toBeVisible();
  expect(writes).toEqual([{ unbindId: 'original', confirm: true }]);
});

test('读取草稿失败时不解绑、不暴露底层错误，恢复读取后可以重试', async ({ page }) => {
  const { button, confirm, dialog, writes, text } = await fixture(page, 'en');
  await page.goto(settings);
  for (const name of ['dovun-task-editor', 'dovun-document-drafts']) {
    await button.click();
    await page.evaluate(name => {
      const getAll = IDBIndex.prototype.getAll;
      IDBIndex.prototype.getAll = function (...args) {
        if (this.objectStore.transaction.db.name === name && this.name === 'byScope' && this.objectStore.name === 'drafts') {
          IDBIndex.prototype.getAll = getAll;
          throw new DOMException('Synthetic storage failure');
        }
        return getAll.apply(this, args);
      };
    }, name);
    await confirm.click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('alert').filter({ hasText: /Could not check task drafts/ })).toBeVisible();
    await expect(page.getByText('Synthetic storage failure')).toHaveCount(0);
    expect(writes).toEqual([]);
  }
  await button.click();
  await confirm.click();
  await expect(page.getByText(text.restart)).toBeVisible();
  expect(writes).toEqual([{ unbindId: 'original', confirm: true }]);
});
