import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ownerActor, type Actor } from './application/security.js';
import { workActivityArtifactService, type WorkActivityArtifactEvidence } from './application/work-activity-artifacts.js';
import { prisma } from './infrastructure/prisma.js';
import { readHarnessActivitySvg, readHarnessArtifacts } from './node-agent/harness-artifacts.js';
import { HARNESS_FEATURE, HARNESS_SVG_LIMIT, type HarnessMessage } from './node-agent/harness-protocol.js';

const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0L10 10"/></svg>';
const now = () => new Date().toISOString();
const hash = (source: string | Buffer) => createHash('sha256').update(source).digest('hex');
const scratch: string[] = [];

async function fixture(targetKind: 'project' | 'directory' = 'project') {
  const root = await mkdtemp(join(tmpdir(), 'dovun-activity-artifact-'));
  scratch.push(root);
  const cwd = join(root, 'project');
  await mkdir(cwd);
  const file = join(cwd, 'diagram.svg');
  await writeFile(file, svg);

  const actor = { ...ownerActor, id: randomUUID() };
  const { workspaceId } = await prisma.syncWorkspace.upsert({
    where: { id: 'workspace' }, update: {},
    create: { id: 'workspace', workspaceId: randomUUID(), createdAt: now() },
  });
  const node = await prisma.agentNode.create({
    data: { name: 'Fixture node', tokenHash: randomUUID(), capabilitiesJson: JSON.stringify({ harnessSessions: HARNESS_FEATURE }), createdAt: now(), updatedAt: now() },
  });
  const project = await prisma.project.create({ data: { name: 'Fixture project', createdAt: now(), updatedAt: now() } });
  const location = targetKind === 'project'
    ? await prisma.projectLocation.create({
      data: { projectId: project.id, nodeId: node.id, path: cwd, status: 'verified', createdAt: now(), updatedAt: now() },
    })
    : await prisma.harnessDirectory.create({ data: { nodeId: node.id, path: cwd, name: 'Fixture directory' } });
  const requestData = {
    ownerId: actor.id, tracking: 'activity', groupId: randomUUID(), requestHash: 'fixture',
    sourceKind: 'task', sourceTaskId: randomUUID(), sourceSnapshotJson: '{}', briefJson: '{}', briefHash: 'fixture',
    targetNodeId: node.id, targetLocationId: location.id, targetHarness: 'codex', createdAt: now(),
    targetJson: JSON.stringify({
      version: 1, kind: targetKind, nodeId: node.id, locationId: location.id, pairingRevision: node.pairingRevision,
      projectId: targetKind === 'project' ? project.id : undefined, harness: 'codex', path: cwd,
    }),
  };
  const activity = await prisma.workRequest.create({ data: { ...requestData, requestId: randomUUID() } });
  const session = await prisma.harnessSession.create({
    data: {
      nodeId: node.id, locationId: location.id, cwd, projectName: project.name, startCommandId: randomUUID(),
      threadId: randomUUID(), epoch: 2, status: 'ready', createdAt: now(), updatedAt: now(),
    },
  });
  const commandId = randomUUID();
  await prisma.harnessCommand.create({
    data: {
      sessionId: session.id, commandId, status: 'accepted',
      payload: JSON.stringify({ commandId, expectedEpoch: 2, operation: 'send', text: 'Fixture prompt' }),
      createdAt: now(), expiresAt: now(),
    },
  });
  const message: HarnessMessage = { id: randomUUID(), turnId: randomUUID(), role: 'assistant', text: '[diagram](diagram.svg)' };
  const attempt = await prisma.workAttempt.create({
    data: {
      requestId: activity.id, sequence: 1, sessionId: session.id, commandId, nativeThreadId: session.threadId,
      nativeTurnId: message.turnId, createdAt: now(),
    },
  });
  const [native] = await readHarnessArtifacts(message, cwd, [cwd]);
  const resultId = randomUUID();
  const execution = {
    workspaceId, ownerId: actor.id, attemptId: attempt.id, sessionId: session.id, commandId,
    nativeThreadId: session.threadId!, nativeTurnId: message.turnId, epoch: 2,
  };
  const evidence: WorkActivityArtifactEvidence = {
    execution, result: { ...execution, resultId, status: 'completed' }, resultMessageId: message.id,
    output: { messageId: message.id, contentHash: hash(message.text) },
    artifact: { nativeId: native.id, messageId: message.id, turnId: message.turnId, kind: 'svg', resultId, contentHash: hash(svg) },
  };
  const readEvidence = vi.fn(async (): Promise<WorkActivityArtifactEvidence | null> => evidence);
  let roots = [cwd];
  const currentFile = async () => {
    const allowedRoots = targetKind === 'project' ? [cwd] : roots;
    const file = await readHarnessActivitySvg(message, native, cwd, allowedRoots);
    if (file.status === 'unavailable') return file;
    return { ...file, binding: {
      execution, target: { nodeId: node.id, locationId: location.id, pairingRevision: node.pairingRevision },
      resultId, nativeId: native.id, messageId: message.id,
    } };
  };
  const readSvg = vi.fn(async (_binding: Parameters<Parameters<typeof workActivityArtifactService>[0]['readSvg']>[0]) => currentFile());
  const service = workActivityArtifactService({ readEvidence, readSvg });
  const input = { activityId: activity.id, attemptId: attempt.id, nativeId: native.id, resultId };
  const record = () => service.record(actor, workspaceId, input);
  const openInput = (artifactId: string) => ({ activityId: activity.id, attemptId: attempt.id, artifactId });
  const read = (artifactId: string) => service.read(actor, workspaceId, openInput(artifactId));
  const references = () => prisma.workArtifactReference.findMany({ where: { attemptId: attempt.id } });
  const retry = () => prisma.workAttempt.create({ data: { requestId: activity.id, sequence: 2, createdAt: now() } });
  return {
    actor, workspaceId, requestData, node, project, location, activity, attempt, message, native, root, cwd, file, input,
    evidence, readEvidence, readSvg, currentFile, service, record, read, openInput, references, retry,
    revokeRoots: () => { roots = []; },
  };
}

async function capture(f: Awaited<ReturnType<typeof fixture>>) {
  const result = await f.record();
  expect(result.status).toBe('available');
  if (result.status !== 'available') throw new Error(result.reason);
  return result;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of scratch.splice(0)) await rm(root, { recursive: true, force: true });
});

describe('work activity SVG references', () => {
  it('captures a controlled native SVG once and returns a scoped pointer with no paths or content', async () => {
    const f = await fixture();
    const [first, second] = await Promise.all([capture(f), capture(f)]);
    expect(first).toEqual(second);
    expect(first).toEqual({
      status: 'available',
      artifact: { id: expect.stringMatching(/^[a-f0-9]{64}$/), kind: 'svg', name: 'diagram.svg', contentHash: hash(svg) },
      pointer: { kind: 'work-activity-artifact', activityId: f.activity.id, attemptId: f.attempt.id, artifactId: first.artifact.id },
    });
    expect(await f.read(first.artifact.id)).toEqual(first);
    expect(f.readSvg).toHaveBeenCalledWith({
      execution: f.evidence.execution, target: { nodeId: f.node.id, locationId: f.location.id, pairingRevision: f.node.pairingRevision },
      resultId: f.input.resultId, nativeId: f.native.id, messageId: f.message.id,
    });
    const [row] = await f.references();
    expect(await f.references()).toHaveLength(1);
    expect(row).toMatchObject({ requestId: f.activity.id, attemptId: f.attempt.id, contentHash: hash(svg), metadataJson: '{}' });
    expect(JSON.parse(row.referenceJson)).toEqual({
      nativeId: f.native.id, resultId: f.input.resultId, messageId: f.message.id, turnId: f.message.turnId,
      workspaceId: f.workspaceId, executionHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(JSON.stringify(row)).not.toContain(f.cwd);
    expect(JSON.stringify(row)).not.toContain('<svg');
  });

  it('rejects unauthenticated owner scopes, wrong workspaces, cross-group and same-group foreign sources', async () => {
    const f = await fixture();
    const { artifact } = await capture(f);
    const input = f.openInput(artifact.id);
    f.readSvg.mockClear();
    await expect(f.service.read({ ...f.actor, kind: 'connection' } satisfies Actor, f.workspaceId, input))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(f.service.read(f.actor, randomUUID(), input)).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' });
    await expect(f.service.read({ ...f.actor, id: randomUUID() }, f.workspaceId, input))
      .resolves.toEqual({ status: 'unavailable', reason: 'not_found' });
    for (const patch of [{ groupId: randomUUID() }, { sourceTaskId: randomUUID() }]) {
      const activity = await prisma.workRequest.create({ data: { ...f.requestData, ...patch, requestId: randomUUID() } });
      await expect(f.service.read(f.actor, f.workspaceId, { ...input, activityId: activity.id }))
        .resolves.toEqual({ status: 'unavailable', reason: 'not_found' });
    }
    vi.stubEnv('DOVUN_SYNC_URL', 'https://activity-fixture.invalid');
    vi.stubEnv('DOVUN_SYNC_TOKEN', 'fixture-token-for-local-gate-only');
    await expect(f.read(artifact.id)).rejects.toMatchObject({ code: 'WORK_ACTIVITY_LOCAL_ONLY' });
    expect(f.readSvg).not.toHaveBeenCalled();
  });

  it('rejects absent evidence, stale command or epoch, and links from another turn or earlier message', async () => {
    const f = await fixture();
    const otherCommand = { commandId: randomUUID(), epoch: 1 };
    const proof = f.evidence;
    const cases = [
      null,
      { ...proof, execution: { ...proof.execution, ...otherCommand }, result: { ...proof.result, ...otherCommand } },
      { ...proof, result: { ...proof.result, status: 'unknown' as const } },
      { ...proof, artifact: { ...proof.artifact, resultId: randomUUID() } },
      { ...proof, artifact: { ...proof.artifact, turnId: randomUUID() } },
      { ...proof, artifact: { ...proof.artifact, messageId: randomUUID() } },
      { ...proof, artifact: { ...proof.artifact, nativeId: hash('other artifact') } },
    ];
    for (const evidence of cases) {
      f.readEvidence.mockResolvedValueOnce(evidence);
      expect(await f.record()).toEqual({ status: 'unavailable', reason: 'unverified' });
    }
    expect(await f.references()).toEqual([]);
    expect(f.readSvg).not.toHaveBeenCalled();
  });

  it('reports an unsupported artifact kind and rejects raw path or URL input', async () => {
    const f = await fixture();
    f.readEvidence.mockResolvedValueOnce({ ...f.evidence, artifact: { ...f.evidence.artifact, kind: 'pdf' } });
    expect(await f.record()).toEqual({ status: 'unavailable', reason: 'unsupported' });
    for (const nativeId of ['https://artifact.example/diagram.svg', f.file, 'file:///tmp/diagram.svg']) {
      await expect(f.service.record(f.actor, f.workspaceId, { ...f.input, nativeId })).rejects.toMatchObject({ name: 'ZodError' });
    }
    await expect(f.service.record(f.actor, f.workspaceId, { ...f.input, href: 'diagram.svg' })).rejects.toMatchObject({ name: 'ZodError' });
    expect(f.readSvg).not.toHaveBeenCalled();
  });

  it('rechecks actual bytes even when the native SVG ID did not change, and reports missing output', async () => {
    const f = await fixture();
    const { artifact } = await capture(f);
    await writeFile(f.file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(svg)]));
    const [native] = await readHarnessArtifacts(f.message, f.cwd, [f.cwd]);
    expect(native.id).toBe(f.native.id);
    expect(await f.read(artifact.id)).toEqual({ status: 'unavailable', reason: 'changed' });
    await unlink(f.file);
    expect(await f.read(artifact.id)).toEqual({ status: 'unavailable', reason: 'missing' });
    expect(await f.references()).toMatchObject([{ contentHash: hash(svg) }]);
  });

  it('keeps native project reads independent of shared roots and rechecks project state', async () => {
    const f = await fixture();
    const { artifact } = await capture(f);
    f.readSvg.mockClear();
    f.revokeRoots();
    expect(await f.read(artifact.id)).toMatchObject({ status: 'available' });
    expect(f.readSvg).toHaveBeenCalledTimes(1);
    f.readSvg.mockClear();
    await prisma.project.update({ where: { id: f.project.id }, data: { archivedAt: now() } });
    expect(await f.read(artifact.id)).toEqual({ status: 'unavailable', reason: 'permission_revoked' });
    expect(f.readSvg).not.toHaveBeenCalled();
  });

  it('rejects a revoked directory and a pairing change during an asynchronous read', async () => {
    const f = await fixture('directory');
    const { artifact } = await capture(f);
    f.readSvg.mockImplementationOnce(async () => {
      const file = await f.currentFile();
      await prisma.agentNode.update({ where: { id: f.node.id }, data: { pairingRevision: { increment: 1 } } });
      return file;
    });
    expect(await f.read(artifact.id)).toEqual({ status: 'unavailable', reason: 'permission_revoked' });
    await prisma.agentNode.update({ where: { id: f.node.id }, data: { pairingRevision: f.node.pairingRevision } });
    await prisma.harnessDirectory.delete({ where: { id: f.location.id } });
    expect(await f.read(artifact.id)).toEqual({ status: 'unavailable', reason: 'permission_revoked' });
  });

  it('refuses a late capture after retry and keeps existing history scoped to the original attempt', async () => {
    const f = await fixture();
    const { artifact } = await capture(f);
    const later = await f.retry();
    expect(await f.record()).toEqual({ status: 'unavailable', reason: 'superseded' });
    expect(await f.read(artifact.id)).toMatchObject({ status: 'available' });
    expect(await f.service.read(f.actor, f.workspaceId, { ...f.openInput(artifact.id), attemptId: later.id }))
      .toEqual({ status: 'unavailable', reason: 'not_found' });
    expect(await f.references()).toHaveLength(1);
  });

  it('does not publish an old result if the next attempt arrives during capture', async () => {
    const f = await fixture();
    f.readSvg.mockImplementationOnce(async () => {
      const file = await f.currentFile();
      await f.retry();
      return file;
    });
    expect(await f.record()).toEqual({ status: 'unavailable', reason: 'superseded' });
    expect(await f.references()).toEqual([]);
  });

  it('revalidates result provenance, file type and size in the application before issuing a pointer', async () => {
    const f = await fixture();
    const result = await f.currentFile();
    if (result.status !== 'available') throw new Error(result.reason);
    f.readSvg.mockResolvedValueOnce({ ...result, binding: { ...result.binding, target: { ...result.binding.target, nodeId: randomUUID() } } });
    expect(await f.record()).toEqual({ status: 'unavailable', reason: 'unverified' });
    f.readSvg.mockResolvedValueOnce({ ...result, artifact: { ...result.artifact, messageId: randomUUID() } });
    expect(await f.record()).toEqual({ status: 'unavailable', reason: 'unverified' });
    f.readSvg.mockResolvedValueOnce({ ...result, bytes: Buffer.alloc(HARNESS_SVG_LIMIT + 1) });
    expect(await f.record()).toEqual({ status: 'unavailable', reason: 'unsupported' });
    expect(await f.references()).toEqual([]);
    const { artifact } = await capture(f);
    f.readEvidence.mockResolvedValueOnce(null);
    expect(await f.read(artifact.id)).toEqual({ status: 'unavailable', reason: 'unverified' });
  });

  it('rejects absolute links, traversal and escaping symlinks at the node without changing legacy publication', async () => {
    const f = await fixture();
    const outside = join(f.root, 'outside.svg');
    await writeFile(outside, svg);
    await symlink(outside, join(f.cwd, 'escape.svg'));
    const absolute = { ...f.message, text: `[diagram](<${f.file}>)` };
    const [legacy] = await readHarnessArtifacts(absolute, f.cwd, [f.cwd]);
    expect(legacy).toMatchObject({ href: f.file, source: svg });
    expect(await readHarnessActivitySvg(absolute, legacy, f.cwd, [f.cwd])).toEqual({ status: 'unavailable', reason: 'permission_revoked' });
    for (const href of ['../outside.svg', '%2e%2e/outside.svg', 'escape.svg']) {
      const answer = { ...f.message, text: `[diagram](${href})` };
      expect(await readHarnessActivitySvg(answer, { ...f.native, href }, f.cwd, [f.cwd]))
        .toEqual({ status: 'unavailable', reason: 'permission_revoked' });
    }
    expect(await readHarnessActivitySvg({ ...f.message, role: 'user' }, f.native, f.cwd, [f.cwd]))
      .toEqual({ status: 'unavailable', reason: 'unverified' });
  });
});
