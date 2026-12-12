import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import supertest from 'supertest';
import { app } from './app.js';
import { prisma } from './infrastructure/prisma.js';
import ownerRequest from './test-auth.js';
import { dropHarnessCacheForTest, subscribeHarness } from './application/harness-sessions.js';
import { persistedSessionIds, resumeLeaseIds, HARNESS_RESUME_BATCH } from './node-agent/agent.js';
import {
  HARNESS_ADAPTERS_FEATURE, HARNESS_DSH_FEATURE, HARNESS_FEATURE, HARNESS_LIBRARY_FEATURE, HARNESS_WORKSPACE_FEATURE,
} from './node-agent/harness-protocol.js';

const stamp = () => new Date().toISOString();
const capabilities = {
  protocol: 2, providers: [], maxConcurrent: 2, allowedRoots: [], freeBytes: null,
  harnessSessions: HARNESS_FEATURE, harnessLibrary: HARNESS_LIBRARY_FEATURE,
  harnessWorkspace: HARNESS_WORKSPACE_FEATURE, harnessKinds: ['dsh'],
};
const created = { nodes: [] as string[], sessions: [] as string[] };

afterEach(async () => {
  dropHarnessCacheForTest();
  await prisma.harnessCommand.deleteMany({ where: { sessionId: { in: created.sessions } } });
  await prisma.harnessSession.deleteMany({ where: { id: { in: created.sessions } } });
  await prisma.agentNode.deleteMany({ where: { id: { in: created.nodes } } });
  created.sessions.length = 0;
  created.nodes.length = 0;
});

async function createNode(name: string) {
  const response = await ownerRequest(app).post('/api/nodes').send({ name });
  expect(response.status).toBe(200);
  created.nodes.push(response.body.data.node.id as string);
  return { id: response.body.data.node.id as string, token: response.body.data.token as string };
}

function sessionRow(id: string, nodeId: string, extra: Record<string, unknown> = {}) {
  const now = stamp();
  created.sessions.push(id);
  return {
    id, nodeId, activeNodeId: nodeId, harness: 'dsh', locationId: `${id}-location`,
    projectName: 'Resume project', cwd: `/tmp/${id}`, threadId: `${id}-thread`,
    library: true, status: 'ready', startCommandId: `${id}-start`, createdAt: now, updatedAt: now, ...extra,
  };
}

function lease(node: { token: string }, resume?: string) {
  let request = supertest(app).post('/api/v1/node/lease')
    .set('Authorization', `Node ${node.token}`)
    .set('X-Dovun-Node-Features', HARNESS_FEATURE)
    .set('X-Dovun-Harness-Library', HARNESS_LIBRARY_FEATURE)
    .set('X-Dovun-Harness-Workspace', HARNESS_WORKSPACE_FEATURE)
    .set('X-Dovun-Harness-DSH', HARNESS_DSH_FEATURE)
    .set('X-Dovun-Harness-Adapters', HARNESS_ADAPTERS_FEATURE);
  if (resume) request = request.set('X-Dovun-Harness-Resume', resume);
  return request.send({ capabilities, activeJobIds: [], max: 0 }).then((response) => {
    if (response.status !== 200) throw new Error(`lease ${response.status} ${JSON.stringify(response.body)}`);
    return response.body.data as {
      harness?: { sessionId: string };
      harnesses?: Array<{ sessionId: string; snapshotRequested: boolean; commands: unknown[] }>;
    };
  });
}

const leased = (response: Awaited<ReturnType<typeof lease>>, id: string) =>
  (response.harnesses ?? []).find((item) => item.sessionId === id);

it('leases every announced binding of this computer with a snapshot request and no commands', async () => {
  const node = await createNode('resume-multi');
  const other = await createNode('resume-multi-other');
  const ids = Array.from({ length: 5 }, (_, index) => `resume-multi-${index}`);
  await prisma.harnessSession.createMany({ data: [
    ...ids.map((id) => sessionRow(id, node.id)),
    sessionRow('resume-multi-foreign', other.id, { createdAt: '2020-01-01T00:00:00.000Z' }),
    sessionRow('resume-multi-archived', node.id, { archivedAt: stamp(), createdAt: '2020-01-01T00:00:00.000Z' }),
  ] });

  // Idle bindings are not leased until the executor announces them.
  expect((await lease(node)).harnesses ?? []).toHaveLength(0);

  // Archived, foreign and unknown ids are ignored; all five live bindings are leased for a snapshot.
  const resumed = await lease(node, ['resume-multi-missing', 'resume-multi-foreign', 'resume-multi-archived', ...ids].join(','));
  for (const id of ids) expect(leased(resumed, id)).toMatchObject({ sessionId: id, snapshotRequested: true, commands: [] });
  expect(leased(resumed, 'resume-multi-foreign')).toBeUndefined();
  expect(leased(resumed, 'resume-multi-archived')).toBeUndefined();
});

it('keeps the resume request when a client subscribes and unsubscribes before the next lease', async () => {
  const node = await createNode('resume-race');
  const id = 'resume-race-session';
  await prisma.harnessSession.create({ data: sessionRow(id, node.id) });

  expect(leased(await lease(node, id), id)).toMatchObject({ snapshotRequested: true });
  // A quick open/close of the session clears the client refresh mark, not the executor resume mark.
  const stop = subscribeHarness(id, { epoch: 0, seq: 0 }, () => undefined, true);
  stop();
  expect(leased(await lease(node), id)).toMatchObject({ snapshotRequested: true });
});

it('still serves the resumed binding after the first lease is filled by normal commands', async () => {
  const node = await createNode('resume-capacity');
  const busy = Array.from({ length: HARNESS_RESUME_BATCH }, (_, index) => `resume-busy-${index}`);
  const resumedId = 'resume-capacity-session';
  await prisma.harnessSession.createMany({ data: [
    ...busy.map((id, index) => sessionRow(id, node.id, { createdAt: `2026-01-01T00:00:${String(index).padStart(2, '0')}.000Z` })),
    sessionRow(resumedId, node.id, { createdAt: '2026-02-01T00:00:00.000Z' }),
  ] });
  await prisma.harnessCommand.createMany({ data: busy.map((id) => ({
    sessionId: id, commandId: `${id}-queued`, payload: JSON.stringify({ commandId: `${id}-queued`, operation: 'send', expectedEpoch: 1, text: 'busy' }),
    createdAt: stamp(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
  })) });

  const full = await lease(node, resumedId);
  expect(full.harnesses).toHaveLength(HARNESS_RESUME_BATCH);
  expect(leased(full, resumedId)).toBeUndefined();

  await prisma.harnessCommand.updateMany({ where: { commandId: { in: busy.map((id) => `${id}-queued`) } }, data: { status: 'accepted' } });
  const next = await lease(node, resumedId);
  expect(leased(next, resumedId)).toMatchObject({ sessionId: resumedId, snapshotRequested: true, commands: [] });
});

it('reads only valid persisted bindings and pages all of them across a bounded lease window', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dovun-resume-bindings-'));
  try {
    const write = async (dir: string, value: string) => {
      await mkdir(join(root, 'harness', dir), { recursive: true });
      await writeFile(join(root, 'harness', dir, 'session.json'), value);
    };
    // Invalid entries are ordered before the valid ones and must not consume batch slots.
    await write('a-empty', '{}');
    await write('b-torn', '{not json');
    await mkdir(join(root, 'harness', 'c-no-file'), { recursive: true });
    const valid = Array.from({ length: 7 }, (_, index) => `persisted-${index}`);
    for (const [index, id] of valid.entries()) await write(`d-${index}`, JSON.stringify({ sessionId: id, epoch: 1 }));
    await write('e-duplicate', JSON.stringify({ sessionId: valid[0] }));

    const ids = await persistedSessionIds(root);
    expect(ids).toEqual(valid);
    expect(ids).toHaveLength(7);

    const seen = new Set<string>();
    for (let leaseIndex = 0; leaseIndex < 12; leaseIndex += 1) {
      const batch = resumeLeaseIds(ids, leaseIndex);
      expect(new Set(batch).size).toBe(batch.length);
      for (const id of batch) seen.add(id);
    }
    expect(seen).toEqual(new Set(valid));
    // 7 ids fit one 12-id page; three rounds then stop instead of repeating forever.
    expect(resumeLeaseIds(ids, 2)).toHaveLength(7);
    expect(resumeLeaseIds(ids, 3)).toHaveLength(0);

    const many = Array.from({ length: HARNESS_RESUME_BATCH * 2 + 1 }, (_, index) => `many-${index}`);
    const covered = new Set<string>();
    let leases = 0;
    for (; leases < 12; leases += 1) {
      const batch = resumeLeaseIds(many, leases);
      if (!batch.length) break;
      for (const id of batch) covered.add(id);
    }
    expect(covered).toEqual(new Set(many));
    expect(leases).toBeGreaterThan(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
