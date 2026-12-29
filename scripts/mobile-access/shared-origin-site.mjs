// Test-only TLS host. Match the production split between the root private
// workspace and /phone/. All listeners, browser requests and data are local.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, createHash, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:https';
import { createServer as reserve } from 'node:net';
import { join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { pipeline } from 'node:stream';
import { createGzip } from 'node:zlib';
import { startPilotServer } from './pilot-server.mjs';
import { compressibleAsset, meterTLS } from './traffic-meter.mjs';

const loopback = '127.0.0.1';

// Select a built, local checkout by path. Do not start an existing daemon or
// inherit its keys, database, account files, project roots or sync settings.
async function startHub(env, origin) {
  const root = resolve(process.env.DOVUN_CHECK_HUB_ROOT || process.cwd());
  const dist = process.env.DOVUN_CHECK_WEB_DIST ? resolve(process.env.DOVUN_CHECK_WEB_DIST) : join(root, 'client/dist');
  assert.ok((await stat(join(dist, 'offline-worker.js'))).isFile());
  const data = join(env.HOME, 'private-hub');
  await mkdir(data, { mode: 0o700 });
  const socket = reserve().listen(0, loopback);
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const file = join(data, 'hub.db');
  const key = randomBytes(32).toString('hex');
  const loader = createRequire(join(root, 'package.json')).resolve('tsx');
  const child = spawn(process.execPath, ['--import', loader, join(root, 'server/src/index.ts')], {
    cwd: data, stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      ...env, PORT: String(port), DOVUN_DATA_DIR: data, DATABASE_URL: 'file:' + file,
      DOVUN_SERVER_MODE: '1', DOVUN_BIND_HOST: loopback, DOVUN_OWNER_KEY: key,
      DOVUN_PUBLIC_URL: origin, CLIENT_ORIGIN: origin, DOVUN_STATIC_DIR: dist,
      DOVUN_COORDINATOR_DISABLED: '1', KNOWLEDGE_STORAGE_ROOT: join(data, 'blobs'),
      DOVUN_RUNNER_DIR: join(data, 'runner'), AGENT_WORKSPACE_ROOT: data,
    },
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  async function close() {
    if (child.exitCode === null && !child.signalCode) child.kill();
    const kill = setTimeout(() => child.kill('SIGKILL'), 5000);
    try { await closed; } finally { clearTimeout(kill); }
  }
  const lines = createInterface({ input: child.stdout });
  try {
    await new Promise((accept, reject) => {
      const error = () => {
        clearTimeout(timeout);
        reject(Error('Temporary private workspace did not start'));
      };
      const timeout = setTimeout(error, 30_000);
      child.once('error', error);
      child.once('close', error);
      lines.on('line', line => {
        if (line === 'API listening on http://' + loopback + ':' + port) {
          clearTimeout(timeout);
          child.off('close', error);
          accept();
        }
      });
    });
    return { port, file, key, close };
  } catch (error) {
    await close();
    throw error;
  }
}

// Chromium workers must trust this disposable key outside a single page.
export function fixtureCertificatePin(cert) {
  return createHash('sha256').update(new X509Certificate(cert).publicKey.export({
    format: 'der', type: 'spki',
  })).digest('base64');
}

export async function sharedOriginSite(env, options, { measure = false, withHub = true, recovery = false, gzipAssets = false } = {}) {
  assert.ok(env.HOME !== process.env.HOME && env.DOVUN_DATA_DIR.startsWith(env.HOME + sep));
  assert.ok(!process.env.DOVUN_CHECK_PHONE_TOKEN_FILE && options.tls);
  if (recovery) assert.ok(withHub && !measure && options.pipe);
  if (gzipAssets) assert.ok(withHub && measure);
  const { tls, ...service } = options;
  const cert = await readFile(tls.certFile);
  const spki = fixtureCertificatePin(cert);
  const front = createServer({ key: await readFile(tls.keyFile), cert });
  const meter = measure ? meterTLS(front, withHub) : undefined;
  let compressed = 0;
  let hub, phone, down = false;
  front.listen(0, loopback);
  await once(front, 'listening');
  const port = front.address().port;
  const origin = 'https://' + loopback + ':' + port;
  const host = new URL(origin).host;
  const sockets = new Set();
  front.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  async function offline(value) {
    if (down === value) return;
    if (!value) {
      front.listen(port, loopback);
      await once(front, 'listening');
      down = false;
      return;
    }
    down = true;
    // Refuse new connections, including WebKit retries. Destroying individual
    // responses after a successful TLS handshake is a different failure mode.
    const stopped = new Promise(resolve => front.close(resolve));
    // HTTP closeAllConnections does not cover upgraded WebSockets.
    for (const socket of sockets) socket.destroy();
    await stopped;
    assert.equal(front.listening, false);
  }
  async function close() {
    await Promise.all([offline(true), phone?.close(), hub?.close()]);
  }
  try {
    const startPhone = (dailyBytes = service.pipe.dailyBytes) => startPilotServer({
      ...service, origin, proxy: true, pipe: { ...service.pipe, dailyBytes },
    });
    phone = await startPhone();
    if (withHub) hub = await startHub(env, origin);
    // Forward no cookies or referrer to the public service. Browser cookies
    // and owner sessions still work at the separate private workspace.
    function proxy(req, upgrade) {
      const mobile = req.url.startsWith('/phone/');
      const headers = { ...req.headers, 'x-forwarded-proto': 'https' };
      if (mobile) {
        delete headers.cookie;
        delete headers.referer;
        if (!upgrade) delete headers.authorization;
      }
      return request({ hostname: loopback, port: mobile ? phone.port : hub.port, path: req.url,
        method: req.method, headers, agent: false });
    }
    front.on('request', (req, res) => {
      if (down || req.headers.host !== host) return res.destroy();
      if (!hub && !req.url.startsWith('/phone/')) return res.writeHead(404).end();
      const upstream = proxy(req, false);
      upstream.on('error', () => res.destroy());
      upstream.on('response', source => {
        if (gzipAssets && compressibleAsset(req, source)) {
          const headers = { ...source.headers, 'content-encoding': 'gzip', vary: 'Accept-Encoding' };
          delete headers['content-length'];
          delete headers.etag;
          delete headers['accept-ranges'];
          res.writeHead(source.statusCode, headers);
          pipeline(source, createGzip({ level: 6 }), res, error => {
            if (!error) compressed++;
          });
          return;
        }
        res.writeHead(source.statusCode, source.headers);
        source.pipe(res);
      });
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
    });
    front.on('upgrade', (req, client, head) => {
      if (down || req.headers.host !== host || !['/phone/pipe', '/phone/signal'].includes(req.url)) return client.destroy();
      const upstream = proxy(req, true);
      const stop = () => { client.destroy(); upstream.destroy(); };
      client.on('error', stop);
      upstream.on('error', stop).on('response', stop);
      upstream.on('upgrade', (response, peer, rest) => {
        peer.on('error', stop).on('close', () => client.destroy());
        client.on('close', () => peer.destroy());
        const headers = Object.entries(response.headers).map(([key, value]) => key + ': ' + value);
        client.write(['HTTP/1.1 101 Switching Protocols', ...headers, '', ''].join('\r\n'));
        if (rest.length) client.write(rest);
        if (head.length) peer.write(head);
        peer.pipe(client).pipe(peer);
      });
      upstream.end();
    });
    // Only the disposable connection service restarts. The root site, private
    // server, browser identity and on-disk quota reservations stay in place.
    const faults = recovery ? {
      pauseNew: () => phone.pauseNewRelay(),
      stop: () => phone.close(),
      async restart(limit) {
        await phone.close();
        phone = await startPhone(limit);
      },
    } : undefined;
    return { origin, close, usage: () => phone.usage(), hub, spki, offline, meter, faults,
      publicUsage: () => phone.publicUsage?.(),
      ...(gzipAssets && { gzipCount: () => compressed }) };
  } catch (error) {
    await close();
    throw error;
  }
}
