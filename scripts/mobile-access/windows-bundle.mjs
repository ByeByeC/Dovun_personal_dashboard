// Read-only audit of a locally built NSIS payload extracted outside the build tree.
// Nothing in the installer runs here. Actual Windows launch is a separate check.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { desktopManifest, verifyDesktopModules, verifyDesktopNode, verifyNativeFile, verifyWorkspaceBuild } from '../desktop-runtime.mjs';

const target = 'win32-x64';
const root = resolve(import.meta.dirname, '../..');
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');

function sameFile(expected, actual, name) {
  assert.ok(lstatSync(actual, { throwIfNoEntry: false })?.isFile(), '安装包缺少普通文件 ' + name);
  assert.equal(digest(actual), digest(expected), '安装包内容与构建不一致 ' + name);
}

// Tauri patches the installer type for bundling and restores the build output
// afterwards. Verify the exact change in memory, including every other byte.
export function verifyNsisMain(original, bundled) {
  const marker = '__TAURI_BUNDLE_TYPE_VAR_UNK';
  const offset = original.indexOf(marker);
  assert.ok(offset >= 0 && offset === original.lastIndexOf(marker), '无法唯一定位 Tauri 包类型');
  const expected = Buffer.from(original);
  expected.write('__TAURI_BUNDLE_TYPE_VAR_NSS', offset, 'ascii');
  assert.ok(expected.equals(bundled), '安装包主程序与预期的 NSIS 版本不一致');
}

// NSIS writes the contents of local npm .bin links as regular files. Neither
// a link out of the staging area nor any link in the extracted tree is valid.
export function compareTree(staged, extracted) {
  const base = realpathSync(staged);
  function visit(dir) {
    const source = join(base, dir);
    const dest = join(extracted, dir);
    // NSIS omits empty directories (e.g. Prisma's .cache). Still visit every
    // staged descendant so a missing non-empty directory fails on its files.
    const info = lstatSync(dest, { throwIfNoEntry: false });
    assert.ok(info ? info.isDirectory() : dir !== '', '安装包缺少目录 ' + dir);
    const remaining = new Set(info ? readdirSync(dest) : []);
    let count = 0;
    for (const item of readdirSync(source, { withFileTypes: true })) {
      const name = join(dir, item.name);
      remaining.delete(item.name);
      if (item.isDirectory()) {
        count += visit(name);
      } else {
        const file = realpathSync(join(source, item.name));
        assert.ok(file.startsWith(base + sep) && lstatSync(file).isFile(), '组装目录含外部链接或特殊文件 ' + name);
        sameFile(file, join(dest, item.name), name);
        count++;
      }
    }
    if (remaining.size) assert.fail('安装包多出文件 ' + join(dir, remaining.values().next().value));
    return count;
  }
  return visit('');
}

// Check toolchain dependencies which are not guaranteed by a stock Windows
// installation. MSVC can link WebView2Loader statically. GNU may import it.
export function companionDlls(output) {
  const imports = [...output.matchAll(/^\s*Name:\s+([A-Za-z0-9._+-]+\.dll)\s*$/gim)].map(match => match[1]);
  assert.ok(imports.some(name => /^kernel32\.dll$/i.test(name)), '无法识别主程序导入表');
  return [...new Set(imports.filter(name => /^(?:WebView2Loader|lib.+)\.dll$/i.test(name)))];
}

// Before a native installer exists, compare the staged JS with the current
// build. This verifies no NSIS executable, DLL imports or Windows startup.
export function checkWindowsStage() {
  const resources = join(root, 'desktop/resources');
  const server = join(resources, 'server');
  const client = join(resources, 'client');
  verifyDesktopNode(join(resources, 'node.exe'), target);
  const manifest = desktopManifest(root, target);
  const binaries = verifyDesktopModules(server, manifest, target);
  const offlineAssets = verifyWorkspaceBuild(client, join(server, 'dist'));
  const clientFiles = compareTree(join(root, 'client/dist'), client);
  const serverFiles = compareTree(join(root, 'server/dist'), join(server, 'dist'));
  compareTree(join(root, 'server/prisma/migrations'), join(server, 'prisma/migrations'));
  sameFile(join(root, 'server/prisma/schema.prisma'), join(server, 'prisma/schema.prisma'), 'schema.prisma');
  return { target, version: manifest.version, clientFiles, serverFiles, offlineAssets,
    dependencies: Object.keys(manifest.dependencies).length, nativeFiles: binaries.length, nativeExecution: false };
}

export function checkWindowsBundle(release, unpacked) {
  const build = realpathSync(release);
  const payload = realpathSync(unpacked);
  const resources = realpathSync(join(root, 'desktop/resources'));
  for (const source of [build, resources]) {
    assert.ok(!(payload + sep).startsWith(source + sep) && !(source + sep).startsWith(payload + sep),
      '请将安装包解到独立目录');
  }
  const main = join(payload, 'dovun.exe');
  assert.ok(lstatSync(main).isFile(), '缺少桌面主程序');
  verifyNsisMain(readFileSync(join(build, 'dovun.exe')), readFileSync(main));
  verifyNativeFile(main, target);
  const imports = execFileSync('llvm-readobj', ['--coff-imports', main], {
    encoding: 'utf8', timeout: 15000, windowsHide: true,
  });
  const companions = companionDlls(imports);
  for (const name of companions) {
    sameFile(join(build, name), join(payload, name), name);
    verifyNativeFile(join(payload, name), target);
  }
  const node = join(payload, 'node.exe');
  sameFile(join(resources, 'node.exe'), node, 'node.exe');
  verifyDesktopNode(node, target);
  let files = 2 + companions.length;
  for (const dir of ['client', 'server']) files += compareTree(join(resources, dir), join(payload, dir));
  const server = join(payload, 'server');
  verifyWorkspaceBuild(join(payload, 'client'), join(server, 'dist'));
  const manifest = desktopManifest(root, target);
  verifyDesktopModules(server, manifest, target);
  for (const name of ['client/index.html', 'client/offline-worker.js', 'server/prisma/schema.prisma',
    'server/dist/index.js', 'server/dist/parallel-prepare.js', 'server/dist/desktop-migrate.js',
    'server/dist/profile-migrate.js', 'server/dist/profile-origin-migrate.js',
    'server/dist/mobile-access/desktop-transport.js', 'server/dist/agent/app-knowledge.js',
    'server/dist/mobile-access/endpoint.js', 'server/dist/mobile-access/provision-windows.js',
    'server/dist/mobile-access/windows-registration.js']) {
    assert.ok(lstatSync(join(payload, name)).isFile(), '缺少桌面启动组件 ' + name);
  }
  return { target, version: manifest.version, files, companions, mainSha256: digest(main), nativeExecution: false };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  assert.ok(process.argv.length === 4, '用法 windows-bundle.mjs <release 目录> <安装包独立解压目录>');
  console.log(JSON.stringify(checkWindowsBundle(...process.argv.slice(2)), null, 2));
}
