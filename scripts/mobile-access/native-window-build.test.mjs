import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { checkInput, replaceOnce } from './native-window-build.mjs';

test('native window check accepts only an isolated, unbound desktop on a temporary port', () => {
  const home = join(tmpdir(), 'dovun-upgrade-fixture');
  const data = join(home, 'Application Support', 'dovun');
  const resources = join(tmpdir(), 'Resources');
  const env = { HOME: home, TMPDIR: home, DOVUN_DATA_DIR: data, DOVUN_SERVER_MODE: '0',
    DATABASE_URL: 'file:' + join(data, 'dovun.db').replaceAll('\\', '/') };
  checkInput(env, 51001, resources);
  for (const port of [80, 47317, 65536, 51001.5]) assert.throws(() => checkInput(env, port, resources));
  for (const override of [
    { HOME: process.env.HOME }, { TMPDIR: tmpdir() }, { DOVUN_DATA_DIR: home },
    { DATABASE_URL: 'file:other.db' }, { DOVUN_SERVER_MODE: '1' },
    { DOVUN_SYNC_URL: 'https://invalid.example' }, { DOVUN_SYNC_TOKEN: 'present' },
  ]) assert.throws(() => checkInput({ ...env, ...override }, 51001, resources));
  assert.throws(() => checkInput(env, 51001, 'relative'));
  assert.throws(() => checkInput(env, 51001, resources, 'present'));
});

test('changes to the desktop entry or a second matching origin stop fixture assembly', () => {
  const origin = 'http://127.0.0.1:47317';
  const template = 'if (location.origin !== "' + origin + '") return null;';
  assert.equal(replaceOnce(template, origin, 'http://127.0.0.1:51001'),
    'if (location.origin !== "http://127.0.0.1:51001") return null;');
  assert.throws(() => replaceOnce('', origin, ''));
  assert.throws(() => replaceOnce(template + template, origin, ''));
});

test('only the exact main workspace origin gets the desktop login command', async () => {
  const { readFile, readdir } = await import('node:fs/promises');
  const crate = new URL('../../desktop/src-tauri/', import.meta.url);
  const load = async path => JSON.parse(await readFile(new URL(path, crate), 'utf8'));
  const { permission } = await load('permissions/desktop.json');
  const commands = new Map(permission.map(p => [p.identifier, p.commands.allow]));
  const grants = [];
  for (const file of await readdir(new URL('capabilities/', crate))) {
    const cap = await load('capabilities/' + file);
    const allowed = cap.permissions.flatMap(id => commands.get(id) ?? []);
    if (allowed.includes('desktop_session_ticket')) grants.push(cap);
    if (cap.remote) assert.ok(allowed.every(cmd => cmd === 'desktop_session_ticket'));
  }
  assert.equal(grants.length, 1);
  assert.deepEqual(grants[0].windows, ['main']);
  assert.equal(grants[0].webviews, undefined);
  assert.equal(grants[0].local, false);
  assert.deepEqual(grants[0].remote.urls, ['http://127.0.0.1:47317/*']);
  const launcher = await load('capabilities/launcher.json');
  assert.equal(launcher.remote, undefined);
  assert.equal(launcher.local, true);
  const launch = launcher.permissions.flatMap(id => commands.get(id) ?? []);
  for (const cmd of ['launcher_status', 'launcher_retry', 'launcher_quit']) assert.ok(launch.includes(cmd));
});
