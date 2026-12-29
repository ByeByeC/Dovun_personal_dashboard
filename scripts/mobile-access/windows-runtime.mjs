// Static check by default. --stage is for a fresh, disposable cross-build checkout.
// Do not run Windows binaries or use this tree as a native assembler cache.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { desktopManifest, nodeVersion, runtimeInstallArgs, verifyDesktopModules, verifyDesktopNode, verifyWorkspaceBuild } from '../desktop-runtime.mjs';

const root = resolve(import.meta.dirname, '../..');
const args = process.argv.slice(2);
const stage = args[0] === '--stage';
if (stage) args.shift();
assert.ok(args.length <= 1 && !args[0]?.startsWith('--'), '用法 windows-runtime.mjs [--stage] [node.exe]');
const resources = join(root, 'desktop/resources');
if (stage) {
  assert.ok(lstatSync(join(root, 'desktop')).isDirectory() && !lstatSync(resources, { throwIfNoEntry: false }),
    '只在没有 desktop/resources 的临时检出中组装，已有目录、文件或链接都不会覆盖');
  for (const name of ['client/dist/index.html', 'server/dist/index.js', 'server/dist/mobile-access/desktop-transport.js',
    'server/dist/mobile-access/endpoint.js', 'server/dist/mobile-access/provision-windows.js',
    'server/dist/mobile-access/windows-registration.js']) {
    assert.ok(lstatSync(join(root, name), { throwIfNoEntry: false })?.isFile(), '请先构建客户端和服务端，缺少 ' + name);
  }
  verifyWorkspaceBuild(join(root, 'client/dist'), join(root, 'server/dist'));
}
const target = 'win32-x64';
const manifest = desktopManifest(root, target);
const directory = mkdtempSync(join(tmpdir(), 'dovun-win-runtime-'));
const cwd = join(directory, 'server');
try {
  const binary = join(directory, 'node.exe');
  if (args[0]) {
    copyFileSync(args[0], binary);
  } else {
    const response = await fetch(`https://nodejs.org/dist/v${nodeVersion}/win-x64/node.exe`,
      { signal: AbortSignal.timeout(90000) });
    if (!response.ok) throw new Error('Windows Node 下载失败 HTTP ' + response.status);
    writeFileSync(binary, new Uint8Array(await response.arrayBuffer()));
  }
  verifyDesktopNode(binary, target);

  mkdirSync(join(cwd, 'prisma'), { recursive: true });
  writeFileSync(join(cwd, 'package.json'), JSON.stringify(manifest));
  const env = { ...process.env, NODE_PATH: '', NODE_OPTIONS: '', XDG_CACHE_HOME: join(directory, 'cache'),
    CHECKPOINT_DISABLE: '1', PRISMA_GENERATE_SKIP_AUTOINSTALL: '1', PRISMA_CLI_BINARY_TARGETS: 'windows' };
  for (const key of Object.keys(env)) {
    if (/^PRISMA_(?:.*ENGINE.*|BINARIES_MIRROR)$|^DATABASE_URL$/i.test(key)) delete env[key];
  }
  const options = { cwd, env, timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'] };
  const install = [...runtimeInstallArgs, '--ignore-scripts', '--no-fund', '--no-audit', '--prefer-offline', '--os=win32', '--cpu=x64'];
  if (stage) install.push('--no-bin-links');
  if (process.platform === 'win32') {
    execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm.cmd', ...install], options);
  } else execFileSync('npm', install, options);

  // Use the CLI installed in this disposable tree. Running the workspace CLI
  // would download the target engines into the host's node_modules instead.
  const schema = readFileSync(join(root, 'server/prisma/schema.prisma'), 'utf8');
  const generator = /generator\s+client\s*\{\s*provider\s*=\s*"prisma-client-js"\s*\}/;
  assert.match(schema, generator, '请核对新的 Prisma 生成器配置');
  const temporary = schema.replace(generator, 'generator client {\n  provider = "prisma-client-js"\n  binaryTargets = ["windows"]\n}');
  writeFileSync(join(cwd, 'prisma/schema.prisma'), temporary);
  execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'generate', '--schema', 'prisma/schema.prisma'], options);
  const binaries = verifyDesktopModules(cwd, manifest, target);
  if (stage) {
    // Keep the original schema and migrations, not the temporary generator or its cache.
    writeFileSync(join(cwd, 'prisma/schema.prisma'), schema);
    const copy = { recursive: true, force: false, errorOnExist: true };
    cpSync(join(root, 'server/prisma/migrations'), join(cwd, 'prisma/migrations'), copy);
    cpSync(join(root, 'server/dist'), join(cwd, 'dist'), copy);
    mkdirSync(resources); // Exclusive even if another build started during the downloads.
    cpSync(cwd, join(resources, 'server'), copy);
    cpSync(join(root, 'client/dist'), join(resources, 'client'), copy);
    copyFileSync(binary, join(resources, 'node.exe'));
    verifyWorkspaceBuild(join(resources, 'client'), join(resources, 'server/dist'));
  }
  console.log(JSON.stringify({ target, host: process.platform + '-' + process.arch, nodeVersion, nativeExecution: false,
    staged: stage, dependencies: manifest.dependencies, binaries: ['node.exe', ...binaries] }, null, 2));
} finally {
  rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
}
