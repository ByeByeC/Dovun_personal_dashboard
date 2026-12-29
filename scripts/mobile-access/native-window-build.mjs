// Native macOS integration fixture. Build only a non-bundled executable in
// withDesktopSample's temporary home. No files added to the app or Rust crate.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { cp, mkdir, readFile, readdir, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = fileURLToPath(new URL('../../desktop/', import.meta.url));

export function replaceOnce(source, from, to) {
  const index = source.indexOf(from);
  if (index < 0 || source.indexOf(from, index + from.length) !== -1) throw Error('Unexpected fixture input');
  return source.slice(0, index) + to + source.slice(index + from.length);
}

export function checkInput(env, port, resources, live) {
  assert.ok(!live && resources && isAbsolute(resources));
  assert.ok(isAbsolute(env.HOME) && env.HOME !== process.env.HOME &&
    basename(env.HOME).startsWith('dovun-upgrade-') && env.TMPDIR === env.HOME);
  const data = join(env.HOME, 'Application Support', 'dovun');
  assert.ok(env.DOVUN_DATA_DIR === data && env.DATABASE_URL === 'file:' + join(data, 'dovun.db').replaceAll('\\', '/'));
  assert.ok(env.DOVUN_SERVER_MODE === '0' && !env.DOVUN_SYNC_URL && !env.DOVUN_SYNC_TOKEN);
  assert.ok(Number.isInteger(port) && port > 1024 && port < 65536 && port !== 47317);
}

export async function buildNativeWindow(env, resources, port) {
  checkInput(env, port, resources, process.env.DOVUN_CHECK_PHONE_TOKEN_FILE);
  assert.ok(process.platform === 'darwin' && await realpath(env.HOME) === env.HOME);
  assert.ok(await realpath(env.DOVUN_DATA_DIR) === env.DOVUN_DATA_DIR);
  for (const name of ['node.exe', 'server/dist/index.js', 'client/index.html']) {
    const file = join(resources, name);
    assert.ok(await realpath(file) === file && (await stat(file)).isFile());
  }
  const root = join(env.HOME, 'fixture');
  const crate = join(root, 'src-tauri');
  const target = join(root, 'target');
  await mkdir(root, { mode: 0o700 });
  await mkdir(crate, { mode: 0o700 });
  for (const name of ['Cargo.toml', 'Cargo.lock', 'build.rs', 'icons', 'capabilities', 'permissions', 'src']) {
    await cp(join(desktop, 'src-tauri', name), join(crate, name), { recursive: true });
  }
  await cp(join(desktop, 'splash'), join(root, 'splash'), { recursive: true });
  const config = JSON.parse(await readFile(join(desktop, 'src-tauri/tauri.conf.json'), 'utf8'));
  config.identifier = 'app.dovun.window-check-' + randomBytes(8).toString('hex');
  config.productName = 'Dovun Window Check';
  config.bundle = { active: false, icon: config.bundle.icon };
  config.build = { frontendDist: config.build.frontendDist };
  Object.assign(config.app.windows[0], { incognito: true, title: 'Dovun · 隔离测试', focus: false });
  await writeFile(join(crate, 'tauri.conf.json'), JSON.stringify(config));
  const source = join(crate, 'src');
  const change = async (file, from, to) => {
    assert.ok(await realpath(file) === file);
    await writeFile(file, replaceOnce(await readFile(file, 'utf8'), from, to));
  };
  // Preserve the exact origin checks on both sides, moving just this copy
  // and its webview capability to a disposable loopback port.
  const old = 'http://127.0.0.1:47317', origin = 'http://127.0.0.1:' + port;
  for (const name of ['default', 'desktop-login']) {
    await change(join(crate, 'capabilities', name + '.json'), old, origin);
  }
  await change(join(source, 'lib.rs'), 'const DESKTOP_PORT: u16 = 47317;',
    'mod native_window_probe;\nconst DESKTOP_PORT: u16 = ' + port + ';');
  await change(join(source, 'lib.rs'), 'start_launch(app.handle());',
    'start_launch(app.handle());\n            native_window_probe::attach(app.handle().clone());');
  // A test binary cannot be opened outside its own disposable home.
  await change(join(source, 'main.rs'), 'dovun_lib::run()', [
    'assert_eq!(std::env::var("HOME").unwrap(), env!("WINDOW_CHECK_HOME"));',
    'assert_eq!(std::env::var("CFFIXED_USER_HOME").unwrap(), env!("WINDOW_CHECK_HOME"));',
    'assert_eq!(std::env::var("DOVUN_DATA_DIR").unwrap(), env!("WINDOW_CHECK_DATA"));',
    'dovun_lib::run()',
  ].join('\n    '));
  await cp(new URL('./native-window-probe.rs', import.meta.url), join(source, 'native_window_probe.rs'));
  await cp(new URL('./native-window-controls.js', import.meta.url), join(source, 'native-window-controls.js'));
  execFileSync('cargo', ['build', '--offline', '--locked', '--bin', 'dovun', '--jobs', '5',
    '--features', 'tauri/custom-protocol', '--target-dir', target], {
    cwd: crate, timeout: 300_000, stdio: ['ignore', 'ignore', 'inherit'],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, CARGO_PROFILE_DEV_DEBUG: '0',
      WINDOW_CHECK_HOME: env.HOME, WINDOW_CHECK_DATA: env.DOVUN_DATA_DIR },
  });
  const out = join(target, 'debug');
  const exe = join(out, 'window-check');
  await rename(join(out, 'dovun'), exe);
  for (const name of ['node.exe', 'server', 'client']) {
    await cp(join(resources, name), join(out, name), { recursive: true, mode: constants.COPYFILE_FICLONE });
  }
  const client = join(out, 'client');
  const html = await readFile(join(client, 'index.html'), 'utf8');
  const script = html.match(/src="\/(assets\/index-[\w-]+\.js)"/)?.[1];
  assert.ok(script && resolve(client, script).startsWith(client + '/'));
  const assets = join(client, 'assets');
  const matching = [];
  for (const name of await readdir(assets)) {
    if (/^[\w-]+\.js$/.test(name) && (await readFile(join(assets, name), 'utf8')).includes(old)) matching.push(name);
  }
  assert.equal(matching.length, 1);
  await change(join(assets, matching[0]), old, origin);
  return exe;
}
