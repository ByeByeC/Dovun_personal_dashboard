import assert from 'node:assert/strict';
import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { processFixtureEnv } from './harness-process-boundary.mjs';

export function assertKernelDenied(options) {
  return assert.rejects(new Promise((resolve, reject) => {
    const socket = connect(options);
    socket.setTimeout(2_000, () => socket.destroy(new Error('Expected a kernel denial, received a timeout')));
    socket.once('connect', () => { socket.destroy(); resolve(); });
    socket.once('error', reject);
  }), error => error.code === 'EPERM' || error.code === 'EACCES');
}

export async function installProcessTransport(slot) {
  const root = dirname(process.cwd());
  const origin = new URL(process.env.DOVUN_FIXTURE_ORIGIN);
  assert.ok(origin.protocol === 'http:' && origin.hostname === '127.0.0.1'
    && origin.port && origin.href === origin.origin + '/', 'Harness transport requires its own numeric loopback origin');
  const env = processFixtureEnv(root, origin.origin, slot);
  const seen = { ...process.env };
  if (process.platform === 'darwin') delete seen.__CF_USER_TEXT_ENCODING;
  assert.ok(process.cwd() === join(root, 'workspace')
    && Object.keys(seen).length === Object.keys(env).length
    && Object.keys(env).every(key => seen[key] === env[key]), 'Harness transport refuses an unexpected process environment');
  await assertKernelDenied({ host: origin.hostname, port: Number(origin.port) });
  return async (url, init) => {
    const req = new Request(url, { ...init, redirect: 'error' });
    const target = new URL(req.url);
    assert.ok(target.origin === origin.origin && !target.hash && !target.search && req.method === 'POST',
      'Harness transport blocked a request outside its local business origin');
    const body = Buffer.from(await req.arrayBuffer());
    return new Promise((resolve, reject) => {
      const wire = request({
        socketPath: env.DOVUN_FIXTURE_SOCKET, method: req.method, path: target.pathname,
        headers: { ...Object.fromEntries(req.headers), host: origin.host, 'content-length': body.length },
        signal: AbortSignal.any([req.signal, AbortSignal.timeout(8_000)]),
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.once('error', reject);
        res.once('end', () => {
          if (res.statusCode >= 300 && res.statusCode < 400) {
            reject(new Error('Harness transport blocked an HTTP redirect'));
            return;
          }
          const bytes = [204, 205].includes(res.statusCode) ? null : Buffer.concat(chunks);
          resolve(new Response(bytes, { status: res.statusCode, headers: res.headers }));
        });
      });
      wire.once('error', reject);
      wire.end(body);
    });
  };
}

export function assertNodeProcessConfig() {
  const { DOVUN_NODE_DATA: node, DOVUN_FIXTURE_ORIGIN: origin, DOVUN_DATA_DIR: data } = process.env;
  const config = join(node, 'config.json');
  const stat = lstatSync(config);
  assert.ok(stat.isFile() && (stat.mode & 0o777) === 0o600 && stat.uid === process.getuid()
    && realpathSync(config) === config, 'Harness NodeAgent requires its private config.json');
  const saved = JSON.parse(readFileSync(config, 'utf8'));
  assert.ok(saved.server === origin && typeof saved.token === 'string' && saved.token.length > 0
    && !saved.revokedAt && saved.maxConcurrent === 1, 'Harness NodeAgent refuses a foreign or revoked config');
  assert.deepEqual(saved.roots, [process.cwd()]);
  assert.ok(!lstatSync(join(data, 'sync-device.json'), { throwIfNoEntry: false }), 'Harness NodeAgent refuses a Dovun binding');
}
