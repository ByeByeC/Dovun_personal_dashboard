import { statfs } from 'node:fs/promises';
import type { PrismaClient } from '@prisma/client';

// Match the node lease gate. This preflight reads the fixture volume and never supplies a fake capability.
const leaseDiskFloorBytes = 2 * 1024 ** 3;

export type LocationProbe = { location: { id: string }; jobId: string };
type ProbeDatabase = Pick<PrismaClient, 'projectLocation' | 'nodeJob'>;

export async function requireProbeVolumeCapacity(directory: string) {
  const stats = await statfs(directory).catch(() => null);
  const freeBytes = stats ? stats.bavail * stats.bsize : null;
  if (freeBytes === null || freeBytes < leaseDiskFloorBytes) {
    throw new Error(`Node fixture volume cannot satisfy the lease disk check (freeBytes=${freeBytes ?? 'unavailable'}, minimumBytes=${leaseDiskFloorBytes})`);
  }
}

async function readProbeDetails(db: ProbeDatabase, { location: { id }, jobId }: LocationProbe) {
  const [location, job] = await Promise.all([
    db.projectLocation.findUnique({
      where: { id },
      select: { status: true, verifiedAt: true, node: { select: { status: true, lastSeenAt: true, capabilitiesJson: true } } },
    }),
    db.nodeJob.findUnique({
      where: { id: jobId, kind: 'probe' },
      select: { status: true, startedAt: true, endedAt: true },
    }),
  ]);
  const node = location?.node;
  let capabilities: { freeBytes?: unknown; maxConcurrent?: unknown } | null = null;
  try { capabilities = JSON.parse(node?.capabilitiesJson ?? 'null'); } catch { /* Invalid heartbeat data is unavailable. */ }
  const freeBytes = typeof capabilities?.freeBytes === 'number' ? capabilities.freeBytes : null;
  const belowDiskFloor = freeBytes !== null && freeBytes < leaseDiskFloorBytes;
  return {
    locationId: id,
    locationStatus: location?.status ?? 'missing',
    verifiedAt: location?.verifiedAt ?? null,
    probe: { jobId, status: job?.status ?? 'missing', startedAt: job?.startedAt ?? null, endedAt: job?.endedAt ?? null },
    heartbeat: {
      nodeStatus: node?.status ?? 'missing',
      lastSeenAt: node?.lastSeenAt ?? null,
      reportedFreeBytes: freeBytes,
      reportedMaxConcurrent: typeof capabilities?.maxConcurrent === 'number' ? capabilities.maxConcurrent : null,
      slotsUnderLastReportedDiskGate: belowDiskFloor ? 0 : null,
      slotEvidence: freeBytes === null ? 'freeBytes unavailable' : belowDiskFloor ? 'disk gate' : 'lease request slots not recorded',
    },
  };
}

export async function withProbeDiagnostics(
  db: ProbeDatabase,
  probes: LocationProbe[],
  wait: () => Promise<void>,
  describeWait: () => object = () => ({}),
) {
  try {
    await wait();
  } catch {
    const waitDetails = describeWait();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const snapshot = await Promise.race([
      Promise.all(probes.map((probe) => readProbeDetails(db, probe))).catch(() => 'diagnostic read failed'),
      new Promise<string>((resolve) => { timer = setTimeout(() => resolve('diagnostic read timed out'), 1_000); }),
    ]).finally(() => clearTimeout(timer));
    // Report only selected fields from the fixture. A network error or a job payload can carry credentials.
    throw new Error(`Project location probe failed: ${JSON.stringify({ probes: probes.map(({ location, jobId }) => ({ locationId: location.id, jobId })), snapshot, ...waitDetails })}`);
  }
}

export async function driveLocationProbes(
  db: ProbeDatabase,
  probes: LocationProbe[],
  drive: (until: () => Promise<boolean>) => Promise<void>,
  expected: 'verified' | 'settled' = 'verified',
) {
  const ids = probes.map(({ location }) => location.id);
  await withProbeDiagnostics(db, probes, () => drive(async () => {
    const locations = await db.projectLocation.findMany({
      where: { id: { in: ids } },
      select: { status: true },
    });
    return locations.length === ids.length && locations.every(({ status }) =>
      expected === 'verified' ? status === 'verified' : status !== 'pending');
  }), () => ({ expected }));
}
