import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { createServer as httpServer } from 'node:http';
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

test('本机任务问答只发送预览文字，设置与失败保留输入，重开仍有原结果', async ({ page, context, baseURL }, info) => {
  test.setTimeout(90_000);
  const port = await freePort();
  const api = 'http://127.0.0.1:' + port;
  const dir = await mkdtemp(join(tmpdir(), 'dovun-task-question-'));
  const datasourceUrl = 'file:' + join(dir, 'dovun.db');
  const db = new PrismaClient({ datasourceUrl });
  let child: ChildProcessWithoutNullStreams | undefined;
  let csrfToken = '';
  async function start() {
    const guard = 'data:text/javascript,' + encodeURIComponent(`
      const send = globalThis.fetch;
      globalThis.fetch = (url, ...args) => {
        if (new URL(url).hostname !== '127.0.0.1') throw Error('Unexpected external fetch');
        return send(url, ...args);
      };
    `);
    const loader = pathToFileURL(createRequire(resolve('package.json')).resolve('tsx')).href;
    child = spawn(process.execPath, ['--import', guard, '--import', loader, resolve('server/src/index.ts')], {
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
        csrfToken = (await session.json()).data.csrfToken;
        return;
      }
    }
    throw Error('Isolated desktop failed to start');
  }

  const calls: Array<Record<string, any>> = [];
  const answer = '合成回复，周五确认试用反馈。';
  const title = '周五回访';
  const notes = '复盘两件事，安排下次会面。';
  const question = '整理成简短文案';
  const description = notes + '\n\n![internal](https://example.invalid/secret.png)\n\n[来源](https://example.invalid/internal)';
  const promptNotes = notes + '\n来源';
  const model = httpServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    const payload = JSON.parse(body);
    calls.push(payload);
    if (!payload.stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
    } else if (calls.length === 2) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'private-upstream-error' } }));
    } else if (calls.length === 5) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: {"choices":[{"index":0,"delta":{"content":"half-a-reply"}}]}\n\n');
    } else {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const delta = calls.length === 4
        ? { tool_calls: [{ index: 0, id: 'fixture', function: { name: 'dispatch_harness', arguments: '{}' } }] }
        : { content: answer };
      res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta }] }) + '\n\ndata: [DONE]\n\n');
    }
  }).listen(0, '127.0.0.1');
  const writes: string[] = [];
  try {
    await once(model, 'listening');
    const address = model.address();
    if (!address || typeof address === 'string') throw Error('Missing mock model');
    await start();
    const task = await db.task.create({ data: { title, description } });
    const second = await db.task.create({ data: { title: '别的任务不能参与', description: '不在范围内' } });
    const path = '/api/v1/desktop/tasks/' + task.id + '/question';
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== baseURL) return route.abort('internetdisconnected');
      if (!url.pathname.startsWith('/api/')) return route.continue();
      if (route.request().method() === 'POST') writes.push(url.pathname);
      return route.continue({ url: api + url.pathname + url.search });
    });
    if (info.project.name === 'mobile') await page.setViewportSize({ width: 390, height: 844 });
    await context.addInitScript((dark) => {
      localStorage.setItem('dovun-desktop-shell', '1');
      localStorage.setItem('dovun.theme', dark ? 'dark' : 'light');
    }, info.project.name !== 'chromium');
    const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true });
    const ask = async (p: Page, id: string) => {
      await p.goto('/#/inbox');
      await p.getByTestId('task-row-' + id).click();
      await expect(button(p, '任务问答')).toBeVisible();
      await button(p, '任务问答').click();
    };
    const draft = (p: Page) => p.getByRole('textbox', { name: '你的问题', exact: true });
    const send = button(page, '发送问题');
    await ask(page, task.id);
    await draft(page).fill(question);
    await expect(send).toBeDisabled();
    await expect(page.getByText(/只发送/)).toBeVisible();
    const preview = page.getByText('预览发送内容 · ' + title, { exact: true });
    await preview.click();
    await expect(page.getByRole('dialog', { name: '任务问答', exact: true }).getByText(promptNotes, { exact: true })).toBeVisible();
    await preview.click();
    await button(page, '设置模型').click();
    await button(page, '新建配置').click();
    await button(page, '取消').click();
    await button(page, '返回问题').click();
    await expect(draft(page)).toHaveValue(question);
    await expect(send).toBeDisabled();
    expect(calls).toHaveLength(0);
    await button(page, '设置模型').click();
    await button(page, '新建配置').click();
    await page.getByLabel('配置名称', { exact: true }).fill('隔离测试');
    await page.getByLabel('接口地址', { exact: true }).fill('http://127.0.0.1:' + address.port + '/v1');
    await page.getByLabel('API Key', { exact: true }).fill(randomBytes(24).toString('hex'));
    await page.getByLabel('模型名称', { exact: true }).fill('fixture-model');
    await button(page, '测试连接并保存').click();
    await expect(button(page, '测试连接并保存')).toHaveCount(0);
    await button(page, '返回问题').click();
    await expect(draft(page)).toHaveValue(question);
    await expect(send).toBeEnabled();
    expect(calls).toHaveLength(1);
    expect(calls[0].stream).toBe(false);
    expect(JSON.stringify(calls)).not.toContain(title);
    expect(JSON.stringify(calls)).not.toContain(question);
    await expect(page.getByText(/fixture-model/).first()).toBeVisible();
    const dialog = page.getByRole('dialog', { name: '任务问答', exact: true });
    await expect(dialog).toBeVisible();
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath('task-question.png'), scale: 'css' });
    await send.click();
    await expect(dialog.getByRole('alert')).toContainText('生成失败');
    await expect(dialog).not.toContainText('private-upstream-error');
    await expect(draft(page)).toHaveValue(question);
    expect(calls).toHaveLength(2);
    await send.evaluate((el: HTMLButtonElement) => { el.click(); el.click(); });
    await expect(dialog.getByText(answer, { exact: true })).toBeVisible();
    expect(calls).toHaveLength(3);
    for (const turn of calls.slice(1)) {
      expect(turn.model).toBe('fixture-model');
      expect(turn).not.toHaveProperty('tools');
      expect(turn).not.toHaveProperty('tool_choice');
      expect(turn.messages.map((m: { role: string }) => m.role)).toEqual(['system', 'user']);
      expect(JSON.parse(turn.messages[1].content)).toEqual({ title, notes: promptNotes, question });
      expect(JSON.stringify(turn)).not.toMatch(/example.invalid|别的任务|不在范围内/);
    }
    await draft(page).fill('第二个问题，保留我');
    await send.click();
    await expect(dialog.getByRole('alert')).toContainText('生成失败');
    expect(calls).toHaveLength(4);
    expect(JSON.stringify(calls[3])).not.toContain(answer);
    await send.click();
    await expect(dialog.getByRole('alert')).toContainText('生成失败');
    await expect(dialog).not.toContainText('half-a-reply');
    await expect(draft(page)).toHaveValue('第二个问题，保留我');
    expect(calls).toHaveLength(5);
    expect(writes.filter(url => /\/orchestrations|\/harness-|\/projects|\/chat|\/agent\//.test(url))).toEqual([]);
    await page.close();
    await stop(child);
    await start();
    const reopened = await context.newPage();
    await ask(reopened, task.id);
    await expect(draft(reopened)).toHaveValue('第二个问题，保留我');
    await expect(button(reopened, '发送问题')).toBeEnabled();
    await expect(reopened.getByText(answer, { exact: true })).toBeVisible();
    await reopened.close();
    const other = await context.newPage();
    await ask(other, second.id);
    await expect(draft(other)).toHaveValue('');
    await expect(button(other, '发送问题')).toBeDisabled();
    await expect(other.getByText(answer, { exact: true })).toHaveCount(0);
    await other.close();
    const { target, workspaceId } = (await (await context.request.get(api + path)).json()).data;
    const sendBody = { title, notes, question, target };
    const post = (data: unknown, workspace = workspaceId) => context.request.post(api + path, {
      data, headers: { 'x-csrf-token': csrfToken, 'X-Dovun-Workspace-Id': workspace },
    });
    expect((await post({ ...sendBody, tools: ['dispatch_harness'] })).status()).toBe(400);
    expect((await post({ ...sendBody, target: { ...target, model: 'switched' } })).status()).toBe(409);
    expect((await context.request.post(api + path, { data: sendBody })).status()).toBe(403);
    expect((await post(sendBody, 'another-workspace')).status()).toBe(409);
    await db.syncWorkspace.update({ where: { id: 'workspace' }, data: { workspaceId: 'another-workspace' } });
    const switched = await context.newPage();
    await ask(switched, task.id);
    await expect(draft(switched)).toHaveValue('');
    await expect(switched.getByText(answer, { exact: true })).toHaveCount(0);
    await switched.close();
    await writeFile(join(dir, 'sync-device.json'), JSON.stringify({
      url: 'https://fixture.invalid', token: randomBytes(24).toString('hex'), workspaceId: 'fixture-hub',
    }));
    expect((await post(sendBody, 'another-workspace')).status()).toBe(403);
    expect((await context.request.get(api + path)).status()).toBe(403);
    expect(calls).toHaveLength(5);
    expect(await db.task.findUnique({ where: { id: task.id } })).toEqual(task);
    expect(await db.agentRun.count()).toBe(0);
    expect(await db.orchestration.count()).toBe(0);
    expect(await db.libraryAnswer.count()).toBe(1);
  } finally {
    model.closeAllConnections();
    model.close();
    await stop(child);
    await db.$disconnect();
    await rm(dir, { recursive: true, force: true });
  }
});
