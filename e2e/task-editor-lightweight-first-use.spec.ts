import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { PrismaClient } from '@prisma/client';
import { test, expect, type Page } from './fixtures.js';

// Use real desktop migrations, startup workers and session exchange in a disposable
// workspace. The shared development API and the user's installed desktop are never used.
// Keep the one-time exchange out of trace files even when an assertion fails.
test.use({ timezoneId: 'Asia/Shanghai', storageState: { cookies: [], origins: [] }, extraHTTPHeaders: {}, trace: 'off' });

async function freePort() {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const address = socket.address();
  socket.close();
  await once(socket, 'close');
  if (!address || typeof address === 'string') throw Error('Missing test port');
  return String(address.port);
}

async function stop(child?: ChildProcessWithoutNullStreams) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const closed = once(child, 'close');
  child.stdin.end();
  const kill = setTimeout(() => child.kill(), 5000);
  try { await closed; } finally { clearTimeout(kill); }
}

test('本机首条任务可跳过，断外网保存备注、重启与跨日仍能找回', async ({ page, context, baseURL }, info) => {
  test.setTimeout(90_000);
  const port = await freePort();
  const api = 'http://127.0.0.1:' + port;
  const dir = await mkdtemp(join(tmpdir(), 'dovun-first-task-'));
  const datasourceUrl = 'file:' + join(dir, 'dovun.db');
  const db = new PrismaClient({ datasourceUrl });
  let child: ChildProcessWithoutNullStreams | undefined;
  async function start() {
    const loader = pathToFileURL(createRequire(resolve('package.json')).resolve('tsx')).href;
    child = spawn(process.execPath, ['--import', loader, resolve('server/src/index.ts')], {
      cwd: dir,
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMPDIR: dir, TEMP: dir, TMP: dir,
        USERPROFILE: dir, LOCALAPPDATA: dir, APPDATA: dir, CHECKPOINT_DISABLE: '1',
        PORT: port, CLIENT_ORIGIN: baseURL, DATABASE_URL: datasourceUrl,
        HOME: dir, DOVUN_DATA_DIR: dir, DOVUN_PACKAGED: '1', DOVUN_SERVER_MODE: '0',
        DOVUN_SYNC_URL: '', DOVUN_SYNC_TOKEN: '', DOVUN_CONTAINER: '0', DOVUN_STATIC_DIR: '',
        DOVUN_RUNNER_DIR: join(dir, 'runner'), KNOWLEDGE_STORAGE_ROOT: join(dir, 'blobs'), AGENT_WORKSPACE_ROOT: dir,
      },
    });
    child.stderr.resume();
    const bootstrapToken = randomBytes(32).toString('hex');
    const lines = createInterface({ input: child.stdout });
    for await (const line of lines) {
      if (line === 'dovun-local-ready') child.stdin.write('dovun-login 1 ' + bootstrapToken + '\n');
      if (line === 'dovun-login-ready 1') {
        const session = await context.request.post(api + '/api/v1/auth/session', { data: { bootstrapToken } });
        expect(session.status()).toBe(200);
        return;
      }
    }
    throw Error('Isolated desktop failed to start');
  }

  let probes = 0;
  const first = (p: Page) => p.getByRole('button', { name: '记下第一件事', exact: true });
  const note = '带上上周的会议记录';
  const title = '和同事确认下周安排';
  try {
    await start();
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== baseURL) return route.abort('internetdisconnected');
      if (!url.pathname.startsWith('/api/')) return route.continue();
      if (url.pathname === '/api/v1/desktop/first-use') probes++;
      return route.continue({ url: api + url.pathname + url.search });
    });
    await page.goto('/#/today');
    await expect(page.getByText('暂无任务', { exact: true })).toBeVisible();
    await expect(first(page)).toHaveCount(0);
    expect(probes).toBe(0);

    // The local webview flag enables the UI affordance only. A real owner session is required above.
    if (info.project.name === 'mobile') await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => localStorage.setItem('dovun-desktop-shell', '1'));
    await page.reload();
    await expect(first(page)).toBeVisible();
    await expect(first(page)).toBeInViewport();
    await page.screenshot({ path: info.outputPath('first-task.png'), scale: 'css' });
    await page.getByRole('button', { name: '跳过', exact: true }).click();
    const priorProbes = probes;
    await page.reload();
    await expect(page.getByText('暂无任务', { exact: true })).toBeVisible();
    await expect(first(page)).toHaveCount(0);
    expect(probes).toBe(priorProbes);
    expect(await db.task.count()).toBe(0);
    await page.evaluate(() => {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith('dovun.firstTask.dismissed.')) localStorage.removeItem(key);
      }
      localStorage.setItem('dovun.theme', 'dark');
    });
    await page.clock.setFixedTime(new Date('2026-12-01T11:00:00+08:00'));
    await page.reload();
    await expect(first(page)).toBeVisible();
    await expect(page.locator('html')).toHaveClass(/dark/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
    await page.screenshot({ path: info.outputPath('first-task-dark.png'), scale: 'css' });
    await first(page).click();
    const capture = page.getByRole('dialog', { name: '新建今天的任务', exact: true });
    await capture.getByRole('textbox', { name: '任务名称' }).fill(title);
    await capture.getByRole('button', { name: '添加任务', exact: true }).click();
    await expect(capture).toHaveCount(0);
    await expect(first(page)).toHaveCount(0);
    const [task] = await db.task.findMany();
    expect(task).toMatchObject({ title, topicId: null, dueDate: '2026-12-01' });
    const row = (p: Page) => p.getByTestId('task-row-' + task.id);
    const detail = (p: Page) => p.getByRole('textbox', { name: '详情', exact: true });
    await row(page).click();
    await detail(page).fill(note);
    await expect.poll(async () => (await db.task.findUniqueOrThrow({ where: { id: task.id } })).description).toBe(note);
    await page.close();
    await stop(child);
    await start();
    const reopened = await context.newPage();
    await reopened.clock.setFixedTime(new Date('2026-12-01T12:00:00+08:00'));
    await reopened.goto('/#/today');
    await expect(row(reopened)).toContainText(title);
    await row(reopened).click();
    await expect(detail(reopened)).toHaveValue(note);
    await reopened.close();
    const tomorrow = await context.newPage();
    await tomorrow.clock.setFixedTime(new Date('2026-12-02T09:00:00+08:00'));
    await tomorrow.goto('/#/today');
    await expect(tomorrow.getByRole('heading', { name: '逾期 · 1', exact: true })).toBeVisible();
    await row(tomorrow).click();
    await expect(detail(tomorrow)).toHaveValue(note);
    await tomorrow.goto('/#/inbox');
    await expect(row(tomorrow)).toContainText(title);
    expect(await db.task.findMany()).toMatchObject([{ id: task.id, title, description: note, dueDate: task.dueDate }]);
    await row(tomorrow).getByRole('checkbox').click();
    await expect.poll(async () => (await db.task.findUniqueOrThrow({ where: { id: task.id } })).status).toBe('done');
    await tomorrow.goto('/#/today');
    await expect(tomorrow.getByText('暂无任务', { exact: true })).toBeVisible();
    await expect(first(tomorrow)).toHaveCount(0);
  } finally {
    await stop(child);
    await db.$disconnect();
    await rm(dir, { recursive: true, force: true });
  }
});
