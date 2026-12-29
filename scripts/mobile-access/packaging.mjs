import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { desktopManifest } from '../desktop-runtime.mjs';

const root = resolve(import.meta.dirname, '../..');
const { dependencies } = desktopManifest(root);
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const manifest = read(join(root, 'server/package.json'));
const version = manifest.dependencies.werift;
assert.equal(dependencies.werift, version);
assert.ok(!dependencies['qrcode.react']);
assert.match(version, /^\d+\.\d+\.\d+$/);
assert.equal(read(join(root, 'package-lock.json')).packages['server'].dependencies.werift, version);

function audit(directory) {
  const inventory = [];
  for (const file of readdirSync(directory, { recursive: true })) {
    assert.doesNotMatch(file, /\.(?:node|dylib|dll|so|exe|wasm)$|binding\.gyp$/i);
    if (!/(?:^|[/\\])node_modules[/\\](?:@[^/\\]+[/\\])?[^/\\]+[/\\]package\.json$/.test(file)) continue;
    const pkg = read(join(directory, file));
    assert.ok(!pkg.cpu && !pkg.os && !pkg.libc, 'Platform restrictions on ' + pkg.name);
    for (const key of ['preinstall', 'install', 'postinstall']) {
      assert.ok(!pkg.scripts?.[key], 'Install hook on ' + pkg.name);
    }
    inventory.push(pkg.name + '@' + pkg.version);
  }
  assert.ok(inventory.includes('werift@' + version));
  return inventory.sort();
}

function stage(os, cpu) {
  const cwd = mkdtempSync(join(tmpdir(), 'dovun-rtc-'));
  const env = { ...process.env, NODE_OPTIONS: '', NODE_PATH: '', npm_config_offline: 'true' };
  try {
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({
      name: manifest.name, private: true, type: manifest.type, version: manifest.version, dependencies: { werift: version },
    }));
    const args = ['install', '--offline', '--omit=dev', '--no-package-lock', '--ignore-scripts',
      '--no-audit', '--no-fund', '--os=' + os, '--cpu=' + cpu];
    const options = { cwd, env, timeout: 30000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] };
    if (process.platform === 'win32') {
      execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm.cmd', ...args], options);
    } else execFileSync('npm', args, options);
    const inventory = audit(cwd);
    const native = process.platform === os && process.arch === cpu;
    let channel = null;
    if (native) {
      const file = join(cwd, 'packaging-channel.mjs');
      cpSync(join(import.meta.dirname, 'packaging-channel.mjs'), file);
      channel = JSON.parse(execFileSync(process.execPath, [file], options));
    }
    console.log(JSON.stringify({ os, cpu, native, channel, inventory }));
    return inventory;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

assert.deepEqual(stage('darwin', 'arm64'), stage('win32', 'x64'));
