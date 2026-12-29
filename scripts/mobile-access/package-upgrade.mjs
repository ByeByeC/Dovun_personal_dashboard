// macOS only. Never opens the app or connects to the installed desktop.
// node --import tsx scripts/mobile-access/package-upgrade.mjs --app /private/tmp/.../Dovun.app --commit <40 hex> [--mobile|--mobile-recovery|--mobile-task|--capture|--first-task|--first-task-webkit]
// node scripts/mobile-access/package-upgrade.mjs --resources-only /private/tmp/.../Resources
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { once } from 'node:events';
import {
  cpSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, rmSync, statSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { expect } from '@playwright/test';
import { chromium, webkit } from 'playwright';
import { withDesktopSample } from '../../server/test/fixtures/desktop-upgrade.mjs';

const root = resolve(import.meta.dirname, '../..');
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const baseline = json(join(root, 'server/test/fixtures/desktop-upgrade-baseline.json'));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const session = '/api/v1/auth/session';
// This origin exists only inside Playwright. Even a request missed by interception
// hits a deny-all proxy. No socket is ever opened to this port.
const desktop = 'http://127.0.0.1:47317';
const [flag, path, label, commit, ...rest] = process.argv.slice(2);
const candidate = flag === '--app';
const mode = candidate ? 'candidate-resources' : 'resources-only-self-test';
const systemPath = '/usr/bin:/bin:/usr/sbin:/sbin';
let stage = 'arguments';

function temporaryInput(input) {
  assert.ok(typeof input === 'string' && isAbsolute(input) && resolve(input) === input);
  const match = /^(\/(?:private\/)?(?:tmp|var\/folders\/[\w-]+\/[\w-]+\/T))\/(.+\/.+)$/.exec(input);
  assert.ok(match && !/\/(?:Applications|Users|Library|Application Support)\//i.test(input));
  const base = realpathSync(match[1]);
  assert.match(base, /^\/private\/(?:tmp|var\/folders\/[\w-]+\/[\w-]+\/T)$/);
  let dir = base;
  for (const part of match[2].split('/')) {
    dir = join(dir, part);
    const info = lstatSync(dir);
    assert.ok(info.isDirectory() && info.uid === process.getuid());
  }
  return dir;
}

// Copy Resources alone, so the build tree's node_modules cannot fill gaps in the
// candidate. Do not follow links while copying. Allow internal npm bin links only.
function stageResources(source, scratch) {
  const destination = join(scratch, 'Resources');
  cpSync(source, destination, {
    recursive: true, verbatimSymlinks: true,
    filter(file) {
      const info = lstatSync(file);
      if (info.isSymbolicLink()) {
        const target = readlinkSync(file);
        assert.ok(!isAbsolute(target) && resolve(dirname(file), target).startsWith(source + sep));
      } else assert.ok(info.isDirectory() || info.isFile());
      return true;
    },
  });
  for (const entry of readdirSync(destination, { recursive: true, withFileTypes: true })) {
    if (entry.isSymbolicLink()) assert.ok(realpathSync(join(entry.parentPath, entry.name)).startsWith(destination + sep));
  }
  return destination;
}

const sandbox = '/usr/bin/sandbox-exec';
const policy = '(version 1)(allow default)(deny network-outbound)(deny file-read* (subpath "/Users"))' +
  '(deny file-write*)(allow file-write* (subpath (param "HOME")) (literal "/dev/null"))';
const isolated = (home, node, args, rules = policy) =>
  ['-D', 'HOME=' + home, '-p', rules, node, '--no-global-search-paths', ...args];

function prepare(input, scratch) {
  const env = { HOME: scratch, PATH: systemPath, TMPDIR: scratch, CHECKPOINT_DISABLE: '1' };
  const run = (exe, args) => execFileSync(exe, args, {
    env, cwd: scratch, timeout: 60_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const version = json(join(root, 'package.json')).version;
  let source = input, executable;
  if (candidate) {
    stage = 'candidate identity and local signature';
    assert.equal(basename(input), 'Dovun.app');
    const contents = join(input, 'Contents');
    const plist = join(contents, 'Info.plist');
    executable = join(contents, 'MacOS/dovun');
    source = join(contents, 'Resources');
    for (const file of [contents, plist, join(contents, 'MacOS'), executable, source]) {
      assert.ok(!lstatSync(file).isSymbolicLink());
    }
    const info = JSON.parse(run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist]));
    assert.equal(info.CFBundleExecutable, 'dovun');
    assert.equal(info.CFBundleIdentifier, 'app.dovun.desktop');
    assert.equal(info.CFBundleShortVersionString, version);
    assert.ok(statSync(executable).mode & 0o111);
    assert.match(run('/usr/bin/file', ['-b', executable]), /Mach-O.*arm64/);
    run('/usr/bin/codesign', ['--verify', '--deep', '--strict', input]);
    // This checks the named source revision, not provenance of the binary.
    const pkg = run('/usr/bin/git', ['--no-lazy-fetch', '-C', root, 'show', commit + ':package.json']);
    assert.equal(JSON.parse(pkg).version, version);
  } else assert.ok(/^resources$/i.test(basename(input)) && !/\.app\//i.test(input));

  stage = 'detached runtime';
  const resources = stageResources(source, scratch);
  const node = join(resources, 'node.exe'), server = join(resources, 'server'), client = join(resources, 'client');
  const pkg = json(join(server, 'package.json'));
  assert.equal(pkg.name, 'dovun-server');
  assert.equal(pkg.version, version);
  const entry = join(server, 'dist/index.js');
  for (const path of ['.env', 'prisma/.env', 'server/.env']) assert.ok(!existsSync(join(server, path)));
  for (const file of ['dist/db-migrate.js', 'prisma/schema.prisma', 'node_modules/prisma/build/index.js']) {
    assert.ok(statSync(join(server, file)).isFile());
  }
  const runtime = run(sandbox, isolated(scratch, node, ['-p', '[process.version,process.platform,process.arch].join("/")']));
  assert.equal(runtime, 'v22.13.0/darwin/arm64');
  const html = readFileSync(join(client, 'index.html'));
  const assets = [...html.toString().matchAll(/(?:src|href)="(\/assets\/index-[\w-]+\.(?:js|css))"/g)].map(m => m[1]);
  for (const ext of ['.js', '.css']) assert.ok(assets.some(path => path.endsWith(ext)));
  const hashes = Object.fromEntries(assets.map(path => [path, sha(readFileSync(join(client, path)))]));
  hashes['/'] = sha(html);
  console.log(JSON.stringify({
    mode, declaredSourceCommit: commit, version, runtime, platform: process.platform, arch: process.arch,
    executableSha256: executable && sha(readFileSync(executable)), entrySha256: sha(readFileSync(entry)), hashes,
  }));
  // The four existing baselines exercise idempotent migration. Separately require
  // the packaged migrator to create the entire schema without a pre-seeded DB.
  stage = 'fresh packaged migration';
  const data = mkdtempSync(join(scratch, 'fresh-'));
  const db = join(data, 'dovun.db');
  execFileSync(sandbox, isolated(data, node, [join(server, 'dist/db-migrate.js')]), {
    cwd: server, timeout: 60_000, stdio: 'pipe',
    env: { ...env, HOME: data, TMPDIR: data, DOVUN_PACKAGED: '1', DOVUN_DATA_DIR: data, DATABASE_URL: 'file:' + db },
  });
  console.log(JSON.stringify({ mode, freshMigrations: migrationHistory(data, server) }));
  return { node, server, client, entry, hashes, version };
}

function migrationHistory(data, server) {
  const directory = join(server, 'prisma/migrations');
  const names = readdirSync(directory).filter(file => /^\d+_/.test(file)).sort();
  assert.ok(names.length > 0);
  const db = new DatabaseSync(join(data, 'dovun.db'), { readOnly: true });
  try {
    const rows = db.prepare('SELECT migration_name, checksum FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name').all();
    assert.deepEqual(rows.map(row => row.migration_name), names);
    for (const row of rows) assert.ok(sha(readFileSync(join(directory, row.migration_name, 'migration.sql'))) === row.checksum);
    return rows.length;
  } finally { db.close(); }
}

async function listener() {
  for (let attempt = 0; attempt < 10; attempt++) {
    const socket = createServer(client => client.destroy()).listen(randomInt(49152, 65536), '127.0.0.1');
    try { await once(socket, 'listening'); return socket; }
    catch (error) { if (error.code !== 'EADDRINUSE') throw error; }
  }
  throw Error('No free ephemeral port');
}

// Like the shell, wait for the service's own readiness signal before sending any
// HTTP request. The only code loaded by this process is from the detached copy.
async function packaged(bundle, env, origin, check, mobile) {
  const home = env.HOME, data = join(home, 'Application Support', 'dovun');
  assert.ok(/^\/private\/tmp\/dovun-upgrade-[\w-]+$/.test(home) && home !== process.env.HOME);
  assert.equal(env.DOVUN_DATA_DIR, data);
  assert.equal(env.DATABASE_URL, 'file:' + join(data, 'dovun.db'));
  const socket = await listener();
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  assert.notEqual(port, 47317);
  const api = 'http://127.0.0.1:' + port;
  let rules = policy;
  if (mobile) {
    // Only this extra candidate run has a loopback signaling port and ICE.
    // Baselines, migrations and legacy checks still deny all outbound traffic.
    assert.ok(candidate && Number.isSafeInteger(mobile.port) && mobile.port > 1023 &&
      mobile.port <= 65535 && mobile.port !== 47317);
    assert.equal(mobile.entry, 'http://127.0.0.1:' + mobile.port + '/mobile.html');
    rules += '(allow network-outbound (remote tcp "localhost:' + mobile.port + '") (remote udp "localhost:*"))';
  }
  const child = spawn(sandbox, isolated(home, bundle.node, [bundle.entry], rules), {
    cwd: bundle.server,
    env: {
      ...env, PORT: String(port), CLIENT_ORIGIN: origin ?? api, PATH: systemPath,
      DOVUN_PACKAGED: '1', DOVUN_SERVER_MODE: '0', DOVUN_CONTAINER: '0', DOVUN_COORDINATOR_DISABLED: '1',
      ...(mobile && { DOVUN_MOBILE_WEB_URL: mobile.entry }),
      DOVUN_STATIC_DIR: bundle.client, DOVUN_RUNNER_DIR: join(data, 'runner'), AGENT_WORKSPACE_ROOT: join(data, 'workspace'),
    },
  });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  const tickets = [];
  let output = '';
  lines.on('line', line => { output += line + '\n'; });
  child.stderr.on('data', bytes => { output += bytes; });
  child.stdin.on('error', () => {}); // The correlated acknowledgement must still arrive.
  const expect = (line, ms) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(Error('Missing acknowledgement')), ms);
    const read = value => { if (value === line) finish(); };
    const exit = () => finish(Error('Early exit'));
    function finish(error) {
      clearTimeout(timer);
      lines.off('line', read);
      child.off('close', exit);
      if (error) reject(error);
      else resolve();
    }
    lines.on('line', read);
    child.once('close', exit);
  });
  async function issue() {
    const ticket = randomBytes(32).toString('hex');
    const id = tickets.push(ticket);
    const ready = expect('dovun-login-ready ' + id, 3000);
    child.stdin.write('dovun-login ' + id + ' ' + ticket + '\n');
    await ready;
    return ticket;
  }
  try {
    await expect('dovun-local-ready', 45_000);
    assert.ok(output.includes('API listening on ' + api + '\n') && output.includes('scheduling paused'));
    assert.ok(/\d+ migrations? found/.test(output));
    const info = (await (await fetch(api + '/api/v1/server/info', {
      redirect: 'error', signal: AbortSignal.timeout(5000),
    })).json()).data;
    assert.ok(info.mode === 'local' && info.version === bundle.version);
    await check({ api, issue });
  } finally {
    child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    const [code] = await closed;
    clearTimeout(timer);
    assert.equal(code, 0);
    assert.ok(!/owner-token=|bootstrapToken|dovun_session=|Open workspace:|Development login file:/i.test(output));
    assert.ok(tickets.every(ticket => !output.includes(ticket)));
  }
}

// Capture only an extra, disposable empty profile separate from upgrade checks.
// Never accept a workspace, a page URL or a screenshot location from the caller.
async function captureQuickStart(page, folder, language) {
  const zh = language === 'zh-CN';
  const capture = async name => {
    await page.evaluate(() => document.fonts.ready.then(() => {}));
    await page.waitForTimeout(450);
    assert.equal(await page.locator('input[type=password], [autocomplete="one-time-code"]').count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth ||
      /[a-f0-9]{32,}/i.test(document.body.innerText)), false);
    await page.screenshot({ path: join(folder, name + '-' + language + '.png'), animations: 'disabled' });
  };
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.evaluate(lang => {
    localStorage.setItem('dovun.language', lang);
    localStorage.setItem('dovun.theme', 'light');
    location.hash = '#/today';
  }, language);
  await page.reload({ waitUntil: 'domcontentloaded' });
  stage = 'first task ' + language;
  await page.getByRole('button', { name: zh ? '记下第一件事' : 'Add your first task', exact: true }).waitFor();
  await capture('today');
  await page.getByRole('button', { name: zh ? '跳过' : 'Skip', exact: true }).click();
  stage = 'capture ' + language;
  await page.getByRole('button', { name: zh ? '收集箱' : 'Inbox', exact: true }).click();
  const box = page.getByPlaceholder(zh ? '下一步要做什么？' : "What's next?");
  for (const title of (zh ? ['去图书馆还书', '给阳台的薄荷浇水', '整理读书笔记'] :
    ['Return books to the library', 'Water the mint on the balcony', 'Organize reading notes'])) {
    await box.fill(title);
    await box.press('Enter');
    await page.getByText(title, { exact: true }).first().waitFor();
  }
  await capture('inbox');
}

// Follow both READMEs without seeding a task or calling a write API. The DB
// check prevents a cached local row from masking a failed save or a duplicate.
async function firstTask(page, data, language, savedId, { entry, checkSearch }) {
  const zh = language === 'zh-CN';
  const title = zh ? '整理读书笔记' : 'Organize reading notes';
  const note = zh ? '摘录第三章的两个例子' : 'Copy two examples from chapter three';
  const button = (scope, name) => scope.getByRole('button', { name, exact: true });
  const detail = page.getByLabel(zh ? '详情' : 'Details', { exact: true });
  async function readNote(row) {
    await button(row, title).click();
    await expect(detail).toBeVisible();
    await expect.poll(() => detail.evaluate(el => el.value ?? el.innerText.trim())).toBe(note);
  }
  const tasks = () => {
    const db = new DatabaseSync(join(data, 'dovun.db'), { readOnly: true });
    try {
      return db.prepare('SELECT id, title, description, due_date, scheduled_start, scheduled_end FROM tasks').all();
    } finally { db.close(); }
  };
  if (savedId) {
    stage = language + ' reopen in Inbox';
    const row = page.getByTestId('task-row-' + savedId);
    await expect(row).toContainText(title);
    await readNote(row);
    if (checkSearch) {
      stage = language + ' find saved task by partial title';
      await button(page, zh ? '关闭工作侧栏' : 'Close work sidebar').click();
      await button(page, zh ? '搜索' : 'Search').click();
      const search = page.getByRole('textbox', { name: zh ? '搜索任务' : 'Search tasks', exact: true });
      // Make sure the visible row is filtered, not left over from the Inbox.
      await search.fill('dovun-no-match');
      await expect(row).toHaveCount(0);
      await search.fill(zh ? '读书笔记' : 'reading notes');
      await expect(row).toContainText(title);
      await readNote(row);
      assert.equal(tasks().length, 1);
    }
    return savedId;
  }
  stage = language + ' create in ' + entry;
  if (entry === 'today') {
    await button(page, zh ? '记下第一件事' : 'Add your first task').click();
    const dialog = page.getByRole('dialog', { name: zh ? '新建今天的任务' : 'New task for today' });
    const input = dialog.getByRole('textbox', { name: zh ? '任务名称' : 'Task name', exact: true });
    await expect(input).toBeFocused();
    await input.fill(title);
    await button(dialog, zh ? '添加任务' : 'Add task').click();
    await expect(dialog).toHaveCount(0);
    await expect(button(page, zh ? '记下第一件事' : 'Add your first task')).toHaveCount(0);
  } else {
    const box = page.getByPlaceholder(zh ? '下一步要做什么？' : "What's next?");
    await box.fill(title);
    await box.press('Enter');
  }
  await expect.poll(tasks).toMatchObject([{ title }]);
  const [{ id }] = tasks();
  const row = page.getByTestId('task-row-' + id);
  await expect(row).toContainText(title);
  await button(row, title).click();
  stage = language + ' save note';
  await expect(page.getByText(zh ? '添加详情' : 'Add details', { exact: true })).toBeVisible();
  await detail.click();
  await expect(detail).toBeFocused();
  await page.keyboard.insertText(note);
  if (checkSearch) {
    stage = language + ' show save status in ' + entry;
    await expect(page.getByRole('status').filter({ hasText: zh ? /^已保存$/ : /^Saved$/ })).toBeVisible();
  }
  await expect.poll(tasks).toMatchObject([{ id, title, description: note }]);
  stage = language + ' schedule for today';
  const today = zh ? '今天' : 'Today';
  if (entry === 'inbox') {
    await button(page, zh ? '安排时间' : 'Schedule').click();
    const mode = page.getByRole('combobox', { name: zh ? '安排方式' : 'Schedule', exact: true });
    await mode.selectOption({ label: zh ? '全天' : 'All day' });
    const fields = page.locator('fieldset').filter({ has: mode });
    await button(fields, today).click();
    await button(page, zh ? '保存安排' : 'Save schedule').click();
  }
  const date = await page.evaluate(() => {
    const now = new Date();
    return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, '0')).join('-');
  });
  await expect.poll(tasks).toMatchObject([{ id, title, description: note, due_date: date, scheduled_start: null, scheduled_end: null }]);
  stage = language + ' read note in Today';
  await button(page, zh ? '关闭工作侧栏' : 'Close work sidebar').click();
  if (entry === 'today') await button(page, zh ? '收集箱' : 'Inbox').click();
  await button(page, today).click();
  await expect(page).toHaveURL(/#\/today/);
  await expect(row).toContainText(title);
  await readNote(row);
  return id;
}

async function exercise(bundle, sample, profile, { capture, mobile, language, engine = chromium, entry = 'inbox' } = {}) {
  const { env, inspect, data } = sample;
  const before = inspect();
  assert.deepEqual(before.summary, baseline[profile]);
  const deny = await listener();
  let browser;
  try {
    const proxy = 'http://127.0.0.1:' + deny.address().port;
    stage = engine.name() + ' isolated browser';
    browser = await engine.launch({
      env: { HOME: env.HOME, PATH: systemPath, TMPDIR: env.HOME },
      args: engine === webkit ? ['--proxy=' + proxy] :
        ['--proxy-server=' + proxy, '--proxy-bypass-list=<-loopback>', '--disable-background-networking'],
    });
    const context = await browser.newContext({ locale: language ?? 'zh-CN', serviceWorkers: 'block' });
    await context.route('**/*', route => route.abort());
    let savedId, savedState;
    let registrations = 0, exchanges = 0;
    async function visit({ api, issue }, restart, returning = false) {
      let ticket;
      let unauthorizedReads = 0;
      const assets = new Set();
      const page = await context.newPage();
      page.setDefaultTimeout(12_000);
      await page.route('**/*', async route => {
        const req = route.request(), url = new URL(req.url());
        if (url.origin !== desktop || req.resourceType() === 'eventsource') return route.abort();
        if (url.pathname === session && req.method() === 'POST') exchanges++;
        try {
          const response = await route.fetch({ url: api + url.pathname + url.search, maxRedirects: 0, timeout: 8000 });
          if (response.status() === 401 && req.method() === 'GET') unauthorizedReads++;
          if (Object.hasOwn(bundle.hashes, url.pathname) && sha(await response.body()) === bundle.hashes[url.pathname]) {
            assets.add(url.pathname);
          }
          return await route.fulfill({ response });
        } catch { await route.abort().catch(() => {}); }
      });
      await page.exposeFunction('issueTicket', async command => {
        assert.equal(command, 'desktop_session_ticket');
        registrations++;
        ticket = await issue();
        return ticket;
      });
      await page.addInitScript(() => { window.__TAURI__ = { core: { invoke: window.issueTicket } }; });
      async function get(path) {
        const response = await context.request.get(api + path, { maxRedirects: 0, timeout: 5000 });
        assert.equal(response.status(), 200);
        return (await response.json()).data;
      }
      async function ready(expected) {
        const inbox = page.getByRole('button', { name: language === 'en' ? 'Inbox' : '收集箱', exact: true });
        await inbox.waitFor();
        assert.equal(await page.locator('input[type=password]').count(), 0);
        assert.equal(registrations, expected);
        assert.equal(exchanges, expected);
        const login = await get(session);
        assert.ok(login.authenticated && login.actor.kind === 'user' && login.csrfToken);
        if (ticket) {
          const replay = await fetch(api + session, {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
            headers: { origin: desktop, 'content-type': 'application/json' },
            body: JSON.stringify({ bootstrapToken: ticket }),
          });
          assert.equal(replay.status, 401);
          assert.ok(!replay.headers.has('set-cookie'));
          assert.ok(await page.evaluate(secret => [location.href, document.body.innerHTML, JSON.stringify(localStorage),
            JSON.stringify(sessionStorage)].every(value => !value.includes(secret)), ticket));
          ticket = undefined;
        }
        const sync = await get('/api/v1/sync/status');
        assert.ok(sync.bound === before.summary.bound && sync.baselineReady === before.summary.baselineReady &&
          sync.appliedHubSeq === before.summary.hubSeq && sync.pending === before.summary.pending);
        const access = await get('/api/v1/desktop/mobile-access');
        // The stock desktop offers pairing before its first opt-in. A bound
        // profile stays on its Hub and gets no public workspace address.
        const bound = profile === 'hub';
        assert.equal(access.mode, bound ? 'hub' : 'local');
        if (bound) assert.equal(access.entryUrl, undefined);
        else if (!mobile || !restart) {
          assert.equal(access.workspaceMode, true);
          assert.equal(access.entryUrl, 'https://wwa.cby.red/');
        }
        if (returning) mobile.checkGrant(access);
        else assert.ok(!access.enabled && !access.devices.length && !access.invite);
        if (language && !mobile && !restart) {
          stage = language + ' first screen on launch';
          const create = page.getByRole('button', { name: language === 'en' ? 'Add your first task' : '记下第一件事', exact: true });
          await expect(create).toBeVisible();
          await expect(create).toBeInViewport();
          if (entry === 'today') return;
          await page.getByRole('button', { name: language === 'en' ? 'Skip' : '跳过', exact: true }).click();
          await expect(create).toHaveCount(0);
        }
        await inbox.click();
        if (profile !== 'empty') await page.getByText('核对清单', { exact: true }).first().waitFor();
      }
      stage = profile + (restart ? ' restore previous session' : ' first login');
      assert.equal((await get(session)).authenticated, restart);
      await page.goto(desktop + '/?launcher=1', { waitUntil: 'domcontentloaded' });
      await ready(returning ? 2 : 1);
      assert.deepEqual([...assets].sort(), Object.keys(bundle.hashes).sort());
      if (returning) {
        await mobile.resume(page, () => get('/api/v1/desktop/mobile-access'));
        await page.close();
        return;
      }
      if (language) {
        assert.equal(Boolean(savedId), restart);
        savedId = await firstTask(page, data, language, savedId, { entry, checkSearch: !mobile });
      }
      if (restart) {
        // Closing the old document first prevents its background reads from
        // starting a competing login while the next document is opening.
        stage = profile + ' reopen after loss of cookies';
        await page.goto('about:blank');
        await context.clearCookies();
        assert.equal((await get(session)).authenticated, false);
        await page.goto(desktop + '/?launcher=1', { waitUntil: 'domcontentloaded' });
        await ready(2);
        if (profile === 'empty' && !language && !mobile) {
          stage = 'recover in open window after unauthorized read';
          const beforeExpiry = unauthorizedReads;
          // Keep this document alive. The actual settings page requests the
          // protected API and SessionGate must recover without a reload.
          const [response] = await Promise.all([
            page.waitForResponse(r => new URL(r.url()).pathname === session && r.request().method() === 'POST'),
            (async () => {
              await context.clearCookies();
              await page.evaluate(() => { location.hash = '/settings/mobile-access'; });
            })(),
          ]);
          assert.ok(response.ok() && unauthorizedReads > beforeExpiry);
          await page.getByRole('button', { name: '开启并显示二维码', exact: true }).waitFor();
          assert.equal(await page.locator('[aria-label="手机配对二维码"]').count(), 0);
          await page.evaluate(() => { location.hash = '/today'; });
          await ready(3);
          stage = 'reload after in-place recovery';
          await page.reload({ waitUntil: 'domcontentloaded' });
          await ready(3);
          console.log(JSON.stringify({ inPlaceRecovery: true, reloadReusedSession: true }));
        }
      }
      if (capture) await captureQuickStart(page, capture.folder, capture.language);
      if (mobile && restart) {
        return mobile.verify(page, () => get('/api/v1/desktop/mobile-access'),
          step => { stage = 'candidate mobile ' + step; }, { data, id: savedId });
      }
      await page.close();
    }

    for (const restart of [false, true]) {
      stage = profile + (restart ? ' restart' : ' start');
      await packaged(bundle, env, desktop, desktopServer => visit(desktopServer, restart), restart ? mobile : undefined);
      if (capture) return;
      stage = profile + ' verify persisted data';
      const after = inspect();
      if (language && !restart) {
        assert.deepEqual(after.summary, { ...before.summary, tasks: 1 });
        savedState = after;
      } else if (mobile?.offline) {
        assert.equal(savedState.summary.localIdentity, false);
        assert.deepEqual(after.summary, { ...savedState.summary, localIdentity: true });
        assert.equal(after.beforeIdentity, savedState.witness);
        savedState = after;
      } else {
        const expected = savedState ?? before;
        assert.deepEqual(after.summary, expected.summary);
        assert.ok(after.witness === expected.witness);
      }
    }
    if (mobile?.offline) {
      // The second process has exited. No write or receipt can be accepted
      // until a new process is started on the same disposable database.
      await mobile.offline();
      assert.deepEqual(inspect(), savedState);
      await packaged(bundle, env, desktop, server => visit(server, true, true), mobile);
      stage = 'verify restored candidate task and receipt';
      mobile.checkSaved();
      assert.deepEqual(inspect().summary, { ...savedState.summary, completed: 1 });
    }
    const migrations = migrationHistory(data, bundle.server);
    console.log(JSON.stringify({
      mode, profile, [engine.name()]: browser.version(), migrations, ...(savedState ?? before).summary,
      ...(mobile?.offline && { completed: 1, confirmedOfflineTask: true, singleReceipt: true }),
      ...(language && { language, firstTaskReopened: true, nativeShellLaunched: false }),
      ...(language && !mobile && { entry, firstScreen: true, savedMessage: true, partialTitleSearch: true }),
      existingIdentityPreserved: profile === 'empty' ? null : true,
      contentAndSettingsPreserved: true, sessionRestored: true, recoveredAfterCookieLoss: true, replayDenied: true,
    }));
  } finally {
    await browser?.close();
    deny.close();
  }
}

async function main() {
  assert.ok(process.platform === 'darwin' && process.arch === 'arm64');
  const capture = candidate && rest.length === 1 && rest[0] === '--capture';
  const recovery = candidate && rest.length === 1 && rest[0] === '--mobile-recovery';
  const mobile = recovery || (candidate && rest.length === 1 && rest[0] === '--mobile');
  const task = candidate && rest.length === 1 && rest[0] === '--mobile-task';
  const onboarding = candidate && rest.length === 1 && ['--first-task', '--first-task-webkit'].includes(rest[0]);
  assert.ok((!rest.length || capture || mobile || task || onboarding) && (candidate
    ? label === '--commit' && /^[0-9a-f]{40}$/.test(commit)
    : flag === '--resources-only' && !label && !commit));
  stage = 'temporary input only';
  const input = temporaryInput(path);
  // Do not inherit a TMPDIR pointing at an application or an existing user home.
  process.env.TMPDIR = '/private/tmp';
  const scratch = mkdtempSync('/private/tmp/dovun-resources-');
  try {
    const bundle = prepare(input, scratch);
    if (onboarding) {
      const engine = rest[0] === '--first-task-webkit' ? webkit : chromium;
      for (const entry of ['today', 'inbox']) {
        for (const language of ['zh-CN', 'en']) {
          await withDesktopSample('empty', sample => exercise(bundle, sample, 'empty', { language, engine, entry }));
        }
      }
      return;
    }
    if (mobile || task) {
      stage = 'isolated mobile site';
      const { withCandidatePhone } = await import('./candidate-phone.mjs');
      const profile = task ? 'empty' : 'documents';
      // Only a declared historical revision may use the old permissions UI.
      // A missing confirm button on the current candidate must fail the check.
      const source = execFileSync('/usr/bin/git', ['--no-lazy-fetch', '-C', root, 'show',
        commit + ':server/src/mobile-access/authority.ts'], { timeout: 10_000, encoding: 'utf8' });
      const historical = !source.includes('approveFull');
      const compiled = readFileSync(join(bundle.server, 'dist/mobile-access/authority.js'), 'utf8');
      assert.equal(compiled.includes('approveFull'), !historical, 'Bundle pairing API differs from declared revision');
      await withCandidatePhone(scratch, phone => withDesktopSample(profile, sample =>
        exercise(bundle, sample, profile, { mobile: phone, ...(task && { language: 'zh-CN' }) })),
        { task, recovery, historical });
      console.log(JSON.stringify({ mode, mobile: true, passed: true, nativeShellLaunched: false }));
      return;
    }
    if (capture) {
      const folder = mkdtempSync('/private/tmp/dovun-quick-start-');
      try {
        for (const language of ['zh-CN', 'en']) {
          await withDesktopSample('empty', sample => exercise(bundle, sample, 'empty', { capture: { language, folder } }));
        }
        console.log(JSON.stringify({ screenshots: folder }));
      } catch (error) { rmSync(folder, { recursive: true, force: true }); throw error; }
    }
    for (const profile of ['empty', 'documents', 'hub', 'executor']) {
      stage = profile + ' baseline';
      await withDesktopSample(profile, sample => exercise(bundle, sample, profile));
    }
    stage = 'pinned legacy login component and shell reader';
    const { checkLegacy } = await import('./legacy-check.mjs');
    await checkLegacy((env, origin, check) => packaged(bundle, env, origin, check));
    console.log(JSON.stringify({ mode, profiles: 4, legacy: 'v0.6.0', passed: true, nativeShellLaunched: false }));
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

// Child errors can carry private state, including request bodies. Keep failure
// diagnostics scoped to the phase, error code and the location in this script.
try { await main(); }
catch (error) {
  const at = /package-upgrade\.mjs:(\d+)/.exec(error.stack || '')?.[1];
  console.error(JSON.stringify({ mode, stage, code: error.code ?? error.name, at, passed: false }));
  process.exitCode = 1;
}
