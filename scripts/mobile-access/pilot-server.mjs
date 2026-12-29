// Loopback listener for the controlled network trial and provisioned phone site.
// No workspace API, access log or public listener. Only quota totals persist.
import { createHash, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile } from 'node:fs/promises';
import { createServer as http } from 'node:http';
import { createServer as https } from 'node:https';
import { extname, join, resolve } from 'node:path';
import { attachSignalService } from './signal-service.mjs';
import { isPilotRelay } from '../../server/src/mobile-access/signaling.ts';

const mime = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml',
};
const digest = body => createHash('sha256').update(body).digest('hex');
const invalid = () => Error('INVALID_PILOT_CONFIG');
const bounded = (value, limit) => Number.isSafeInteger(value) && value > 0 && value <= limit;
export const isProvisionedSite = url => url.hostname.replace(/\.$/, '') === 'wwa.cby.red';

async function regular(path, limit, secret = false) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || !bounded(info.size, limit)) throw invalid();
    if (secret && (typeof process.getuid !== 'function' || info.uid !== process.getuid() ||
        info.nlink !== 1 || ![0o400, 0o600].includes(info.mode & 0o7777))) throw invalid();
    const bytes = await file.readFile();
    if (bytes.length !== info.size) throw invalid();
    return bytes;
  } finally { await file.close(); }
}

export async function readPilotToken(file) {
  const token = await regular(file, 66, true);
  try {
    const value = token.toString('utf8');
    if (!/^[0-9a-f]{64}(?:\r?\n)?$/.test(value)) throw invalid();
    return value.trimEnd();
  } finally { token.fill(0); }
}

// Pin the build script's manifest format and this revision's shell worker.
// An operator must provide a trusted build directory. Hashes verify that the
// files match each other; they do not authenticate the build publisher.
async function mobileFiles(directory) {
  for (const folder of [directory, join(directory, 'assets')]) {
    if (!(await lstat(folder)).isDirectory()) throw invalid();
  }
  const worker = await regular(join(directory, 'mobile-shell.js'), 256 * 1024);
  const text = worker.toString('utf8');
  const prefix = /^const MOBILE_BUILD = "([a-f0-9]{64})";\nconst MOBILE_FILES = (\[[^\r\n]*\]);\n/.exec(text);
  const source = await readFile(new URL('../../client/src/mobile/shell-worker.js', import.meta.url), 'utf8');
  if (!prefix || text.slice(prefix[0].length) !== source || digest(prefix[2] + source) !== prefix[1]) throw invalid();
  const manifest = JSON.parse(prefix[2]);
  if (!Array.isArray(manifest) || !bounded(manifest.length, 64)) throw invalid();
  const files = new Map([['/mobile-shell.js', worker]]);
  let total = 0;
  for (const tuple of manifest) {
    if (!Array.isArray(tuple) || tuple.length !== 2) throw invalid();
    const [name, hash] = tuple;
    if (typeof name !== 'string' || !/^(mobile\.html|assets\/[a-zA-Z0-9._-]+\.(css|js|svg))$/.test(name) ||
        files.has('/' + name) || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw invalid();
    const body = await regular(join(directory, name), 8 * 1024 * 1024);
    total += body.length;
    if (total > 16 * 1024 * 1024 || digest(body) !== hash) throw invalid();
    files.set('/' + name, body);
  }
  if (!files.has('/mobile.html') ||
      !['.js', '.css'].every(ext => [...files.keys()].some(path => path.startsWith('/assets/') && path.endsWith(ext)))) {
    throw invalid();
  }
  return files;
}

function pilotRelay({ issueRelay, forceRelay = false, relay = {} }) {
  const { perRoom = 2, global = 12, maxAgeMs = 120_000 } = relay;
  if ((issueRelay !== undefined && typeof issueRelay !== 'function') ||
      typeof forceRelay !== 'boolean' || (forceRelay && !issueRelay) ||
      !bounded(perRoom, 12) || !bounded(global, 120) || !bounded(maxAgeMs, 120_000)) throw invalid();
  let enabled = !!issueRelay;
  let reservations = [];
  let active = 0;
  return {
    forceRelay,
    canRelay: () => enabled,
    // An issued credential can still be valid until its declared expiry. The
    // signaling process cannot cancel existing allocations on a TURN server.
    stopRelay() {
      enabled = false;
      reservations = [];
      return { issuing: false, existingAllocations: 'not-revoked' };
    },
    async issueRelay(room) {
      const now = Date.now();
      reservations = reservations.filter(entry => now - entry.at < 60_000);
      if (!enabled || active >= global || reservations.length >= global ||
          reservations.filter(entry => entry.room === room).length >= perRoom) throw Error('RELAY_UNAVAILABLE');
      // Reserve before awaiting the local issuer. Refusals and timeouts also
      // count. This limits issuance, not the TURN server's own byte quotas.
      reservations.push({ room, at: now });
      active++;
      try {
        const { urls, username, credential, expiresAt } = await issueRelay(room);
        const received = Date.now();
        if (!enabled || !isPilotRelay({ urls, username, credential }) ||
            !Number.isSafeInteger(expiresAt) || expiresAt <= received ||
            expiresAt > received + maxAgeMs) throw Error('RELAY_UNAVAILABLE');
        return { urls, username, credential };
      } finally { active--; }
    },
  };
}

/**
 * staticDir must be a trusted buildMobileWeb output. Supply a dedicated HTTPS
 * origin, a 0600 desktopTokenFile (64 lowercase hex digits) and either
 * tls:{certFile,keyFile} or proxy:true. A local TLS proxy must
 * preserve Host and Origin and overwrite X-Forwarded-Proto with https. Keep
 * request logging disabled at that proxy. The optional in-process issuer must
 * return {urls, username, credential, expiresAt} with expiry in epoch ms,
 * enforce that expiry at TURN and constrain allocations and bandwidth.
 * forceRelay is for controlled TURN trials. forceWss is only for a separate
 * trial site with its own pipe budget. Neither flag comes from the browser.
 */
export async function startPilotServer(options) {
  let server, signal, pipe, expected, key, publicSignal, publicPipe;
  try {
    const { origin, desktopTokenFile, staticDir, port = 0, tls, proxy = false, forceWss = false } = options;
    const entry = new URL(origin);
    if (origin !== entry.origin || entry.protocol !== 'https:' || (port !== 0 && !bounded(port, 65535)) ||
        'host' in options || typeof proxy !== 'boolean' || proxy === !!tls) throw invalid();
    const auto = origin === 'https://127.0.0.1:0';
    if (!auto && entry.port === '0') throw invalid();
    if (typeof forceWss !== 'boolean' || (forceWss && (!options.pipe || options.issueRelay || isProvisionedSite(entry)))) {
      throw invalid();
    }
    const relay = pilotRelay(options);
    const publicAccess = options.publicAccess;
    if (publicAccess !== undefined && (!options.pipe || !publicAccess ||
        !bounded(publicAccess.dailyBytes, 100 * 1024 ** 2) ||
        resolve(publicAccess.quotaFile) === resolve(options.pipe.quotaFile))) throw invalid();
    expected = Buffer.from(await readPilotToken(desktopTokenFile), 'hex');
    const files = await mobileFiles(staticDir);

    function trusted(req) {
      return req.socket.remoteAddress === '127.0.0.1' && req.headers.host === entry.host &&
        req.headersDistinct.host?.length === 1 &&
        (proxy ? req.headers['x-forwarded-proto'] === 'https' : !!req.socket.encrypted);
    }
    function authorize(req) {
      if (!trusted(req) || req.headers.origin !== entry.origin || req.headers['sec-websocket-protocol']) return null;
      const authorization = req.headers.authorization;
      if (authorization === undefined) return 'dial';
      if (req.headersDistinct.authorization?.length !== 1 || !/^Bearer [a-f0-9]{64}$/.test(authorization)) return null;
      const supplied = Buffer.from(authorization.slice(7), 'hex');
      try { return timingSafeEqual(expected, supplied) ? 'listen' : null; }
      finally { supplied.fill(0); }
    }
    // New installations hold their own random routing key. The hash is a
    // public address, never a desktop credential or workspace authorization.
    // Browsers cannot choose a listening namespace by presenting the address.
    const isPublic = req => !!publicAccess && (req.headers.authorization?.startsWith('Dovun ') ||
      req.headers['sec-websocket-protocol'] !== undefined);
    const managed = req => !isPublic(req);
    function publicRole(req) {
      if (!trusted(req) || req.headers.origin !== entry.origin || req.headersDistinct.origin?.length !== 1) return null;
      const protocol = req.headers['sec-websocket-protocol'];
      const auth = req.headers.authorization;
      if (auth === undefined && req.headersDistinct['sec-websocket-protocol']?.length === 1 &&
          /^dovun\.v1\.[a-f0-9]{64}$/.test(protocol)) return { role: 'dial', scope: protocol.slice(9) };
      if (protocol === undefined && req.headersDistinct.authorization?.length === 1 &&
          /^Dovun [a-f0-9]{64}$/.test(auth)) return { role: 'listen', scope: digest('dovun-route-v1:' + auth.slice(6)) };
      return null;
    }
    function serve(req, res) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      res.setHeader('Referrer-Policy', 'no-referrer');
      if (!trusted(req) || req.headers.authorization !== undefined ||
          (req.headers.origin !== undefined && req.headers.origin !== entry.origin)) return res.writeHead(403).end();
      if (!['GET', 'HEAD'].includes(req.method)) return res.writeHead(405, { Allow: 'GET, HEAD' }).end();
      const file = options.pipe ? (req.url.startsWith('/phone/') ? req.url.slice(6) : '') : req.url;
      const body = files.get(file);
      if (!body) return res.writeHead(404).end();
      res.writeHead(200, { 'Content-Type': mime[extname(req.url)], 'Content-Length': body.length });
      res.end(req.method === 'HEAD' ? undefined : body);
    }
    const limits = { maxHeaderSize: 12 * 1024, headersTimeout: 10_000, requestTimeout: 15_000 };
    if (tls) {
      key = await regular(tls.keyFile, 64 * 1024, true);
      const cert = await regular(tls.certFile, 128 * 1024);
      server = https({ ...limits, key, cert, minVersion: 'TLSv1.2', handshakeTimeout: 10_000 }, serve);
    } else server = http(limits, serve);
    server.maxConnections = 96;
    signal = attachSignalService(server, { accepts: managed, pilot: { ...relay, authorize, pipe: !!options.pipe, forceWss } });
    if (options.pipe) {
      const { attachPipeService } = await import('./pipe-service.mjs');
      pipe = attachPipeService(server, { path: '/phone/pipe', quotaFile: options.pipe.quotaFile, dailyBytes: options.pipe.dailyBytes,
        pauseAt90: options.pipe.pauseAt90, onBudget: options.pipe.onBudget,
        accepts: managed, authorize, request: signal.request });
      if (publicAccess) {
        // Independent tables, deadlines and ledger. Never issue paid TURN
        // credentials on this path or charge public frames to the private pilot.
        publicSignal = attachSignalService(server, { accepts: isPublic, pilot: {
          automatic: true, authorize: publicRole, pipe: true, canRelay: () => false, forceWss,
        } });
        publicPipe = attachPipeService(server, {
          path: '/phone/pipe', accepts: isPublic, automatic: true, authorize: publicRole, request: publicSignal.request,
          quotaFile: publicAccess.quotaFile, dailyBytes: publicAccess.dailyBytes,
          maxPairs: 8, pauseAt90: true, onBudget: publicAccess.onBudget,
        });
      }
    }
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        if (auto) entry.port = String(server.address().port);
        server.off('error', reject);
        resolve();
      });
    });
    let closing;
    return {
      port: server.address().port, origin: entry.origin, usage: pipe?.usage,
      publicUsage: publicPipe?.usage, pausePublicRelay: publicPipe?.pauseNew,
      pauseNewRelay: pipe?.pauseNew,
      stopRelay() {
        publicPipe?.stopRelay();
        pipe?.stopRelay();
        return relay.stopRelay();
      },
      close() {
        return closing ??= new Promise(resolve => {
          relay.stopRelay();
          publicPipe?.close();
          publicSignal?.close();
          pipe?.close();
          signal.close();
          expected.fill(0);
          server.close(resolve);
          server.closeAllConnections();
        });
      },
    };
  } catch {
    publicPipe?.close();
    publicSignal?.close();
    pipe?.close();
    signal?.close();
    if (server?.listening) server.close();
    expected?.fill(0);
    throw invalid();
  } finally { key?.fill(0); }
}
