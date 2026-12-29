import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { estimate, phoneVisits, pilot, rehearsal, simulate, summarizeProbe, workspaceDemand } from './cost.mjs';

test('workspace estimate counts the first load once and never adds forwarded bytes to TLS egress', () => {
  const report = workspaceDemand(10, 80, 20);
  assert.equal(report.direct.min.dailyForwardedBytes, 0);
  assert.equal(report.direct.max.dailyReservedBytes, 0);
  assert.equal(report.direct.min.dailyEgressBytes, 10 * 13922617 + 100 * 8473);
  assert.equal(report.wss.min.dailyForwardedBytes, 10 * 68746 + 80 * 31224 + 20 * 81601);
  assert.equal(report.wss.max.dailyEgressBytes, 10 * 13997685 + 80 * 43692 + 20 * 96961);
  assert.equal(report.wss.max.monthlyEgressDemandGB, 4.3623429);
  assert.equal(report.wss.max.dailyReservedBytes, 74 * 65536);
  assert.equal(workspaceDemand(0, 0, 0).wss.max.dailyReservedBytes, 0);
});

test('compressed first loads use their own path samples and preserve the larger direct observation', () => {
  const gzip = workspaceDemand(10, 80, 20, true);
  assert.equal(gzip.gzipOnFirstLoad, true);
  assert.equal(gzip.direct.min.dailyEgressBytes, 10 * 5078877 + 100 * 8473);
  assert.equal(gzip.direct.max.dailyEgressBytes, 10 * 5990576 + 100 * 8473);
  assert.equal(gzip.direct.max.dailyForwardedBytes, 0);
  assert.equal(gzip.wss.max.dailyEgressBytes, 10 * 5153890 + 80 * 43692 + 20 * 96961);
  assert.equal(gzip.wss.min.dailyForwardedBytes, 10 * 68752 + 80 * 31224 + 20 * 81601);
  assert.deepEqual(workspaceDemand(0, 80, 20, true).wss, workspaceDemand(0, 80, 20).wss);
});

test('workspace estimate distinguishes demand from admitted visits and validates daily counts', () => {
  const refreshed = n => workspaceDemand(0, 0, n).wss.max;
  assert.equal(refreshed(898).quotaLevel, 'normal');
  assert.equal(refreshed(899).quotaLevel, 'warn');
  assert.equal(refreshed(1156).quotaLevel, 'pause-growth');
  assert.equal(refreshed(1286).quotaLevel, 'over-quota');
  assert.equal(refreshed(1286).dailyForwardedBytes, 1286 * 81601);
  assert.equal(refreshed(1286).dailyReservedBytes, 100 * 1024 ** 2);
  for (const input of [[1], [1, -1, 2], [0.4, 1, 0], [0, 2, Infinity], [0, 0, Number.MAX_SAFE_INTEGER]]) {
    assert.throws(() => workspaceDemand(...input), RangeError);
  }
});

const sample = { users: 10000, dailyMB: 10, relayFraction: 0.3, peakSessions: 100 };
const allocate = (device, second = 0) => ({ op: 'allocate', device, second });
const forward = (device, second, bytes) => ({ op: 'forward', device, second, bytes });

test('WSS visits keep forwarded quota, disk reservations and total TLS egress separate', () => {
  const plan = phoneVisits(100, 49968, 65981);
  const unit = readFileSync(new URL('deploy/dovun-phone.service', import.meta.url), 'utf8');
  assert.ok(unit.split('\n').includes('Environment=PHONE_DAILY_BYTES=' + plan.dailyBytes));
  assert.equal(plan.dailyDemand, 4996800);
  assert.equal(plan.reserved, 77 * 65536);
  assert.equal(plan.monthlyEgressGB, 0.197943);
  assert.equal(plan.maxVisitsByQuota, 2098);
  assert.equal(plan.maxFreshVisitsWithGuard, 1888);
  const direct = phoneVisits(100, 0, 12148);
  assert.equal(direct.maxVisitsByQuota, null);
  assert.equal(direct.maxFreshVisitsWithGuard, null);
  assert.equal(direct.warnAtVisit, null);
  assert.equal(direct.reserved, 0);
  assert.equal(direct.monthlyEgressDemand, 36444000);
});

test('WSS budget alerts on the shared reservation, exhaustion only on actual byte demand', () => {
  const forecast = visits => phoneVisits(visits, 235968, 257133);
  const { warnAtVisit, pauseGrowthAtVisit, maxVisitsByQuota, dailyBytes } = forecast(1);
  assert.equal(forecast(warnAtVisit - 1).level, 'normal');
  assert.equal(forecast(warnAtVisit).level, 'warn');
  assert.equal(forecast(pauseGrowthAtVisit - 1).level, 'warn');
  assert.equal(forecast(pauseGrowthAtVisit).level, 'pause-growth');
  assert.equal(maxVisitsByQuota, 444);
  assert.equal(forecast(445).maxFreshVisitsWithGuard, 400);
  assert.equal(phoneVisits(1, dailyBytes + 1, dailyBytes + 1).maxFreshVisitsWithGuard, 0);
  assert.equal(forecast(445).level, 'over-quota');
  assert.equal(phoneVisits(1, dailyBytes - 1, dailyBytes).reserved, dailyBytes);
  assert.equal(phoneVisits(1, dailyBytes - 1, dailyBytes).level, 'pause-growth');
  assert.equal(phoneVisits(1, dailyBytes, dailyBytes).level, 'exhausted');
  assert.equal(phoneVisits(1, 70 * 1024 ** 2 - 65536, dailyBytes).level, 'normal');
  assert.equal(phoneVisits(1, 70 * 1024 ** 2 - 65535, dailyBytes).level, 'warn');
});

test('rejects impossible directions, partial readings and overflow', () => {
  for (const args of [[0.5, 1, 2], [1, -1, 2], [1, 5, 4], [3, 0], [Number.MAX_SAFE_INTEGER, 4, 4],
    [Number.MAX_SAFE_INTEGER, 0, 1]]) assert.throws(() => phoneVisits(...args), RangeError);
});

test('use the selected path, not requested mode, and never bill ingress as extra data', () => {
  const pair = { state: 'succeeded', local: 'host', remote: 'srflx', sent: 10, received: 90 };
  assert.deepEqual(summarizeProbe([
    { mode: 'relay', ...pair }, { ...pair, local: 'prflx' },
    { ...pair, local: 'relay', ingress: { clientIngress: 999, peerIngress: 999 } },
    { ...pair, remote: 'relay' }, { ...pair, local: 'relay', remote: 'relay' },
    { ...pair, remote: 'unknown' }, { ...pair, state: 'checking' },
    { rejected: 403, iceError: 403 }, { rejected: 486, iceError: 486 },
  ]), {
    directBytes: 200, relayBytes: 300, unknownBytes: 200, toTurnClientsBytes: 200,
    failed: 2, relayFractionMin: 3 / 7, relayFractionMax: 5 / 7,
  });
  assert.equal(summarizeProbe([{ connected: false }]).relayFractionMax, null);
  assert.throws(() => summarizeProbe([{ ...pair, sent: -1 }]), /sent/);
});

test('10k remote users produce 900 GB relayed business data before overhead', () => {
  const estimate30 = estimate(sample);
  assert.equal(estimate30.relayedGB, 900);
  assert.equal(estimate30.managedGB, 1080);
  assert.equal(estimate30.managedUSD, 4);
  assert.equal(estimate30.managedWithoutCreditUSD, 54);
  assert.equal(estimate30.selfGiB, 1_080_000_000_000 / 2 ** 30);
  assert.equal(estimate30.selfUSD.toFixed(2), '6.06');
  assert.equal(estimate30.peakMbps, 25.6);
  assert.equal(estimate30.targetMbps, 32);
});

test('fees separate shared credits, TURN client egress, and fixed node rent', () => {
  const partial = estimate({ ...sample, freeGB: 0, includedGiB: 0, toClientFraction: 0.5 });
  assert.equal(partial.managedUSD, 27);
  assert.equal(partial.selfUSD.toFixed(2), '16.06');
  assert.equal(estimate({ ...sample, relayFraction: 0, peakSessions: 0 }).selfUSD, 6);
  assert.equal(estimate({ ...sample, relayFraction: 1 }).managedUSD, 130);
  assert.equal(estimate({ ...sample, dailyMB: 0, peakSessions: 20 }).targetMbps, 6.4);
  assert.equal(estimate({ ...sample, users: 100, dailyMB: 10, relayFraction: 1 }).managedWithoutCreditUSD, 1.8);
});

test('reject invalid counts, days, credits and rates', () => {
  for (const patch of [{ users: -1 }, { users: 1.5 }, { peakSessions: NaN }, { days: 0 }, { days: 32 },
    { freeGB: 1001 }, { includedGiB: -1 }, { overhead: Infinity }, { relayFraction: 1.1 }, { toClientFraction: -0.2 }]) {
    assert.throws(() => estimate({ ...sample, ...patch }), RangeError);
  }
});

test('warn once, refuse new relays, then stop forwarding while preserving local and direct', () => {
  assert.equal(pilot.monthlyBytes, 100_000_000_000);
  assert.equal(pilot.budgetUSD, pilot.monthlyBytes / 1e9 * 0.05);
  const result = rehearsal();
  assert.equal(result.total, 1000);
  assert.deepEqual(result.alerts.map(event => [event.level, event.total]),
    [['warn', 700], ['stop', 900], ['exhausted', 1000]]);
  assert.deepEqual(result.results, ['allocated', 'forwarded', 'forwarded', 'no-new-relay',
    'forwarded', 'monthly-quota', 'allowed', 'allowed']);
  const crossed = simulate([allocate('a'), forward('a', 1, 1001), forward('a', 1, 950), forward('a', 1, 1)],
    { monthlyBytes: 1000 });
  assert.equal(crossed.total, 951);
  assert.equal(crossed.results[1], 'monthly-quota');
  assert.deepEqual(crossed.alerts.map(a => a.level), ['warn', 'stop']);
});

test('a lost meter freezes the relay path until the operator reconciles the budget', () => {
  const result = simulate([allocate('a'), { op: 'meter-lost', second: 0 },
    forward('a', 1, 1), allocate('b', 1), { op: 'local', second: 1 }, { op: 'direct', second: 1 }]);
  assert.equal(result.metering, false);
  assert.deepEqual(result.alerts, [{ level: 'meter-lost', second: 0, total: 0 }]);
  assert.deepEqual(result.results, ['allocated', 'paused', 'paused', 'paused', 'allowed', 'allowed']);
});

test('per-device rate and accumulated quota survive reconnects and isolate other devices', () => {
  const result = simulate([allocate('a'), allocate('a'), forward('a', 0, 32000),
    { op: 'close', device: 'a', second: 0 }, allocate('a'), forward('a', 0, 1),
    forward('a', 1, 10), forward('a', 2, 1), allocate('b', 2), forward('b', 2, 10)], { deviceBytes: 32010 });
  assert.deepEqual(result.results, ['allocated', 'already-active', 'forwarded', 'closed', 'allocated',
    'device-rate', 'forwarded', 'device-quota', 'allocated', 'forwarded']);
  assert.equal(result.total, 32020);
});

test('expire leases, cap simultaneous grants and apply sliding 60-second issue limits', () => {
  const burst = Array.from({ length: pilot.maxActive + 1 }, (_, i) => allocate('d' + i));
  const trial = simulate([...burst, forward('d0', 120, 1), allocate('other', 120)]);
  assert.deepEqual(trial.results.slice(-3), ['concurrency', 'no-lease', 'allocated']);
  const requests = Array.from({ length: 4 }, (_, second) =>
    [allocate('a', second), { op: 'close', device: 'a', second }]).flat();
  assert.deepEqual(simulate([...requests, allocate('a', 59), allocate('a', 60)]).results.slice(-2),
    ['grant-rate', 'allocated']);
  assert.throws(() => simulate([allocate('a', 1), allocate('b', 0)]), /order/);
  assert.throws(() => simulate([allocate('a'), forward('a', 1, -5)]), /bytes/);
});
