import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { companionDlls, compareTree, verifyNsisMain } from './windows-bundle.mjs';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dovun-windows-bundle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

test('only the exact Tauri NSIS marker can change in the embedded executable', () => {
  const original = Buffer.from('MZ__TAURI_BUNDLE_TYPE_VAR_UNK\0end');
  const packed = Buffer.from('MZ__TAURI_BUNDLE_TYPE_VAR_NSS\0end');
  verifyNsisMain(original, packed);
  assert.throws(() => verifyNsisMain(original, original), /NSIS/);
  assert.throws(() => verifyNsisMain(Buffer.concat([original, original]), packed), /唯一/);
  assert.throws(() => verifyNsisMain(original, packed.subarray(0, -1)), /NSIS/);
  packed[0] ^= 1;
  assert.throws(() => verifyNsisMain(original, packed), /NSIS/);
});

test('the installer check follows actual DLL imports without requiring a dynamic loader for MSVC', () => {
  const system = 'Import {\r\n  Name: KERNEL32.dll\r\n  Symbol: GetLastError (0)\r\n}\r\n';
  assert.deepEqual(companionDlls(system), []);
  assert.deepEqual(companionDlls(system + '  Name: WebView2Loader.dll\n  Name: libunwind.dll\n  Name: api-ms-win-crt-runtime-l1-1-0.dll\n'),
    ['WebView2Loader.dll', 'libunwind.dll']);
  assert.throws(() => companionDlls('unrecognized import format'), /导入表/);
});

test('a missing, stale or extra file in the unpacked tree fails the comparison', t => {
  const root = temp(t);
  const source = join(root, 'source'), extracted = join(root, '安装 目录');
  const file = join('node_modules', '.prisma', 'client', 'index.js');
  mkdirSync(join(source, file, '..'), { recursive: true });
  writeFileSync(join(source, file), 'original');
  cpSync(source, extracted, { recursive: true });
  const check = () => compareTree(source, extracted);
  mkdirSync(join(source, '.cache', 'empty'), { recursive: true });
  assert.equal(check(), 1);
  writeFileSync(join(source, '.cache/missing'), 'required');
  assert.throws(check, /缺少普通文件.*missing/);
  rmSync(join(source, '.cache/missing'));
  writeFileSync(join(extracted, 'stale.js'), 'old');
  assert.throws(check, /多出文件.*stale/);
  rmSync(join(extracted, 'stale.js'));
  writeFileSync(join(extracted, file), 'modified');
  assert.throws(check, /内容与构建不一致.*index\.js/);
  rmSync(join(extracted, file));
  assert.throws(check, /缺少普通文件.*index\.js/);
});

test('the extracted package cannot borrow a directory from the checkout', t => {
  const root = temp(t);
  const source = join(root, 'server'), extracted = join(root, 'payload');
  mkdirSync(join(source, 'dist'), { recursive: true });
  writeFileSync(join(source, 'dist/index.js'), 'export {}');
  mkdirSync(extracted);
  symlinkSync(join(source, 'dist'), join(extracted, 'dist'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => compareTree(source, extracted), /缺少目录.*dist/);
});

test('cross staging refuses an existing tree and missing builds before any package downloads', t => {
  const root = temp(t);
  const script = join(root, 'scripts/mobile-access/windows-runtime.mjs');
  mkdirSync(join(root, 'scripts/mobile-access'), { recursive: true });
  cpSync(new URL('./windows-runtime.mjs', import.meta.url), script);
  cpSync(new URL('../desktop-runtime.mjs', import.meta.url), join(root, 'scripts/desktop-runtime.mjs'));
  const stage = () => execFileSync(process.execPath, [script, '--stage'], {
    cwd: root, timeout: 10000, stdio: 'pipe', env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' },
  });
  const dir = join(root, 'desktop/resources');
  mkdirSync(join(root, 'desktop'));
  assert.throws(stage, /请先构建客户端和服务端/);
  mkdirSync(dir);
  writeFileSync(join(dir, 'node.exe'), 'keep');
  assert.throws(stage, /不会覆盖/);
  assert.equal(readFileSync(join(dir, 'node.exe'), 'utf8'), 'keep');
});
