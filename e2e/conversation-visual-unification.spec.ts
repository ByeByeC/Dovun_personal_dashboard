import { createHash } from 'node:crypto';
import { test, expect, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';
import { assistantMenuItem } from './assistant-toolbar.js';

const commonQuestion = '同一条视觉核对消息';
const commonReply = '同一段 **粗体** 和 `代码`。';
const date = '2026-12-08T10:00:00.000Z';
const ids = { work: 'independent-visual-work', study: 'independent-visual-study' };
const harnessId = 'independent-visual-harness';

test.afterAll(async () => { await e2eDatabase.$disconnect(); });

/** The shared cookie only matches this owner row. Rewrite it after reset so a prior fixture cannot leave the login page. */
async function restoreOwnerSession() {
  const token = 'wwa-e2e-owner-session';
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  await e2eDatabase.localSession.upsert({
    where: { id: 'e2e-owner' },
    create: { id: 'e2e-owner', tokenHash: hash(token), csrfHash: hash(hash(`csrf:${token}`)), expiresAt: '2099-01-01T00:00:00.000Z', createdAt: new Date().toISOString() },
    update: { tokenHash: hash(token), csrfHash: hash(hash(`csrf:${token}`)), expiresAt: '2099-01-01T00:00:00.000Z' },
  });
}

test('independently compare shared dialog chrome and editor across four actual routes', async ({ page, request }, info) => {
  const width = info.project.name === 'mobile' ? 390 : 1440;
  await resetE2eDatabase();
  await restoreOwnerSession();
  await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
  await page.emulateMedia({ colorScheme: width === 390 ? 'dark' : 'light', reducedMotion: 'reduce' });
  const res = await request.patch(process.env.E2E_API_URL! + '/api/settings', { data: { baseUrl: 'http://127.0.0.1:' + (process.env.E2E_MOCK_PORT ?? '4010') + '/v1', model: 'mock-model', apiKey: 'e2e-key' } });
  expect(res.ok()).toBeTruthy();
  for (const [identityId, id] of Object.entries(ids)) await e2eDatabase.conversation.create({ data: { id, identityId, createdAt: date, updatedAt: date, messages: { create: [{ content: commonQuestion, role: 'user', createdAt: date }, { content: commonReply, role: 'assistant', createdAt: '2026-12-08T10:00:01.000Z' }] } } });
  const personalRow = { seq: 1, kind: 'chat', status: 'completed', activity: { state: 'completed', revision: 1 }, question: commonQuestion, answer: commonReply, createdAt: date, error: '', choices: [], requestKey: 'independent-visual', offlineReadable: true };
  await page.route(/\/api\/personal(?:\/|\?|$)/, route => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() !== 'GET') return route.fulfill({ status: 405, json: { data: null, error: 'write not allowed in visual fixture' } });
    if (path === '/api/personal') return route.fulfill({ json: { data: { timelineId: 'independent-visual-line', contractVersion: 2, rows: [personalRow], activeSeqs: [], activeBefore: null, hasOlder: false, hasNewer: false }, error: null } });
    return route.fulfill({ json: { data: null, error: null } });
  });
  const messages = [{ id: 'h-user', turnId: 'h-turn', role: 'user', text: commonQuestion, order: 1 }, { id: 'h-assistant', turnId: 'h-turn', role: 'assistant', text: commonReply, phase: 'final_answer', order: 2 }];
  const snapshot = { type: 'snapshot', threadId: 'qa-native', epoch: 1, seq: 1, view: { messages, turn: { id: 'h-turn', status: 'completed' }, approvals: [], error: null, tools: [] } };
  const harness = { id: harnessId, harness: 'codex', title: '合成 Codex 会话', status: 'ready', online: true, current: true, nodeId: 'qa-node', nodeName: '合成电脑', projectName: '合成项目', threadId: 'qa-native', epoch: 1, locationId: 'qa-location', workspaceAvailable: true, settingsAvailable: false, historyAvailable: false, error: null, startCommandId: 'qa-start', updatedAt: date, snapshot };
  await page.route(/\/api\/v1\/harness-sessions(?:\/|\?|$)/, route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/events')) return route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: 'data: ' + JSON.stringify(snapshot) + '\n\n' });
    if (path.endsWith('/' + harnessId)) return route.fulfill({ json: { data: harness, error: null } });
    if (path.endsWith('/harness-sessions')) return route.fulfill({ json: { data: { harnesses: [{ id: 'codex', name: 'Codex' }], nodes: [], sessions: [harness], nextCursor: null }, error: null } });
    if (path.endsWith('/history')) return route.fulfill({ json: { data: { view: { messages: [], turn: null, approvals: [], error: null }, nextCursor: null }, error: null } });
    return route.fulfill({ json: { data: null, error: 'out of scope in visual fixture' }, status: 404 });
  });
  await page.goto('/#/chat');
  const panel = page.getByTestId('ai-assistant');
  await expect(panel.locator('textarea')).toBeVisible();
  await page.evaluate(({ ids }) => {
    const scope = localStorage.getItem('dovun.chatScope');
    for (const [id, conversationId] of Object.entries(ids)) localStorage.setItem('dovun.chat:' + JSON.stringify([scope, 'composer:' + id]), JSON.stringify({ schemaVersion: 1, conversationId, input: '', attachments: [], pinnedContext: null, referencedApproval: null, webSearchEnabled: false, webSearchPending: false }));
  }, { ids });
  await page.reload();
  await expect(panel.locator('[data-chat-scroll]').getByText(commonQuestion, { exact: true })).toBeVisible();
  const rows: Record<string, Record<string, unknown>> = {};
  async function observe(label: string, region: ReturnType<Page['locator']>) {
    await expect(region.locator('[data-chat-scroll]').getByText(commonQuestion, { exact: true })).toBeVisible();
    await expect(region.locator('strong').filter({ hasText: '粗体' })).toBeVisible();
    const styles = await region.evaluate((root: HTMLElement) => {
      const extract = (selector: string, props: string[]) => {
        const el = root.querySelector<HTMLElement>(selector);
        if (!el) return null;
        const style = getComputedStyle(el);
        return Object.fromEntries(props.map(key => [key, style.getPropertyValue(key)]));
      };
      const size = (selector: string) => {
        const box = root.querySelector(selector)?.getBoundingClientRect();
        return box ? { top: Math.round(box.top), width: Math.round(box.width), height: Math.round(box.height) } : null;
      };
      return {
        header: extract('.assistant-header', ['border-top-left-radius', 'display', 'background-color', 'backdrop-filter']),
        bubble: extract('.assistant-user-bubble', ['border-top-left-radius', 'background-color', 'padding-left', 'font-size']),
        body: extract('.assistant-message[data-role="assistant"] strong', ['font-weight', 'font-size']),
        composer: extract('.assistant-input-box', ['border-top-left-radius', 'background-color', 'box-shadow']),
        arrangement: root.querySelector('[data-compact-composer]')?.getAttribute('data-arrangement'),
        frame: size('.assistant-header'),
        transcript: size('[data-chat-scroll]'),
        field: size('.assistant-input-box'),
        fit: root.scrollWidth <= root.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth,
      };
    });
    const area = region.locator('textarea');
    await expect(area).toBeVisible();
    await area.fill('合成草稿');
    const editor = region.getByRole('button', { name: '展开输入框', exact: true });
    const reflowOnFocus = await region.locator('[data-compact-composer]').getAttribute('data-inline-expanded');
    const explicit = await editor.isVisible();
    if (explicit) {
      await editor.click();
      await expect(region.locator('[data-compact-composer]')).toHaveAttribute('data-expanded', 'true');
      await area.press('End');
      await area.press('Enter');
      await expect(area).toHaveValue('合成草稿\n');
      await region.getByRole('button', { name: '收起输入框', exact: true }).click();
      await expect(region.locator('[data-compact-composer]')).toHaveAttribute('data-expanded', 'false');
    }
    await area.blur();
    await expect(area).toHaveValue(explicit ? '合成草稿\n' : '合成草稿');
    const afterBlur = await region.locator('[data-compact-composer]').getAttribute('data-inline-expanded');
    await page.screenshot({ path: info.outputPath(`${width}-${label}.png`), animations: 'disabled' });
    rows[label] = { ...styles, explicit, reflowOnFocus, afterBlur };
  }
  await observe('work', panel);
  await (await assistantMenuItem(page, '学习助手')).click();
  await expect(panel.getByRole('heading', { name: '学习助手', exact: true })).toBeVisible();
  await expect(panel.getByTestId('study-topic-bar')).toBeVisible();
  await observe('study', panel);
  await page.goto('/#/personal');
  const personal = page.getByTestId('personal-assistant');
  await expect(personal.getByRole('button', { name: '查原话' })).toBeVisible();
  await observe('personal', personal);
  await page.goto('/#/runs?tab=sessions&harness=codex&sessionId=' + harnessId);
  const harnessPanel = page.getByRole('region', { name: '会话详情' });
  await expect(harnessPanel.locator('[data-chat-scroll]').getByText(commonQuestion, { exact: true })).toBeVisible();
  await expect(harnessPanel.getByRole('button', { name: '会话操作' })).toBeVisible();
  await observe('harness', harnessPanel);
  await info.attach('comparison', { body: Buffer.from(JSON.stringify(rows, null, 2)), contentType: 'application/json' });
  for (const [entry, row] of Object.entries(rows)) {
    expect(row.fit, entry + ' fits').toBeTruthy();
    for (const field of ['header', 'bubble', 'body', 'composer', 'arrangement']) expect(row[field], entry + ' ' + field).toEqual(rows.work[field]);
    expect(row.explicit, entry + ' expansion').toBeTruthy();
    expect(row.reflowOnFocus, entry + ' text focus reflow').toBe('true');
    expect(row.afterBlur, entry + ' blur compact').toBeNull();
  }
});
