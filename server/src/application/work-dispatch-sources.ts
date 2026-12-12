import type { Prisma } from '@prisma/client';
import { chatContextV2, chatContextV3 } from '../domain/chat-context.js';
import { DomainError } from '../domain/task.js';
import { commandDigest } from './commands.js';
import { checkKnowledgeScope, knowledgeSource } from './knowledge.js';
import { readableMaterial } from './library/access.js';
import { versionProjection } from './resources/version.js';
import type { Actor } from './security.js';
import { resolveSource, type FrozenBrief } from './work-requests.js';

export async function dispatchSources(
  tx: Prisma.TransactionClient, actor: Actor, runId: string,
  input: { conversationId: string; messageId: string; materialIds?: string[]; taskIds?: string[]; attachmentIds?: string[] },
  capturedAt: string,
) {
  const run = await tx.agentRun.findFirst({
    where: { id: runId, conversationId: input.conversationId, sourceUserMessageId: input.messageId, conversation: { identityId: 'work' } },
    select: { contextJson: true },
  });
  if (!run) throw new DomainError('SOURCE_UNAVAILABLE', '原工作助手请求已不可用', 409);

  const { timeZoneSource: _timeZoneSource, language: _language, ...raw } = JSON.parse(run.contextJson);
  const parsed = (raw.schemaVersion === 3 ? chatContextV3 : chatContextV2).safeParse(raw);
  if (!parsed.success || parsed.data.identityId === 'study') {
    throw new DomainError('SOURCE_UNAVAILABLE', '原工作助手请求的范围无法核对', 409);
  }
  const context = parsed.data;
  const page = context.schemaVersion === 3 ? context : null;
  const cleared = page?.mode === 'cleared';
  const topicId = !cleared && context.scope.kind === 'topic' ? context.scope.topicId : null;
  if ((await checkKnowledgeScope(tx, actor, topicId))?.archivedAt) {
    throw new DomainError('SOURCE_UNAVAILABLE', '原清单已归档', 409);
  }
  const sourceRef = { kind: 'conversation' as const, conversationId: input.conversationId, messageId: input.messageId };
  const source = await resolveSource(tx, sourceRef, capturedAt, { topicId });
  const instruction = String(source.snapshot.content).trim();
  if (!instruction) throw new DomainError('BRIEF_INVALID', '当前用户消息没有可执行内容', 409);

  let sourceTaskId: string | null = null;
  if (!cleared && context.taskId) {
    const task = await tx.task.findUnique({
      where: { id: context.taskId }, select: { id: true, topicId: true, deletedAt: true },
    });
    if (!task || task.deletedAt || task.topicId !== topicId) {
      throw new DomainError('SOURCE_SCOPE_MISMATCH', '来源任务已失效或不在原清单范围', 409);
    }
    sourceTaskId = task.id;
  }
  const taskBinding = sourceTaskId && await tx.projectBinding.findUnique({
    where: { scopeType_scopeId: { scopeType: 'task', scopeId: sourceTaskId } },
  });
  const sourceBinding = taskBinding || (topicId ? await tx.projectBinding.findUnique({
    where: { scopeType_scopeId: { scopeType: 'topic', scopeId: topicId } },
  }) : null);

  const notSelected = () => new DomainError('ATTACHMENT_NOT_ALLOWED', '只能引用原消息明确选中的资料、任务和选段', 403);
  const materialIds = [...new Set(input.materialIds ?? [])];
  const taskIds = [...new Set(input.taskIds ?? [])];
  const attachmentIds = [...new Set(input.attachmentIds ?? [])];
  // The task drawer populates selectedTaskIds with the open task while following the page.
  // That entry is useful for source binding, but it is only a selected attachment when pinned.
  if (materialIds.some(item => cleared || !page?.selectedMaterialIds.includes(item))
    || taskIds.some(item => cleared || !context.selectedTaskIds.includes(item)
      || (item === context.taskId && page?.mode !== 'pinned'))) throw notSelected();

  const attachments: FrozenBrief['attachments'] = [];
  const materialSlice = async (id: string, selection?: { id: string; text: string; materialRevision?: number }) => {
    const material = await readableMaterial(tx, actor, id);
    if (material.archivedAt || material.topicId !== topicId) throw notSelected();
    const historicalView = page?.materialId === id && page.materialVersionMode === 'historical';
    const revision = selection ? selection.materialRevision : historicalView ? page.materialRevision : material.revision;
    if (!revision) throw new DomainError('ATTACHMENT_VERSION_REQUIRED', '选段需要可核对的资料版本', 409);
    const version = await tx.materialVersion.findUnique({ where: { materialId_revision: { materialId: id, revision } } });
    if (!version) throw new DomainError('ATTACHMENT_VERSION_REQUIRED', '所选资料版本已不可用', 409);
    const content = versionProjection(material.kind, version);
    const excerpt = selection?.text;
    if (excerpt !== undefined && (!excerpt.trim() || !content.includes(excerpt))) {
      throw new DomainError('ATTACHMENT_SELECTION_CHANGED', '选段无法与已选资料版本核对', 409);
    }
    return {
      type: 'material', id, revision, hash: version.contentHash, title: material.title,
      content: excerpt ?? content, ...(selection ? { selectionId: selection.id } : {}),
    };
  };
  for (const id of materialIds) {
    if (page?.attachments.some(item => item.materialId === id && item.kind === 'selection')) throw notSelected();
    attachments.push(await materialSlice(id));
  }
  for (const id of taskIds) {
    const task = await knowledgeSource(tx, actor, { type: 'task', id });
    if (task.unavailable || task.topicId !== topicId) throw notSelected();
    attachments.push({
      type: 'task', id, revision: task.revision, hash: task.hash ?? commandDigest(task.content),
      title: task.title, content: task.content,
    });
  }
  for (const id of attachmentIds) {
    const selection = cleared ? undefined : page?.attachments.find(item => item.id === id);
    if (selection?.kind !== 'selection' || selection.unsaved || !selection.materialId || selection.taskId
      || selection.learningMapId || selection.learningNodeId || selection.learningItemId) throw notSelected();
    attachments.push(await materialSlice(selection.materialId, selection));
  }
  return {
    sourceRef, source, instruction, attachments, sourceBinding, sourceTaskId,
    scope: cleared ? { kind: 'cleared' as const } : context.scope, contextMode: page?.mode ?? 'legacy',
  };
}
