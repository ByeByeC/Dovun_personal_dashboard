import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from './infrastructure/prisma.js';
import { ownerActor } from './application/security.js';
import { HARNESS_FEATURE, HARNESS_WORKSPACE_FEATURE } from './node-agent/harness-protocol.js';
import { syncHarness, dropHarnessCacheForTest, queueHarnessCommand, createHarnessSession, leaseHarness } from './application/harness-sessions.js';
import {
  authorizeWorkDispatchPlan, createWorkDispatchPlan, readWorkDispatchPlan, hasExplicitDispatchIntent, processWorkDispatch, runWorkDispatchOnce, startWorkDispatch,
} from './application/work-dispatch.js';
import { dispatchCommandIds, dispatchRequestId } from './application/work-dispatch-ids.js';
import { readWorkReceipt, attachWorkAttempt, reserveWorkAttempt, createWorkRequest } from './application/work-requests.js';
import { recordWorkAttemptEvidence } from './application/work-attempt-evidence.js';
import { initialToolGroups, toolsForGroups } from './agent/tool-loading.js';
import { executeBuiltinTool } from './agent/builtin-tools.js';

const now = () => new Date().toISOString();
// Tests exercise the executor with a synthetic owner authorization; the normal chat entry
// creates a stored plan and authorizes it through the explicit plan endpoint.
const start = (actor: Parameters<typeof startWorkDispatch>[0], raw: unknown, authority: Record<string, unknown> = {}) =>
  startWorkDispatch(actor, raw, { identityId: 'work', authorization: { planId: 'test-plan', planHash: 'test-hash' }, ...authority });
const nodeIds: string[] = [];
const projectIds: string[] = [];
const conversationIds: string[] = [];
const messageIds: string[] = [];

async function source(content = '请把这件事交给本机的 Harness 执行') {
  const conversationId = `wd-conversation-${randomUUID()}`;
  const messageId = `wd-message-${randomUUID()}`;
  conversationIds.push(conversationId);
  messageIds.push(messageId);
  await prisma.conversation.create({ data: { id: conversationId, identityId: 'work', createdAt: now(), updatedAt: now() } });
  await prisma.message.create({ data: { id: messageId, conversationId, role: 'user', content, createdAt: now() } });
  return { conversationId, messageId, content };
}

const workContext = {
  schemaVersion: 2 as const, page: 'chat', scope: { kind: 'inbox' as const }, taskId: null, materialId: null,
  selectedTaskIds: [], taskFilter: null, timeZone: 'Asia/Shanghai', referencedApprovalId: null,
  identityId: 'work' as const, timeZoneSource: 'default' as const,
};

async function saveRun(src: Awaited<ReturnType<typeof source>>, context: unknown = workContext) {
  return prisma.agentRun.create({ data: {
    conversationId: src.conversationId, sourceUserMessageId: src.messageId, requestKey: randomUUID(), requestHash: 'fixture',
    contextJson: JSON.stringify(context), modelMessagesJson: '[]', cursorJson: '{}',
    state: 'completed', createdAt: now(), updatedAt: now(),
  } });
}

async function dispatchTool(content: string, args = {}) {
  const src = await source(content);
  const assistantMessageId = `wd-assistant-${randomUUID()}`;
  messageIds.push(assistantMessageId);
  await prisma.message.create({ data: { id: assistantMessageId, conversationId: src.conversationId, role: 'assistant', content: '', createdAt: now() } });
  const saved = await saveRun(src);
  const run = { id: saved.id, leaseToken: 'lease', conversationId: src.conversationId, assistantMessageId, sourceUserMessageId: src.messageId };
  const result = await executeBuiltinTool({ name: 'dispatch_harness', args, context: workContext, run, toolCallId: 'call-propose' });
  return { result, run };
}

async function propose(src: Awaited<ReturnType<typeof source>>, runId: string, extra = {}) {
  const plan = await createWorkDispatchPlan(ownerActor, { conversationId: src.conversationId, messageId: src.messageId, ...extra }, { runId });
  if (!('planId' in plan) || !plan.planId) throw new Error('expected plan');
  return { planId: plan.planId, dto: await readWorkDispatchPlan(ownerActor, plan.planId, src.conversationId) };
}


async function target(overrides: { name?: string; path?: string; verified?: boolean } = {}) {
  const nodeId = `wd-node-${randomUUID()}`;
  const projectId = `wd-project-${randomUUID()}`;
  const locationId = `wd-location-${randomUUID()}`;
  nodeIds.push(nodeId);
  projectIds.push(projectId);
  const timestamp = now();
  await prisma.agentNode.create({ data: {
    id: nodeId, name: overrides.name ?? '工作派发电脑', tokenHash: `token-${nodeId}`, status: 'active', platform: 'darwin', version: 'test',
    capabilitiesJson: JSON.stringify({ harnessSessions: HARNESS_FEATURE }), lastSeenAt: timestamp, createdAt: timestamp, updatedAt: timestamp,
  } });
  await prisma.project.create({ data: { id: projectId, name: '派发测试项目', createdAt: timestamp, updatedAt: timestamp } });
  await prisma.projectLocation.create({ data: {
    id: locationId, projectId, nodeId, path: overrides.path ?? '/tmp/work-dispatch-project',
    status: overrides.verified === false ? 'pending' : 'verified', verifiedAt: timestamp, createdAt: timestamp, updatedAt: timestamp,
  } });
  return { nodeId, projectId, locationId };
}

async function readySession(sessionId: string) {
  const session = await prisma.harnessSession.findUniqueOrThrow({ where: { id: sessionId } });
  const node = await prisma.agentNode.findUniqueOrThrow({ where: { id: session.nodeId } });
  await syncHarness(node, sessionId, {
    type: 'snapshot', threadId: `thread-${sessionId}`, epoch: 1, seq: 1,
    view: { messages: [], turn: null, approvals: [], error: null },
  });
}

beforeEach(async () => {
  dropHarnessCacheForTest();
});

afterEach(async () => {
  await prisma.harnessDispatchPlan.deleteMany({});
  await prisma.workAttemptFinalResult.deleteMany({});
  await prisma.workAttemptEvidence.deleteMany({});
  await prisma.workAttempt.deleteMany({});
  await prisma.harnessDispatch.deleteMany({});
  for (;;) {
    const linked = await prisma.workRequest.count({ where: { previousRequestId: { not: null } } });
    if (!linked) break;
    await prisma.workRequest.deleteMany({ where: { previousRequestId: { not: null } } });
  }
  await prisma.workRequest.deleteMany({});
  await prisma.harnessCommand.deleteMany({ where: { session: { nodeId: { in: nodeIds } } } });
  await prisma.harnessSession.deleteMany({ where: { nodeId: { in: nodeIds } } });
  await prisma.projectLocation.deleteMany({ where: { nodeId: { in: nodeIds } } });
  await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
  await prisma.agentNode.deleteMany({ where: { id: { in: nodeIds } } });
  await prisma.message.deleteMany({ where: { id: { in: messageIds } } });
  await prisma.conversation.deleteMany({ where: { id: { in: conversationIds } } });
  nodeIds.length = 0; projectIds.length = 0; conversationIds.length = 0; messageIds.length = 0;
});

describe('direct work dispatch outbox', () => {
  it('creates the frozen request and dispatch intent in one transaction and rolls back a collision', async () => {
    const first = await source();
    const second = await source('另一个也要交给本机 Harness 执行');
    const where = await target();
    const input = (src: Awaited<ReturnType<typeof source>>, requestId: string) => ({
      requestId,
      source: { kind: 'conversation' as const, conversationId: src.conversationId, messageId: src.messageId },
      brief: { instruction: src.content, scope: '', acceptance: '' },
      target: { nodeId: where.nodeId, locationId: where.locationId, harness: 'codex' as const },
      tracking: 'direct' as const,
    });
    const created = await createWorkRequest(ownerActor, input(first, 'tx-request-a'), {
      dispatch: { operationId: 'same-operation', workspaceId: 'workspace-a' },
    });
    const dispatch = await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: created.id } });
    expect(dispatch).toMatchObject({ operationId: 'same-operation', workspaceId: 'workspace-a' });
    expect(JSON.parse(dispatch.inputJson)).toMatchObject({ operationId: 'same-operation', sessionId: null, pinnedSession: false });
    expect(JSON.parse(dispatch.authorizationJson)).toMatchObject({ workspaceId: 'workspace-a', nodeId: where.nodeId, path: '/tmp/work-dispatch-project' });
    expect(dispatch.requestHash).toBe((await prisma.workRequest.findUniqueOrThrow({ where: { id: created.id } })).requestHash);
    await expect(createWorkRequest(ownerActor, input(second, 'tx-request-b'), {
      dispatch: { operationId: 'same-operation', workspaceId: 'workspace-a' },
    })).rejects.toMatchObject({ code: 'P2002' });
    expect(await prisma.workRequest.count()).toBe(1);
    expect(await prisma.harnessDispatch.count()).toBe(1);
  });

  it('keeps a historical request without an outbox unverified and never sends it', async () => {
    const src = await source();
    await target();
    const requestId = dispatchRequestId(src.conversationId, src.messageId);
    const historical = await createWorkRequest(ownerActor, {
      requestId,
      source: { kind: 'conversation', conversationId: src.conversationId, messageId: src.messageId },
      brief: { instruction: src.content, scope: '', acceptance: '', materialIds: [], taskIds: [], memoryIds: [] },
      target: { nodeId: nodeIds[0]!, locationId: (await prisma.projectLocation.findFirstOrThrow({ where: { nodeId: nodeIds[0]! } })).id, harness: 'codex' },
      tracking: 'direct',
    });
    const result = await start(ownerActor, { conversationId: src.conversationId, messageId: src.messageId, harness: 'codex' }, { identityId: 'work' });
    expect(result).toMatchObject({ status: 'failed', error: 'HISTORICAL_DISPATCH_UNVERIFIED' });
    expect(await prisma.workRequest.count({ where: { id: historical.id } })).toBe(1);
    expect(await prisma.harnessDispatch.count()).toBe(0);
    expect(await prisma.harnessCommand.count()).toBe(0);
    expect(await prisma.workAttempt.count()).toBe(0);
  });

  it('fails when the workspace identity changes after the request was frozen', async () => {
    const src = await source();
    await target();
    const started = await start(ownerActor, { conversationId: src.conversationId, messageId: src.messageId, harness: 'codex' }, { identityId: 'work' });
    const intent = await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: started.workRequestId! } });
    const workspace = await prisma.syncWorkspace.findUniqueOrThrow({ where: { id: 'workspace' } });
    await prisma.syncWorkspace.update({ where: { id: 'workspace' }, data: { workspaceId: 'changed-workspace' } });
    try {
      expect(await processWorkDispatch(intent.id)).toBe('failed');
      expect((await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: intent.id } })).lastError).toBe('WORKSPACE_CHANGED');
      expect(await prisma.harnessCommand.count({ where: { commandId: intent.sendCommandId } })).toBe(0);
    } finally {
      await prisma.syncWorkspace.update({ where: { id: 'workspace' }, data: { workspaceId: workspace.workspaceId } });
    }
  });

  it('does not continue a legacy pending outbox without a current owner authorization', async () => {
    const src = await source();
    await target();
    const started = await start(ownerActor, { conversationId: src.conversationId, messageId: src.messageId, harness: 'codex' });
    const intent = await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: started.workRequestId! } });
    await prisma.harnessDispatch.update({ where: { id: intent.id }, data: { authorizedAt: null, state: 'pending_session' } });
    expect(await processWorkDispatch(intent.id)).toBe('failed');
    expect((await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: intent.id } })).lastError).toBe('DISPATCH_AUTHORIZATION_MISSING');
    expect(await prisma.harnessCommand.count({ where: { commandId: intent.sendCommandId } })).toBe(0);
  });


  it('replays the same confirmed preview and does not merge another plan into its receipt', async () => {
    const src = await source();
    const run = await saveRun(src);
    await target();
    const { planId, dto } = await propose(src, run.id);
    const confirmation = { conversationId: dto.conversationId, planHash: dto.planHash };
    const other = await propose(src, run.id, { scope: '另一个范围' });
    expect(dto.preview?.sendText).toBe(src.content);
    expect(await prisma.workRequest.count()).toBe(0);
    const [first, replay] = await Promise.all([
      authorizeWorkDispatchPlan(ownerActor, planId, confirmation),
      authorizeWorkDispatchPlan(ownerActor, planId, confirmation),
    ]);
    expect(first.workRequestId).toBe(replay.workRequestId);
    expect(await prisma.workRequest.findUnique({ where: { id: first.workRequestId } })).toMatchObject({ requestHash: dto.planHash });
    expect(await prisma.harnessDispatch.findFirst({ where: { workRequestId: first.workRequestId } }))
      .toMatchObject({ authorizationId: planId, requestHash: dto.planHash });
    expect(await readWorkDispatchPlan(ownerActor, other.planId, src.conversationId)).toMatchObject({ workRequestId: null });
    await expect(authorizeWorkDispatchPlan(ownerActor, other.planId, { ...confirmation, planHash: other.dto.planHash }))
      .rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
    expect(await prisma.workRequest.count()).toBe(1);
    expect(await prisma.harnessDispatch.count()).toBe(1);
    expect(await prisma.harnessCommand.count()).toBe(0);
  });

  it('rejects a different owner, conversation, workspace, source text or target at confirmation', async () => {
    const src = await source();
    const run = await saveRun(src);
    const location = await target();
    const { planId, dto } = await propose(src, run.id);
    const confirmation = { conversationId: src.conversationId, planHash: dto.planHash };
    await expect(readWorkDispatchPlan({ ...ownerActor, id: 'other-owner' }, planId, src.conversationId)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(readWorkDispatchPlan(ownerActor, planId, 'other-conversation')).rejects.toMatchObject({ code: 'DISPATCH_PLAN_NOT_FOUND' });
    await expect(authorizeWorkDispatchPlan(ownerActor, planId, { ...confirmation, planHash: 'f'.repeat(64) }))
      .rejects.toMatchObject({ code: 'DISPATCH_PLAN_CHANGED' });
    await prisma.syncWorkspace.update({ where: { id: 'workspace' }, data: { workspaceId: 'different-workspace' } });
    try {
      await expect(readWorkDispatchPlan(ownerActor, planId, src.conversationId)).rejects.toMatchObject({ code: 'DISPATCH_PLAN_NOT_FOUND' });
      await expect(authorizeWorkDispatchPlan(ownerActor, planId, confirmation)).rejects.toMatchObject({ code: 'DISPATCH_PLAN_NOT_FOUND' });
    } finally {
      await prisma.syncWorkspace.update({ where: { id: 'workspace' }, data: { workspaceId: dto.workspaceId } });
    }
    await prisma.message.update({ where: { id: src.messageId }, data: { content: '改过的交代' } });
    await expect(authorizeWorkDispatchPlan(ownerActor, planId, confirmation)).rejects.toMatchObject({ code: 'DISPATCH_PLAN_CHANGED' });
    await prisma.message.update({ where: { id: src.messageId }, data: { content: src.content } });
    await prisma.projectLocation.update({ where: { id: location.locationId }, data: { path: '/tmp/different-registered-path' } });
    await expect(authorizeWorkDispatchPlan(ownerActor, planId, confirmation)).rejects.toMatchObject({ code: 'DISPATCH_PLAN_CHANGED' });
    await prisma.projectLocation.update({ where: { id: location.locationId }, data: { path: dto.preview!.target.registeredCwd } });
    await prisma.agentNode.update({ where: { id: location.nodeId }, data: { pairingRevision: { increment: 1 } } });
    await expect(authorizeWorkDispatchPlan(ownerActor, planId, confirmation)).rejects.toMatchObject({ code: 'DISPATCH_PLAN_CHANGED' });
    expect(await prisma.harnessDispatchPlan.findUnique({ where: { id: planId } })).toMatchObject({ usedAt: null });
    expect(await prisma.workRequest.count()).toBe(0);
  });

  it('prefers the saved source binding and requires the user to name a different location', async () => {
    const src = await source();
    const bound = await target({ name: 'Source Mac', path: '/tmp/bound-fixture' });
    const other = await target({ name: 'Other Mac', path: '/tmp/other-fixture' });
    const topic = await prisma.topic.create({ data: { name: '合成派发清单', createdAt: now(), updatedAt: now() } });
    const scopeType_scopeId = { scopeType: 'topic', scopeId: topic.id };
    await prisma.projectBinding.create({ data: { ...scopeType_scopeId, projectId: bound.projectId, updatedAt: now() } });
    try {
      const run = await saveRun(src, { ...workContext, scope: { kind: 'topic', topicId: topic.id } });
      const { planId, dto } = await propose(src, run.id);
      expect(dto.preview?.target.locationId).toBe(bound.locationId);
      const modelChoice = await createWorkDispatchPlan(ownerActor, {
        conversationId: src.conversationId, messageId: src.messageId, locationId: other.locationId,
      }, { runId: run.id });
      expect(modelChoice).toMatchObject({ needsTarget: [{ locationId: bound.locationId }] });
      const explicit = await source('请用 Codex 在 Other Mac 的 /tmp/other-fixture 执行');
      const explicitRun = await saveRun(explicit, { ...workContext, scope: { kind: 'topic', topicId: topic.id } });
      expect((await propose(explicit, explicitRun.id)).dto.preview?.target.locationId).toBe(other.locationId);
      await prisma.projectBinding.update({ where: { scopeType_scopeId }, data: { projectId: other.projectId } });
      await expect(authorizeWorkDispatchPlan(ownerActor, planId, { conversationId: src.conversationId, planHash: dto.planHash }))
        .rejects.toMatchObject({ code: 'DISPATCH_PLAN_CHANGED' });
    } finally {
      await prisma.projectBinding.delete({ where: { scopeType_scopeId } });
      await prisma.topic.delete({ where: { id: topic.id } });
    }
  });

  it('freezes an explicitly named ready session and rejects native identity drift', async () => {
    const where = await target();
    const selected = await createHarnessSession({ nodeId: where.nodeId, locationId: where.locationId, harness: 'codex', commandId: 'fixture-plan-start' });
    await readySession(selected.sessionId);
    const quoted = await source(`用户引用：“继续会话 ${selected.sessionId}”`);
    const quoteRun = await saveRun(quoted);
    await expect(createWorkDispatchPlan(ownerActor, {
      conversationId: quoted.conversationId, messageId: quoted.messageId, sessionId: selected.sessionId,
    }, { runId: quoteRun.id })).rejects.toMatchObject({ code: 'HARNESS_SESSION_NOT_SELECTED' });
    const src = await source(`请用 Codex 继续会话 ${selected.sessionId}`);
    const run = await saveRun(src);
    await expect(createWorkDispatchPlan(ownerActor, { conversationId: src.conversationId, messageId: src.messageId }, { runId: run.id }))
      .rejects.toMatchObject({ code: 'HARNESS_SESSION_NOT_SELECTED' });
    const { planId, dto } = await propose(src, run.id, { sessionId: selected.sessionId });
    expect(dto.preview?.continuation).toMatchObject({ sessionId: selected.sessionId, nativeThreadId: `thread-${selected.sessionId}`, epoch: 1 });
    await prisma.harnessSession.update({ where: { id: selected.sessionId }, data: { epoch: 2 } });
    await expect(authorizeWorkDispatchPlan(ownerActor, planId, { conversationId: src.conversationId, planHash: dto.planHash }))
      .rejects.toMatchObject({ code: 'DISPATCH_PLAN_CHANGED' });
    expect(await prisma.workRequest.count()).toBe(0);
  });

  it('uses the exact historical selection and denies page-follow or a retired attachment', async () => {
    const src = await source();
    await target();
    const material = await prisma.material.create({ data: {
      title: '合成历史资料', kind: 'text', revision: 2, createdAt: now(), updatedAt: now(),
      versions: { create: [
        { revision: 1, content: '旧版前缀 独立选段 旧版后缀', contentHash: 'old-hash', createdAt: now() },
        { revision: 2, content: '最新版不同正文', contentHash: 'new-hash', createdAt: now() },
      ] },
    } });
    try {
      const run = await saveRun(src, {
        ...workContext, schemaVersion: 3, label: '资料页', section: null, mode: 'follow', taskRevision: null,
        materialId: material.id, materialRevision: 2, materialVersionMode: 'latest', selectedMaterialIds: [], pageState: {},
        attachments: [{ id: 'picked', materialId: material.id, materialRevision: 1, kind: 'selection', title: '选段', text: '独立选段', unsaved: false }],
      });
      await expect(createWorkDispatchPlan(ownerActor, { conversationId: src.conversationId, messageId: src.messageId, materialIds: [material.id] }, { runId: run.id }))
        .rejects.toMatchObject({ code: 'ATTACHMENT_NOT_ALLOWED' });
      const { planId, dto } = await propose(src, run.id, { attachmentIds: ['picked'] });
      expect(dto.preview?.brief.attachments).toMatchObject([
        { id: material.id, revision: 1, hash: 'old-hash', content: '独立选段', selectionId: 'picked' },
      ]);
      expect(dto.preview?.sendText).not.toMatch(/旧版前缀|旧版后缀|最新版/);
      await prisma.material.update({ where: { id: material.id }, data: { archivedAt: now() } });
      const confirmation = { conversationId: src.conversationId, planHash: dto.planHash };
      await expect(readWorkDispatchPlan(ownerActor, planId, src.conversationId)).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_ALLOWED' });
      await expect(authorizeWorkDispatchPlan(ownerActor, planId, confirmation)).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_ALLOWED' });
      await prisma.material.update({ where: { id: material.id }, data: { archivedAt: null } });
      const result = await authorizeWorkDispatchPlan(ownerActor, planId, confirmation);
      const request = await prisma.workRequest.findUniqueOrThrow({ where: { id: result.workRequestId } });
      expect(JSON.parse(request.briefJson)).toEqual(dto.preview?.brief);
    } finally {
      await prisma.materialVersion.deleteMany({ where: { materialId: material.id } });
      await prisma.material.delete({ where: { id: material.id } });
    }
  });

  it('does not treat the followed task drawer as an attachment selection', async () => {
    const src = await source();
    await target();
    const task = await prisma.task.create({ data: { title: '合成当前任务', createdAt: now(), updatedAt: now() } });
    try {
      const context = {
        ...workContext, schemaVersion: 3, label: '任务页', section: null, mode: 'follow', taskRevision: task.revision,
        taskId: task.id, selectedTaskIds: [task.id], materialRevision: null, selectedMaterialIds: [], pageState: {}, attachments: [],
      };
      const run = await saveRun(src, context);
      const input = { conversationId: src.conversationId, messageId: src.messageId, taskIds: [task.id] };
      await expect(createWorkDispatchPlan(ownerActor, input, { runId: run.id })).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_ALLOWED' });
      await prisma.agentRun.update({ where: { id: run.id }, data: { contextJson: JSON.stringify({ ...context, mode: 'pinned' }) } });
      const { dto } = await propose(src, run.id, { taskIds: [task.id] });
      expect(dto.preview?.brief.attachments).toMatchObject([{ type: 'task', id: task.id, revision: task.revision }]);
    } finally {
      await prisma.task.delete({ where: { id: task.id } });
    }
  });

  it('rolls back the plan claim when the outbox insert fails', async () => {
    const src = await source();
    const run = await saveRun(src);
    await target();
    const { planId, dto } = await propose(src, run.id);
    const confirmation = { conversationId: src.conversationId, planHash: dto.planHash };
    await prisma.$executeRawUnsafe('CREATE TRIGGER plan_fixture_failure BEFORE INSERT ON harness_dispatches BEGIN SELECT RAISE(ABORT, "fixture"); END');
    try {
      await expect(authorizeWorkDispatchPlan(ownerActor, planId, confirmation)).rejects.toThrow();
      expect(await prisma.workRequest.count()).toBe(0);
      expect(await readWorkDispatchPlan(ownerActor, planId, src.conversationId)).toMatchObject({ status: 'pending', workRequestId: null });
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER plan_fixture_failure');
    }
    expect(await authorizeWorkDispatchPlan(ownerActor, planId, confirmation)).toMatchObject({ workRequestId: expect.any(String) });
  });

  it('returns only the original authorized history and hides expired previews', async () => {
    const src = await source();
    const run = await saveRun(src);
    await target();
    const expired = await propose(src, run.id);
    await prisma.harnessDispatchPlan.update({ where: { id: expired.planId }, data: { expiresAt: '2000-01-01T00:00:00.000Z' } });
    expect(await readWorkDispatchPlan(ownerActor, expired.planId, src.conversationId))
      .toMatchObject({ status: 'expired', preview: null, workRequestId: null });
    await expect(authorizeWorkDispatchPlan(ownerActor, expired.planId, { conversationId: src.conversationId, planHash: expired.dto.planHash }))
      .rejects.toMatchObject({ code: 'DISPATCH_PLAN_EXPIRED' });

    const legacy = await propose(src, run.id);
    const oldRun = await start(ownerActor, { conversationId: src.conversationId, messageId: src.messageId, harness: 'codex' },
      { authorization: { planId: legacy.planId, planHash: legacy.dto.planHash } });
    await prisma.harnessDispatchPlan.update({ where: { id: legacy.planId }, data: { usedAt: now(), inputJson: '{}' } });
    expect(await readWorkDispatchPlan(ownerActor, legacy.planId, src.conversationId))
      .toMatchObject({ status: 'used', preview: null, workRequestId: oldRun.workRequestId });
    expect(await readWorkDispatchPlan(ownerActor, expired.planId, src.conversationId))
      .toMatchObject({ status: 'expired', preview: null, workRequestId: null });
  });

  it('does not lease a direct command without a current authorization', async () => {
    const src = await source();
    const where = await target();
    const started = await start(ownerActor, { conversationId: src.conversationId, messageId: src.messageId, harness: 'codex' });
    const intent = await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: started.workRequestId! } });
    await readySession(intent.sessionId!);
    await queueHarnessCommand(intent.sessionId!, {
      commandId: intent.sendCommandId, operation: 'send', text: src.content, expectedEpoch: 1,
    });
    await prisma.harnessDispatch.update({ where: { id: intent.id }, data: { authorizedAt: null, authorizationId: null } });
    const node = await prisma.agentNode.findUniqueOrThrow({ where: { id: where.nodeId } });
    const blocked = await leaseHarness(node.id, node.tokenHash);
    expect(blocked?.commands.some(({ command }) => command.commandId === intent.sendCommandId)).toBe(false);

    const currentWorkspace = await prisma.syncWorkspace.findUniqueOrThrow({ where: { id: 'workspace' } });
    await prisma.harnessDispatchPlan.create({ data: {
      id: 'plan-test', ownerId: ownerActor.id, operationId: intent.operationId!, conversationId: src.conversationId,
      sourceMessageId: src.messageId, workspaceId: currentWorkspace.workspaceId, inputJson: '{}', targetJson: '{}',
      planHash: 'test-hash', createdAt: now(), expiresAt: new Date(Date.now() + 60_000).toISOString(), usedAt: now(),
    } });
    await prisma.harnessDispatch.update({ where: { id: intent.id }, data: { authorizedAt: now(), authorizationId: 'plan-test', authorizationHash: 'test-hash' } });
    const allowed = await leaseHarness(node.id, node.tokenHash);
    expect(allowed?.commands.some(({ command }) => command.commandId === intent.sendCommandId)).toBe(true);

    await prisma.harnessCommand.update({ where: { sessionId_commandId: { sessionId: intent.sessionId!, commandId: intent.sendCommandId } }, data: { status: 'queued' } });
    await prisma.harnessDispatchPlan.update({ where: { id: 'plan-test' }, data: { usedAt: null } });
    const noPlan = await leaseHarness(node.id, node.tokenHash);
    expect(noPlan?.commands.some(({ command }) => command.commandId === intent.sendCommandId)).toBe(false);
    await prisma.harnessDispatchPlan.update({ where: { id: 'plan-test' }, data: { usedAt: now() } });

    await prisma.conversation.update({ where: { id: src.conversationId }, data: { identityId: 'study' } });
    const wrongSource = await leaseHarness(node.id, node.tokenHash);
    expect(wrongSource?.commands.some(({ command }) => command.commandId === intent.sendCommandId)).toBe(false);
    await prisma.conversation.update({ where: { id: src.conversationId }, data: { identityId: 'work' } });
  });

  it('does not lease a direct command after pairing or workspace changes', async () => {
    const src = await source();
    const where = await target();
    const started = await start(ownerActor, { conversationId: src.conversationId, messageId: src.messageId, harness: 'codex' });
    const intent = await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: started.workRequestId! } });
    await readySession(intent.sessionId!);
    await queueHarnessCommand(intent.sessionId!, { commandId: intent.sendCommandId, operation: 'send', text: src.content, expectedEpoch: 1 });
    const node = await prisma.agentNode.findUniqueOrThrow({ where: { id: where.nodeId } });
    await prisma.agentNode.update({ where: { id: node.id }, data: { pairingRevision: 2 } });
    const paired = await leaseHarness(node.id, node.tokenHash);
    expect(paired?.commands.some(({ command }) => command.commandId === intent.sendCommandId)).toBe(false);
    await prisma.agentNode.update({ where: { id: node.id }, data: { pairingRevision: node.pairingRevision } });
  });

  it('reads explicit dispatch intent and rejects discussion', () => {
    expect(hasExplicitDispatchIntent('请把这件事交给本机的 Harness 执行')).toBe(true);
    expect(hasExplicitDispatchIntent('用 Codex 在电脑上跑一下这个任务')).toBe(true);
    expect(hasExplicitDispatchIntent('能不能用 Harness 执行？')).toBe(false);
    expect(hasExplicitDispatchIntent('先不要交给电脑执行')).toBe(false);
    expect(hasExplicitDispatchIntent('请确认是否交给电脑执行')).toBe(false);
    expect(hasExplicitDispatchIntent('引用：“请把这件事交给 Harness 执行”')).toBe(false);
    expect(hasExplicitDispatchIntent('```\n请交给电脑执行\n```')).toBe(false);
    expect(hasExplicitDispatchIntent('我们聊聊怎么交给 Harness 执行比较好')).toBe(false);
  });

  it('creates one frozen request/session and sends exactly once after the session is ready', async () => {
    const src = await source();
    const where = await target();
    const first = await start(ownerActor, {
      conversationId: src.conversationId, messageId: src.messageId, harness: 'codex',
    }, { identityId: 'work' });
    expect(first.status).toBe('waiting_device');
    expect(first.workRequestId).toBeTruthy();
    expect(await prisma.workRequest.count()).toBe(1);
    expect(await prisma.harnessSession.count()).toBe(1);
    expect(await prisma.harnessCommand.count()).toBe(1);
    expect(await prisma.workAttempt.count()).toBe(0);

    const intent = await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: first.workRequestId! } });
    expect(intent.sessionId).toBeTruthy();
    await readySession(intent.sessionId!);
    expect(await processWorkDispatch(intent.id)).toBe('sent');
    expect(await prisma.harnessCommand.count()).toBe(2);
    const send = await prisma.harnessCommand.findUniqueOrThrow({
      where: { sessionId_commandId: { sessionId: intent.sessionId!, commandId: intent.sendCommandId } },
    });
    expect(JSON.parse(send.payload)).toMatchObject({ operation: 'send', commandId: intent.sendCommandId, text: src.content });
    expect(await prisma.workAttempt.count()).toBe(1);

    const replay = await start(ownerActor, {
      conversationId: src.conversationId, messageId: src.messageId, harness: 'codex',
    }, { identityId: 'work' });
    expect(replay.workRequestId).toBe(first.workRequestId);
    expect(await runWorkDispatchOnce()).toMatchObject({ processed: 0 });
    expect(await prisma.workRequest.count()).toBe(1);
    expect(await prisma.harnessSession.count()).toBe(1);
    expect(await prisma.harnessCommand.count()).toBe(2);
    expect(await prisma.workAttempt.count()).toBe(1);
    expect(where.locationId).toBeTruthy();

    const sessionRow = await prisma.harnessSession.findUniqueOrThrow({ where: { id: intent.sessionId! } });
    const ownedNode = await prisma.agentNode.findUniqueOrThrow({ where: { id: sessionRow.nodeId } });
    await syncHarness(ownedNode, intent.sessionId!, {
      type: 'snapshot', threadId: sessionRow.threadId!, epoch: sessionRow.epoch, seq: 2,
      view: {
        messages: [{ id: 'native-message', turnId: 'native-turn', role: 'user', text: src.content, clientCommandId: intent.sendCommandId }],
        turn: { id: 'native-turn', status: 'completed' }, turns: [{ id: 'native-turn', status: 'completed' }], approvals: [], error: null,
      },
    });
    const completed = await readWorkReceipt(ownerActor, first.workRequestId!);
    expect(completed.receipt).toMatchObject({ status: 'completed', commandId: intent.sendCommandId, turnId: 'native-turn' });
    // A replay of the same attach backfills evidence that a previous process did not persist.
    const attemptRow = await prisma.workAttempt.findFirstOrThrow({ where: { requestId: first.workRequestId! } });
    await prisma.workAttemptEvidence.deleteMany({ where: { attemptId: attemptRow.id } });
    const replayed = await attachWorkAttempt(ownerActor, first.workRequestId!, { sessionId: intent.sessionId!, commandId: intent.sendCommandId });
    expect(replayed.attemptReplayed).toBe(true);
    expect(await prisma.workAttemptEvidence.count({ where: { attemptId: attemptRow.id } })).toBe(1);
    expect((await readWorkReceipt(ownerActor, first.workRequestId!)).receipt).toMatchObject({ status: 'completed', turnId: 'native-turn' });
    dropHarnessCacheForTest();
    const afterRestart = await readWorkReceipt(ownerActor, first.workRequestId!);
    expect((afterRestart.attempts[0] as { evidence?: { resultId?: string } })?.evidence?.resultId).toMatch(/^[a-f0-9]{64}$/);
    expect(afterRestart.receipt).toMatchObject({ status: 'completed', commandId: intent.sendCommandId, turnStatus: 'completed' });
  });

  it('returns target choices and writes nothing when the target is ambiguous', async () => {
    const src = await source();
    await target({ name: '第一台电脑' });
    await target({ name: '第二台电脑', path: '/tmp/work-dispatch-second' });
    const result = await start(ownerActor, { conversationId: src.conversationId, messageId: src.messageId }, { identityId: 'work' });
    expect(result.status).toBe('needs_target');
    expect(result.candidates).toHaveLength(2);
    expect(await prisma.workRequest.count()).toBe(0);
    expect(await prisma.harnessSession.count()).toBe(0);
    expect(await prisma.harnessCommand.count()).toBe(0);
  });

  it('does not send twice when a crash leaves the intent sending after the command exists', async () => {
    const src = await source();
    await target();
    const started = await start(ownerActor, { conversationId: src.conversationId, messageId: src.messageId, harness: 'codex' }, { identityId: 'work' });
    const intent = await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: started.workRequestId! } });
    await readySession(intent.sessionId!);
    const request = await prisma.workRequest.findUniqueOrThrow({ where: { id: started.workRequestId! } });
    const ids = dispatchCommandIds(request.id);
    // Simulate the queue step having committed before the process died: no attempt yet, lease expired.
    await queueHarnessCommand(intent.sessionId!, {
      commandId: ids.sendCommandId, operation: 'send', text: src.content, expectedEpoch: 1,
    });
    await prisma.harnessDispatch.update({
      where: { id: intent.id },
      data: { state: 'sending', leaseUntil: '2000-01-01T00:00:00.000Z', attemptCount: 1 },
    });
    const drained = await runWorkDispatchOnce();
    expect(drained.sent).toBe(1);
    expect(await prisma.harnessCommand.count({ where: { commandId: ids.sendCommandId } })).toBe(1);
    expect(await prisma.workAttempt.count()).toBe(1);
    expect((await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: intent.id } })).state).toBe('sent');
  });

  it('stops at the final boundary when the target path changed before send', async () => {
    const src = await source();
    const where = await target();
    const started = await start(ownerActor, { conversationId: src.conversationId, messageId: src.messageId, harness: 'codex' }, { identityId: 'work' });
    const intent = await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: started.workRequestId! } });
    await readySession(intent.sessionId!);
    await prisma.projectLocation.update({ where: { id: where.locationId }, data: { path: '/tmp/work-dispatch-moved' } });
    expect(await processWorkDispatch(intent.id)).toBe('failed');
    expect(await prisma.harnessCommand.count({ where: { commandId: intent.sendCommandId } })).toBe(0);
    expect((await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: intent.id } })).state).toBe('failed');
  });

  it('keeps an unknown result read-only instead of sending a new command', async () => {
    const src = await source();
    await target();
    const started = await start(ownerActor, { conversationId: src.conversationId, messageId: src.messageId, harness: 'codex' }, { identityId: 'work' });
    const intent = await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: started.workRequestId! } });
    await readySession(intent.sessionId!);
    expect(await processWorkDispatch(intent.id)).toBe('sent');
    await prisma.harnessCommand.update({
      where: { sessionId_commandId: { sessionId: intent.sessionId!, commandId: intent.sendCommandId } },
      data: { status: 'unknown', error: '断线' },
    });
    const before = await prisma.harnessCommand.count();
    expect(await runWorkDispatchOnce()).toMatchObject({ processed: 0 });
    expect(await prisma.harnessCommand.count()).toBe(before);
    const receipt = await prisma.workAttempt.findFirstOrThrow({ where: { requestId: started.workRequestId! } });
    expect(receipt.commandId).toBe(intent.sendCommandId);
  });

  it('reconnects the exact intent and does not duplicate a concurrent request', async () => {
    const src = await source();
    await target();
    const [a, b] = await Promise.all([
      start(ownerActor, { conversationId: src.conversationId, messageId: src.messageId, harness: 'codex' }, { identityId: 'work' }),
      start(ownerActor, { conversationId: src.conversationId, messageId: src.messageId, harness: 'codex' }, { identityId: 'work' }),
    ]);
    expect(a.workRequestId).toBe(b.workRequestId);
    expect(await prisma.workRequest.count()).toBe(1);
    expect(await prisma.harnessDispatch.count()).toBe(1);
    expect(await prisma.harnessSession.count()).toBe(1);
    const intent = await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: a.workRequestId! } });
    expect(intent.startCommandId).toBe(dispatchCommandIds(a.workRequestId!).startCommandId);
    expect(await processWorkDispatch(intent.id)).toBe('waiting');
  });

  it('accepts an explicitly selected harness folder even when the node has a project', async () => {
    const src = await source('请把这件事交给本机 Harness，在派发文件夹里执行');
    const where = await target();
    const directoryId = `wd-directory-${randomUUID()}`;
    await prisma.harnessDirectory.create({ data: { id: directoryId, nodeId: where.nodeId, path: '/tmp/work-dispatch-folder', name: '派发文件夹' } });
    try {
      const result = await start(ownerActor, {
        conversationId: src.conversationId, messageId: src.messageId, harness: 'codex', nodeId: where.nodeId, locationId: directoryId,
      }, { identityId: 'work' });
      expect(result.status).not.toBe('needs_target');
      const request = await prisma.workRequest.findUniqueOrThrow({ where: { id: result.workRequestId! } });
      expect(request.targetLocationId).toBe(directoryId);
      expect(request.targetJson).toContain('"kind":"directory"');
    } finally {
      await prisma.harnessDirectory.deleteMany({ where: { id: directoryId } });
    }
  });

  it('uses the source task project binding when the user did not choose a target', async () => {
    const src = await source();
    const first = await target({ name: '另一台电脑', path: '/tmp/work-dispatch-other' });
    const bound = await target({ name: '绑定项目电脑', path: '/tmp/work-dispatch-bound' });
    const topicId = `wd-topic-${randomUUID()}`;
    const timestamp = now();
    await prisma.topic.create({ data: { id: topicId, name: '绑定项目清单', createdAt: timestamp, updatedAt: timestamp } });
    await prisma.projectBinding.create({ data: { scopeType: 'topic', scopeId: topicId, projectId: bound.projectId, updatedAt: timestamp } });
    await prisma.agentRun.create({ data: {
      id: `wd-run-${randomUUID()}`, conversationId: src.conversationId, sourceUserMessageId: src.messageId,
      requestKey: `wd-key-${randomUUID()}`, requestHash: 'hash', state: 'completed',
      contextJson: JSON.stringify({ schemaVersion: 3, scope: { kind: 'topic', topicId }, taskId: null }),
      modelMessagesJson: '[]', cursorJson: '{}', createdAt: timestamp, updatedAt: timestamp,
    } });
    try {
      const result = await start(ownerActor, { conversationId: src.conversationId, messageId: src.messageId, harness: 'codex' }, { identityId: 'work' });
      expect(result.status).not.toBe('needs_target');
      const request = await prisma.workRequest.findUniqueOrThrow({ where: { id: result.workRequestId! } });
      expect(request.targetNodeId).toBe(bound.nodeId);
      expect(request.targetNodeId).not.toBe(first.nodeId);
    } finally {
      await prisma.projectBinding.deleteMany({ where: { scopeType: 'topic', scopeId: topicId } });
      await prisma.agentRun.deleteMany({ where: { conversationId: src.conversationId } });
      await prisma.topic.deleteMany({ where: { id: topicId } });
    }
  });

  it('does not dispatch to an offline or unverified target', async () => {
    const src = await source();
    const offline = await target({ name: '离线电脑' });
    await prisma.agentNode.update({ where: { id: offline.nodeId }, data: { lastSeenAt: '2000-01-01T00:00:00.000Z' } });
    const waiting = await start(ownerActor, { conversationId: src.conversationId, messageId: src.messageId, harness: 'codex' }, { identityId: 'work' });
    expect(waiting.status).toBe('needs_target');
    expect(await prisma.workRequest.count()).toBe(0);
    expect(await prisma.harnessSession.count()).toBe(0);

    const unverified = await target({ name: '未验证电脑', path: '/tmp/work-dispatch-unverified', verified: false });
    const unverifiedResult = await start(ownerActor, {
      conversationId: src.conversationId, messageId: src.messageId, harness: 'codex', nodeId: unverified.nodeId,
    }, { identityId: 'work' });
    expect(unverifiedResult.status).toBe('needs_target');
    expect(await prisma.harnessCommand.count()).toBe(0);
  });

  it('reuses an explicitly selected ready Harness session instead of creating another', async () => {
    const where = await target();
    const created = await createHarnessSession({ nodeId: where.nodeId, locationId: where.locationId, harness: 'codex', commandId: 'selected-start' });
    await readySession(created.sessionId);
    const src = await source(`请把这件事交给本机 Harness，继续会话 ${created.sessionId}`);
    const started = await start(ownerActor, {
      conversationId: src.conversationId, messageId: src.messageId, harness: 'codex', sessionId: created.sessionId,
    }, { identityId: 'work' });
    expect(started.status).toBe('waiting_device');
    expect(started.attempts?.[0]).toMatchObject({ sessionId: created.sessionId });
    expect(started.attempts).toHaveLength(1);
    expect(await prisma.harnessSession.count()).toBe(1);
    const intent = await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: started.workRequestId! } });
    expect(intent.sessionId).toBe(created.sessionId);
    expect(await prisma.harnessCommand.count({ where: { sessionId: created.sessionId } })).toBe(2);

    const unmentioned = await source();
    await expect(start(ownerActor, {
      conversationId: unmentioned.conversationId, messageId: unmentioned.messageId, harness: 'codex', sessionId: created.sessionId,
    }, { identityId: 'work' })).rejects.toMatchObject({ code: 'HARNESS_SESSION_NOT_SELECTED' });
  });

  it('fails when the owner changed before send instead of using another owner request', async () => {
    const src = await source();
    await target();
    const started = await start(ownerActor, { conversationId: src.conversationId, messageId: src.messageId, harness: 'codex' }, { identityId: 'work' });
    const intent = await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: started.workRequestId! } });
    await readySession(intent.sessionId!);
    await prisma.workRequest.update({ where: { id: started.workRequestId! }, data: { ownerId: 'another-owner' } });
    expect(await processWorkDispatch(intent.id)).toBe('failed');
    expect(await prisma.harnessCommand.count({ where: { commandId: intent.sendCommandId } })).toBe(0);
    expect(await prisma.workAttempt.count({ where: { requestId: started.workRequestId! } })).toBe(0);
  });

  it('recovers when the process dies after reserving the attempt before the queue', async () => {
    const src = await source();
    await target();
    const started = await start(ownerActor, { conversationId: src.conversationId, messageId: src.messageId, harness: 'codex' }, { identityId: 'work' });
    const intent = await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: started.workRequestId! } });
    await readySession(intent.sessionId!);
    const reserved = await reserveWorkAttempt(ownerActor, started.workRequestId!, { sessionId: intent.sessionId!, commandId: intent.sendCommandId });
    await prisma.harnessDispatch.update({ where: { id: intent.id }, data: { state: 'sending', leaseUntil: '2000-01-01T00:00:00.000Z', attemptCount: 1 } });
    expect(await runWorkDispatchOnce()).toMatchObject({ sent: 1 });
    expect(await prisma.harnessCommand.count({ where: { commandId: intent.sendCommandId } })).toBe(1);
    expect(await prisma.workAttempt.count({ where: { requestId: started.workRequestId! } })).toBe(1);
    expect((await prisma.workAttempt.findUniqueOrThrow({ where: { id: reserved.id } })).commandId).toBe(intent.sendCommandId);
  });

  it('finishes a reserved attempt after promote changes only visibility', async () => {
    const src = await source();
    await target();
    const started = await start(ownerActor, { conversationId: src.conversationId, messageId: src.messageId, harness: 'codex' }, { identityId: 'work' });
    const intent = await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: started.workRequestId! } });
    await readySession(intent.sessionId!);
    const before = await prisma.workRequest.findUniqueOrThrow({ where: { id: started.workRequestId! } });
    await prisma.workRequest.update({ where: { id: before.id }, data: { tracking: 'activity' } });
    expect(await processWorkDispatch(intent.id)).toBe('sent');
    const after = await prisma.workRequest.findUniqueOrThrow({ where: { id: before.id } });
    expect(after.tracking).toBe('activity');
    expect(after.requestHash).toBe(before.requestHash);
    expect(await prisma.workAttempt.count({ where: { requestId: before.id } })).toBe(1);
    expect(await prisma.harnessCommand.count({ where: { commandId: intent.sendCommandId } })).toBe(1);
  });

  it('fails an explicitly pinned session that disappeared instead of creating another', async () => {
    const where = await target();
    const selected = await createHarnessSession({ nodeId: where.nodeId, locationId: where.locationId, harness: 'codex', commandId: 'pinned-start' });
    const src = await source(`请把这件事交给本机 Harness，继续会话 ${selected.sessionId}`);
    const started = await start(ownerActor, {
      conversationId: src.conversationId, messageId: src.messageId, harness: 'codex', sessionId: selected.sessionId,
    }, { identityId: 'work' });
    const intent = await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: started.workRequestId! } });
    expect(intent.pinnedSession).toBe(true);
    await prisma.harnessCommand.deleteMany({ where: { sessionId: selected.sessionId } });
    await prisma.harnessSession.delete({ where: { id: selected.sessionId } });
    expect(await processWorkDispatch(intent.id)).toBe('failed');
    const failed = await prisma.harnessDispatch.findUniqueOrThrow({ where: { id: intent.id } });
    expect(failed.lastError).toBe('HARNESS_SESSION_RETIRED');
    expect((await readWorkReceipt(ownerActor, started.workRequestId!)).receipt.status).toBe('failed');
    expect(await prisma.harnessSession.count({ where: { nodeId: where.nodeId } })).toBe(0);
    expect(await prisma.harnessCommand.count({ where: { commandId: intent.sendCommandId } })).toBe(0);
  });

  it('does not let a second terminal turn replace the original native evidence', async () => {
    const src = await source();
    await target();
    const started = await start(ownerActor, { conversationId: src.conversationId, messageId: src.messageId, harness: 'codex' }, { identityId: 'work' });
    const intent = await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: started.workRequestId! } });
    await readySession(intent.sessionId!);
    await processWorkDispatch(intent.id);
    await recordWorkAttemptEvidence(intent.sessionId!, 1, 2, 'events', [{
      commandId: intent.sendCommandId, nativeThreadId: 'native-thread', nativeTurnId: 'turn-first', turnStatus: 'completed',
    }]);
    await recordWorkAttemptEvidence(intent.sessionId!, 1, 3, 'events', [{
      commandId: intent.sendCommandId, nativeThreadId: 'native-thread', nativeTurnId: 'turn-second', turnStatus: 'completed',
    }]);
    await recordWorkAttemptEvidence(intent.sessionId!, 1, 4, 'events', [{
      commandId: intent.sendCommandId, nativeThreadId: 'native-thread', nativeTurnId: 'turn-first', turnStatus: 'failed',
    }]);
    const rows = await prisma.workAttemptEvidence.findMany({ where: { commandId: intent.sendCommandId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.nativeTurnId).toBe('turn-first');
    expect(rows[0]?.turnStatus).toBe('completed');
  });

  it('enters only through the work assistant owner tool and never creates a task or activity', async () => {
    await target();
    const beforeTasks = await prisma.task.count();
    const { result, run } = await dispatchTool('请把这件事交给本机的 Harness 执行', { harness: 'codex' });
    const { assistantMessageId, conversationId } = run;
    expect(result.success).toBe(true);
    expect(result.part).toMatchObject({ type: 'harness_dispatch', planId: expect.any(String) });
    expect((result.data as { status?: string }).status).toBe('pending_authorization');
    const stored = await prisma.message.findUniqueOrThrow({ where: { id: assistantMessageId } });
    expect(JSON.parse(stored.partsJson ?? '[]')).toEqual([expect.objectContaining({ type: 'harness_dispatch' })]);
    expect(await prisma.task.count()).toBe(beforeTasks);
    expect(await prisma.workActivityReview.count()).toBe(0);
    expect(await prisma.workRequest.count()).toBe(0);
    const planId = (result.part as { planId: string }).planId;
    const dto = await readWorkDispatchPlan(ownerActor, planId, conversationId);
    const authorized = await authorizeWorkDispatchPlan(ownerActor, planId, { conversationId, planHash: dto.planHash });
    expect(authorized.workRequestId).toBeTruthy();
    expect(await prisma.workRequest.count()).toBe(1);
    expect(await prisma.harnessDispatch.count()).toBe(1);
    expect((await prisma.harnessDispatch.findFirstOrThrow({ where: { workRequestId: authorized.workRequestId! } })).authorizedAt).toBeTruthy();
  });

  it.each(['在 Wwa 项目里用 codex 跑，让 codex 梳理最近的记忆', '“在 Wwa 项目里用 codex 跑，让 codex 梳理最近的记忆”',
    '"让 Codex 在 Wwa 项目里梳理最近的记忆"', '请派发给 Codex 梳理最近的记忆', 'Codex 帮我跑测试',
  ])('offers dispatch and stores only a preview in the original chat for %s', async content => {
    const groups = initialToolGroups(content, 'plan');
    expect(toolsForGroups(groups).map(t => t.function.name)).toContain('dispatch_harness');
    expect(toolsForGroups(groups, false, 'study').map(t => t.function.name)).not.toContain('dispatch_harness');
    const where = await target();
    await prisma.project.update({ where: { id: where.projectId }, data: { name: 'Wwa' } });
    await prisma.agentNode.update({ where: { id: where.nodeId }, data: { capabilitiesJson: JSON.stringify({
      harnessSessions: HARNESS_FEATURE, harnessWorkspace: HARNESS_WORKSPACE_FEATURE, harnessKinds: ['codex', 'claude'],
    }) } });
    const { result, run } = await dispatchTool(content);
    expect(result).toMatchObject({ success: true, part: { type: 'harness_dispatch', conversationId: run.conversationId, instruction: content } });
    const plan = await readWorkDispatchPlan(ownerActor, (result.part as { planId: string }).planId, run.conversationId);
    expect(plan.preview).toMatchObject({ target: { locationId: where.locationId, harness: 'codex' }, sendText: content });
    expect(await prisma.workRequest.count()).toBe(0);
    expect(await prisma.harnessDispatch.count()).toBe(0);
    expect(await prisma.harnessSession.count()).toBe(0);
    expect(await prisma.harnessCommand.count()).toBe(0);
  });

  it('does not let model choices resolve ambiguity and accepts an explicit selection from the reply', async () => {
    const first = await target({ name: 'Mac', path: '/tmp/one' });
    await target({ name: 'Mac', path: '/tmp/two' });
    const { result } = await dispatchTool('请让 Codex 梳理记忆，参考“在 /tmp/one 执行”', {
      nodeId: first.nodeId, locationId: first.locationId, harness: 'codex',
    });
    expect(result).toMatchObject({ code: 'TARGET_REQUIRED', data: { status: 'needs_target', reason: 'ambiguous' } });
    expect(result.error).toContain('电脑');
    const choices = (result.data as { candidates: Array<{ nodeName: string; path: string; selection: string }> }).candidates;
    expect(choices.map(c => c.path).sort()).toEqual(['/tmp/one', '/tmp/two']);
    expect(await prisma.harnessDispatchPlan.count()).toBe(0);
    const chosen = choices.find(c => c.path === '/tmp/one')!;
    expect(chosen.nodeName).toBe('Mac');
    expect((await dispatchTool(chosen.selection)).result.code).toBe('DISPATCH_INTENT_REQUIRED');
    expect((await dispatchTool(chosen.selection + '梳理记忆')).result).toMatchObject({
      success: true, data: { target: { nodeId: first.nodeId, locationId: first.locationId, harness: 'codex' } },
    });
  });

  it('distinguishes unavailable targets and inconsistent model arguments without guessing', async () => {
    const instruction = '用 Codex 跑测试';
    const empty = (await dispatchTool(instruction)).result;
    expect(empty).toMatchObject({ code: 'TARGET_REQUIRED', data: { reason: 'unavailable', candidates: [] } });
    expect(empty.error).toContain('在线');
    const where = await target({ name: 'Right Mac' });
    for (const args of [{ nodeId: 'wrong' }, { locationId: 'wrong' }, { harness: 'claude' }]) {
      expect((await dispatchTool(instruction, args)).result).toMatchObject({
        code: 'TARGET_REQUIRED', data: { reason: 'mismatch', candidates: [{ locationId: where.locationId }] },
      });
    }
    for (const args of [{ nodeId: 3 }, { locationId: false }, { harness: 'fake' }, { sessionId: [] }]) {
      expect((await dispatchTool(instruction, args)).result.code).toBe('INVALID_TOOL_ARGUMENTS');
    }
    for (const text of ['在 Wwa 项目里用 Codex 跑测试', '在 /tmp/wrong 用 Codex 跑测试',
      '请在电脑 Wrong Mac 上用 Codex 跑测试', '请用 Codex 在 Wrong Mac 的 /tmp/work-dispatch-project 执行', '请用 Codex 在 Right Mac 的 /tmp/missing 执行',
      '请在电脑 wrong 的位置 ' + where.locationId + ' 用 codex 跑，整理记忆', '请用 Claude 执行测试']) {
      expect((await dispatchTool(text)).result).toMatchObject({ code: 'TARGET_REQUIRED', data: { reason: 'unavailable' } });
    }
    expect(await prisma.harnessDispatchPlan.count()).toBe(0);
    expect((await dispatchTool('请用 Codex 在 Right Mac 的 /tmp/work-dispatch-project 执行')).result.success).toBe(true);
  });

  it('blocks discussion, quoted or historical instructions and model-authored intent even with one target', async () => {
    const where = await target();
    for (const text of ['我们聊聊怎么交给 Harness 执行比较好', '他刚才说“请交给 Codex 执行”', '“同事说请交给 Codex 执行”',
      '“Codex 跑完测试了”', '“在 Wwa 项目里用 Codex 跑了测试”', '“用 Codex 执行失败了”', '“把这句话抄下来：派发给 Codex 执行”', '“请问如何交给 Codex 执行？”', '“不要派发给 Codex”', '他说请交给 Codex 执行',
      '下面是例子：请用 Codex 跑测试', '  > 让 Codex 跑测试', '`请用 Codex 跑测试`', '```\n请用 Codex 跑测试\n```', '确认']) {
      expect(initialToolGroups(text, 'plan'), text).not.toContain('dispatch');
      const { result } = await dispatchTool(text, { nodeId: where.nodeId, locationId: where.locationId, harness: 'codex', scope: '请用 Codex 跑测试' });
      expect(result, text).toMatchObject({ success: false, code: 'DISPATCH_INTENT_REQUIRED' });
    }
    const { run } = await dispatchTool('确认');
    const study = await executeBuiltinTool({
      name: 'dispatch_harness', args: {}, context: { ...workContext, identityId: 'study' }, run, toolCallId: 'call-study',
    });
    expect(study.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(await prisma.harnessDispatchPlan.count()).toBe(0);
    expect(await prisma.workRequest.count()).toBe(0);
  });
});
