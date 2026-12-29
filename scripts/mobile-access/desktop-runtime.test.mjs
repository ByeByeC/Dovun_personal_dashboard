import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { desktopManifest, verifyDesktopModules, verifyDesktopNode, verifyNativeFile, verifyWorkspaceBuild } from '../desktop-runtime.mjs';

test('desktop manifest includes server dependencies and the migration CLI without frontend packages', () => {
  const root = join(import.meta.dirname, '../..');
  const server = JSON.parse(readFileSync(join(root, 'server/package.json'), 'utf8'));
  const { dependencies } = desktopManifest(root, 'darwin-arm64');
  assert.deepEqual(Object.keys(dependencies).sort(), [...Object.keys(server.dependencies), 'prisma'].sort());
  assert.equal(dependencies.werift, server.dependencies.werift);
  assert.equal(dependencies.prisma, dependencies['@prisma/client']);
  const win = desktopManifest(root, 'win32-x64');
  assert.deepEqual(win.dependencies, { ...dependencies, koffi: server.devDependencies.koffi });
  assert.match(win.dependencies.koffi, /^\d+\.\d+\.\d+$/);
});

function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), 'dovun-runtime-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return (path, content) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    return file;
  };
}

test('workspace packaging rejects the legacy shell, missing channel and changed or external assets', t => {
  const write = scratch(t);
  const shell = dirname(write('client/index.html', 'home'));
  const server = dirname(write('server/index.js', ''));
  for (const name of ['runtime', 'workspace-api', 'workspace-wire']) write('server/mobile-access/' + name + '.js', '');
  const entry = '/assets/workspace-entry-a_b-c.js';
  const assets = { '/index.html': 'home', [entry]: 'entry', '/assets/extra.js': 'asset' };
  function worker(files) {
    const hashes = Object.values(files).map(text => 'sha256-' + createHash('sha256').update(text).digest('base64'));
    write('client/offline-worker.js', 'const ASSETS = ' + JSON.stringify(Object.keys(files)) +
      ';\nconst INTEGRITY = ' + JSON.stringify(hashes) + ';\n');
  }
  const check = () => verifyWorkspaceBuild(shell, server);
  assert.throws(check, /workspace-channel/);
  write('server/mobile-access/workspace-channel.js', '');
  worker({ '/index.html': 'home' });
  assert.throws(check, /缺少配对工作区入口/);
  write('client' + entry, 'entry');
  write('client/assets/extra.js', 'asset');
  worker({ ...assets, '/../server/index.js': '' });
  assert.throws(check, /路径无效/);
  worker(assets);
  assert.equal(check(), 3);
  write('client/assets/extra.js', 'stale');
  assert.throws(check, /与构建不一致/);
});

// Minimal headers exercise the guards only. Real engines are checked by windows-runtime.mjs.
function pe(dll = true) {
  const file = Buffer.alloc(256);
  file.write('MZ');
  file.writeUInt32LE(128, 0x3c);
  file.write('PE', 128);
  file.writeUInt16LE(0x8664, 132);
  file.writeUInt16LE(dll ? 0x2002 : 2, 150);
  file.writeUInt16LE(0x20b, 152);
  return file;
}

test('Windows modules must be PE32+ x64 libraries, and node.exe must match the release digest', t => {
  const write = scratch(t);
  const check = bytes => verifyNativeFile(write('module.node', bytes), 'win32-x64');
  check(pe());
  assert.throws(() => check(pe(false)), /模块类型/);
  assert.throws(() => check(pe().subarray(0, 132)), /Windows x64/);
  for (const [offset, value] of [[128, 0], [132, 0xaa64], [152, 0x10b]]) {
    const invalid = pe();
    invalid.writeUInt16LE(value, offset);
    assert.throws(() => check(invalid), /Windows x64/);
  }
  assert.throws(() => verifyDesktopNode(write('node.exe', pe(false)), 'win32-x64'), /摘要/);
});

test('a renamed Mac binary cannot be used on Windows or vice versa', t => {
  const write = scratch(t);
  const bytes = Buffer.alloc(64);
  bytes.writeUInt32LE(0xfeedfacf, 0);
  bytes.writeUInt32LE(0x0100000c, 4);
  const mac = write('node.exe', bytes);
  verifyNativeFile(mac, 'darwin-arm64');
  assert.throws(() => verifyNativeFile(mac, 'win32-x64'), /Windows/);
  bytes.writeUInt32LE(0x01000007, 4);
  assert.throws(() => verifyNativeFile(write('intel.node', bytes), 'darwin-arm64'), /Mac arm64/);
  assert.throws(() => verifyNativeFile(write('windows.node', pe()), 'darwin-arm64'), /Mac arm64/);
});

test('a parent workspace cannot supply a missing package, incorrect version or missing ESM entry', t => {
  const write = scratch(t);
  const manifest = { dependencies: { werift: '0.29.4' } };
  const server = dirname(write('desktop/resources/server/package.json', JSON.stringify(manifest)));
  const pkg = { name: 'werift', version: '0.29.4', exports: { '.': { import: './lib/index.mjs' } } };
  write('node_modules/werift/package.json', JSON.stringify(pkg));
  write('node_modules/werift/lib/index.mjs', 'export {}');
  const check = () => verifyDesktopModules(server, manifest, 'win32-x64');
  assert.throws(check, /ENOENT/);
  const file = 'desktop/resources/server/node_modules/werift/package.json';
  write(file, JSON.stringify({ ...pkg, version: '0.29.3' }));
  assert.throws(check, /werift@0.29.4/);
  write(file, JSON.stringify(pkg));
  assert.throws(check, /ENOENT.*werift/);
});
