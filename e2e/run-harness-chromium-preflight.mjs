import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, statfsSync } from 'node:fs';
import { Agent, createServer, request } from 'node:http';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { openProcessBoundary, processFixtureEnv } from './harness-process-boundary.mjs';
import { assertKernelDenied, installProcessTransport } from './harness-process-transport.mjs';

const entry = fileURLToPath(import.meta.url);
const browserName = 'Google Chrome for Testing';
const marker = 'dovun-chromium-fixture-ready';
const exec = promisify(execFile);

function cachedChromium() {
  const cache = join(homedir(), 'Library/Caches/ms-playwright');
  const bundle = realpathSync(join(cache, 'chromium-1243/chrome-mac-arm64', browserName + '.app'));
  const binary = realpathSync(join(bundle, 'Contents/MacOS', browserName));
  const helpers = realpathSync(join(bundle, 'Contents/Frameworks', browserName + ' Framework.framework/Versions/Current/Helpers'));
  const programs = readdirSync(helpers).filter(name => name.endsWith('.app')).map(name =>
    realpathSync(join(helpers, name, 'Contents/MacOS', basename(name, '.app'))));
  programs.push(realpathSync(join(helpers, 'chrome_crashpad_handler')));
  const version = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-',
    join(bundle, 'Contents/Info.plist')], { encoding: 'utf8' }).trim();
  return { bundle, binary, programs, version };
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  if (!server.listening) return;
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
}

function fixtureProcesses(root) {
  // Only report PIDs whose launch arguments name this run's private directory.
  // Match the path literally. pgrep does not print process arguments.
  try {
    return execFileSync('/usr/bin/pgrep', ['-f', root], { encoding: 'utf8' }).trim().split(/\s+/).map(Number);
  } catch (error) {
    if (error.status === 1) return [];
    throw error;
  }
}

function processGroup(group) {
  return execFileSync('/bin/ps', ['-ax', '-o', 'pid=,pgid='], { encoding: 'utf8' })
    .trim().split('\n').map(row => row.trim().split(/\s+/).map(Number))
    .filter(([, pgid]) => pgid === group).map(([pid]) => pid);
}

function killOwned(pid) {
  try { process.kill(pid, 'SIGKILL'); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}

function proxyStatus(proxy, target, agent) {
  return new Promise((resolve, reject) => {
    const wire = request(proxy, { path: target, agent, signal: AbortSignal.timeout(3_000) }, response => {
      response.resume();
      response.once('error', reject);
      response.once('end', () => resolve(response.statusCode));
    });
    wire.once('error', reject);
    wire.end();
  });
}

async function browserWorker(binary, proxyOrigin, decoyOrigin) {
  await installProcessTransport();
  for (const target of [proxyOrigin, decoyOrigin]) {
    const { hostname, port } = new URL(target);
    await assertKernelDenied({ host: hostname, port: Number(port) });
  }
  const root = dirname(process.cwd());
  const env = processFixtureEnv(root, process.env.DOVUN_FIXTURE_ORIGIN);
  const profile = join(env.XDG_CONFIG_HOME, 'chromium');
  mkdirSync(profile, { mode: 0o700 });
  assert.deepEqual(readdirSync(profile), []);
  console.log('Scoped Node control received kernel denials for direct fixture, proxy and fake TCP connections');
  const url = env.DOVUN_FIXTURE_ORIGIN + '/preflight';
  const launch = exec(binary, [
    '--headless=new', '--dump-dom', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--enable-logging=stderr',
    `--user-data-dir=${profile}`, `--proxy-server=${proxyOrigin}`, '--proxy-bypass-list=<-loopback>', url,
  ], { env, timeout: 8_000, maxBuffer: 64 * 1024, killSignal: 'SIGKILL' });
  console.log(`Chromium pid=${launch.child.pid} HOME=${env.HOME} user-data-dir=${profile} proxy=${proxyOrigin} target=${url}`);
  try {
    const { stdout, stderr } = await launch;
    if (stderr) console.error(stderr.trim());
    assert.ok(stdout.includes(marker), 'Chromium did not render the owned HTTP preflight page');
  } catch (error) {
    if (error.stderr) console.error(error.stderr.trim());
    throw new Error(`Chromium preflight stopped before Dovun startup (code=${error.code ?? 'none'}, signal=${error.signal ?? 'none'}): ${error.code || error.signal ? 'native launch failed' : error.message}`);
  }
}

async function preflight(t) {
  assert.equal(process.platform, 'darwin', 'Run this preflight on macOS with Seatbelt');
  assert.equal(process.arch, 'arm64', 'This preflight uses the existing macOS arm64 Chromium cache');
  const disk = statfsSync('/private/tmp');
  t.diagnostic(`Physical fixture volume available bytes=${disk.bavail * disk.bsize}`);
  const chromium = cachedChromium();
  t.diagnostic(`Chromium cache version=${chromium.version}, executable=${chromium.binary}`);
  const { provisionHarnessFixture } = await import('./run-harness-isolated.mjs');
  const { root } = provisionHarnessFixture('/private/tmp');
  let allowedRequests = 0;
  let fakeRequests = 0;
  let fakeConnections = 0;
  let proxyRequests = 0;
  let proxyControlRequests = 0;
  let redirectRequests = 0;
  const fake = createServer((_req, res) => { fakeRequests++; res.end(); });
  fake.on('connection', () => { fakeConnections++; });
  let fakeOrigin;
  const allowed = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/redirect') {
      redirectRequests++;
      res.writeHead(307, { Location: fakeOrigin + '/blocked' }).end();
      return;
    }
    if (req.method !== 'GET' || req.url !== '/preflight') { res.writeHead(403).end(); return; }
    allowedRequests++;
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html><p>${marker}</p>`);
  });
  let allowedOrigin;
  const directAgent = new Agent({ keepAlive: false });
  const proxy = createServer((req, res) => {
    proxyRequests++;
    const paths = ['/preflight', '/redirect'];
    const path = paths.find(candidate => req.url === allowedOrigin + candidate);
    if (req.method !== 'GET' || !path) { res.writeHead(403).end(); return; }
    const upstream = request(new URL(path, allowedOrigin), {
      agent: directAgent, signal: AbortSignal.timeout(3_000),
    }, response => {
      if (response.statusCode !== 200) {
        response.resume();
        res.writeHead(502).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      response.pipe(res);
    });
    upstream.once('error', () => res.destroy());
    upstream.end();
  });
  let boundary;
  let child;
  let sampler;
  const observed = new Set();
  try {
    fakeOrigin = await listen(fake);
    allowedOrigin = await listen(allowed);
    const proxyOrigin = await listen(proxy);
    assert.equal(await proxyStatus(proxyOrigin, fakeOrigin + '/blocked', directAgent), 403);
    assert.equal(await proxyStatus(proxyOrigin, allowedOrigin + '/redirect', directAgent), 502);
    assert.equal(redirectRequests, 1);
    proxyControlRequests = proxyRequests;
    boundary = await openProcessBoundary({
      root, listener: allowed, paths: ['/preflight'],
      readFiles: [entry, fileURLToPath(new URL('./harness-process-boundary.mjs', import.meta.url)),
        fileURLToPath(new URL('./harness-process-transport.mjs', import.meta.url))],
      readDirs: [chromium.bundle], executables: [chromium.binary, ...chromium.programs],
    });
    child = boundary.spawnNode([entry, '--browser', chromium.binary, proxyOrigin, fakeOrigin]);
    if (child.pid) sampler = setInterval(() => {
      for (const pid of processGroup(child.pid)) observed.add(pid);
    }, 50);
    assert.deepEqual(await once(child, 'close'), [0, null], 'Chromium preflight blocked; product, Harness SSE, and scheduling were not started');
    assert.equal(allowedRequests, 1, 'Browser did not reach the owned fixture through its transport');
  } finally {
    clearInterval(sampler);
    try {
      await boundary?.close();
      const groupMembers = child?.pid ? processGroup(child.pid) : [];
      if (groupMembers.length) killOwned(-child.pid);
      const tagged = fixtureProcesses(root);
      for (const pid of tagged) killOwned(pid);
      const running = () => [...new Set([...fixtureProcesses(root), ...(child?.pid ? processGroup(child.pid) : [])])];
      let remaining = running();
      const deadline = Date.now() + 1_000;
      while (remaining.length && Date.now() < deadline) {
        await delay(40);
        remaining = running();
      }
      const sqliteCreated = !!lstatSync(join(root, 'fixture.db'), { throwIfNoEntry: false });
      const bindingCreated = !!lstatSync(join(root, 'data/sync-device.json'), { throwIfNoEntry: false });
      const profile = join(root, 'config/chromium');
      const profileEntries = lstatSync(profile, { throwIfNoEntry: false }) ? readdirSync(profile).length : null;
      t.diagnostic(JSON.stringify({ root, allowedRequests, browserProxyRequests: proxyRequests - proxyControlRequests,
        proxyControlRequests, redirectRequests, fakeConnections, fakeRequests, profileEntries, observedGroupPids: [...observed],
        groupMembersAfterBoundaryClose: groupMembers, taggedAfterBoundaryClose: tagged, remaining, sqliteCreated, bindingCreated }));
      assert.deepEqual(remaining, [], 'Fixture Chromium descendants survived cleanup');
      assert.deepEqual([fakeConnections, fakeRequests, sqliteCreated, bindingCreated], [0, 0, false, false]);
    } finally {
      directAgent.destroy();
      await Promise.all([allowed, fake, proxy].map(close));
      rmSync(root, { recursive: true, force: true });
      assert.ok(!lstatSync(root, { throwIfNoEntry: false }));
      t.diagnostic('Removed only the owned private Chromium run directory');
    }
  }
}

if (process.argv[2] === '--browser') {
  await browserWorker(...process.argv.slice(3));
} else {
  test('fresh cached Chromium reaches only the fixture HTTP page under Seatbelt', { timeout: 15_000 }, preflight);
}
