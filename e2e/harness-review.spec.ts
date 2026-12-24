import { test, expect, devices, type APIResponse, type Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { e2eDatabase, resetE2eDatabase } from './database.js';

const api = '/api/v1/harness-sessions';
async function data(response: APIResponse) {
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).data;
}
const chat = (page: Page) => page.getByRole('region', { name: '会话详情' });
const editor = (page: Page) => chat(page).getByRole('textbox', { name: '输入消息' });
const action = (page: Page, name: string) => chat(page).getByRole('button', { name, exact: true });
const sheet = (page: Page) => page.getByRole('dialog', { name: '会话审阅' });
const prompt = '检查订单列表的空状态';
const final = '已补上订单列表的无障碍名称和新建入口。6 项测试通过，窄屏检查完成。';

test('parallel conversations hand off a patch, approval and in-turn direction without replay', async ({
  browser, page, request, baseURL, extraHTTPHeaders,
}, info) => {
  test.setTimeout(120_000);
  await resetE2eDatabase();
  expect((await data(await request.get('/api/v1/sync/status'))).bound).toBe(false);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dovun-review-')));
  const repo = join(root, 'orders'), library = join(root, 'library');
  await Promise.all([mkdir(repo), mkdir(library)]);
  const names = ['订单列表 · 空状态', '支付页 · 交互检查'];
  for (const [index, name] of names.entries()) {
    const id = 'local-review-' + index;
    await writeFile(join(library, id + '.json'), JSON.stringify({
      thread: { id, cwd: repo, name, updatedAt: Math.floor(Date.now() / 1000) },
      turns: index ? [] : Array.from({ length: 36 }, (_, i) => ({ id: 'turn-' + (i + 1), status: 'completed', items: [
        { type: 'userMessage', id: 'question-' + i, content: [{ type: 'text', text: '订单列表检查 ' + i }] },
        { type: 'agentMessage', id: 'response-' + i, phase: 'final_answer', text: '已记录检查结果 ' + i },
      ] })),
    }));
  }
  const { node, token } = await data(await request.post('/api/nodes', { data: { name: '开发 Mac' } }));
  const missing = join(root, 'not-installed');
  const agent = spawn(process.execPath, ['--import', 'tsx', resolve('server/src/node-agent/index.ts'), '--server', process.env.E2E_API_URL!,
    '--roots', repo, '--data', join(root, 'node')], { stdio: 'ignore', env: {
    ...process.env, DOVUN_NODE_TOKEN: token, DOVUN_CODEX_BIN: resolve('server/test/stub-harness-codex.mjs'),
    CODEX_HOME: join(root, 'codex'), DOVUN_CLAUDE_BIN: missing, DOVUN_ZCODE_BIN: missing, OPENCODE_BIN: missing,
    DOVUN_GROK_BIN: missing, DOVUN_DSH_BIN: missing, DOVUN_KIMI_BIN: missing,
    HARNESS_TEST_LIBRARY: library, HARNESS_TEST_CALLS: join(root, 'calls'), HARNESS_TEST_HISTORY: join(root, 'unused.json'),
    HARNESS_TEST_TURNS: join(root, 'turns'),
  } });
  const mobile = await browser.newContext({ ...devices['iPhone 13'], locale: 'zh-CN', baseURL, extraHTTPHeaders,
    storageState: await page.context().storageState(), colorScheme: 'dark', reducedMotion: 'reduce' });
  try {
    await page.setViewportSize({ width: 1360, height: 900 });
    const phone = await mobile.newPage();
    const screenshot = async (target: Page, file: string) => {
      expect(await target.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await target.screenshot({ path: info.outputPath(file + '.png'), scale: 'css', animations: 'disabled' });
    };
    await expect.poll(async () => (await data(await request.get(api))).nodes.find((item: { id: string }) =>
      item.id === node.id)?.harnessLibrary, { timeout: 15_000 }).toBe(true);
    await page.goto('/#/runs?tab=sessions&harness=codex');
    const open = (name: string) => page.locator('.harness-session-row-open').filter({ hasText: name }).click();
    await open(names[0]);
    const first = await chat(page).getAttribute('data-session-id');
    await expect.poll(async () => {
      const bound = await data(await request.get(api + '/' + first));
      return [bound.nodeId, bound.threadId];
    }, { timeout: 10_000 }).toEqual([node.id, 'local-review-0']);
    await editor(page).fill(prompt);
    await action(page, '发送').click();
    await expect(chat(page).getByText('验证键盘操作', { exact: false }).first()).toBeVisible();
    await editor(page).fill('保留在电脑');
    await screenshot(page, 'desktop-live');
    await open(names[1]);
    await editor(page).fill('permission');
    await action(page, '发送').click();
    await expect(action(page, '允许一次')).toBeEnabled();
    await open(names[0]);
    await expect(editor(page)).toHaveValue('保留在电脑');
    // Even a stale tab snapshot with a higher epoch cannot override a different native ID.
    const stale = (await data(await request.get(api + '/' + first))).snapshot;
    await phone.addInitScript(({ id, snapshot }) => {
      sessionStorage.setItem('dovun-harness-timeline:' + id, JSON.stringify(snapshot));
    }, { id: first, snapshot: { ...stale, epoch: stale.epoch + 100, threadId: 'unrelated', view: { ...stale.view,
      messages: [], tools: [], approvals: [], turn: null } } });
    await phone.goto('/#/runs?tab=sessions&sessionId=' + first);
    await action(phone, '变更').click();
    const panel = sheet(phone);
    await panel.getByText('src/orders/EmptyState.tsx', { exact: true }).click();
    await expect(panel.locator('pre')).toContainText('新建订单');
    await screenshot(phone, 'phone-diff');
    await panel.getByRole('button', { name: '引用到草稿' }).click();
    await expect(editor(phone)).toHaveValue(/EmptyState.tsx/);
    await action(phone, '切换').click();
    await expect(panel.getByText('待确认', { exact: true })).toBeVisible();
    await screenshot(phone, 'phone-switch');
    await panel.getByText(names[1], { exact: true }).click();
    await expect(editor(phone)).toHaveValue('');
    await expect(action(phone, '允许一次')).toBeEnabled();
    await phone.setViewportSize({ width: 320, height: phone.viewportSize()!.height });
    const pendingStatus = chat(phone).locator('header').getByRole('button', { name: '待确认', exact: true });
    await expect(pendingStatus).toHaveText('待确认');
    await expect(pendingStatus).toBeVisible();
    await expect(pendingStatus.locator('.truncate')).toHaveCSS('clip-path', 'none');
    await pendingStatus.click();
    const approvalCard = chat(phone).locator('[data-harness-approval]').first();
    await expect(approvalCard).toBeInViewport();
    await expect(approvalCard.locator('button:not([disabled])').first()).toBeFocused();
    await screenshot(phone, 'phone-approval-dark-320');
    await phone.emulateMedia({ colorScheme: 'light' });
    await screenshot(phone, 'phone-approval-light-320');
    await phone.emulateMedia({ colorScheme: 'dark' });
    await action(phone, '允许一次').click();
    await expect(action(phone, '允许一次')).toHaveCount(0);
    await action(phone, '切换').click();
    await panel.getByText(names[0], { exact: true }).click();
    await expect(editor(phone)).toHaveValue(/EmptyState.tsx/);
    await editor(phone).fill((await editor(phone).inputValue()) + '也检查窄屏');
    await expect(action(phone, '追加到当前轮')).toBeEnabled();
    await mobile.setOffline(true);
    await expect(action(phone, '追加到当前轮')).toBeDisabled();
    await mobile.setOffline(false);
    await expect(action(phone, '追加到当前轮')).toBeEnabled({ timeout: 15_000 });
    await action(phone, '追加到当前轮').click();
    await expect(chat(page).getByText(final, { exact: true })).toHaveCount(1);
    await expect(editor(page)).toHaveValue('保留在电脑');
    await phone.reload();
    await expect(chat(phone).getByText(final, { exact: true })).toHaveCount(1);
    await expect(chat(phone)).not.toContainText('late');
    await action(phone, '审阅本轮').click();
    await panel.getByRole('button', { name: '过程', exact: true }).click();
    await panel.getByText('npm test -- orders', { exact: true }).first().click();
    await expect(panel).toContainText('missing accessible name');
    await screenshot(phone, 'phone-evidence');
    await action(page, '审阅会话').click();
    await screenshot(page, 'desktop-review');
    await sheet(page).getByRole('textbox').or(sheet(page).getByRole('searchbox')).fill('订单列表检查 22');
    await sheet(page).getByText('订单列表检查 22', { exact: true }).first().click();
    const anchor = chat(page).locator('[data-harness-turn="turn-23"]');
    await expect(anchor).toBeInViewport();
    await open(names[1]);
    await expect(chat(page)).not.toContainText(final);
    await open(names[0]);
    await expect(anchor).toBeInViewport();
    await expect(editor(page)).toHaveValue('保留在电脑');
    const content = JSON.parse(await readFile(join(library, 'local-review-0.json'), 'utf8'));
    expect(content.turns).toHaveLength(37);
    expect(content.turns.at(-1).items.filter((item: { type: string }) => item.type === 'userMessage')).toHaveLength(2);
    const calls = (await readFile(join(root, 'calls'), 'utf8')).split('\n');
    expect(calls.filter(line => line === 'turn/steer')).toHaveLength(1);
    expect(calls.filter(line => line === 'approval:accept')).toHaveLength(1);
    expect(calls).not.toContain('thread/start');
    await editor(page).fill('拒绝取消测试');
    await action(page, '发送').click();
    await action(page, '打断当前轮').click();
    await expect(chat(page).getByText(/操作已拒绝/)).toBeVisible();
    await expect(action(page, '打断当前轮')).toBeEnabled();
    expect((await data(await request.get(api + '/' + first))).snapshot.view.turn.status).toBe('inProgress');
  } finally {
    await mobile.close();
    if (agent.exitCode === null && agent.signalCode === null) { const stopped = once(agent, 'exit'); agent.kill('SIGTERM'); await stopped; }
    // Deleting a computer intentionally preserves its chat history, including indistinguishable
    // titles across browser projects. Retire only the synthetic fixture rows before unpairing.
    await e2eDatabase.harnessSession.deleteMany({ where: { nodeId: node.id } });
    await e2eDatabase.harnessDirectory.deleteMany({ where: { nodeId: node.id } });
    await request.delete('/api/nodes/' + node.id);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
