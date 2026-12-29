import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { sha256 } from './workflow/delivery-receipt.mjs';

const execute = promisify(execFile);
const port = 47317;
const origin = `http://127.0.0.1:${port}`;
const delay = ms => new Promise(resolveDelay => setTimeout(resolveDelay, ms));
let client;

// The packaged app keeps keep-alive sockets open. Close the test's own sockets
// before stopping it so the isolated port does not retain server-side TIME_WAIT
// state. The app is the only process this test stops.
function localFetch(path, init = {}) {
  const url = path.startsWith('http') ? path : `${origin}${path}`;
  const timeout = init.timeout ?? 10_000;
  return new Promise((resolveRequest, rejectRequest) => {
    const request = http.request(url, {
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      agent: client,
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const body = Buffer.concat(chunks);
        resolveRequest({
          ok: response.statusCode >= 200 && response.statusCode < 300,
          status: response.statusCode,
          headers: response.headers,
          text: async () => body.toString('utf8'),
          json: async () => JSON.parse(body.toString('utf8')),
        });
      });
    });
    request.setTimeout(timeout, () => request.destroy(new Error(`Local request timed out: ${path}`)));
    request.on('error', rejectRequest);
    if (init.body !== undefined) request.write(init.body);
    request.end();
  });
}

async function probePort() {
  const probe = createServer();
  try {
    await new Promise((resolveListen, rejectListen) => {
      probe.once('error', error => {
        if (error.code === 'EADDRINUSE') resolveListen(false);
        else rejectListen(error);
      });
      probe.listen(port, '127.0.0.1', resolveListen);
    });
    return probe.listening;
  } finally {
    if (probe.listening) await new Promise(resolveClose => probe.close(resolveClose));
  }
}

export async function assertPortFree({ probe = probePort } = {}) {
  // Never terminate an unknown listener: the first launch requires this port free.
  if (!(await probe())) throw new Error(`Packaged smoke requires an unused isolated port ${port}`);
}

export async function waitForPortFree({ probe = probePort, attempts = 200, intervalMs = 50, sleep = delay } = {}) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (await probe()) return;
    if (attempt + 1 < attempts) await sleep(intervalMs);
  }
  throw new Error(`Packaged smoke port ${port} did not become free after ${attempts} attempts`);
}

async function plist(app) {
  const { stdout } = await execute('plutil', ['-convert', 'json', '-o', '-', resolve(app, 'Contents/Info.plist')]);
  const value = JSON.parse(stdout);
  if (value.CFBundleIdentifier !== 'app.dovun.desktop' || value.CFBundleExecutable !== 'dovun' || typeof value.CFBundleShortVersionString !== 'string') {
    throw new Error('Packaged app identity is invalid');
  }
  return value;
}

async function fileSha256(path) {
  const info = await stat(path);
  if (!info.isFile()) throw new Error(`Expected a regular file: ${path}`);
  return sha256(await readFile(path));
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const exited = new Promise(resolveExit => child.once('exit', resolveExit));
  try { process.kill(-child.pid, 'SIGTERM'); } catch { return; }
  const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 5_000);
  await exited;
  clearTimeout(timer);
}

function closeClient() {
  client?.destroy();
  client = undefined;
}

async function waitForLocalApp(child, version) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode) throw new Error('Packaged app exited before its synthetic workspace was ready');
    const response = await localFetch('/api/v1/server/info', { timeout: 1000 }).catch(() => null);
    if (response?.ok) {
      const { data } = await response.json();
      if (data?.mode !== 'local' || data.version !== version) throw new Error('Local packaged service does not match the DMG app');
      const shell = await localFetch('/', { timeout: 5000 });
      if (!shell.ok || !String(shell.headers['content-type'] ?? '').includes('text/html')) throw new Error('Packaged app shell is unavailable');
      await shell.text();
      return;
    }
    await delay(200);
  }
  throw new Error('Packaged app startup timed out');
}

// The independent HTTP probe cannot prove that Tauri can actually sign in.
// Require a new WebView session before provisioning the probe on each boot.
async function waitForWindowLogin(child, data) {
  const { DatabaseSync } = await import('node:sqlite');
  const database = new DatabaseSync(resolve(data, 'dovun.db'), { readOnly: true });
  try {
    database.exec('PRAGMA busy_timeout = 2500');
    const count = database.prepare('SELECT COUNT(*) AS n FROM LocalSession WHERE expiresAt > ?');
    for (const end = Date.now() + 30_000; Date.now() < end; await delay(200)) {
      if (child.exitCode !== null || child.signalCode) break;
      if (count.get(new Date().toISOString()).n === 1) return;
    }
    throw new Error('Packaged desktop window did not sign in automatically');
  } finally { database.close(); }
}

async function expireTestSessions(data) {
  // Only the disposable database created by this smoke run, with the app stopped.
  const { DatabaseSync } = await import('node:sqlite');
  const database = new DatabaseSync(resolve(data, 'dovun.db'));
  try {
    const result = database.prepare('UPDATE LocalSession SET expiresAt = ? WHERE expiresAt > ?')
      .run('2000-01-01T00:00:00.000Z', new Date().toISOString());
    if (result.changes !== 2) throw new Error('Expected a desktop session and a separate HTTP probe');
  } finally { database.close(); }
}

async function seedSyntheticSession(data) {
  // The actual WebView owns its one-time bootstrap. Seed the isolated database for
  // the independent HTTP probe, then exercise the shipped owner's session checks.
  const { DatabaseSync } = await import('node:sqlite');
  const token = randomBytes(32).toString('hex');
  const csrf = sha256(`csrf:${token}`);
  const database = new DatabaseSync(resolve(data, 'dovun.db'));
  try {
    database.exec('PRAGMA busy_timeout = 5000');
    database.prepare('INSERT INTO "LocalSession" (id, tokenHash, csrfHash, expiresAt, createdAt) VALUES (?, ?, ?, ?, ?)')
      .run(randomUUID(), sha256(token), sha256(csrf), new Date(Date.now() + 60 * 60_000).toISOString(), new Date().toISOString());
  } finally {
    database.close();
  }
  return { cookie: `dovun_session=${token}`, csrf };
}

function api(session, path, init = {}) {
  return localFetch(path, {
    ...init,
    timeout: 10_000,
    headers: { 'content-type': 'application/json', origin, cookie: session.cookie, 'x-csrf-token': session.csrf },
  });
}

export async function runPackagedMacSmoke({ app, dmg }) {
  if (process.platform !== 'darwin') throw new Error('Packaged macOS smoke requires a macOS runner');
  if (!(await stat(app)).isDirectory() || !(await stat(dmg)).isFile()) throw new Error('Release requires the built .app and .dmg');
  const sourceInfo = await plist(app);
  // On macOS /var can point to /private/var. Tauri rejects a launch path
  // containing a symlink before it can locate the bundled profile helper.
  const work = await mkdtemp(resolve(await realpath(tmpdir()), 'dovun-packaged-smoke-'));
  const mount = resolve(work, 'dmg');
  const home = resolve(work, 'home');
  const data = resolve(work, 'data');
  const temp = resolve(work, 'tmp');
  await mkdir(mount); await mkdir(home); await mkdir(data); await mkdir(temp);
  let child;
  let attached = false;
  try {
    await execute('hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, dmg]);
    attached = true;
    const mountedApp = resolve(mount, 'Dovun.app');
    const mountedInfo = await plist(mountedApp);
    if (JSON.stringify(sourceInfo) !== JSON.stringify(mountedInfo)) throw new Error('DMG app identity differs from the built app');
    const executable = sourceInfo.CFBundleExecutable;
    const appExecutableSha256 = await fileSha256(resolve(app, 'Contents/MacOS', executable));
    if (appExecutableSha256 !== await fileSha256(resolve(mountedApp, 'Contents/MacOS', executable))) throw new Error('DMG app executable differs from the built app');
    const runnable = resolve(work, 'Dovun.app');
    await execute('/usr/bin/ditto', [mountedApp, runnable]);
    await execute('/usr/bin/codesign', ['--verify', '--deep', '--strict', runnable]);
    await execute('hdiutil', ['detach', mount]);
    attached = false;
    await assertPortFree();

    const launch = async () => {
      client = new http.Agent({ keepAlive: true });
      child = spawn(resolve(runnable, 'Contents/MacOS', executable), [], {
        detached: true,
        stdio: 'ignore',
        cwd: work,
        env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, CFFIXED_USER_HOME: home, TMPDIR: temp,
          DOVUN_DATA_DIR: data, DOVUN_COORDINATOR_DISABLED: '1' },
      });
      await once(child, 'spawn');
      await waitForLocalApp(child, sourceInfo.CFBundleShortVersionString);
      await waitForWindowLogin(child, data);
    };

    await launch();
    const session = await seedSyntheticSession(data);
    const created = await api(session, '/api/tasks', { method: 'POST', body: JSON.stringify({ title: '合成旧数据：重启后读取' }) });
    if (!created.ok) throw new Error(`Packaged app could not create synthetic old data: ${created.status}`);
    await created.text();
    closeClient();
    await stop(child); child = undefined;
    await waitForPortFree();
    await expireTestSessions(data);

    await launch();
    const denied = await api(session, '/api/tasks?inbox=true');
    if (denied.status !== 401) throw new Error('An expired session could still read the workspace');
    const tasks = await api(await seedSyntheticSession(data), '/api/tasks?inbox=true');
    const body = await tasks.json();
    if (!tasks.ok || !body.data?.some(task => task.title === '合成旧数据：重启后读取')) throw new Error('Packaged app could not read synthetic old data after restart');
    closeClient();
    await stop(child); child = undefined;
    await waitForPortFree();
    return { bundleIdentifier: sourceInfo.CFBundleIdentifier, version: sourceInfo.CFBundleShortVersionString,
      appExecutableSha256, nativeLogin: true, expiredLoginRecovered: true, syntheticOldDataRead: true };
  } finally {
    closeClient();
    await stop(child);
    if (attached) await execute('hdiutil', ['detach', mount]).catch(() => {});
    await rm(work, { recursive: true, force: true });
  }
}
