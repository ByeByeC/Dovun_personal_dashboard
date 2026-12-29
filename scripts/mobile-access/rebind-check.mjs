// node scripts/mobile-access/rebind-check.mjs
// Only disposable migrated samples. Never accept an existing database or a remote URL.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { withDesktopServer } from '../../server/test/fixtures/desktop-server.mjs';
import { withDesktopSample } from '../../server/test/fixtures/desktop-upgrade.mjs';
import { fingerprint, reconcile } from '../reconcile-workspaces.mjs';

const host = '127.0.0.1';
const entry = fileURLToPath(new URL('../../server/src/index.ts', import.meta.url));
const paused = { DOVUN_COORDINATOR_DISABLED: '1' };

function readDb(path, query) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return query(db); } finally { db.close(); }
}

function inventory(path) {
  return readDb(path, db => {
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    return {
      ...fingerprint(db),
      documents: db.prepare('SELECT * FROM Material ORDER BY id').all(),
      versions: db.prepare('SELECT * FROM MaterialVersion ORDER BY materialId, revision').all(),
      links: db.prepare('SELECT * FROM MaterialTaskLink ORDER BY materialId, taskId').all(),
    };
  });
}

function localSettings(path) {
  return readDb(path, db => ({
    workspace: db.prepare("SELECT workspace_id FROM sync_workspace WHERE id='workspace'").get().workspace_id,
    review: db.prepare('SELECT id, revision, enabled FROM ReviewRule ORDER BY id').all(),
    memory: db.prepare('SELECT id, revision, enabled FROM AutoMemoryScope ORDER BY id').all(),
  }));
}

function tasks(path) {
  return readDb(path, db => db.prepare('SELECT id, title, description, status, completed_at FROM tasks ORDER BY id').all());
}

async function session(url, login) {
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const headers = { origin: url, 'content-type': 'application/json' };
  async function request(path, body, { expected = 200, code, method = body ? 'POST' : 'GET' } = {}) {
    const response = await fetch(url + path, {
      method, headers, redirect: 'error', signal: AbortSignal.timeout(30_000),
      ...(body && { body: JSON.stringify(body) }),
    });
    const payload = await response.json();
    const route = path.split('/').slice(0, 5).join('/');
    assert.equal(response.status, expected, route + ' returned ' + response.status + ' ' + (payload.code ?? ''));
    if (code) assert.equal(payload.code, code);
    if (path === '/api/v1/auth/session') {
      headers.cookie = response.headers.get('set-cookie').split(';')[0];
      headers['x-csrf-token'] = payload.data.csrfToken;
    }
    return payload.data;
  }
  await request('/api/v1/auth/session', login);
  return request;
}

async function reservePort() {
  const socket = createServer().listen(0, host);
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  assert.notEqual(port, 47317);
  return port;
}

async function withHub(env, port, check) {
  const url = 'http://' + host + ':' + port;
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), entry], {
    cwd: env.HOME, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, ...paused, PORT: String(port), DOVUN_SERVER_MODE: '1', DOVUN_BIND_HOST: host,
      DOVUN_PUBLIC_URL: url, CLIENT_ORIGIN: url },
  });
  const closed = once(child, 'close');
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Hub startup timed out')), 30_000);
      lines.on('line', line => {
        if (line === 'API listening on ' + url) { clearTimeout(timer); resolve(); }
      });
      closed.then(() => { clearTimeout(timer); reject(Error('Hub stopped before readiness')); });
    });
    const ownerKey = readFileSync(join(env.DOVUN_DATA_DIR, 'owner-key'), 'utf8').trim();
    const hub = await session(url, { ownerKey });
    assert.equal((await hub('/api/v1/sync/status')).mode, 'server');
    await check(hub, url);
  } finally {
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    await closed;
    clearTimeout(timer);
  }
}

function withDesktop(env, check) {
  return withDesktopServer({ ...env, ...paused }, null, async ({ api, issue }) => {
    const desk = await session(api, { bootstrapToken: await issue() });
    assert.equal((await desk('/api/v1/sync/status')).mode, 'local');
    await check(desk);
  });
}

async function checkDocument(get, sample) {
  const path = '/api/v1/library/resources/' + encodeURIComponent(sample.documents[0].id);
  for (const [i, original] of sample.versions.entries()) {
    const doc = await get(path + '?revision=' + original.revision);
    assert.equal(doc.currentRevision, 2);
    assert.equal(doc.revision, i + 1);
    assert.equal(doc.content, ['第一版', '第二版'][i]);
    assert.equal(doc.contentHash, original.contentHash);
  }
}

// Keep the positive case intact. The same desktop snapshot in a third disposable
// home gets a new version after the history fingerprint was already imported.
async function checkStaleSnapshot(source, sample, hub, binding) {
  await withDesktopSample('empty', async changed => {
    const file = join(changed.env.HOME, 'changed.db');
    readDb(source, db => db.prepare('VACUUM INTO ?').run(file));
    const env = { ...changed.env, DATABASE_URL: 'file:' + file.replaceAll('\\', '/') };
    await withDesktop(env, async desk => {
      const path = '/api/v1/library/resources/' + encodeURIComponent(sample.documents[0].id);
      await desk(path + '/content', {
        requestId: randomUUID(), expectedRevision: 2, format: 'markdown', content: '备份后的第三版',
      }, { method: 'PUT' });
      const latest = inventory(file);
      assert.notEqual(latest.fingerprint, sample.fingerprint);
      assert.equal(latest.versions.length, 3);
      assert.equal((await hub('/api/v1/sync/imports/' + latest.fingerprint)).imported, false);
      await desk('/api/v1/sync/bind', binding, { expected: 409, code: 'HISTORY_NOT_IMPORTED' });
      assert.equal((await desk('/api/v1/sync/status')).bound, false);
      assert.equal(existsSync(join(changed.data, 'sync-device.json')), false);
      assert.equal((await desk(path)).content, '备份后的第三版');
      await checkDocument(hub, sample);
    });
  });
  console.log('Changed copy: third revision after snapshot rejected with HTTP 409 HISTORY_NOT_IMPORTED; new version preserved.');
}

await withDesktopSample('documents', async local => withDesktopSample('empty', async cloud => {
  const port = await reservePort();
  const desktop = join(local.data, 'dovun.db');
  const bindingFile = join(local.data, 'sync-device.json');
  const before = inventory(desktop);
  const settings = localSettings(desktop);
  const originals = tasks(desktop);
  assert.equal(originals.length, 2);
  assert.equal(originals.filter(task => task.status === 'done').length, 1);
  assert.deepEqual(settings.review.map(rule => rule.enabled), [1]);
  assert.deepEqual(settings.memory.map(scope => scope.enabled), [0]);
  assert.deepEqual([before.documents.length, before.versions.length, before.links.length], [1, 2, 1]);
  const linkedTask = before.links[0].taskId;
  let binding, workspaceId, hubTask;
  await withHub(cloud.env, port, async (hub, url) => {
    workspaceId = (await hub('/api/v1/sync/identity')).workspaceId;
    hubTask = (await hub('/api/tasks', { title: '合并前的服务器任务' })).id;
    const { token } = await hub('/api/v1/sync/devices', { name: 'isolated-rebind' });
    binding = { url, token };
    await withDesktop(local.env, async desk => {
      assert.notEqual((await desk('/api/v1/sync/identity')).workspaceId, workspaceId);
      await checkDocument(desk, before);
      await desk('/api/v1/sync/bind', binding, { expected: 409, code: 'HISTORY_NOT_IMPORTED' });
      assert.equal((await desk('/api/v1/sync/status')).bound, false);
      assert.equal(existsSync(bindingFile), false);
    });
  });
  console.log('Before import: HTTP 409 HISTORY_NOT_IMPORTED, no binding file.');

  // The two writers have exited. Take consistent SQLite copies, including WAL contents.
  const source = join(local.env.HOME, 'desktop-copy.db');
  const stage = join(cloud.env.HOME, 'hub-copy.db');
  readDb(desktop, db => db.prepare('VACUUM INTO ?').run(source));
  readDb(join(cloud.data, 'dovun.db'), db => db.prepare('VACUUM INTO ?').run(stage));
  const sample = inventory(source);
  assert.deepEqual(sample, before);
  const merge = reconcile(stage, source, 'desktop');
  const archives = readDb(stage, db => db.prepare(
    'SELECT table_name AS name, count(*) AS n FROM sync_import_archive GROUP BY table_name',
  ).all());
  assert.ok(archives.every(row => row.name === 'LibraryFolder'));
  console.log('Archived rows by table:', archives.map(row => row.name + '(' + row.n + ')').join(', ') || 'none');
  assert.ok(merge.inserted > 0);
  assert.ok(merge.fingerprint === sample.fingerprint);
  const again = reconcile(stage, source, 'desktop');
  assert.equal(again.inserted + again.archived, 0);
  assert.deepEqual(inventory(source), sample);
  assert.deepEqual(inventory(stage), sample);
  console.log('Staging: inserted %d, archived %d, replay added 0. Documents 1, versions 2, links 1.', merge.inserted, merge.archived);

  const merged = { ...cloud.env, DATABASE_URL: 'file:' + stage.replaceAll('\\', '/') };
  await withHub(merged, port, async hub => {
    assert.equal((await hub('/api/v1/sync/identity')).workspaceId, workspaceId);
    assert.equal((await hub('/api/v1/sync/imports/' + sample.fingerprint)).imported, true);
    await checkDocument(hub, sample);
    await checkStaleSnapshot(source, sample, hub, binding);
    const checkBound = async desk => {
      await desk('/api/v1/sync/run', {});
      const status = await desk('/api/v1/sync/status');
      assert.ok(status.bound && status.baselineReady && status.workspaceId === workspaceId);
      assert.equal(status.pending, 0);
      assert.equal((await desk('/api/tasks/' + linkedTask)).title, '核对清单');
      assert.equal((await desk('/api/tasks/' + hubTask)).title, '合并前的服务器任务');
      await checkDocument(desk, sample);
    };
    await withDesktop(local.env, async desk => {
      assert.deepEqual(inventory(desktop), sample);
      await desk('/api/v1/sync/bind', binding);
      await checkBound(desk);
    });
    console.log('After import: bind HTTP 200, baseline ready, 2 document revisions readable from both sides.');
    const key = () => JSON.parse(readFileSync(bindingFile, 'utf8')).ownerKey.publicKey;
    const registered = key();
    assert.ok(registered);
    await withDesktop(local.env, async desk => {
      await checkBound(desk);
      await desk('/api/v1/sync/bind', binding);
      await checkBound(desk);
      assert.ok(key() === registered);
    });
    console.log('Desktop restart: existing binding restored, repeat bind HTTP 200, same owner public key.');
  });
  for (const file of [stage, desktop]) {
    assert.deepEqual(inventory(file), sample);
    const all = tasks(file);
    assert.equal(all.length, 3);
    assert.deepEqual(all.filter(task => task.id !== hubTask), originals);
  }
  assert.deepEqual(localSettings(desktop), settings);
  console.log('Final: 3 tasks per side, unchanged document history, task link, local identity and switches; DB checks OK.');
}));
