import { expect, it } from 'vitest';
import supertest from 'supertest';
import { app } from './app.js';
import { prisma } from './infrastructure/prisma.js';
import ownerRequest from './test-auth.js';
import {
  HARNESS_ADAPTERS_FEATURE, HARNESS_DSH_FEATURE, HARNESS_FEATURE, HARNESS_LIBRARY_FEATURE, HARNESS_WORKSPACE_FEATURE,
} from './node-agent/harness-protocol.js';

// A restarted executor announces the bindings it persisted. The server must answer with a
// snapshot request for that session and nothing else: no command dispatch, no epoch bypass.
it('leases a persisted library session for a fresh snapshot only when its own executor asks', async () => {
  const owner = ownerRequest(app);
  const created = await owner.post('/api/nodes').send({ name: 'resume-computer' });
  expect(created.status).toBe(200);
  const nodeId = created.body.data.node.id as string;
  const token = created.body.data.token as string;
  const other = await owner.post('/api/nodes').send({ name: 'resume-other-computer' });
  const otherId = other.body.data.node.id as string;
  const stamp = new Date().toISOString();
  const capabilities = {
    protocol: 2, providers: [], maxConcurrent: 2, allowedRoots: [], freeBytes: null,
    harnessSessions: HARNESS_FEATURE, harnessLibrary: HARNESS_LIBRARY_FEATURE,
    harnessWorkspace: HARNESS_WORKSPACE_FEATURE, harnessKinds: ['dsh'],
  };
  const sessionId = 'resume-session';
  try {
    await prisma.harnessSession.create({ data: {
      id: sessionId, nodeId, activeNodeId: nodeId, harness: 'dsh', locationId: 'resume-location',
      projectName: 'Resume project', cwd: '/tmp/resume-project', threadId: 'resume-native-thread',
      library: true, status: 'ready', startCommandId: 'resume-start', createdAt: stamp, updatedAt: stamp,
    } });
    await prisma.harnessSession.create({ data: {
      id: 'resume-foreign-session', nodeId: otherId, activeNodeId: otherId, harness: 'dsh', locationId: 'resume-other-location',
      projectName: 'Other project', cwd: '/tmp/resume-other', threadId: 'resume-other-thread',
      library: true, status: 'ready', startCommandId: 'resume-other-start', createdAt: stamp, updatedAt: stamp,
    } });

    const lease = (resume?: string, as = token) => {
      let request = supertest(app).post('/api/v1/node/lease')
        .set('Authorization', `Node ${as}`)
        .set('X-Dovun-Node-Features', HARNESS_FEATURE)
        .set('X-Dovun-Harness-Library', HARNESS_LIBRARY_FEATURE)
        .set('X-Dovun-Harness-Workspace', HARNESS_WORKSPACE_FEATURE)
        .set('X-Dovun-Harness-DSH', HARNESS_DSH_FEATURE)
        .set('X-Dovun-Harness-Adapters', HARNESS_ADAPTERS_FEATURE);
      if (resume) request = request.set('X-Dovun-Harness-Resume', resume);
      return request.send({ capabilities, activeJobIds: [], max: 0 }).then((response) => {
        if (response.status !== 200) throw new Error(`lease ${response.status} ${JSON.stringify(response.body)}`);
        return response.body.data as
        { harness?: { sessionId: string }; harnesses?: Array<{ sessionId: string; snapshotRequested: boolean; commands: unknown[] }> };
      });
    };

    // An idle bound session is not leased just because the executor restarted.
    const idle = await lease();
    expect(idle.harness).toBeUndefined();
    expect(idle.harnesses ?? []).toHaveLength(0);

    // The persisted binding asks for a snapshot; the session is leased for the restore.
    const resumed = await lease(sessionId);
    const resumedSession = (resumed.harnesses ?? []).find((item) => item.sessionId === sessionId);
    expect(resumedSession).toMatchObject({ sessionId, snapshotRequested: true });
    expect(resumedSession?.commands).toHaveLength(0);

    // Another computer may not claim this binding by putting its id in the header.
    const foreign = await lease(`${sessionId},missing-session`, other.body.data.token as string);
    expect((foreign.harnesses ?? []).some((item) => item.sessionId === sessionId)).toBe(false);
  } finally {
    await prisma.harnessSession.deleteMany({ where: { id: { in: [sessionId, 'resume-foreign-session'] } } });
    await prisma.agentNode.deleteMany({ where: { id: { in: [nodeId, otherId] } } });
  }
});
