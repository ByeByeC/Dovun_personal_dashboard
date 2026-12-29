// node --import tsx --test scripts/mobile-access/path-metrics.test.mjs
// DOVUN_LOOPBACK_TURN=1 adds the optional, isolated node-turn worker.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { join } from 'node:path';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { chromium } from '@playwright/test';
import { buildSync } from 'esbuild';
import { RTCPeerConnection } from 'werift';
import { createPathMetrics } from '../../client/src/mobile/path-metrics.ts';
import { loopbackSdp } from '../../server/src/mobile-access/signaling.ts';
import { summarizeProbe } from './cost.mjs';
import { summarizeMeters } from './network-summary.mjs';

function displayedTotals(report) {
  return summarizeMeters([{
    采样: report.samples, 读取失败: report.unreadable, 未分类: report.unknown.sent + report.unknown.received,
    发送: report.relay.sent, 接收: report.relay.received,
  }]);
}

// Synthetic statistics exercise switches, counter gaps and redaction, not
// real-device connectivity or measured carrier/relay costs.
const bytes = (sent, received) => ({ bytesSent: sent, bytesReceived: received });
function stats(id, local, remote, sent, received, extra = {}) {
  const report = new Map([
    ['transport', { type: 'transport', id: 'transport', selectedCandidatePairId: id, ...extra }],
    [id, { type: 'candidate-pair', localCandidateId: 'left', remoteCandidateId: 'right', state: 'succeeded',
      ...bytes(sent, received) }],
    ['left', { type: 'local-candidate', candidateType: local }],
    ['right', { type: 'remote-candidate', candidateType: remote }],
  ]);
  return report;
}
function sequence(...reports) {
  return createPathMetrics({ getStats: async () => reports.shift() });
}

test('sample only the selected pair, accumulate deltas, and never read or return private fields', async () => {
  const first = stats('private-pair-key', 'host', 'prflx', 12, 38);
  first.set('nominated', { type: 'candidate-pair', nominated: true, ...bytes(1000, 1000) });
  for (const row of first.values()) {
    for (const field of ['address', 'ip', 'url', 'usernameFragment', 'credential', 'relatedAddress', 'port']) {
      Object.defineProperty(row, field, { enumerable: true, get() { throw Error('must not read'); } });
    }
  }
  const sampler = sequence(first, first, stats('private-pair-key', 'host', 'prflx', 30, 99));
  const initial = await sampler.sample();
  initial.direct.sent = 999;
  initial.segments[0].local = 'other';
  await sampler.sample();
  const final = await sampler.sample();
  assert.deepEqual(final.direct, { sent: 30, received: 99 });
  assert.equal(final.segments.length, 1);
  assert.equal(final.segments[0].local, 'host');
  assert.equal(final.unreadable, 0);
  assert.equal(final.samples, 3);
  assert.doesNotMatch(JSON.stringify(final), /private|address|ip|credential|url|transport|port|nominated/i);
  assert.deepEqual(Object.keys(final.segments[0]).sort(),
    ['endMs', 'local', 'path', 'received', 'remote', 'sent', 'startMs', 'state']);
});

test('close the previous pair with its final delta, split a switch between relay and direct, never re-add totals', async () => {
  const turn = stats('B', 'relay', 'host', 25, 35, bytes(140, 245));
  turn.set('A', { type: 'candidate-pair', ...bytes(115, 210) });
  const back = stats('A', 'srflx', 'host', 120, 250, bytes(155, 290));
  back.set('B', { type: 'candidate-pair', ...bytes(35, 40) });
  const sampler = sequence(stats('A', 'srflx', 'host', 100, 200, bytes(100, 200)), turn, back);
  await sampler.sample();
  await sampler.sample();
  const report = await sampler.sample();
  assert.equal(report.switches, 2);
  assert.deepEqual(report.segments.map(row => [row.path, row.sent, row.received]), [
    ['direct', 115, 210], ['relay', 35, 40], ['direct', 5, 40],
  ]);
  assert.equal(summarizeProbe(report.segments).toTurnClientsBytes, 40);
  assert.deepEqual(report.unknown, { sent: 0, received: 0 });
});

test('missing final counters leave unknown bytes; returning to the first pair does not duplicate them', async () => {
  const sampler = sequence(
    stats('A', 'host', 'host', 30, 50, bytes(30, 50)),
    stats('B', 'host', 'relay', 10, 20, bytes(70, 95)),
    stats('A', 'host', 'host', 65, 80, bytes(75, 100)),
  );
  await sampler.sample();
  await sampler.sample();
  const report = await sampler.sample();
  assert.deepEqual(report.unknown, { sent: 30, received: 25 });
  assert.deepEqual(report.direct, { sent: 35, received: 55 });
  assert.deepEqual(report.relay, { sent: 10, received: 20 });
  assert.equal(summarizeProbe(report.segments).toTurnClientsBytes, 10);
});

test('a switch away and back between samples leaves an explicit unattributed segment', async () => {
  const sampler = sequence(
    stats('A', 'host', 'host', 100, 100, { ...bytes(100, 100), selectedCandidatePairChanges: 1 }),
    stats('A', 'host', 'host', 120, 130, { ...bytes(150, 180), selectedCandidatePairChanges: 3 }),
  );
  await sampler.sample();
  const final = await sampler.sample();
  assert.equal(final.switches, 2);
  assert.deepEqual(final.direct, { sent: 120, received: 130 });
  assert.deepEqual(final.unknown, { sent: 30, received: 50 });
  assert.deepEqual(final.segments.map(row => row.path), ['direct', 'unknown', 'direct']);
});

test('unidentified traffic is separate; relay at either end counts and a failed pair never establishes a path', async () => {
  const failed = stats('f', 'relay', 'host', 2, 3);
  failed.get('f').state = 'failed';
  const sampler = sequence(
    stats('a', 'host', 'not-a-candidate', 10, 12),
    stats('b', undefined, 'relay', 11, 21),
    stats('c', 'relay', 'relay', 5, 6), failed,
  );
  for (let n = 0; n < 4; n++) await sampler.sample();
  const report = sampler.snapshot();
  assert.deepEqual(report.unknown, { sent: 12, received: 15 });
  assert.deepEqual(report.relay, { sent: 16, received: 27 });
  assert.deepEqual(report.direct, { sent: 0, received: 0 });
  const cost = summarizeProbe(report.segments);
  assert.equal(cost.unknownBytes, 27);
  assert.equal(cost.relayBytes, 43);
  assert.equal(cost.toTurnClientsBytes, 22);
  assert.doesNotMatch(JSON.stringify(report), /not-a-candidate/);
});

test('missing selection, partial counters and counter reset cannot be reported as a successful direct sample', async () => {
  const missing = stats('not-selected', 'host', 'host', 999, 999, bytes(100, 200));
  delete missing.get('transport').selectedCandidatePairId;
  const sampler = sequence(missing, stats('a', 'host', 'host', 110, NaN, bytes(110, 210)),
    stats('a', 'host', 'host', 130, 220, bytes(130, 220)),
    stats('a', 'host', 'host', 10, 3, bytes(140, 223)), stats('a', 'host', 'host', 12, 5));
  const initial = displayedTotals(await sampler.sample());
  assert.equal(initial.中继接收, null);
  assert.equal(initial.未分类, 300);
  for (let n = 1; n < 5; n++) await sampler.sample();
  const report = sampler.snapshot();
  assert.equal(report.unreadable, 3);
  assert.deepEqual(report.unknown, { sent: 140, received: 223 });
  assert.deepEqual(report.direct, { sent: 2, received: 2 });
});

test('coalesce concurrent samples and never surface browser exceptions to the page', async () => {
  let calls = 0;
  const sampler = createPathMetrics({ getStats: async () => { calls++; throw Error('sensitive detail'); } });
  const [a, b] = await Promise.all([sampler.sample(), sampler.sample()]);
  assert.equal(calls, 1);
  assert.deepEqual(a, b);
  assert.equal(a.unreadable, 1);
  assert.equal(a.samples, 1);
  assert.equal(a.segments.length, 0);
  assert.doesNotMatch(JSON.stringify(a), /sensitive/);
});

// Real desktop Chromium and an ephemeral werift peer. Only loopback
// candidates leave the browser. No public STUN/TURN, signal server or account.
for (const relay of process.env.DOVUN_LOOPBACK_TURN === '1' ? [false, true] : [false]) {
  test('actual Chromium loopback RTCStatsReport — ' + (relay ? 'forced TURN' : 'direct'), { timeout: 20_000 }, async t => {
    const script = buildSync({
      stdin: { contents: 'export { createPathMetrics } from "./client/src/mobile/path-metrics.ts";' +
        'export { loopbackSdp } from "./server/src/mobile-access/signaling.ts";',
        resolveDir: join(import.meta.dirname, '../..') },
      bundle: true, platform: 'browser', format: 'iife', globalName: 'probe', write: false,
    }).outputFiles[0].text;
    const peer = new RTCPeerConnection({
      iceUseDefaultStunServer: false, iceServers: [], iceUseIpv6: false, iceInterfaceAddresses: { udp4: '127.0.0.1' },
    });
    t.after(() => peer.close());
    const channel = peer.createDataChannel('probe');
    channel.onmessage = event => channel.send(event.data);
    await peer.setLocalDescription(await peer.createOffer());
    const { sdp, ports } = loopbackSdp(peer.localDescription.sdp, { local: true });
    let ice;
    if (relay) {
      const worker = new Worker(new URL('./loopback-turn.mjs', import.meta.url), {
        workerData: { ports }, env: {}, execArgv: [],
      });
      t.after(() => worker.terminate());
      [ice] = await once(worker, 'message');
    }
    const browser = await chromium.launch({
      args: ['--allow-loopback-in-peer-connection', '--disable-features=WebRtcHideLocalIpsWithMdns'],
    });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.route('**/*', route => route.abort());
    await page.addScriptTag({ content: script });
    const answer = await page.evaluate(async ({ sdp, ice }) => {
      const pc = window.pc = new RTCPeerConnection({ iceServers: ice ? [ice] : [], iceTransportPolicy: ice ? 'relay' : 'all' });
      window.opened = new Promise(resolve => {
        pc.ondatachannel = ({ channel }) => {
          if (channel.readyState === 'open') resolve(channel);
          else channel.onopen = () => resolve(channel);
        };
      });
      await pc.setRemoteDescription({ type: 'offer', sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      if (pc.iceGatheringState !== 'complete') await new Promise(resolve => {
        pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') resolve(); };
      });
      return probe.loopbackSdp(pc.localDescription.sdp, { local: true, answer: !ice }).sdp;
    }, { sdp, ice });
    await peer.setRemoteDescription({ type: 'answer', sdp: loopbackSdp(answer, { answer: true }).sdp });
    const report = await page.evaluate(async () => {
      const channel = await window.opened;
      const metrics = probe.createPathMetrics(window.pc);
      await metrics.sample();
      await new Promise(resolve => {
        channel.onmessage = () => resolve();
        channel.send('sample'.repeat(512));
      });
      // A second getStats call immediately after the echo can return the
      // pre-echo sample. Wait for the browser's counters, not a network timer.
      let report;
      for (let n = 0; n < 10; n++) {
        await new Promise(resolve => setTimeout(resolve, 120));
        report = await metrics.sample();
        if (report.direct.received + report.relay.received >= 3072) break;
      }
      window.pc.close();
      return report;
    });
    const path = relay ? 'relay' : 'direct';
    assert(report.samples >= 2);
    assert.equal(report.unreadable, 0);
    assert(report[path].sent >= 3072 && report[path].received >= 3072);
    assert.equal(report.segments.at(-1).path, path);
    const observed = displayedTotals(report);
    assert.equal(observed.缺读数, 0);
    assert.equal(observed.中继发送 + observed.中继接收, summarizeProbe(report.segments).relayBytes);
    if (relay) assert(observed.中继发送 >= 3072 && observed.中继接收 >= 3072);
    else assert.equal(observed.中继发送 + observed.中继接收, 0);
    assert.doesNotMatch(JSON.stringify(report), /127\.0\.|credential|username|turn:|candidatePairId/i);
  });
}
