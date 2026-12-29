// Only for the disposable HTTPS fixture, never attached to a deployed service.
// Read counters on the underlying TCP socket, before TLS decryption. Do not
// inspect traffic, log request data or retain a socket after it closes.
import assert from 'node:assert/strict';

export function trafficSize(args, liveToken) {
  const flags = args.filter(flag => flag.startsWith('--traffic'));
  const wait = args.includes('--wait-refresh');
  const workspace = args.includes('--workspace');
  if (wait && (!workspace || !flags.length)) throw Error('Refresh measurement requires --workspace and --traffic');
  if (args.includes('--gzip-assets') && (!workspace || !flags.length)) {
    throw Error('Asset compression requires --workspace and --traffic');
  }
  if (!flags.length) return;
  if (liveToken || flags.length !== 1 || !/^--traffic=[1-9]\d{0,2}$/.test(flags[0]) ||
      args.some(arg => arg !== flags[0] && !['--network', '--pipe-first', '--pixel', '--workspace', '--wait-refresh', '--gzip-assets'].includes(arg))) {
    throw Error('Traffic measurement requires an isolated Chromium flow and --traffic=2..500');
  }
  const size = Number(flags[0].split('=')[1]);
  if (size < 2 || size > 500) throw Error('Expected 2..500 sample tasks');
  return size;
}

// Limit the optional comparison to static JS, CSS and SVG on the local fixture.
// Mixed API responses, range requests and existing encodings must pass through.
export function compressibleAsset(req, source) {
  return req.method === 'GET' && /^\/assets\/[\w.-]+\.(?:js|css|svg)$/.test(req.url) &&
    source.statusCode === 200 && !source.headers['content-encoding'] &&
    !source.headers['content-range'] && !req.headers.range &&
    (req.headers['accept-encoding'] ?? '').split(',').some(value => value.trim() === 'gzip');
}

export function meterTLS(front, workspace = false) {
  const active = new Map();
  function empty() {
    return { web: [0, 0], signal: [0, 0], pipe: [0, 0], other: [0, 0] };
  }
  let totals = empty();
  function count(row) {
    const { bytesRead, bytesWritten } = row.socket;
    assert.ok(bytesRead >= row.rx && bytesWritten >= row.tx, 'Missing TCP counters');
    totals[row.type ?? 'other'][0] += bytesRead - row.rx;
    totals[row.type ?? 'other'][1] += bytesWritten - row.tx;
    row.rx = bytesRead;
    row.tx = bytesWritten;
  }
  front.on('connection', socket => {
    const port = socket.remotePort;
    const row = { socket, rx: 0, tx: 0 };
    assert.ok(!active.has(port));
    active.set(port, row);
    socket.once('close', () => {
      count(row);
      active.delete(port);
    });
  });
  // The fixture is IPv4 loopback only. Associate a raw connection with its
  // HTTPS route. Leave handshakes without a request and mixed use unassigned.
  function classify(req, type) {
    const row = active.get(req.socket.remotePort);
    assert.ok(row, 'Missing loopback connection');
    row.type = row.type && row.type !== type ? 'other' : type;
  }
  front.on('request', req => classify(req,
    req.url.startsWith('/phone/') || (workspace && !req.url.startsWith('/api/')) ? 'web' : 'other'));
  front.on('upgrade', req => classify(req, req.url === '/phone/signal' ? 'signal'
    : req.url === '/phone/pipe' ? 'pipe' : 'other'));
  return () => {
    for (const row of active.values()) count(row);
    const delta = totals;
    totals = empty();
    return delta;
  };
}
