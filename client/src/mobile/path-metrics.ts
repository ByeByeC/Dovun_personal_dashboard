type Path = 'direct' | 'relay' | 'unknown';
type Candidate = 'host' | 'srflx' | 'prflx' | 'relay' | 'unknown';
type Bytes = { sent: number; received: number };
type Route = { path: Path; local: Candidate; remote: Candidate; state: 'succeeded' | 'unknown' };
export type PathSegment = Route & Bytes & { startMs: number; endMs: number };
export type PathReport = Record<Path, Bytes> & {
  samples: number; unreadable: number; switches: number; segments: PathSegment[];
};

const unknown: Route = { path: 'unknown', local: 'unknown', remote: 'unknown', state: 'unknown' };
const zero = (): Bytes => ({ sent: 0, received: 0 });
const valid = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

function counters(row?: { bytesSent?: number; bytesReceived?: number }): Bytes | undefined {
  if (row && valid(row.bytesSent) && valid(row.bytesReceived)) {
    return { sent: row.bytesSent, received: row.bytesReceived };
  }
}

function delta(next: Bytes, previous = zero()) {
  return {
    sent: Math.max(0, next.sent - previous.sent),
    received: Math.max(0, next.received - previous.received),
  };
}

function limit(bytes: Bytes, ceiling: Bytes) {
  return { sent: Math.min(bytes.sent, ceiling.sent), received: Math.min(bytes.received, ceiling.received) };
}

function candidate(report: RTCStatsReport, id: string, type: string): Candidate {
  const row = report.get(id);
  if (!row || row.type !== type) return 'unknown';
  const kind = row.candidateType;
  return kind === 'relay' || kind === 'host' || kind === 'prflx' || kind === 'srflx' ? kind : 'unknown';
}

function route(report: RTCStatsReport, pair: RTCIceCandidatePairStats): Route {
  const local = candidate(report, pair.localCandidateId, 'local-candidate');
  const remote = candidate(report, pair.remoteCandidateId, 'remote-candidate');
  if (pair.state !== 'succeeded') return { ...unknown, local, remote };
  const path = local === 'relay' || remote === 'relay' ? 'relay' :
    local === 'unknown' || remote === 'unknown' ? 'unknown' : 'direct';
  return { local, remote, path, state: 'succeeded' };
}

/** One sampler per data-only peer. No timer, storage, telemetry or credentials.
 * The caller decides when to sample. Counters refer to observed ICE traffic
 * on one browser, never to a provider's billable traffic or signaling. */
export function createPathMetrics(peer: Pick<RTCPeerConnection, 'getStats'>) {
  const report: PathReport = {
    samples: 0, unreadable: 0, switches: 0, segments: [], direct: zero(), relay: zero(), unknown: zero(),
  };
  const start = performance.now();
  let lastMs = 0;
  // Stats IDs are only join keys for this live peer. Keep no raw stats objects.
  const observed = new Map<string, Bytes>();
  let lastPair: { id: string; route: Route } | undefined;
  let transport: { id: string; total?: Bytes; changes?: number } | undefined;
  let gap = false;
  let inFlight: Promise<PathReport> | undefined;

  function snapshot(): PathReport {
    return {
      ...report, direct: { ...report.direct }, relay: { ...report.relay }, unknown: { ...report.unknown },
      segments: report.segments.map(segment => ({ ...segment })),
    };
  }

  function record(info: Route, bytes: Bytes, now: number, split = false) {
    let segment = report.segments[report.segments.length - 1];
    if (split || !segment || segment.local !== info.local || segment.remote !== info.remote ||
        segment.state !== info.state || segment.path !== info.path) {
      segment = { ...info, ...zero(), startMs: lastMs, endMs: now };
      report.segments.push(segment);
    }
    // Switches occur somewhere within a sample interval. Adjacent segment
    // windows may overlap, but byte increments are never shared.
    segment.endMs = now;
    for (const row of [segment, report[info.path]]) {
      row.sent += bytes.sent;
      row.received += bytes.received;
    }
  }

  function observe(stats: RTCStatsReport, now: number) {
    // A nominated pair, a relay configuration or a list of ICE candidates
    // does not identify the actual selected path.
    const transports: RTCTransportStats[] = [];
    stats.forEach(item => { if (item.type === 'transport') transports.push(item); });
    const selected = transports.filter(row => row.selectedCandidatePairId);
    const active = selected.length === 1 ? selected[0] : transports.length === 1 ? transports[0] : undefined;
    if (!active) { report.unreadable++; return; }
    const id = active.selectedCandidatePairId;
    const pair: RTCIceCandidatePairStats | undefined = id ? stats.get(id) : undefined;
    const total = counters(active);
    const previous = transport?.id === active.id ? transport : undefined;
    const interval = total && (previous?.total || !transport) ? delta(total, previous?.total) : undefined;
    const changes = active.selectedCandidatePairChanges;
    const count = lastPair && valid(changes) && valid(previous?.changes) ? Math.max(0, changes - previous.changes) : 0;
    transport = { id: active.id, total, changes };
    const bytes = pair?.type === 'candidate-pair' && (!pair.transportId || pair.transportId === active.id)
      ? counters(pair) : undefined;
    if (!id || !pair || !bytes) {
      report.unreadable++;
      if (interval) {
        record(unknown, interval, now);
        gap ||= !!(interval.sent || interval.received);
      }
      return;
    }

    const switched = !!lastPair && lastPair.id !== id;
    report.switches += Math.max(count, Number(switched));
    const current = route(stats, pair);
    const prior = observed.get(id);
    const reset = prior && (bytes.sent < prior.sent || bytes.received < prior.received);
    observed.set(id, bytes);
    if (gap || reset) {
      // Do not double count bytes already covered by a transport-only sample,
      // or manufacture a new baseline after a counter rolled back.
      if (reset || !interval) report.unreadable++;
      if (interval) record(unknown, interval, now);
      record(current, zero(), now, true);
    } else {
      let tail = zero();
      if (switched && lastPair) {
        // If still available, close the previous segment with its own final
        // counters. Returning to a prior pair later uses its saved baseline.
        const oldPair = stats.get(lastPair.id);
        const final = oldPair?.type === 'candidate-pair' && counters(oldPair);
        if (final) {
          tail = delta(final, observed.get(lastPair.id));
          if (interval) tail = limit(tail, interval);
          observed.set(lastPair.id, final);
          record(lastPair.route, tail, now);
        }
      }
      let added = delta(bytes, prior);
      if (interval && (switched || count)) {
        // A returning pair may still include bytes previously recorded as
        // unknown when its final sample was unavailable.
        if (prior) added = limit(added, delta(interval, tail));
        const residual = delta(delta(interval, tail), added);
        if (residual.sent || residual.received) record(unknown, residual, now);
      }
      record(current, added, now, switched || count > 0);
    }
    lastPair = { id, route: current };
    gap = false;
  }

  async function collect() {
    report.samples++;
    try {
      const stats = await peer.getStats();
      const now = Math.round(performance.now() - start);
      observe(stats, now);
      lastMs = now;
    } catch { report.unreadable++; }
    return snapshot();
  }

  return {
    snapshot,
    sample() {
      return inFlight ??= collect().finally(() => { inFlight = undefined; });
    },
  };
}
