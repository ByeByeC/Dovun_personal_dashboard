import { test, expect } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';
import { offlineOwnerKey } from './offline-fixture.js';

const api = process.env.E2E_API_URL!;
test.beforeEach(resetE2eDatabase);
test.afterAll(() => e2eDatabase.$disconnect());
test.use({ trace: 'off', screenshot: 'off', video: 'off' });

test('a clean browser signs in, synchronizes, and reopens the same workspace after clearing cookies', async ({ browser, request }) => {
  expect(new URL(api).hostname).toBe('127.0.0.1');
  // Only the independent seed and verification client has the fixture's session.
  const seed = await request.post(api + '/api/tasks', { data: { title: '私有服务器已有任务' } });
  expect(seed.ok()).toBe(true);
  const { id } = (await seed.json()).data;
  const context = await browser.newContext({
    storageState: { cookies: [], origins: [] }, extraHTTPHeaders: {}, locale: 'zh-CN',
  });
  try {
    const page = await context.newPage();
    let signIns = 0;
    page.on('request', req => {
      if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/v1/auth/session') signIns++;
    });
    const field = page.getByLabel('访问密钥', { exact: true });
    const row = page.getByTestId('task-row-' + id);
    async function signIn() {
      await expect(field).toBeVisible();
      await expect(row).toHaveCount(0);
      expect(new URL(page.url()).origin).toBe(api);
      await field.fill(offlineOwnerKey);
      await page.getByRole('button', { name: '进入工作室', exact: true }).click();
      await expect(row).toBeVisible();
    }
    await page.goto(api + '/#/inbox');
    expect(signIns).toBe(0);
    await signIn();
    const title = '私有网页登录后新增';
    const input = page.getByRole('textbox', { name: '收集任务名称', exact: true });
    await input.fill(title);
    await input.press('Enter');
    const matches = async () => (await (await request.get(api + '/api/tasks?status=all')).json())
      .data.filter((task: { title: string }) => task.title === title).map((task: { id: string }) => task.id);
    await expect.poll(matches, { timeout: 15_000 }).toHaveLength(1);
    const [created] = await matches();
    await page.reload();
    await expect(page.getByTestId('task-row-' + created)).toBeVisible();
    expect(signIns).toBe(1);
    await context.clearCookies();
    await page.reload();
    await signIn();
    await expect(page.getByTestId('task-row-' + created)).toBeVisible();
    expect(signIns).toBe(2);
    expect(await matches()).toEqual([created]);
  } finally { await context.close(); }
});
