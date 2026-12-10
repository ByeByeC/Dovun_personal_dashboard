import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { Agent, createServer, request } from 'node:http';
import { join } from 'node:path';

const sandbox = '/usr/bin/sandbox-exec';
const host = '127.0.0.1';
const limit = 64 * 1024;
const node = realpathSync(process.execPath);

export function processFixtureEnv(root, origin, slot) {
  if (slot !== undefined) assert.match(slot, /^[a-z0-9-]{1,12}$/);
  return {
    HOME: join(root, 'home'), TMPDIR: join(root, 'tmp'),
    XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'xdg-data'),
    XDG_STATE_HOME: join(root, 'state'), XDG_CACHE_HOME: join(root, 'cache'),
    XDG_RUNTIME_DIR: join(root, 'runtime'), TZ: 'UTC', NODE_ENV: 'test',
    PATH: join(root, 'bin'), GIT_CONFIG_NOSYSTEM: '1',
    DOVUN_DATA_DIR: join(root, 'data'), DOVUN_NODE_DATA: join(root, 'node'),
    DOVUN_FIXTURE_ORIGIN: origin, DOVUN_FIXTURE_SOCKET: join(root, slot === undefined ? 'relay.sock' : `r-${slot}.sock`),
  };
}

function seatbeltProfile(root, socket, { readFiles = [], readDirs = [], readLinks = [], executables = [] }) {
  const filter = (kind, path) => {
    assert.ok(!/[\u0000-\u001f\\"]/.test(path), 'Seatbelt path cannot be represented safely');
    return `(${kind} "${path}")`;
  };
  const rule = (operations, kind, paths) => paths.map(path => `(allow ${operations} ${filter(kind, path)})`);
  const programs = [node, ...executables];
  const dirs = [root, '/System/Library', '/usr/lib', ...readDirs];
  const files = [...programs, '/dev/null', '/dev/urandom', ...readFiles];
  for (const path of [...dirs, ...files, socket]) assert.equal(realpathSync(path), path, 'Seatbelt entries require canonical paths');
  for (const path of readLinks) assert.ok(lstatSync(path).isSymbolicLink() && readDirs.includes(realpathSync(path)));
  return [
    '(version 1)', '(deny default)',
    '(allow process-fork sysctl-read)',
    '(allow signal (target self) (target children))',
    '(allow file-read* (literal "/"))',
    '(allow file-write-data (literal "/dev/null"))',
    ...rule('process-exec', 'literal', programs),
    ...rule('file-read* file-map-executable', 'literal', files),
    ...rule('file-read* file-map-executable', 'subpath', dirs),
    ...rule('file-read*', 'literal', readLinks),
    ...rule('file-read-metadata', 'path-ancestors', [...files, ...dirs]),
    ...rule('file-write*', 'subpath', [
      'home', 'tmp', 'config', 'xdg-data', 'state', 'cache', 'runtime', 'node', 'workspace',
    ].map(directory => join(root, directory))),
    // The child has no IP route, DNS service, or other Unix socket. The upstream
    // address belongs to a listener held by the driver throughout this run.
    '(allow system-socket (socket-domain AF_UNIX))',
    `(allow network-outbound (remote unix-socket ${filter('path-literal', socket)}))`,
  ].join('\n');
}

function listenerOrigin(listener) {
  const address = listener.address();
  assert.ok(listener.listening && address?.address === host && address.family === 'IPv4',
    'Harness relay requires a live, owned IPv4 loopback listener');
  return `http://${host}:${address.port}`;
}

function nodeHeaders(headers) {
  return Object.fromEntries(Object.entries(headers).filter(([key]) =>
    key === 'content-type' || key === 'authorization' || key.startsWith('x-dovun-')));
}

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error('Harness relay body exceeds fixture limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function forward(destination, agent, path, headers, body) {
  return new Promise((resolve, reject) => {
    const upstream = request(destination, {
      agent, path, method: 'POST', headers: { ...nodeHeaders(headers), 'content-length': body.length },
      signal: AbortSignal.timeout(5_000),
    }, async response => {
      try {
        assert.ok(response.statusCode < 300 || response.statusCode >= 400, 'Harness relay refuses redirects');
        resolve({ status: response.statusCode, type: response.headers['content-type'], body: await readBody(response) });
      } catch (error) {
        response.destroy();
        reject(error);
      }
    });
    upstream.once('error', reject);
    upstream.end(body);
  });
}

export async function openProcessBoundary({ root, listener, paths, slot, authorize, ...policy }) {
  assert.equal(process.platform, 'darwin', 'Harness process isolation requires macOS Seatbelt. Run in a supported Mac or implement an isolated VM/network namespace backend before using another platform.');
  assert.ok(lstatSync(sandbox).isFile(), 'macOS Seatbelt launcher is unavailable');
  const directory = lstatSync(root);
  assert.ok(directory.isDirectory() && directory.uid === process.getuid()
    && (directory.mode & 0o777) === 0o700 && realpathSync(root) === root, 'Harness process isolation requires a fresh private run directory');
  const origin = listenerOrigin(listener);
  const destination = new URL(origin);
  const env = processFixtureEnv(root, origin, slot);
  const socket = env.DOVUN_FIXTURE_SOCKET;
  assert.ok(Buffer.byteLength(socket) <= 103, 'Harness Unix socket path is too long. Use a fresh fixture under /private/tmp.');
  const routes = new Set(paths);
  for (const path of routes) assert.match(path, /^\/[A-Za-z0-9_/-]+$/);
  assert.ok(routes.size > 0);
  const agent = new Agent({ keepAlive: false });
  const relay = createServer({ requestTimeout: 5_000, headersTimeout: 5_000 }, async (req, res) => {
    try {
      if (req.headers.host !== destination.host || req.method !== 'POST'
        || !(authorize ? await authorize(req.url, req.headers.authorization) : routes.has(req.url))) {
        res.writeHead(403).end();
        return;
      }
      assert.equal(listenerOrigin(listener), origin);
      const body = await readBody(req);
      assert.equal(listenerOrigin(listener), origin);
      const response = await forward(destination, agent, req.url, req.headers, body);
      res.writeHead(response.status, response.type ? { 'content-type': response.type } : {}).end(response.body);
    } catch {
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    }
  });
  relay.listen(socket);
  await once(relay, 'listening');
  const profile = join(root, slot === undefined ? 'seatbelt.sb' : `s-${slot}.sb`);
  const children = new Set();
  let closed = false;
  const stop = async () => {
    if (closed) return;
    closed = true;
    const stopped = [];
    for (const child of children) {
      stopped.push(new Promise(resolve => child.once('close', resolve)));
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    const relayClosed = once(relay, 'close');
    relay.close();
    relay.closeAllConnections();
    agent.destroy();
    await Promise.all([relayClosed, ...stopped]);
  };
  try {
    writeFileSync(profile, seatbeltProfile(root, socket, policy), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    spawnNode(args, { forwardStdout = true } = {}) {
      assert.ok(!closed, 'Harness process boundary is closed');
      const child = spawn(sandbox, ['-f', profile, node, ...args], {
        cwd: join(root, 'workspace'), env, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
      });
      if (forwardStdout) child.stdout.pipe(process.stdout, { end: false });
      child.stderr.pipe(process.stderr, { end: false });
      if (child.pid) {
        children.add(child);
        child.once('close', () => children.delete(child));
      }
      return child;
    },
    async close() {
      await stop();
      rmSync(profile, { force: true });
    },
  };
}
