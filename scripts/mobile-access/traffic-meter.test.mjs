import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { compressibleAsset, meterTLS, trafficSize } from './traffic-meter.mjs';
import { waitForSnapshot } from './traffic-flow.mjs';

test('traffic mode is opt-in, isolated and bounded before starting the desktop', () => {
  assert.equal(trafficSize(['--network'], 'present'), undefined);
  assert.equal(trafficSize(['--traffic=2']), 2);
  assert.equal(trafficSize(['--traffic=500', '--network', '--pixel', '--pipe-first']), 500);
  const full = ['--traffic=100', '--workspace', '--pixel', '--pipe-first'];
  assert.equal(trafficSize(full), 100);
  assert.equal(trafficSize([...full, '--wait-refresh']), 100);
  assert.equal(trafficSize([...full, '--gzip-assets']), 100);
  assert.throws(() => trafficSize(['--gzip-assets', '--workspace']));
  assert.throws(() => trafficSize(['--gzip-assets', '--traffic=100']));
  assert.throws(() => trafficSize([...full, '--gzip-assets'], 'live'));
  assert.throws(() => trafficSize([...full, '--previous-device']));
  assert.throws(() => trafficSize([...full, '--network'], 'present'), /isolated/);
  assert.throws(() => trafficSize(['--wait-refresh', '--traffic=2']));
  assert.throws(() => trafficSize(['--wait-refresh', '--workspace']));
  for (const flag of ['--traffic', '--traffic=', '--traffic=1', '--traffic=501', '--traffic=5.5', '--traffic=20more']) {
    assert.throws(() => trafficSize([flag]));
  }
  for (const flag of ['--same-origin', '--unbind', '--delayed', '--webkit', '--cold-start', '--traffic=5']) {
    assert.throws(() => trafficSize(['--traffic=2', flag]));
  }
  assert.throws(() => trafficSize(['--network', '--traffic=2'], 'present'), /isolated/);
});

test('gzip comparison includes only complete unencoded static assets requested with gzip', () => {
  const req = { method: 'GET', url: '/assets/main-a3.js', headers: { 'accept-encoding': 'br, gzip, zstd' } };
  const source = { statusCode: 200, headers: {} };
  for (const ext of ['js', 'css', 'svg']) {
    assert.ok(compressibleAsset({ ...req, url: '/assets/test-x1.' + ext }, source));
  }
  for (const url of ['/', '/api/work.js', '/phone/assets/main.js', '/assets/demo.js?token', '/assets/main.png']) {
    assert.equal(compressibleAsset({ ...req, url }, source), false);
  }
  for (const headers of [{}, { 'accept-encoding': 'gzip;q=0' }, { ...req.headers, range: 'bytes=0-42' }]) {
    assert.equal(compressibleAsset({ ...req, headers }, source), false);
  }
  assert.equal(compressibleAsset({ ...req, method: 'HEAD' }, source), false);
  assert.equal(compressibleAsset(req, { ...source, statusCode: 304 }), false);
  for (const key of ['content-encoding', 'content-range']) {
    assert.equal(compressibleAsset(req, { ...source, headers: { [key]: 'present' } }), false);
  }
});

function setup(workspace = false) {
  const front = new EventEmitter();
  const sample = meterTLS(front, workspace);
  const connect = (remotePort, bytesRead, bytesWritten) => {
    const socket = Object.assign(new EventEmitter(), { remotePort, bytesRead, bytesWritten });
    front.emit('connection', socket);
    return socket;
  };
  const route = (socket, url, event = 'upgrade') => front.emit(event, { socket: { remotePort: socket.remotePort }, url });
  return { sample, connect, route };
}

test('only the unified fixture counts root static traffic as web, never private API calls', () => {
  for (const workspace of [false, true]) {
    const { connect, route, sample } = setup(workspace);
    const web = connect(1, 9, 400);
    route(web, '/', 'request');
    route(web, '/assets/app.js', 'request');
    route(connect(2, 6, 40), '/api/tasks', 'request');
    const tls = sample();
    assert.deepEqual(tls.web, workspace ? [9, 400] : [0, 0]);
    assert.deepEqual(tls.other, workspace ? [6, 40] : [15, 440]);
  }
});

test('each direction and socket counted once, including closed sockets and reused ports', () => {
  const { sample, connect, route } = setup();
  const web = connect(1, 10, 1000);
  const signal = connect(2, 20, 200);
  const pipe = connect(3, 34, 43);
  route(web, '/phone/mobile.html', 'request');
  route(web, '/phone/assets/test.js', 'request');
  route(signal, '/phone/signal');
  route(pipe, '/phone/pipe');
  web.emit('close');
  assert.deepEqual(sample(), { web: [10, 1000], signal: [20, 200], pipe: [34, 43], other: [0, 0] });
  const peer = connect(1, 43, 34);
  route(peer, '/phone/pipe');
  signal.bytesRead += 3;
  signal.emit('close');
  pipe.bytesWritten += 9;
  assert.deepEqual(sample(), { web: [0, 0], signal: [3, 0], pipe: [43, 43], other: [0, 0] });
  pipe.emit('close');
  peer.emit('close');
  assert.deepEqual(sample(), { web: [0, 0], signal: [0, 0], pipe: [0, 0], other: [0, 0] });
});

test('unknown TLS and mixed routes remain unassigned without rewriting earlier totals', () => {
  const { sample, connect, route } = setup();
  const socket = connect(1, 4, 5);
  const mixed = connect(2, 6, 7);
  route(mixed, '/phone/mobile.html', 'request');
  route(mixed, '/phone/signal');
  assert.deepEqual(sample().other, [10, 12]);
  route(socket, '/phone/pipe');
  socket.bytesRead += 20;
  socket.bytesWritten += 32;
  assert.deepEqual(sample(), { web: [0, 0], signal: [0, 0], pipe: [20, 32], other: [0, 0] });
  socket.bytesRead = 1;
  assert.throws(() => sample(), /counters/);
});

test('cached and incomplete lists cannot satisfy a new snapshot check', async () => {
  const values = [0, 9, 10];
  assert.equal(await waitForSnapshot(async () => values.shift(), 9), 10);
  await assert.rejects(waitForSnapshot(async () => false, 9, 1), /No new complete/);
  await assert.rejects(waitForSnapshot(async () => 9, 9, 1), /No new complete/);
});
