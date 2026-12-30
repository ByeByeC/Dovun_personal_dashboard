import { expect, it } from 'vitest';
import { prisma } from './infrastructure/prisma.js';
import { ownerActor as owner, type Actor } from './application/security.js';
import { isWorkRecordRead } from './application/work-record-authority.js';
import { workspaceSearch } from './application/workspace-search.js';
import { workspaceAttention, attentionPage } from './application/workspace-attention.js';
import { waitingWork } from './application/work-attention.js';
import type { WaitingItem } from './domain/workspace-discovery.js';

const now = new Date().toISOString();
const stamp = { createdAt: now, updatedAt: now };

it('limits discovery to owner reads, including the Hub work projection', async () => {
  const actor: Actor = { ...owner, kind: 'connection', topicIds: [] };
  for (const read of [workspaceSearch(actor, { q: 'test' }), workspaceAttention(actor, {}), waitingWork(actor, {})]) {
    await expect(read).rejects.toMatchObject({ code: 'FORBIDDEN' });
  }
  const path = '/api/v1/work-requests/inbox/attention';
  expect(isWorkRecordRead('GET', path)).toBe(true);
  expect(isWorkRecordRead('POST', path)).toBe(false);
  expect(isWorkRecordRead('GET', path + '/other')).toBe(false);
  await expect(workspaceSearch(owner, { q: '  ' })).rejects.toThrow();
  await expect(workspaceSearch(owner, { q: 't', offset: -1 })).rejects.toThrow();
  await expect(workspaceAttention(owner, { offset: 0, scope: 'someone' })).rejects.toThrow();
});

it('pages literal matches and excludes archived lists, trash and private or tool messages', async () => {
  const q = 'Book%_';
  const old = await prisma.topic.create({ data: { ...stamp, name: q, archivedAt: now } });
  await prisma.task.createMany({
    data: [
      ...Array.from({ length: 17 }, (_, i) => ({ ...stamp, title: q + i })),
      { ...stamp, title: q + 'archived', topicId: old.id },
      { ...stamp, title: q + 'removed', deletedAt: now },
      { ...stamp, title: 'Book12' },
    ],
  });
  const visible = await prisma.conversation.create({
    data: {
      ...stamp,
      identityId: 'study',
      messages: {
        create: [
          { role: 'user', content: q + ' earlier', createdAt: '2025-01-01' },
          { role: 'assistant', content: q + ' last', createdAt: '2025-01-02' },
          { role: 'tool', content: q + ' confidential', createdAt: '2025-01-03' },
          { role: 'system', content: q + ' confidential', createdAt: '2025-01-04' },
        ],
      },
    },
  });
  await prisma.conversation.create({
    data: { ...stamp, identityId: 'personal', messages: { create: [{ role: 'user', content: q + ' confidential' }] } },
  });
  await prisma.harnessSession.createMany({
    data: ['open', 'closed'].map((id) => ({
      ...stamp,
      id,
      harness: 'codex',
      title: q + id,
      projectName: '远山',
      nodeId: 'example',
      locationId: 'example',
      startCommandId: id,
      archivedAt: id === 'open' ? null : now,
    })),
  });
  const page = await workspaceSearch(owner, { q: q.toLowerCase() });
  const last = await workspaceSearch(owner, { q, group: 'task', offset: page.task?.next });
  expect(page.task?.next).toBe(16);
  expect(last.task?.next).toBeNull();
  expect(Object.keys(last)).toEqual(['task']);
  expect(new Set([...page.task!.items, ...last.task!.items].map((row) => row.title))).toEqual(
    new Set(Array.from({ length: 17 }, (_, i) => q + i)),
  );
  expect(page.topic?.items).toEqual([]);
  expect(page.conversation?.items).toEqual([
    {
      title: q + ' last',
      target: { kind: 'conversation', id: visible.id, identity: 'study', messageId: expect.any(String) },
    },
  ]);
  expect(page.harness?.items).toMatchObject([{ target: { kind: 'harness', id: 'open', project: 'example' } }]);
  expect(JSON.stringify(page)).not.toContain('confidential');
});

it('counts one decision per proposal, omits secrets and drops settled approvals', async () => {
  const chat = await prisma.conversation.create({
    data: { ...stamp, messages: { create: { role: 'user', content: '规划春季刊' } } },
  });
  const proposal = await prisma.proposal.create({
    data: {
      ...stamp,
      actorId: owner.id,
      commands: JSON.stringify([{ kind: 'task.update', input: { title: '校样', changes: { dueDate: '2027-01-01' } } }]),
      preview: '[]',
      preconditions: '{}',
    },
  });
  const approval = await prisma.approval.create({
    data: {
      ...stamp,
      toolName: 'review',
      arguments: 'private input',
      decisionToken: 'private decision',
      conversationId: chat.id,
      result: JSON.stringify({ schemaVersion: 1, kind: 'task_batch', preview: {}, proposalId: proposal.id }),
    },
  });
  const other = await prisma.approval.create({
    data: { ...stamp, toolName: 'action', arguments: 'private input', conversationId: chat.id },
  });
  expect(await workspaceAttention(owner, { summary: '1' })).toEqual({ total: 2, items: [], next: null });
  const full = await workspaceAttention(owner, {});
  expect(full.items).toMatchObject([
    { reason: 'assistant', target: { approvalId: other.id } },
    { reason: 'schedule', detail: '2027-01-01', target: { id: proposal.id } },
  ]);
  expect(JSON.stringify(full)).not.toContain('private');
  const message = await prisma.message.create({
    data: { conversationId: chat.id, role: 'assistant', content: '请查看排期' },
  });
  await prisma.approval.update({
    where: { id: approval.id },
    data: {
      result: JSON.stringify({
        schemaVersion: 1,
        kind: 'task_batch',
        preview: {},
        proposalId: proposal.id,
        assistantMessageId: message.id,
      }),
    },
  });
  expect((await workspaceAttention(owner, {})).items[1]).toMatchObject({
    reason: 'schedule',
    target: { kind: 'conversation', id: chat.id, approvalId: approval.id, messageId: message.id },
  });
  expect((await prisma.approval.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('pending');
  await prisma.proposal.update({ where: { id: proposal.id }, data: { status: 'rejected' } });
  await prisma.approval.updateMany({ where: { conversationId: chat.id }, data: { status: 'rejected' } });
  expect((await workspaceAttention(owner, {})).total).toBe(0);
});

it('orders blocking decisions before normal items across pages', () => {
  const items = Array.from(
    { length: 41 },
    (_, i): WaitingItem => ({
      reason: i === 40 ? 'permission' : 'memory',
      title: '校样',
      target: { kind: 'proposal', id: String(i) },
      since: now,
    }),
  );
  const first = attentionPage(items, { offset: 0 });
  expect(first.items[0].reason).toBe('permission');
  expect(first.next).toBe(40);
  expect(attentionPage(items, { offset: 40 })).toMatchObject({ total: 41, items: [{ title: '校样' }], next: null });
});
