import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

// Shared by the real assembler and disposable dependency checks. No build on import.
export const nodeVersion = '22.13.0';
export const runtimeInstallArgs = ['install', '--omit=dev', '--include=optional', '--no-package-lock'];
// https://nodejs.org/dist/v22.13.0/SHASUMS256.txt (win-x64/node.exe)
const windowsNodeSha = '364dbc8442f8d5c04fd4226bcfcf8e60d3268627eb1d7be214a91bb7d74cdbb9';
const runtimePackages = [
  '@modelcontextprotocol/sdk', '@napi-rs/canvas', '@prisma/client', '@streamparser/json', '@xmldom/xmldom',
  'cors', 'dotenv', 'exceljs', 'express', 'fzstd', 'jszip', 'mdast-util-from-markdown', 'pdfjs-dist',
  'prisma', 'sharp', 'undici', 'web-push', 'werift', 'ws', 'zod', 'zod-to-json-schema',
];
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));

export function desktopManifest(root, target = process.platform + '-' + process.arch) {
  const dependencies = {};
  const packages = target === 'win32-x64' ? [...runtimePackages, 'koffi'] : runtimePackages;
  for (const name of packages) {
    const file = ['server', ''].map(base => resolve(root, base, 'node_modules', name, 'package.json')).find(existsSync);
    if (!file) throw new Error(`找不到已安装的 ${name}。先在仓库根目录执行 npm ci`);
    dependencies[name] = readJson(file).version;
  }
  return { name: 'dovun-server', version: readJson(join(root, 'package.json')).version, private: true, type: 'module', dependencies };
}

// Inspect files in place. Resolving imports from desktop/resources inside the repo can
// silently borrow a missing module from the workspace's node_modules.
function localFile(root, path) {
  const file = realpathSync(join(root, path));
  assert.ok(file.startsWith(root + sep) && statSync(file).isFile(), `运行时文件不在包内：${path}`);
  return file;
}

// A whole-tree copy can still match a build made before the paired root
// workspace existed. Check the worker manifest as data, without executing it.
export function verifyWorkspaceBuild(client, serverDist) {
  const root = realpathSync(client);
  const server = realpathSync(serverDist);
  for (const name of ['runtime', 'workspace-api', 'workspace-channel', 'workspace-wire']) {
    localFile(server, 'mobile-access/' + name + '.js');
  }
  const worker = readFileSync(localFile(root, 'offline-worker.js'), 'utf8');
  const assets = JSON.parse(/^const ASSETS = (.+);$/m.exec(worker)?.[1] ?? 'null');
  const integrity = JSON.parse(/^const INTEGRITY = (.+);$/m.exec(worker)?.[1] ?? 'null');
  assert.ok(Array.isArray(assets) && Array.isArray(integrity) && assets.length === integrity.length &&
    new Set(assets).size === assets.length && assets.includes('/index.html'), '工作区离线资源清单不完整');
  assert.ok(assets.some(name => /^\/assets\/workspace-entry-[\w-]+\.js$/.test(name)), '缺少配对工作区入口');
  for (const [i, name] of assets.entries()) {
    const valid = typeof name === 'string' && name.startsWith('/') &&
      name.slice(1).split('/').every(part => part && part !== '.' && part !== '..' && !/[\\:]/.test(part));
    assert.ok(valid, '工作区离线资源路径无效');
    const bytes = readFileSync(localFile(root, name.slice(1)));
    assert.equal('sha256-' + createHash('sha256').update(bytes).digest('base64'), integrity[i],
      '工作区离线资源与构建不一致 ' + name);
  }
  return assets.length;
}

export function verifyNativeFile(file, target) {
  const fd = openSync(file, 'r');
  try {
    const header = Buffer.alloc(64);
    assert.equal(readSync(fd, header, 0, header.length, 0), header.length, `原生文件头不完整：${file}`);
    if (target === 'win32-x64') {
      // PE signature, IMAGE_FILE_MACHINE_AMD64 and PE32+ optional header.
      assert.equal(header.toString('latin1', 0, 2), 'MZ', `不是 Windows 文件：${file}`);
      const offset = header.readUInt32LE(0x3c);
      assert.ok(offset >= 64 && readSync(fd, header, 0, 26, offset) === 26 &&
        header.readUInt32LE(0) === 0x4550 && header.readUInt16LE(4) === 0x8664 &&
        header.readUInt16LE(24) === 0x20b, `需要 Windows x64 文件：${file}`);
      assert.equal(Boolean(header.readUInt16LE(22) & 0x2000), !file.endsWith('.exe'), `Windows 模块类型错误：${file}`);
    } else {
      assert.equal(target, 'darwin-arm64');
      assert.ok(header.readUInt32LE(0) === 0xfeedfacf && header.readUInt32LE(4) === 0x0100000c,
        `需要 Mac arm64 文件：${file}`);
    }
  } finally {
    closeSync(fd);
  }
}

export function verifyDesktopNode(file, target) {
  verifyNativeFile(file, target);
  if (target === 'win32-x64') {
    assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'), windowsNodeSha,
      `Windows Node ${nodeVersion} 的文件摘要不匹配`);
  }
}

export function verifyDesktopModules(server, manifest, target) {
  const root = realpathSync(server);
  const moduleFile = name => localFile(root, 'node_modules/' + name);
  assert.deepEqual(readJson(localFile(root, 'package.json')), manifest, '桌面依赖清单不一致');
  for (const [name, version] of Object.entries(manifest.dependencies)) {
    const pkg = readJson(moduleFile(name + '/package.json'));
    assert.ok(pkg.name === name && pkg.version === version, `桌面依赖版本不一致：${name}@${version}`);
    if (name === 'werift') moduleFile(join(name, pkg.exports['.'].import));
  }
  moduleFile('prisma/build/index.js');
  moduleFile('.prisma/client/index.js');
  const windows = target === 'win32-x64';
  const query = windows ? 'query_engine-windows.dll.node' : 'libquery_engine-darwin-arm64.dylib.node';
  const binaries = [
    `prisma/${query}`, `@prisma/engines/${query}`, `.prisma/client/${query}`,
    windows ? '@prisma/engines/schema-engine-windows.exe' : '@prisma/engines/schema-engine-darwin-arm64',
    windows ? '@napi-rs/canvas-win32-x64-msvc/skia.win32-x64-msvc.node' : '@napi-rs/canvas-darwin-arm64/skia.darwin-arm64.node',
    `@img/sharp-${target}/lib/sharp-${target}-${manifest.dependencies.sharp}.node`,
  ];
  if (windows) {
    moduleFile('koffi/index.cjs');
    moduleFile('koffi/src/koffi/index.cjs');
    moduleFile('koffi/src/koffi/src/static.cjs');
    const native = '@koromix/koffi-win32-x64';
    const adapter = readJson(moduleFile(native + '/package.json'));
    assert.ok(adapter.name === native && adapter.version === manifest.dependencies.koffi, 'Windows 凭据组件版本不一致');
    moduleFile(native + '/index.js');
    binaries.push(native + '/win32_x64/koffi.node');
    const { vips } = readJson(moduleFile('@img/sharp-win32-x64/versions.json'));
    binaries.push('@img/sharp-win32-x64/lib/libvips-42.dll', `@img/sharp-win32-x64/lib/libvips-cpp-${vips}.dll`);
  } else {
    const lib = '@img/sharp-libvips-darwin-arm64';
    binaries.push(join(lib, readJson(moduleFile(lib + '/package.json')).exports['./binary']));
  }
  for (const binary of binaries) verifyNativeFile(moduleFile(binary), target);
  return binaries;
}
