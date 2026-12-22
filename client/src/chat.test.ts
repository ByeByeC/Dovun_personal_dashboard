import { describe, expect, it } from 'vitest';
import { presentChatMessages, applyApprovalEvent, reviewStatusCopy, applyMessageEvent, approvalsOnMessage, groupToolActivities, isReadOnlyTool, pairToolMessages, parseSseFrame, toolPreview, unplacedApprovals, type ChatMessage, type ToolActivity } from './chat.js';

describe('chat SSE state', () => {
  it('parses a framed SSE delta and incrementally completes an assistant message', () => {
    const start = parseSseFrame('event: message_start\ndata: {"messageId":"m1"}');
    const delta = parseSseFrame('event: message_delta\ndata: {"messageId":"m1","delta":"你好"}');
    const end = parseSseFrame('event: message_end\ndata: {"messageId":"m1"}');
    let messages = applyMessageEvent([], start!);
    messages = applyMessageEvent(messages, delta!);
    messages = applyMessageEvent(messages, end!);
    expect(messages).toEqual([{ id: 'm1', role: 'assistant', content: '你好', status: 'completed' }]);
  });

  it('marks the replaced batch approval as superseded', () => {
    const preview = { schemaVersion: 1 as const, summary: '整组调整', operationCount: 1, beforeTasks: [], afterTasks: [], changes: [] };
    const first = applyApprovalEvent([], { type: 'approval_required', approvalId: 'old', toolName: 'propose_task_changes', arguments: { summary: '第一份' }, preview });
    const next = applyApprovalEvent(first, { type: 'approval_required', approvalId: 'new', toolName: 'propose_task_changes', arguments: { summary: '第二份', supersedesApprovalId: 'old' }, preview: { ...preview, summary: '第二份' } });
    expect(next.find((item) => item.approvalId === 'old')).toMatchObject({ status: 'rejected', supersededByApprovalId: 'new' });
    expect(next.find((item) => item.approvalId === 'new')?.status).toBe('pending');
  });

  it('adds a pending approval and preserves failed streamed text', () => {
    const approval = parseSseFrame('event: approval_required\ndata: {"approvalId":"a1","toolName":"create_task","arguments":{"title":"整理文档"}}');
    const approvals = applyApprovalEvent([], approval!);
    expect(approvals[0]).toMatchObject({ approvalId: 'a1', toolName: 'create_task' });
    const messages = applyMessageEvent([{ id: 'm1', role: 'assistant', content: '已收到', status: 'streaming' }], { type: 'error', code: 'MODEL_HTTP_ERROR' });
    expect(messages[0].status).toBe('failed');
  });

  it('keeps a tool result on the assistant message', () => {
    let messages = applyMessageEvent([], { type: 'message_start', messageId: 'm1' });
    messages = applyMessageEvent(messages, { type: 'message_delta', messageId: 'm1', delta: '我先看一下。' });
    messages = applyMessageEvent(messages, { type: 'message_end', messageId: 'm1' });
    messages = applyMessageEvent(messages, { type: 'tool_call', messageId: 'm1', toolCallId: 'call_1', toolName: 'list_tasks', arguments: {} });
    messages = applyMessageEvent(messages, { type: 'tool_result', messageId: 'm1', toolCallId: 'call_1', toolName: 'list_tasks', arguments: {}, result: { success: true, data: [{ title: '青鸟' }, { title: '另一条' }] } });
    expect(messages).toHaveLength(1);
    expect(messages[0]?.tools?.[0]).toMatchObject({ toolCallId: 'call_1', status: 'done', preview: '2 条任务 · 青鸟' });
  });

  it('summarizes finished reads and previews each tool', () => {
    const tools: ToolActivity[] = [
      { toolCallId: 'a', name: 'list_tasks', arguments: {}, status: 'done', preview: '1 条任务' },
      { toolCallId: 'b', name: 'get_task', arguments: {}, status: 'done', preview: '青鸟' },
      { toolCallId: 'c', name: 'create_task', arguments: { title: '新任务' }, status: 'pending', preview: '新任务', approvalId: 'ap1' },
    ];
    const groups = groupToolActivities(tools);
    expect(groups.map((group) => group.kind)).toEqual(['run', 'call']);
    expect(groups[0]).toMatchObject({ kind: 'run', activities: [tools[0], tools[1]] });
    expect(toolPreview('list_topics', {}, { success: true, data: [{}, {}] }, 'done')).toBe('2 个清单');
    expect(toolPreview('get_topic_progress', {}, { success: true, data: { topic: { name: '清单甲' } } }, 'done')).toBe('清单甲');
    expect(toolPreview('execute_shell', { command: 'git status' }, { success: true }, 'done')).toBe('git status');
    expect(toolPreview('create_task', { title: '甲' }, { success: false, error: '用户拒绝，数据未修改' }, 'rejected')).toBe('已拒绝');
    expect(toolPreview('update_task', { taskId: 'task-1' }, { success: false, error: '任务不存在' }, 'error')).toBe('任务不存在');
    const memoryTools: ToolActivity[] = [
      { toolCallId: 'm', name: 'memory', arguments: { action: 'read', memoryId: 'm1' }, status: 'done', preview: '暗号' },
      { toolCallId: 'h', name: 'conversation_search', arguments: { q: '青鸟原句' }, status: 'done', preview: '青鸟原句' },
      { toolCallId: 'w', name: 'memory', arguments: { action: 'add', title: '暗号' }, status: 'pending', preview: '暗号' },
    ];
    expect(groupToolActivities(memoryTools).map((group) => group.kind)).toEqual(['run', 'call']);
    expect(groupToolActivities([{ toolCallId: 'lib', name: 'library_read', arguments: { action: 'list' }, status: 'done', preview: '已读取' }]).map((group) => group.kind)).toEqual(['run']);
    expect(isReadOnlyTool('memory', { action: 'read' })).toBe(true);
    expect(isReadOnlyTool('memory', { action: 'search' })).toBe(true);
    expect(isReadOnlyTool('memory', { action: 'add' })).toBe(false);
    expect(isReadOnlyTool('conversation_search')).toBe(true);
    expect(isReadOnlyTool('library', { action: 'list' })).toBe(true);
    expect(isReadOnlyTool('library', { action: 'ask' })).toBe(true);
    expect(isReadOnlyTool('library', { action: 'links' })).toBe(false);
    expect(toolPreview('library', { action: 'links', title: '合同' }, undefined, 'pending')).toBe('合同');
    expect(toolPreview('memory', { action: 'add', title: '暗号' }, undefined, 'pending')).toBe('暗号');
    expect(toolPreview('memory', { action: 'read', memoryId: 'm1' }, { success: true, data: { title: '暗号' } }, 'done')).toBe('暗号');
    expect(toolPreview('conversation_search', { q: '青鸟原句' }, { success: true, data: {} }, 'done')).toBe('青鸟原句');
    expect(toolPreview('conversation_search', { messageId: 'm1' }, undefined, 'running')).toBe('前后文');
    let failed = applyMessageEvent([], { type: 'message_start', messageId: 'm9' });
    failed = applyMessageEvent(failed, { type: 'message_end', messageId: 'm9' });
    failed = applyMessageEvent(failed, { type: 'tool_call', messageId: 'm9', toolCallId: 'blank', toolName: 'memory', arguments: { action: 'search', target: 'topic', q: '' } });
    failed = applyMessageEvent(failed, { type: 'error', code: 'INVALID_TOOL_ARGUMENTS', message: 'search 需要关键词' });
    expect(failed[0]?.status).toBe('completed');
    expect(failed[0]?.tools?.[0]).toMatchObject({ status: 'error', error: 'search 需要关键词', preview: 'search 需要关键词' });
  });

  it('pairs stored tool rows and anchors a pending approval', () => {
    const visible = pairToolMessages([
      { id: 'a1', role: 'assistant', content: '我准备创建。', toolCalls: JSON.stringify([{ id: 'call_create', type: 'function', function: { name: 'create_task', arguments: '{"title":"整理文档"}' } }]) },
      { id: 't1', role: 'tool', content: '{"toolName":"list_tasks","success":true,"data":[]}', toolCallId: 'call_other' },
    ], [{ approvalId: 'ap1', toolName: 'create_task', arguments: { title: '整理文档' }, toolCallId: 'call_create' }]);
    expect(visible.some((message) => message.role === 'tool')).toBe(false);
    expect(visible[0]?.tools?.some((tool) => tool.toolCallId === 'call_create' && tool.status === 'pending' && tool.approvalId === 'ap1' && tool.preview === '整理文档')).toBe(true);
  });

  it('does not open a second bubble when the same assistant starts again', () => {
    let messages = applyMessageEvent([], { type: 'message_start', messageId: 'm1' });
    messages = applyMessageEvent(messages, { type: 'message_delta', messageId: 'm1', delta: '已改好。' });
    messages = applyMessageEvent(messages, { type: 'message_end', messageId: 'm1' });
    messages = applyMessageEvent(messages, { type: 'message_start', messageId: 'm1' });
    expect(messages).toEqual([{ id: 'm1', role: 'assistant', content: '已改好。', status: 'completed' }]);
    expect(applyMessageEvent(messages, { type: 'message_delta', messageId: 'm1', delta: '已改好。' })).toEqual(messages);
    const again = applyMessageEvent([{ id: 'm2', role: 'assistant', content: '', status: 'streaming' }], { type: 'message_start', messageId: 'm2' });
    expect(again).toHaveLength(1);
    expect(again[0]?.status).toBe('streaming');
  });

  it('closes a streaming assistant when a newer message pauses the run', () => {
    const messages = applyMessageEvent(
      [{ id: 'm1', role: 'assistant', content: '改到一半', status: 'streaming' }],
      { type: 'run_state', pauseReason: 'new_user_message', state: 'paused' },
    );
    expect(messages[0]).toMatchObject({ id: 'm1', content: '改到一半', status: 'completed' });
    expect(messages.filter((item) => item.content === '已暂停后续处理')).toHaveLength(1);
    const again = applyMessageEvent(messages, { type: 'run_state', pauseReason: 'new_user_message', state: 'paused' });
    expect(again.filter((item) => item.content === '已暂停后续处理')).toHaveLength(1);
    expect(again[0]?.status).toBe('completed');
  });

  it('keeps every proposal from one tool call and renders an orphan once', () => {
    const message = { id: 'm1', role: 'assistant' as const, content: '方案', tools: [{ toolCallId: 'call', name: 'propose_changes', arguments: {}, status: 'done' as const, preview: '方案' }] };
    const oldApproval = { approvalId: 'old', toolName: 'propose_changes', arguments: {}, status: 'rejected', toolCallId: 'call', assistantMessageId: 'm1', supersededByApprovalId: 'new' };
    const nextApproval = { approvalId: 'new', toolName: 'propose_changes', arguments: {}, status: 'pending', toolCallId: 'call', assistantMessageId: 'm1' };
    const orphan = { approvalId: 'orphan', toolName: 'propose_changes', arguments: {}, status: 'pending' };
    expect(approvalsOnMessage(message, [oldApproval, nextApproval, orphan]).map((item) => item.approvalId)).toEqual(['old', 'new']);
    expect(unplacedApprovals([message], [oldApproval, nextApproval, orphan]).map((item) => item.approvalId)).toEqual(['orphan']);
    expect(unplacedApprovals([message], [oldApproval, nextApproval, orphan, orphan])).toHaveLength(1);
  });
});

describe('load_skill rows', () => {
  it('keeps a finished load_skill out of the 查询了 N 项 group and names the version', () => {
    const read: ToolActivity = { toolCallId: 'q', name: 'query_tasks', arguments: {}, status: 'done', preview: '已读取' };
    const skill: ToolActivity = { toolCallId: 's', name: 'load_skill', arguments: { name: '周报' }, status: 'done', preview: toolPreview('load_skill', { name: '周报' }, { success: true, data: { name: '周报', revision: 2, instructions: '步骤' } }, 'done') };
    expect(skill.preview).toBe('周报 v2');
    expect(isReadOnlyTool('load_skill', {})).toBe(false);
    const groups = groupToolActivities([read, skill, read]);
    expect(groups.map((group) => group.kind)).toEqual(['run', 'call', 'run']);
    expect(toolPreview('load_skill', { name: '周报' }, { success: false, code: 'NOT_FOUND' }, 'error')).toBe('没有找到这个技能，或它已停用');
    expect(toolPreview('load_skill', { name: '周报' }, null, 'running')).toBe('正在读取技能');
  });

  it('shows an editor save as saved, not as cancelled', () => {
    const approval = { approvalId: 'a', toolName: 'propose_changes', arguments: {}, status: 'rejected', appOutcome: { status: 'rejected' as const, appliedOperationCount: 0 as const, code: 'SAVED_IN_EDITOR', message: '已在编辑器中修改并保存为 v1', completedAt: '' } };
    expect(reviewStatusCopy('rejected', approval)).toBe('已在编辑器中修改并保存为 v1');
  });
});


describe('thinking and source presentation', () => {
  it('replays thinking deltas idempotently, detects missing offsets, and keeps answers separate', () => {
    const reasoning = { startedAt: '2026-10-28T00:00:00Z', status: 'streaming' as const };
    let messages = applyMessageEvent([], { type: 'message_start', messageId: 'm' });
    const event = { type: 'reasoning_delta', messageId: 'm', reasoning, offset: 0, delta: '已有内容' };
    messages = applyMessageEvent(messages, event); messages = applyMessageEvent(messages, event);
    expect(messages[0].reasoning?.text).toBe('已有内容'); expect(messages[0].content).toBe('');
    expect(applyMessageEvent(messages, { ...event, offset: 20 })[0].needsSnapshot).toBe(true);
    messages = applyMessageEvent(messages, { type: 'reasoning_end', messageId: 'm', reasoning: { ...reasoning, status: 'completed', endedAt: '2026-10-28T00:00:03Z' } });
    messages = applyMessageEvent(messages, { type: 'message_delta', messageId: 'm', delta: '实际回答' });
    expect(messages[0].reasoning).toMatchObject({ text: '已有内容', status: 'completed' });
    expect(messages[0].content).toBe('实际回答');
  });
  it('deduplicates sources within a user turn and preserves original message identities', () => {
    const source = { kind: 'conversation' as const, id: 's', title: '闭包讨论' };
    const original = [{ id: 'u', role: 'user' as const, content: '问题' }, { id: 'a', role: 'assistant' as const, content: '', sources: [source, source] }, { id: 'b', role: 'assistant' as const, content: '回答' }, { id: 'u2', role: 'user' as const, content: '新问题' }, { id: 'c', role: 'assistant' as const, content: '新回答' }];
    const shown = presentChatMessages(original);
    expect(shown[1].sources).toEqual([]); expect(shown[2].sources).toEqual([source]);
    expect(shown[2].citationSources).toEqual([source]); expect(shown[4].sources).toEqual([]);
    expect(original[1].sources).toHaveLength(2); expect(shown.map(item => item.id)).toEqual(original.map(item => item.id));
  });
});

it('keeps a resumed request citation mapping separate from a later user request', () => {
  const a = { kind: 'conversation' as const, id: 'A', title: 'A 的来源' }, b = { kind: 'conversation' as const, id: 'B', title: 'B 的来源' };
  const shown = presentChatMessages([
    { role: 'user', content: 'A' }, { id: 'a', role: 'assistant', runId: 'A', content: '', sources: [a] },
    { role: 'user', content: 'B' }, { id: 'b', role: 'assistant', runId: 'B', content: 'B 回答', sources: [b], citationSources: [b] },
    { id: 'resume-a', role: 'assistant', runId: 'A', content: 'A 回答 [1](#source-1)', citationSources: [a] },
  ]);
  expect(shown[3].sources).toEqual([b]);
  expect(shown[4].sources).toEqual([a]); expect(shown[4].citationSources).toEqual([a]);
});

describe('graph activity live events', () => {
  it('associates attempts with their own run and survives active result updates', () => {
    let messages = applyMessageEvent([], { type: 'message_start', messageId: 'a1', runId: 'r1' });
    messages = applyMessageEvent(messages, { type: 'graph_activity', messageId: 'a1', runId: 'r1', graphActivity: { schemaVersion: 1, attemptId: 'attempt-1', automatic: 'contributed', contributions: 1 } });
    messages = applyMessageEvent(messages, { type: 'graph_activity', messageId: 'a1', runId: 'r1', graphActivity: { schemaVersion: 1, attemptId: 'attempt-1', active: 'success', queries: 1, results: 2 } });
    messages = applyMessageEvent(messages, { type: 'message_start', messageId: 'a2', runId: 'r1' });
    messages = applyMessageEvent(messages, { type: 'graph_activity', messageId: 'a2', runId: 'r1', graphActivity: { schemaVersion: 1, attemptId: 'attempt-2', automatic: 'not_used', active: 'not_called' } });
    const first = messages.find(message => message.id === 'a1')?.graphActivity;
    expect(first?.attempts).toHaveLength(1);
    expect(first).toMatchObject({ automatic: 'contributed', active: 'success', queries: 1, results: 2 });
    expect(messages.find(message => message.id === 'a2')?.graphActivity?.attempts[0]?.attemptId).toBe('attempt-2');
    expect(messages[0]?.runId).toBe('r1');
  });

  it('does not put a late run event on another run assistant message', () => {
    const messages = applyMessageEvent([{ id: 'other', role: 'assistant', runId: 'r2', content: '', status: 'completed' }], { type: 'graph_activity', messageId: 'missing', runId: 'r1', graphActivity: { schemaVersion: 1, attemptId: 'a1', automatic: 'not_used' } });
    expect(messages[0]?.graphActivity).toBeUndefined();
  });

  it('pairs projected graph and context-source rows with live events using the same safe ID and shows failures', () => {
    const assistantId = 'assistant-graph';
    const graphId = `tool_${'a'.repeat(24)}`;
    const readId = `tool_${'b'.repeat(24)}`;
    const graphBody = { toolName: 'graph_read', toolCallId: graphId, sourceMessageId: graphId, assistantMessageId: assistantId, success: true, data: { matched: 2, truncated: false } };
    const readBody = { toolName: 'read_context_source', toolCallId: readId, sourceMessageId: readId, assistantMessageId: assistantId, success: true, data: { messageId: graphId, role: 'tool', offset: 0, totalCharacters: 10, nextOffset: null, redacted: true } };
    const snapshotRows: ChatMessage[] = [
      { id: 'user-1', role: 'user', content: '查询图谱' },
      { id: assistantId, role: 'assistant', content: '', status: 'completed', toolCalls: JSON.stringify([
        { id: graphId, type: 'function', function: { name: 'graph_read', arguments: '{}' } },
        { id: readId, type: 'function', function: { name: 'read_context_source', arguments: JSON.stringify({ messageId: graphId, offset: 0, limit: 2000 }) } },
      ]) },
      { id: graphId, role: 'tool', toolCallId: graphId, status: 'completed', content: JSON.stringify(graphBody) },
      { id: readId, role: 'tool', toolCallId: readId, status: 'completed', content: JSON.stringify(readBody) },
    ];
    const replayed = pairToolMessages(snapshotRows);
    expect(pairToolMessages(snapshotRows)).toEqual(replayed);
    expect(replayed.some(message => message.role === 'tool')).toBe(false);
    expect(replayed[1].tools).toHaveLength(2);
    expect(replayed[1].tools?.[0]).toMatchObject({ toolCallId: graphId, name: 'graph_read', status: 'done', preview: '图谱返回 2 项', result: { matched: 2, truncated: false } });
    expect(replayed[1].tools?.[1]).toMatchObject({ toolCallId: readId, name: 'read_context_source', status: 'done', preview: '回读对话原文' });

    let live = applyMessageEvent([], { type: 'message_start', messageId: assistantId, runId: 'run-1' });
    live = applyMessageEvent(live, { type: 'tool_call', messageId: assistantId, toolCallId: graphId, toolName: 'graph_read', arguments: {} });
    live = applyMessageEvent(live, { type: 'tool_result', messageId: assistantId, toolCallId: graphId, toolName: 'graph_read', arguments: {}, result: { success: true, data: { matched: 2, truncated: false } } });
    live = applyMessageEvent(live, { type: 'tool_call', messageId: assistantId, toolCallId: readId, toolName: 'read_context_source', arguments: { messageId: graphId, offset: 0, limit: 2000 } });
    live = applyMessageEvent(live, { type: 'tool_result', messageId: assistantId, toolCallId: readId, toolName: 'read_context_source', arguments: { messageId: graphId, offset: 0, limit: 2000 }, result: { success: true, data: { messageId: graphId, role: 'tool', offset: 0, totalCharacters: 10, nextOffset: null, redacted: true } } });
    expect(live[0]?.tools).toHaveLength(2);
    expect(live[0]?.tools?.map(tool => [tool.toolCallId, tool.status, tool.preview])).toEqual(replayed[1].tools?.map(tool => [tool.toolCallId, tool.status, tool.preview]));

    const failed = pairToolMessages([
      { id: assistantId, role: 'assistant', content: '', status: 'completed', toolCalls: JSON.stringify([{ id: graphId, type: 'function', function: { name: 'graph_read', arguments: '{}' } }]) },
      { id: graphId, role: 'tool', toolCallId: graphId, status: 'completed', content: JSON.stringify({ toolName: 'graph_read', toolCallId: graphId, assistantMessageId: assistantId, success: false, code: 'GRAPH_UNAVAILABLE', error: '统一图谱未开启' }) },
    ]);
    expect(failed[0].tools?.[0]).toMatchObject({ status: 'error', error: '统一图谱未开启', preview: '统一图谱未开启' });
    expect(toolPreview('graph_read', {}, { success: false, code: 'GRAPH_UNAVAILABLE', error: '统一图谱未开启' }, 'error')).toBe('统一图谱未开启');
  });

  it('pairs a legacy approval-skipped read_context_source row once without duplicating the activity', () => {
    const assistantId = 'assistant-legacy';
    const publicId = `tool_${'c'.repeat(24)}`;
    const skipped = { toolName: 'read_context_source', toolCallId: publicId, sourceMessageId: publicId, assistantMessageId: assistantId, success: false, code: 'NOT_EXECUTED', error: '已生成待确认方案，这一轮其余调用未执行。' };
    const rows: ChatMessage[] = [
      { id: 'user-legacy', role: 'user', content: '旧审批跳过请求' },
      { id: assistantId, role: 'assistant', content: '', status: 'completed', toolCalls: JSON.stringify([{ id: publicId, type: 'function', function: { name: 'read_context_source', arguments: JSON.stringify({ messageId: 'tool_other', offset: 0, limit: 2000 }) } }]) },
      { id: publicId, role: 'tool', toolCallId: publicId, status: 'completed', content: JSON.stringify(skipped) },
    ];
    const replayed = pairToolMessages(rows);
    expect(replayed.some(message => message.role === 'tool')).toBe(false);
    expect(replayed[1].tools).toHaveLength(1);
    expect(replayed[1].tools?.[0]).toMatchObject({ toolCallId: publicId, name: 'read_context_source', status: 'error', error: '已生成待确认方案，这一轮其余调用未执行。', preview: '已生成待确认方案，这一轮其余调用未执行。' });
    let live = applyMessageEvent([], { type: 'message_start', messageId: assistantId, runId: 'legacy-run' });
    live = applyMessageEvent(live, { type: 'tool_call', messageId: assistantId, toolCallId: publicId, toolName: 'read_context_source', arguments: { messageId: 'tool_other', offset: 0, limit: 2000 } });
    live = applyMessageEvent(live, { type: 'tool_result', messageId: assistantId, toolCallId: publicId, toolName: 'read_context_source', arguments: { messageId: 'tool_other', offset: 0, limit: 2000 }, result: { success: false, code: 'NOT_EXECUTED', error: '已生成待确认方案，这一轮其余调用未执行。' } });
    expect(live[0]?.tools).toHaveLength(1);
    expect(live[0]?.tools?.[0]).toMatchObject({ toolCallId: publicId, status: 'error', preview: '已生成待确认方案，这一轮其余调用未执行。' });
  });
});
