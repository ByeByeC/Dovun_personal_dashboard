// node --import tsx scripts/mobile-access/legacy-check.mjs
// Run the release's real login component and the stdout reader from the old shell.
// No old application, old server, installer, external DNS, or public server is needed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'vite';
import { withDesktopSample } from '../../server/test/fixtures/desktop-upgrade.mjs';
import { withDesktopServer } from '../../server/test/fixtures/desktop-server.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const release = '97fa8b132436364aaae060c653482cb6f8437e13';
const git = (...args) => execFileSync('git', ['--no-lazy-fetch', ...args], {
  cwd: root, timeout: 10_000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8',
});
assert.equal(git('rev-parse', 'v0.6.0^{commit}').trim(), release);
const old = path => git('show', release + ':' + path);

async function bundleLogin(home) {
  const tree = join(home, 'release');
  const client = join(tree, 'client');
  const entry = join(client, 'entry.tsx');
  const files = new Set(git('ls-tree', '-r', '--name-only', release, 'client/src', 'server/src').trim().split('\n'));
  const loaded = new Set();
  function materialize(path) {
    assert.ok(files.has(path));
    const dest = join(tree, path);
    if (!loaded.has(path)) {
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, old(path));
      loaded.add(path);
    }
    return dest;
  }

  // Keep import.meta.glob handling in the real v0.6.0 i18n initializer.
  for (const path of files) if (/^client\/src\/i18n\/locales\/[^/]+\/[^/]+\.json$/.test(path)) materialize(path);
  const gate = 'client/src/components/workspace/SessionGate.tsx';
  assert.ok(!files.has('client/src/mobile/transport.ts'));
  const result = await build({
    root: client, configFile: false, envFile: false, publicDir: false, cacheDir: join(home, 'vite-cache'),
    esbuild: { jsx: 'automatic' }, logLevel: 'error',
    plugins: [{
      name: 'pinned-dovun-release', enforce: 'pre',
      resolveId(id, importer) {
        if (id === entry) return entry;
        if (!importer?.startsWith(tree + sep) || id.startsWith('\0')) return;
        if (!id.startsWith('@/') && !id.startsWith('.') && !id.startsWith(tree + sep)) {
          // Only npm dependencies come from the existing workspace. No fresh install.
          return this.resolve(id, join(root, 'client/src/main.tsx'), { skipSelf: true });
        }
        const candidate = id.startsWith('@/') ? join(client, 'src', id.slice(2)) : resolve(dirname(importer), id);
        const key = relative(tree, candidate).split(sep).join('/');
        const base = key.replace(/\.js$/, '');
        const path = [key, base + '.ts', base + '.tsx', base + '/index.ts', base + '/index.tsx'].find(name => files.has(name));
        if (!path) throw Error('Unresolved pinned source: ' + key);
        return materialize(path);
      },
      load(id) {
        if (id !== entry) return;
        return [
          "import { createRoot } from 'react-dom/client';",
          "import { QueryClient, QueryClientProvider } from '@tanstack/react-query';",
          "import { SessionGate } from '@/components/workspace/SessionGate';",
          "import { api } from '@/lib/api';",
          "window.readCount = async () => (await api('/api/tasks')).length;",
          "async function mount() {",
          "  if (location.search === '?legacy-launch') {",
          "    const value = await window.issueLegacyTicket();",
          "    history.replaceState(null, '', '/#owner-token=' + value);",
          "  }",
          "  createRoot(document.getElementById('root')).render(",
          "    <QueryClientProvider client={new QueryClient()}><SessionGate><div id='ready' /></SessionGate></QueryClientProvider>);",
          "}",
          "void mount();",
        ].join('\n');
      },
    }],
    build: { write: false, rollupOptions: { input: entry, output: { inlineDynamicImports: true } } },
  });
  for (const file of [gate, 'client/src/lib/api.ts', 'client/src/lib/task-editor-runtime.tsx', 'client/src/lib/offline-runtime.ts']) {
    assert.ok(loaded.has(file));
  }
  return result.output.find(asset => asset.isEntry).code;
}

function checkShell(env) {
  const lib = old('desktop/src-tauri/src/lib.rs');
  const start = lib.indexOf('    let (sender, receiver) = mpsc::channel();\n    let output_log');
  const end = lib.indexOf('    let line = receiver.recv_timeout(Duration::from_secs(60))', start);
  const parse = lib.split('\n').find(line => line.includes('let url = line.trim().trim_start_matches("Open workspace: ")'));
  assert.ok(start >= 0 && end > start && parse);
  // Preserve the exact old thread, line matching, channel and URL parsing. Only
  // the source of stdout, log sink and Tauri-specific error/UI handling are replaced.
  const reader = [
    'use std::{io::{BufRead, BufReader, Cursor}, sync::mpsc, thread, time::Duration};',
    'fn append_log(_: &(), _: &str) {}',
    'fn read(stdout: Cursor<Vec<u8>>) -> Option<String> {',
    '    let log = ();', lib.slice(start, end),
    '    let line = receiver.recv_timeout(Duration::from_secs(60)).ok()?;', parse,
    '    Some(url)', '}',
    'fn main() {',
    '    let mut bytes = Vec::new();',
    '    std::io::Read::read_to_end(&mut std::io::stdin(), &mut bytes).unwrap();',
    '    match read(Cursor::new(bytes)) {',
    '        Some(url) if url == "http://127.0.0.1/" => println!("recognized"),',
    '        None => println!("ignored"), _ => panic!("Unexpected output"),',
    '    }', '}',
  ].join('\n');
  const src = join(env.HOME, 'reader.rs');
  const exe = join(env.HOME, process.platform === 'win32' ? 'reader.exe' : 'reader');
  writeFileSync(src, reader);
  const opts = { cwd: env.HOME, env, timeout: 20_000, encoding: 'utf8' };
  // Resolve the already installed compiler before isolating HOME. No cargo or crates.
  const rustc = execFileSync('rustup', ['which', 'rustc'], { encoding: 'utf8', timeout: 5000 }).trim();
  execFileSync(rustc, ['--edition=2021', src, '-o', exe], opts);
  const check = input => execFileSync(exe, [], { ...opts, input }).trim();
  assert.ok(old('server/src/index.ts').includes('Open workspace:'));
  assert.equal(check('API listening\nOpen workspace: http://127.0.0.1/\n'), 'recognized');
  // The server fixture separately verifies this exact line from the live new server.
  const current = readFileSync(join(root, 'server/src/index.ts'), 'utf8');
  assert.ok(current.includes("console.log('dovun-local-ready')") && !current.includes('Open workspace:'));
  assert.equal(check('dovun-local-ready\ndovun-login-ready 1\n'), 'ignored');
}

async function checkLogin(env, script, { api, issue }) {
  const browser = await chromium.launch({
    env: { HOME: env.HOME, PATH: env.PATH, TMPDIR: env.TMPDIR, SystemRoot: env.SystemRoot },
  });
  try {
    const context = await browser.newContext({ locale: 'zh-CN', serviceWorkers: 'block' });
    let loginPosts = 0, tickets = 0, mobileRequests = 0;
    await context.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== api) return route.abort();
      if (url.pathname === '/') return route.fulfill({
        contentType: 'text/html', body: '<!doctype html><meta charset=utf-8><div id=root></div><script type=module src=/entry.js></script>',
      });
      if (url.pathname === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: script });
      if (url.pathname === '/api/v1/auth/session' && request.method() === 'POST') loginPosts++;
      if (url.pathname.includes('/mobile-access') || url.pathname === '/signal') mobileRequests++;
      if (!url.pathname.startsWith('/api/')) return route.abort();
      return route.continue();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    let ws = 0;
    page.on('websocket', () => { ws++; });
    await page.exposeFunction('issueLegacyTicket', async () => {
      if (++tickets > 1) throw Error('Unexpected extra ticket');
      return issue();
    });
    const password = page.locator('input[type=password]');
    const ready = () => page.locator('#ready').waitFor({ state: 'attached' });
    // A syntactically plausible placeholder, not an invitation or credential.
    await page.goto(api + '/#invite=' + '0'.repeat(64));
    await password.waitFor();
    assert.equal(loginPosts, 0);
    assert.equal(await page.locator('#ready').count(), 0);
    assert.ok(new URL(page.url()).hash.startsWith('#invite='), 'Historical gate unexpectedly consumed an invite');
    await page.goto(api + '/?legacy-launch');
    await ready();
    assert.ok(page.url() === api + '/#/today', 'The old gate did not erase its temporary login fragment');
    assert.equal(await page.evaluate(() => window.readCount()), 2);
    await page.reload();
    await ready();
    assert.equal(await page.evaluate(() => window.readCount()), 2);
    assert.equal(tickets, 1);
    assert.equal(loginPosts, 1);
    await context.clearCookies();
    await page.reload();
    await password.waitFor();
    assert.equal(await page.locator('#ready').count(), 0);
    assert.equal(ws, 0);
    assert.equal(mobileRequests, 0);
    return browser.version();
  } finally { await browser.close(); }
}

export async function checkLegacy(withServer = withDesktopServer) {
  await withDesktopSample('documents', async sample => {
    const before = sample.inspect();
    const script = await bundleLogin(sample.env.HOME);
    checkShell(sample.env);
    let version;
    await withServer({ ...sample.env, DOVUN_COORDINATOR_DISABLED: '1' }, undefined, async desktop => {
      version = await checkLogin(sample.env, script, desktop);
    });
    const after = sample.inspect();
    assert.ok(before.witness === after.witness, 'Legacy session changed the workspace');
    assert.deepEqual(after.summary, before.summary);
    console.log(JSON.stringify({
      release: 'v0.6.0', chromium: version, existingTasks: 2, sessionRestored: true, unsupportedInviteLocked: true,
      inviteFragmentRetained: true, oldStdoutRecognized: true, newStdoutIgnoredByOldReader: true, preserved: true,
    }));
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await checkLegacy();
