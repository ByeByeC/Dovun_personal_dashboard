// Offline estimates and admission rehearsal only. Never open a socket or issue real credentials.
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { blockSize, budgetLevel, pauseAt, warnAt } from './phone-budget.mjs';

const GB = 1_000_000_000;
const GiB = 2 ** 30;
const cfPrice = 0.05;
const pilotBudgetUSD = 5;

function check(value, field, max = Number.MAX_SAFE_INTEGER, integer = true) {
  if (!Number.isFinite(value) || value < 0 || value > max || (integer && !Number.isSafeInteger(value))) {
    throw new RangeError('Invalid ' + field);
  }
  return value;
}

// Current single-process WSS pilot, one UTC day starting at zero. The
// reservation file rounds up the cumulative bytes, never each visit. TLS
// egress already includes the relayed frames. No price or capacity guarantee.
export function phoneVisits(visits, forwarded, egress) {
  check(visits, 'visits');
  check(egress, 'egress');
  check(forwarded, 'forwarded', egress);
  const block = blockSize, dailyBytes = 100 * 1024 ** 2;
  const dailyDemand = check(visits * forwarded, 'daily demand');
  const monthlyEgressDemand = check(visits * egress * 30, 'monthly egress demand');
  const reserved = Math.min(dailyBytes, Math.ceil(dailyDemand / block) * block);
  // First visit whose block reservation reaches the corresponding threshold.
  const reaches = fraction => forwarded ? Math.floor((dailyBytes * fraction - block) / forwarded) + 1 : null;
  const maxVisitsByQuota = forwarded ? Math.floor(dailyBytes / forwarded) : null;
  const pauseGrowthAtVisit = reaches(pauseAt);
  return {
    simulation: true, visits, dailyBytes, dailyDemand, reserved,
    warnAtVisit: reaches(warnAt), pauseGrowthAtVisit, maxVisitsByQuota,
    // One new pair per visit, sequentially. The pair crossing 90% may finish.
    maxFreshVisitsWithGuard: forwarded ? Math.min(pauseGrowthAtVisit, maxVisitsByQuota) : null,
    level: dailyDemand > dailyBytes ? 'over-quota'
      : budgetLevel({ dailyBytes, bytes: dailyDemand, reservedBytes: reserved }),
    monthlyEgressDemand, monthlyEgressGB: monthlyEgressDemand / GB,
  };
}

// Replay only the 100-task sample, the one with matched direct and WSS runs.
// A first visit loads the site and pairs. It excludes the separate edit trial.
// Visit totals already contain the TLS-wrapped relay traffic.
function workspaceSamples(gzip) {
  const file = new URL('../../docs/goal-workspace/dovun-productization/evidence/workspace-' +
    (gzip ? 'gzip' : 'loopback') + '-20261229.csv', import.meta.url);
  const [header, ...lines] = readFileSync(file, 'utf8').trim().split(/\r?\n/).map(line => line.split(','));
  return lines.filter(row => row[0] === '100').map(row => {
    const field = key => row[header.indexOf(key)];
    const bytes = key => {
      if (!/^\d+$/.test(field(key))) throw Error('Invalid workspace measurement');
      return check(Number(field(key)), key);
    };
    if (gzip && !bytes('gzip_assets')) throw Error('Missing compressed assets');
    for (const stage of gzip ? ['pair'] : ['pair', 'visit']) {
      const tx = ['web', 'signal', 'pipe', 'other'].reduce((n, route) => n + bytes(stage + '_' + route + '_tx'), 0);
      if (tx !== bytes(stage + '_tx') || bytes(stage + '_bytes') > tx ||
          (field('path') === 'rtc' && bytes(stage + '_bytes') !== 0)) throw Error('Inconsistent workspace measurement');
    }
    if (!gzip && bytes('visit_bytes') !== bytes('reopen_bytes') + bytes('complete_bytes')) throw Error('Invalid visit total');
    return { path: field('path'), copy: field('copy'), bytes };
  });
}

export function workspaceDemand(pair, warm, refreshed, gzipAssets = false) {
  const counts = { pair: check(pair, 'pair'), warm: check(warm, 'warm'), refreshed: check(refreshed, 'refreshed') };
  const visits = workspaceSamples(false);
  // Only replace the initial pairing sample. The 301 s refresh trial and
  // cached returns have their own data, independent of the asset experiment.
  const pairs = gzipAssets ? workspaceSamples(true) : visits;
  const scenario = path => {
    const initial = pairs.filter(s => s.path === path);
    const routes = visits.filter(s => s.path === path);
    const bound = choose => {
      let forwarded = 0, tx = 0;
      for (const [stage, count] of Object.entries(counts)) {
        const rows = stage === 'pair' ? initial : routes.filter(s => s.copy === stage);
        if (!rows.length) throw Error('Missing paired workspace sample');
        const key = stage === 'pair' ? 'pair' : 'visit';
        forwarded += count * choose(...rows.map(s => s.bytes(key + '_bytes')));
        tx += count * choose(...rows.map(s => s.bytes(key + '_tx')));
      }
      // One composite day, one ledger. Do not round up per connection.
      const day = phoneVisits(1, forwarded, tx);
      return { dailyForwardedBytes: forwarded, dailyEgressBytes: tx, dailyReservedBytes: day.reserved,
        quotaLevel: day.level, monthlyEgressDemandGB: day.monthlyEgressGB };
    };
    return { min: bound(Math.min), max: bound(Math.max) };
  };
  return { simulation: true, sampleTasks: 100, dailyCounts: counts, days: 30, gzipOnFirstLoad: gzipAssets,
    quotaBytesPerDay: phoneVisits(0, 0, 0).dailyBytes, direct: scenario('rtc'), wss: scenario('pipe') };
}

// One browser-side delta per selected pair per interval. Never add server ingress
// to these bytes. Each forwarded packet can appear in multiple counters.
export function summarizeProbe(records) {
  const direct = new Set(['host', 'srflx', 'prflx']);
  const summary = { directBytes: 0, relayBytes: 0, unknownBytes: 0, toTurnClientsBytes: 0, failed: 0 };
  for (const row of records) {
    if (row.rejected || row.connected === false) { summary.failed++; continue; }
    const sent = check(row.sent, 'sent');
    const received = check(row.received, 'received');
    const bytes = sent + received;
    if (row.state !== 'succeeded') summary.unknownBytes += bytes;
    else if (row.local === 'relay' || row.remote === 'relay') {
      summary.relayBytes += bytes;
      if (row.local === 'relay') summary.toTurnClientsBytes += received;
      if (row.remote === 'relay') summary.toTurnClientsBytes += sent;
    } else if (direct.has(row.local) && direct.has(row.remote)) summary.directBytes += bytes;
    else summary.unknownBytes += bytes;
  }
  const total = check(summary.directBytes + summary.relayBytes + summary.unknownBytes, 'total');
  return { ...summary, relayFractionMin: total ? summary.relayBytes / total : null,
    relayFractionMax: total ? (summary.relayBytes + summary.unknownBytes) / total : null };
}

// Price snapshot and the deliberately conservative direction assumption are in relay-cost.md.
export function estimate({ users, dailyMB, relayFraction, peakSessions, days = 30, overhead = 0.2,
  toClientFraction = 1, freeGB = 1000, includedGiB = 1000, peakKbps = 256, reserve = 0.25 }) {
  check(users, 'users');
  check(dailyMB, 'dailyMB', Number.MAX_SAFE_INTEGER, false);
  check(peakSessions, 'peakSessions');
  check(peakKbps, 'peakKbps');
  if (!check(days, 'days', 31)) throw new RangeError('Invalid days');
  check(freeGB, 'freeGB', 1000, false);
  check(includedGiB, 'includedGiB', 1000, false);
  check(overhead, 'overhead', Number.MAX_SAFE_INTEGER, false);
  check(reserve, 'reserve', Number.MAX_SAFE_INTEGER, false);
  check(relayFraction, 'relayFraction', 1, false);
  check(toClientFraction, 'toClientFraction', 1, false);

  const relayedGB = users * dailyMB * days * relayFraction / 1000;
  const outgoingGB = check(relayedGB * (1 + overhead), 'outgoingGB', Number.MAX_SAFE_INTEGER, false);
  const managedGB = outgoingGB * toClientFraction;
  const selfGiB = outgoingGB * GB / GiB;
  const peakMbps = check(peakSessions * peakKbps / 1000, 'peakMbps', Number.MAX_SAFE_INTEGER, false);
  return { users, relayFraction, relayedGB, managedGB, managedUSD: Math.max(0, managedGB - freeGB) * cfPrice,
    managedWithoutCreditUSD: managedGB * cfPrice, selfGiB, selfUSD: 6 + Math.max(0, selfGiB - includedGiB) * 0.01,
    peakSessions, peakMbps, targetMbps: peakMbps * (1 + reserve) };
}

export const pilot = Object.freeze({
  budgetUSD: pilotBudgetUSD, monthlyBytes: Math.floor(pilotBudgetUSD / cfPrice * GB), deviceBytes: GB, perSecondBytes: 32_000,
  maxActive: 20, leaseSeconds: 120, grantsPerMinute: 4,
});

// A single billing month, simulated on an integer-second timeline. The counter
// tracks total relay egress even when the provider only bills one direction.
export function simulate(events, { monthlyBytes = pilot.monthlyBytes, deviceBytes = pilot.deviceBytes } = {}) {
  if (!check(monthlyBytes, 'monthlyBytes') || !check(deviceBytes, 'deviceBytes')) throw new RangeError('Empty budget');
  const active = new Map();
  const devices = new Map();
  const alerts = [];
  const results = [];
  let total = 0, previous = 0, level = 'normal', metering = true;
  function apply({ second, device, op, bytes }) {
    if (check(second, 'second') < previous) throw new RangeError('Events out of order');
    previous = second;
    if (op === 'local' || op === 'direct') return 'allowed';
    if (op === 'meter-lost') {
      if (metering) alerts.push({ level: 'meter-lost', second, total });
      metering = false;
      active.clear();
      return 'paused';
    }
    if (!metering) return 'paused';
    if (typeof device !== 'string' || !device) throw new Error('Missing synthetic device');
    for (const [id, expires] of active) if (second >= expires) active.delete(id);
    const meter = devices.get(device) ?? { grants: [], bytes: 0, second, burst: 0 };
    if (op === 'close') { active.delete(device); return 'closed'; }
    if (op === 'allocate') {
      if (level === 'stop' || level === 'exhausted') return 'no-new-relay';
      if (meter.bytes >= deviceBytes) return 'device-quota';
      if (active.has(device)) return 'already-active';
      if (active.size >= pilot.maxActive) return 'concurrency';
      meter.grants = meter.grants.filter(time => time > second - 60);
      if (meter.grants.length >= pilot.grantsPerMinute) return 'grant-rate';
      meter.grants.push(second);
      devices.set(device, meter);
      active.set(device, second + pilot.leaseSeconds);
      return 'allocated';
    }
    if (op !== 'forward' || !check(bytes, 'bytes')) throw new Error('Invalid forwarding event');
    if (!active.has(device)) return 'no-lease';
    if (bytes > monthlyBytes - total) return 'monthly-quota';
    if (bytes > deviceBytes - meter.bytes) return 'device-quota';
    if (second !== meter.second) { meter.second = second; meter.burst = 0; }
    if (bytes > pilot.perSecondBytes - meter.burst) return 'device-rate';
    meter.burst += bytes;
    meter.bytes += bytes;
    total += bytes;
    for (const [fraction, name] of [[0.7, 'warn'], [0.9, 'stop'], [1, 'exhausted']]) {
      if (total - bytes < monthlyBytes * fraction && total >= monthlyBytes * fraction) {
        level = name;
        alerts.push({ level, second, total });
      }
    }
    return 'forwarded';
  }
  for (const event of events) results.push(apply(event));
  return { total, level, metering, alerts, results };
}

export function rehearsal() {
  // Scale the monthly quota to 1,000 bytes to exercise every threshold without a network.
  const send = bytes => ({ second: 1, device: 'demo', op: 'forward', bytes });
  return simulate([
    { second: 0, device: 'demo', op: 'allocate' }, send(700), send(200),
    { second: 1, device: 'new', op: 'allocate' }, send(100), send(1),
    { second: 2, op: 'direct' }, { second: 2, op: 'local' },
  ], { monthlyBytes: 1000 });
}

function printEstimate(args) {
  if (args[0] === '--workspace') {
    const gzip = args.at(-1) === '--gzip-assets';
    const counts = args.slice(1, gzip ? -1 : undefined);
    if (counts.length !== 3 || counts.some(value => !/^\d+$/.test(value))) {
      throw Error('Usage: node cost.mjs --workspace newPairs warmVisits refreshedVisits [--gzip-assets]');
    }
    return console.log(JSON.stringify(workspaceDemand(...counts.map(Number), gzip), null, 2));
  }
  if (args[0] === '--phone') {
    if (args.length !== 4 || args.slice(1).some(value => !/^\d+$/.test(value))) {
      throw Error('Usage: node cost.mjs --phone visits forwardedBytes egressBytes');
    }
    return console.log(JSON.stringify(phoneVisits(...args.slice(1).map(Number)), null, 2));
  }
  if (args.length !== 0 && args.length !== 4) throw new Error('Usage: node cost.mjs [users dailyMB relayFraction peakSessions]');
  const [users, dailyMB, relayFraction, peakSessions] = args.map(Number);
  const cases = args.length ? [estimate({ users, dailyMB, relayFraction, peakSessions })]
    : [100, 1000, 10000, 100000].flatMap(users =>
      [0.1, 0.3, 1].map(share => estimate({ users, dailyMB: 10, relayFraction: share, peakSessions: users / 100 })));
  console.log(JSON.stringify({ synthetic: true, cases, pilot, rehearsal: rehearsal() },
    (_, value) => typeof value === 'number' ? Number(value.toFixed(4)) : value, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) printEstimate(process.argv.slice(2));
