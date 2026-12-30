import { z } from 'zod';
import { prisma } from '../infrastructure/prisma.js';
import { readStoredApproval } from '../domain/task-batch-types.js';
import { assertOwner, type Actor } from './security.js';
import { isMemoryOnlyProposal } from './commands.js';
import { waitingHarnessSessions } from './harness-sessions.js';
import type { WaitingFeed, WaitingItem } from '../domain/workspace-discovery.js';

export const attentionParams = z
  .object({
    summary: z.enum(['1', '0']).optional(),
    offset: z.coerce.number().int().min(0).max(10000000).default(0),
  })
  .strict();

export function attentionPage(items: WaitingItem[], { summary, offset }: z.infer<typeof attentionParams>): WaitingFeed {
  if (summary === '1') return { total: items.length, items: [], next: null };
  const end = offset + 40;
  const urgent = (i: WaitingItem) => Number(['permission', 'assistant', 'question'].includes(i.reason));
  items.sort(
    (a, b) => urgent(b) - urgent(a) || a.since.localeCompare(b.since) || a.target.id.localeCompare(b.target.id),
  );
  return { total: items.length, items: items.slice(offset, end), next: items.length > end ? end : null };
}

function label(value: unknown) {
  return typeof value === 'string' ? value.trim().slice(0, 130) : '';
}
function parse(value: string) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export async function workspaceAttention(actor: Actor, raw: unknown) {
  assertOwner(actor);
  const params = attentionParams.parse(raw);
  const details = params.summary !== '1';
  // Snapshot both sides together. A chat command and its persisted proposal are one decision.
  const [proposals, approvals] = await prisma.$transaction([
    prisma.proposal.findMany({
      where: { status: 'pending' },
      select: { id: true, createdAt: true, commands: details, preconditions: true, preview: details },
    }),
    prisma.approval.findMany({
      where: { status: 'pending', conversation: { identityId: { in: ['work', 'study'] } } },
      select: {
        id: true,
        result: true,
        createdAt: true,
        conversation: {
          select: {
            id: true,
            identityId: true,
            messages: {
              where: { role: { in: ['user', 'assistant'] } },
              orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
              take: 1,
              select: { id: true, content: details },
            },
          },
        },
      },
    }),
  ]);
  const represented = new Map<string, string>();
  const chatOrigins = new Map<string, WaitingItem['target']>();
  const ids = new Set(proposals.map((p) => p.id));
  for (const row of proposals) {
    const info = parse(row.preconditions);
    const approvalId = info?.chatBatch?.approvalId ?? info?.audit?.approvalId;
    if (typeof approvalId === 'string') represented.set(approvalId, row.id);
  }
  const decisions = approvals.flatMap((row) => {
    const chat = row.conversation;
    const message = chat?.messages[0];
    if (!chat || !message) return [];
    const read = readStoredApproval(row.result);
    if (read.supersededByApprovalId) return [];
    const proposal = represented.get(row.id) ?? read.proposalId ?? read.legacyProposal?.proposalId;
    if (proposal && ids.has(proposal)) {
      // A task change suggested in chat is decided on that exact conversation card.
      // Unlinked proposals and memory reviews keep their standalone review page.
      if (details && read.assistantMessageId) {
        chatOrigins.set(proposal, {
          kind: 'conversation',
          id: chat.id,
          approvalId: row.id,
          messageId: read.assistantMessageId,
          identity: chat.identityId === 'work' ? 'work' : 'study',
        });
      }
      return [];
    }
    return [{ row, chat, message, read }];
  });
  const sessions = await waitingHarnessSessions();
  if (!details) return { total: proposals.length + decisions.length + sessions.length, items: [], next: null };
  const items: WaitingItem[] = proposals.map((row) => {
    const commands = parse(row.commands);
    const preview = parse(row.preview);
    const info = commands?.[0]?.input;
    const before = preview?.[0]?.detail?.before ?? preview?.[0]?.before;
    const scheduled =
      Array.isArray(commands) &&
      commands.find(
        (c) =>
          typeof c?.kind === 'string' &&
          c.kind.startsWith('task.') &&
          ['scheduledStart', 'scheduledEnd', 'dueDate'].some((k) =>
            [c.input, c.input?.changes, c.input?.patch].some((values) => Object.hasOwn(values ?? {}, k)),
          ),
      );
    const schedule = scheduled?.input;
    const timing = schedule?.patch ?? schedule?.changes ?? schedule;
    const detail = schedule
      ? [label(timing?.scheduledStart) || label(timing?.dueDate), label(timing?.scheduledEnd)]
          .filter(Boolean)
          .map((v) => v.replace('T', ' '))
          .join(' – ')
      : label(info?.content);
    const memory = isMemoryOnlyProposal(row.commands);
    return {
      reason: memory ? 'memory' : schedule ? 'schedule' : 'change',
      title:
        label(preview?.summary) ||
        label(info?.title) ||
        label(info?.name) ||
        label(before?.title) ||
        label(preview?.[0]?.title) ||
        label(info?.content),
      detail,
      since: row.createdAt,
      target: (!memory && chatOrigins.get(row.id)) || { kind: 'proposal', id: row.id },
    };
  });
  for (const { row, chat, message, read } of decisions) {
    items.push({
      reason: 'assistant',
      since: row.createdAt,
      title: label(read.summary) || label(message.content),
      target: {
        kind: 'conversation',
        id: chat.id,
        approvalId: row.id,
        messageId: read.assistantMessageId || message.id,
        identity: chat.identityId === 'work' ? 'work' : 'study',
      },
    });
  }
  for (const s of sessions) {
    items.push({
      reason: 'permission',
      since: s.updatedAt,
      title: s.title || s.projectName,
      context: s.projectName,
      target: { kind: 'harness', id: s.id, harness: s.harness, project: s.locationId },
    });
  }
  return attentionPage(items, params);
}
