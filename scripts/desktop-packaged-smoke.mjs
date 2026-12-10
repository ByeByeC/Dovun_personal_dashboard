import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { cp, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { sha256 } from './workflow/delivery-receipt.mjs';

const execute = promisify(execFile);
const port = 47317;
const origin = `http://127.0.0.1:${port}`;
const delay = ms => new Promise(resolveDelay => setTimeout(resolveDelay, ms));

async function plist(app) {
  const { stdout } = await execute('plutil', ['-convert', 'json', '-o', '-', resolve(app, 'Contents/Info.plist')]);
  const value = JSON.parse(stdout);
  if (value.CFBundleIdentifier !== 'app.dovun.desktop' || typeof value.CFBundleExecutable !== 'string' || typeof value.CFBundleShortVersionString !== 'string') {
    throw new Error('Packaged app identity is invalid');
  }
  return value;
}

async function fileSha256(path) {
  const info = await stat(path);
  if (!info.isFile()) throw new Error(`Expected a regular file: ${path}`);
  return sha256(await readFile(path));
}

async function assertPortFree() {
  const probe = createServer();
  await new Promise((resolveListen, reject) => {
    probe.once('error', () => reject(new Error(`Packaged smoke requires an unused isolated port ${port}`)));
    probe.listen(port, '127.0.0.1', resolveListen);
  });
  await new Promise(resolveClose => probe.close(resolveClose));
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const exited = new Promise(resolveExit => child.once('exit', resolveExit));
  try { process.kill(-child.pid, 'SIGTERM'); } catch { return; }
  const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 5_000);
  await exited;
  clearTimeout(timer);
}

async function waitForLocalApp(child, version) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode) throw new Error('Packaged app exited before its synthetic workspace was ready');
    const response = await fetch(`${origin}/api/v1/server/info`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
    if (response?.ok) {
      const { data } = await response.json();
      if (data?.mode !== 'local' || data.version !== version) throw new Error('Local packaged service does not match the DMG app');
      const shell = await fetch(origin, { signal: AbortSignal.timeout(5000) });
      if (!shell.ok || !shell.headers.get('content-type')?.includes('text/html')) throw new Error('Packaged app shell is unavailable');
      await shell.text();
      return;
    }
    await delay(200);
  }
  throw new Error('Packaged app startup timed out');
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
  return fetch(`${origin}${path}`, {
    ...init,
    signal: AbortSignal.timeout(10_000),
    headers: { 'content-type': 'application/json', origin, cookie: session.cookie, 'x-csrf-token': session.csrf },
  });
}

export async function runPackagedMacSmoke({ app, dmg }) {
  if (process.platform !== 'darwin') throw new Error('Packaged macOS smoke requires a macOS runner');
  if (!(await stat(app)).isDirectory() || !(await stat(dmg)).isFile()) throw new Error('Release requires the built .app and .dmg');
  const sourceInfo = await plist(app);
  const work = await mkdtemp(resolve(tmpdir(), 'dovun-packaged-smoke-'));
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
    await cp(mountedApp, runnable, { recursive: true });
    await execute('hdiutil', ['detach', mount]);
    attached = false;
    await assertPortFree();

    const launch = async () => {
      child = spawn(resolve(runnable, 'Contents/MacOS', executable), [], {
        detached: true,
        stdio: 'ignore',
        cwd: work,
        env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, CFFIXED_USER_HOME: home, TMPDIR: temp,
          DOVUN_DATA_DIR: data, DOVUN_COORDINATOR_DISABLED: '1' },
      });
      await once(child, 'spawn');
      await waitForLocalApp(child, sourceInfo.CFBundleShortVersionString);
    };

    await launch();
    const session = await seedSyntheticSession(data);
    const created = await api(session, '/api/tasks', { method: 'POST', body: JSON.stringify({ title: '合成旧数据：重启后读取' }) });
    if (!created.ok) throw new Error(`Packaged app could not create synthetic old data: ${created.status}`);
    await stop(child); child = undefined;
    await assertPortFree();

    await launch();
    const tasks = await api(session, '/api/tasks?inbox=true');
    const body = await tasks.json();
    if (!tasks.ok || !body.data?.some(task => task.title === '合成旧数据：重启后读取')) throw new Error('Packaged app could not read synthetic old data after restart');
    await stop(child); child = undefined;
    return { bundleIdentifier: sourceInfo.CFBundleIdentifier, version: sourceInfo.CFBundleShortVersionString, appExecutableSha256, syntheticOldDataRead: true };
  } finally {
    await stop(child);
    if (attached) await execute('hdiutil', ['detach', mount]).catch(() => {});
    await rm(work, { recursive: true, force: true });
  }
}
