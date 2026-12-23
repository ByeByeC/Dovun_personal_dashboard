import { expect, it, vi } from 'vitest';
import { applyHarnessEvent, HARNESS_OUTPUT_LIMIT, type HarnessView } from './harness-protocol.js';
import { zcodeStreamEvents, ZCodeLiveConversation } from './harness-zcode-live.js';
import { openZCode } from './harness-zcode-client.js';

vi.mock('./harness-zcode-client.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./harness-zcode-client.js')>(),
  openZCode: vi.fn(),
}));

it('projects appended ZCode text and tool output through the shared stream and falls back on a changed window', () => {
  const previous: HarnessView = {
    turn: { id: 'turn', status: 'inProgress' }, approvals: [], error: null,
    messages: [{ id: 'answer', turnId: 'turn', role: 'assistant', text: 'first', streaming: true, order: 1 }],
    tools: [{ id: 'tool', turnId: 'turn', kind: 'command', status: 'running', title: 'fixture', output: 'first', truncated: false, order: 2 }],
  };
  const current: HarnessView = {
    ...previous, messages: [{ ...previous.messages[0], text: 'first second' }],
    tools: [{ ...previous.tools![0], output: 'first line' }],
  };
  const events = zcodeStreamEvents(previous, current);
  expect(events).toMatchObject([{ kind: 'delta', delta: ' second' }, { kind: 'toolOutput', delta: ' line' }]);
  expect(events?.reduce(applyHarnessEvent, previous)).toEqual(current);
  expect(zcodeStreamEvents(current, { ...current, messages: [] })).toBeNull();
});

it('preserves the desktop conversation, command IDs and streaming tool rows across updates', async () => {
  const cwd = process.cwd();
  const threadId = 'sess_original';
  const workspace = { workspacePath: cwd, workspaceKey: cwd };
  const subscriptionId = 'subscription';
  const topic = 'conversation/' + threadId;
  const tool = { rowId: 3, entityId: 'native-bash', kind: 'toolCall', turnId: 'turn-1', toolName: 'Bash',
    input: { command: 'printf fixture', privateInput: 'not displayed' } };
  let emit: (wire: Record<string, unknown>) => void;
  let revision = 17;
  let model = 'old-model';
  let thought = '';
  let mode = 'build';
  let planEnabled = false;
  const permission = (interactionId: string, optionId: string) => ({ interactionId, kind: 'permission', anchorRowId: 3,
    payload: { kind: 'permission', toolName: 'Bash', summary: 'Approve the next command', detail: tool.input, options: [
      { optionId: 'allowOnce', kind: 'allowOnce' }, { optionId, kind: 'allowAlways', response: { opaque: 'private rules' } },
      { optionId: 'deny', kind: 'deny' }, { optionId: 'fullAccess', kind: 'custom' },
    ] } });
  let pending: Record<string, unknown>[] = [];
  let deduped = false;
  let busy = false;
  let refreshed = false;
  const close = vi.fn(async () => undefined);
  const assertAvailable = vi.fn(async () => {
    if (busy) throw new Error('ZCode 会话已被另一个进程打开');
  });
  const frame = (fromSeq: number, toSeq: number, payload: unknown) => emit({
    topic, subscriptionId, wireVersion: 3, kind: 'complete', frame: { topic, subscriptionId, fromSeq, toSeq, payload },
  });
  const snapshot = () => frame(0, revision, {
    kind: 'snapshot', snapshot: { sessionId: threadId, revision, config: { provider: 'local', model, mode, planEnabled, thought },
      rows: { window: [] }, pendingInteractions: pending },
  });
  const request = vi.fn(async (name: string, arg: Record<string, unknown>) => {
    if (name === 'session/list') return { sessions: [{ sessionId: threadId, workspace, updatedAt: 1 }] };
    if (name === 'session/resume') return { session: { sessionId: threadId }, settings: { model: {
      available: [
        ...['model-a', 'model-b'].map((modelId) => ({ ref: { providerId: 'local', modelId },
          reasoning: { defaultLevel: 'high', levels: [{ value: 'low' }, { value: 'high' }] },
        })),
        ...(refreshed ? [{ ref: { providerId: 'account:fixture', modelId: 'GLM-5.4' }, label: 'GLM-5.4' }] : []),
      ],
    } } };
    if (name === 'provider/refreshRegistry') {
      refreshed = true;
      return {};
    }
    if (name === 'v4/conversation/subscribe' || name === 'v4/conversation/resync') {
      expect(arg.topic).toBe(topic);
      if (name === 'v4/conversation/resync') expect(arg).not.toHaveProperty('workspace');
      snapshot();
      return { ack: { subscriptionId } };
    }
    expect(name).toBe('v4/command');
    const envelope = arg;
    expect(envelope).toMatchObject({ workspace, sessionId: threadId, clientId: 'dovun' });
    if (envelope.type === 'switchModelConfig') {
      const payload = envelope.payload as { thought?: string };
      expect(envelope).toMatchObject({ baseRevision: revision, payload: { provider: 'local', model: 'model-b' } });
      thought = String(payload.thought);
      if (envelope.commandId === 'switch-1') {
        expect(payload).toMatchObject({ thought: 'high' });
        model = 'model-b';
      } else {
        expect(envelope.commandId).toBe('switch-effort');
        expect(payload).toMatchObject({ thought: 'low' });
      }
      revision++;
      return { commandId: envelope.commandId, status: 'accepted' };
    }
    if (envelope.type === 'switchCollaborationMode') {
      const target = new Map([['guarded-1', 'guarded'], ['plan-1', 'plan'], ['leave-plan', 'guarded']]).get(String(envelope.commandId));
      expect(target).toBeDefined();
      expect(envelope).toMatchObject({ baseRevision: revision, payload: { mode: target } });
      planEnabled = target === 'plan';
      if (!planEnabled) mode = target!;
      revision++;
      return { commandId: envelope.commandId, status: 'accepted' };
    }
    if (envelope.type === 'resolveInteraction') {
      const plan = envelope.commandId === 'approve-plan';
      const interactionId = plan ? 'plan' : 'project';
      expect(envelope).toMatchObject({ commandId: plan ? 'approve-plan' : 'permit-project', payload: { interactionId,
        answer: plan ? { action: 'accept', content: { answer: 'approve' } } : { optionId: 'allowAlways' },
      } });
      pending = pending.filter((item) => item.interactionId !== interactionId);
      revision++;
      return { commandId: envelope.commandId, status: 'accepted' };
    }
    expect(envelope).toMatchObject({ type: 'sendText', commandId: 'message-1', payload: { text: 'continue here' } });
    if (deduped) return { commandId: 'message-1', status: 'duplicate' };
    deduped = true;
    frame(revision, revision + 1, { kind: 'deltas', deltas: [
      { op: 'row.appended', row: { rowId: 1, kind: 'turnHeader', turnId: 'turn-1', state: 'running' } },
      { op: 'row.appended', row: { rowId: 2, kind: 'userInput', turnId: 'turn-1', text: 'continue here', sourceCommandId: 'message-1' } },
      { op: 'row.appended', row: { ...tool, status: 'inputStreaming' } },
      { op: 'row.upserted', row: { ...tool, status: 'running', outputPreview: { fullText: 'first line', totalLines: 1 } } },
      { op: 'row.appended', row: { rowId: 4, kind: 'assistantText', turnId: 'turn-1', text: 'first' } },
      { op: 'row.delta', rowId: 4, path: 'text', append: ' second' },
    ] });
    return { commandId: 'message-1', status: 'accepted' };
  });
  vi.mocked(openZCode).mockImplementation(async (_cwd, onMessage) => {
    emit = (wire) => onMessage('v4/conversation/frame', wire);
    return { request, close } as unknown as Awaited<ReturnType<typeof openZCode>>;
  });

  const live = await ZCodeLiveConversation.open(cwd, threadId, vi.fn(), vi.fn(), () => true, assertAvailable);
  try {
    const initial = live.settings()!;
    expect(initial.models.map(({ id }) => id)).toEqual(['local/model-a', 'local/model-b']);
    expect(initial.models.find((entry) => entry.id === 'local/model-b')).toMatchObject({ efforts: ['low', 'high'], defaultEffort: 'high' });
    expect(initial.effort).toBeNull();
    const beforeUnavailableSend = request.mock.calls.length;
    await expect(live.send('continue here', 'missing-model')).rejects.toThrow('当前 ZCode 模型在 Mac 上不可用');
    expect(request).toHaveBeenCalledTimes(beforeUnavailableSend);
    const reloaded = await live.selectModel(undefined, 'reload-models', initial.revision);
    expect(reloaded?.models.map(({ id }) => id)).toEqual(['local/model-a', 'local/model-b', 'account%3Afixture/GLM-5.4']);
    const changed = await live.selectModel('local/model-b', 'switch-1', initial.revision);
    expect(changed?.model).toBe('local/model-b');
    expect(changed?.effort).toBe('high');
    await expect(live.selectModel('local/model-a', 'stale', initial.revision)).rejects.toThrow('会话设置已变更');
    const effortPicked = await live.selectModel(undefined, 'switch-effort', changed!.revision, 'low');
    expect(effortPicked).toMatchObject({ model: 'local/model-b', effort: 'low' });
    await expect(live.selectModel(undefined, 'bad-effort', effortPicked!.revision, 'bogus')).rejects.toThrow('这个模型不支持所选思考档位');
    await expect(live.selectModel(undefined, 'reset-effort', effortPicked!.revision, null)).rejects.toThrow('这个模型不支持所选思考档位');
    expect(changed).toMatchObject({ permissionMode: 'build', permissionModes: ['build', 'guarded', 'yolo'], planAvailable: true });
    const guarded = await live.selectPermission({ permissionMode: 'guarded' }, 'guarded-1', effortPicked!.revision);
    expect(guarded.permissionMode).toBe('guarded');
    const plan = await live.selectPermission({ mode: 'plan' }, 'plan-1', guarded.revision);
    expect(plan).toMatchObject({ mode: 'plan', permissionMode: 'guarded' });
    await expect(live.selectPermission({ permissionMode: 'build' }, 'change-in-plan', plan.revision)).rejects.toThrow('本机不支持');
    const leftPlan = await live.selectPermission({ mode: 'default' }, 'leave-plan', plan.revision);
    expect(leftPlan).toMatchObject({ mode: 'default', permissionMode: 'guarded' });
    busy = true;
    const beforeBusySend = request.mock.calls.length;
    await expect(live.send('continue here', 'message-1')).rejects.toThrow('ZCode 会话已被另一个进程打开');
    expect(request).toHaveBeenCalledTimes(beforeBusySend);
    busy = false;
    await live.send('continue here', 'message-1');
    await live.send('continue here', 'message-1');
    const { view, clients } = await live.view();
    expect(view.messages.map(({ text }) => text)).toEqual(['continue here', 'first second']);
    expect(view.turn?.status).toBe('inProgress');
    expect(clients.has('message-1')).toBe(true);
    expect(view.tools).toMatchObject([{ id: 'native-bash', kind: 'command', title: 'printf fixture', status: 'running', output: 'first line' }]);
    frame(revision + 1, revision + 2, { kind: 'deltas', deltas: [
      { op: 'row.upserted', row: { ...tool, status: 'running', output: { text: 'prefix' } } },
      { op: 'row.delta', rowId: tool.rowId, path: 'output.text', append: '\nnext line' },
    ] });
    expect((await live.view()).view.tools).toMatchObject([{ id: 'native-bash', status: 'running', output: 'prefix\nnext line' }]);
    frame(revision + 2, revision + 3, { kind: 'deltas', deltas: [
      { op: 'row.upserted', row: { ...tool, status: 'success', output: {
        text: 'fallback', display: { kind: 'bash_output', output: 'x'.repeat(HARNESS_OUTPUT_LIMIT) + '\u001b[32mfinal\u001b[0m' },
      } } },
    ] });
    const updated = (await live.view()).view;
    expect(updated.tools).toMatchObject([{ id: 'native-bash', status: 'completed', truncated: true,
      output: 'x'.repeat(HARNESS_OUTPUT_LIMIT - 5) + 'final' }]);
    expect(JSON.stringify(updated)).not.toContain('not displayed');
    pending = [permission('project', 'allowAlways'), permission('session', 'allowSession')];
    frame(revision + 3, revision + 4, { kind: 'deltas', deltas: [{ op: 'state.updated', patch: { pendingInteractions: pending } }] });
    const approvals = (await live.view()).view.approvals;
    expect(approvals).toMatchObject([
      { id: 'project', turnId: 'turn-1', kind: 'command', details: expect.stringContaining(tool.input.command), options: [
        { id: 'allowOnce', scope: 'once' }, { id: 'allowAlways', scope: 'project' }, { id: 'deny', scope: 'deny' },
      ] },
      { id: 'session', options: [
        { id: 'allowOnce', scope: 'once' }, { id: 'allowSession', scope: 'session' }, { id: 'deny', scope: 'deny' },
      ] },
    ]);
    expect(JSON.stringify(approvals)).not.toMatch(/private rules|privateInput|fullAccess/);
    await expect(live.choosePermission('session', 'allowAlways', 'wrong-scope')).rejects.toThrow('这条权限请求已处理');
    await live.choosePermission('project', 'allowAlways', 'permit-project');
    expect((await live.view()).view.approvals.map(({ id }) => id)).toEqual(['session']);
    await expect(live.choosePermission('project', 'allowAlways', 'already-answered')).rejects.toThrow('这条权限请求已处理');
    pending.push({ interactionId: 'plan', kind: 'userInput', payload: { kind: 'userInput', schema: { interaction: 'plan_approval' },
      input: { plan: 'Review the changes, then run the tests.' }, questions: [{ options: [{ value: 'approve' }] }],
    } });
    frame(revision, revision + 1, { kind: 'deltas', deltas: [{ op: 'state.updated', patch: { pendingInteractions: pending } }] });
    expect((await live.view()).view.approvals[1]).toMatchObject({ id: 'plan', kind: 'plan',
      details: 'Review the changes, then run the tests.', options: [{ id: 'decline', scope: 'deny' }, { id: 'approve', scope: 'approvePlan' }],
    });
    await live.choosePermission('plan', 'approve', 'approve-plan');
    expect((await live.view()).view.approvals.map(({ id }) => id)).toEqual(['session']);
  } finally { await live.close(); }
  expect(close).toHaveBeenCalledOnce();
});

it.each(['new', 'original'] as const)('exposes a model-less %s ZCode session and refreshes catalogues without changing its config', async (source) => {
  const cwd = process.cwd(), threadId = 'sess_no_model', topic = 'conversation/' + threadId, subscriptionId = 'model-picker';
  const workspace = { workspacePath: cwd, workspaceKey: cwd };
  let emit: (wire: Record<string, unknown>) => void;
  let revision = 4;
  let config: Record<string, unknown> = { mode: 'build', planEnabled: false };
  let catalogue: 'empty' | 'failed' | 'ready' | 'replaced' = 'empty';
  const nativeActions: Array<Record<string, unknown>> = [];
  const snapshot = () => emit({ topic, subscriptionId, wireVersion: 3, kind: 'complete',
    frame: { topic, subscriptionId, fromSeq: 0, toSeq: revision, payload: { kind: 'snapshot', snapshot: {
      sessionId: threadId, revision, config, rows: { window: [] }, pendingInteractions: [],
    } } },
  });
  const request = vi.fn(async (name: string, arg: Record<string, unknown>) => {
    if (name === 'session/list') return { sessions: [{ sessionId: threadId, workspace, updatedAt: 1 }] };
    if (name === 'session/resume') {
      if (catalogue === 'failed') throw new Error('fixture unavailable');
      return { session: { sessionId: threadId }, settings: { model: { available: catalogue === 'empty' ? []
        : (catalogue === 'ready' ? ['a', 'b'] : ['c']).map(modelId => ({ ref: { providerId: 'fixture', modelId }, label: modelId })) } } };
    }
    if (name === 'provider/refreshRegistry') return {};
    if (name === 'v4/conversation/subscribe' || name === 'v4/conversation/resync') {
      snapshot();
      return { ack: { subscriptionId } };
    }
    expect(name).toBe('v4/command');
    if (arg.type === 'createSession') return { commandId: arg.commandId, status: 'accepted',
      result: { type: 'createSession', sessionId: threadId } };
    nativeActions.push(arg);
    if (arg.type === 'switchModelConfig') {
      expect(arg.baseRevision).toBe(revision);
      config = { ...config, ...(arg.payload as object) };
      revision++;
    }
    return { commandId: arg.commandId, status: 'accepted' };
  });
  vi.mocked(openZCode).mockImplementation(async (_cwd, onMessage) => {
    emit = (wire) => onMessage('v4/conversation/frame', wire);
    return { request, close: vi.fn(async () => undefined) } as unknown as Awaited<ReturnType<typeof openZCode>>;
  });
  const live = await ZCodeLiveConversation.open(cwd, source === 'new' ? { createCommandId: 'create' } : threadId,
    vi.fn(), vi.fn(), () => true, vi.fn(async () => undefined));
  try {
    const first = live.settings()!;
    expect(first).toMatchObject({ model: null, models: [], catalogAvailable: true, permissionMode: 'build' });
    catalogue = 'failed';
    expect(await live.selectModel(undefined, 'failed', first.revision)).toMatchObject({
      model: null, models: [], catalogAvailable: false, revision: first.revision,
    });
    catalogue = 'ready';
    const recovered = (await live.selectModel(undefined, 'ready', first.revision))!;
    expect(recovered).toMatchObject({ model: null, models: [{ id: 'fixture/a' }, { id: 'fixture/b' }], catalogAvailable: true, revision: first.revision });
    expect(nativeActions).toEqual([]);
    await live.send('fixture default', 'default');
    expect(nativeActions.map(({ type }) => type)).toEqual(['sendText']);
    const chosen = (await live.selectModel('fixture/b', 'pick', first.revision))!;
    expect(chosen).toMatchObject({ model: 'fixture/b', permissionMode: 'build' });
    expect(chosen.revision).not.toBe(first.revision);
    expect(await live.selectModel('fixture/b', 'same', chosen.revision)).toEqual(chosen);
    expect(nativeActions.map(({ type }) => type)).toEqual(['sendText', 'switchModelConfig']);
    catalogue = 'replaced';
    expect(await live.selectModel(undefined, 'reload', chosen.revision)).toMatchObject({
      model: 'fixture/b', models: [{ id: 'fixture/c' }], revision: chosen.revision,
    });
    const changed = await live.selectModel('fixture/c', 'replace', chosen.revision);
    expect(changed).toMatchObject({ model: 'fixture/c', permissionMode: 'build' });
    expect(nativeActions.map(({ type }) => type)).toEqual(['sendText', 'switchModelConfig', 'switchModelConfig']);
  } finally { await live.close(); }
});

const fixtureSecret = 'fixture-secret-do-not-render';

function fixtureModel(providerId: string, modelId: string, levels: string[], defaultLevel: string) {
  return {
    ref: { providerId, modelId, apiKey: fixtureSecret, options: { reasoningLevel: defaultLevel } },
    label: modelId, credentials: fixtureSecret,
    reasoning: { defaultLevel, levels: levels.map((value) => ({ value, token: fixtureSecret })), headers: { Authorization: fixtureSecret } },
  };
}

type FixtureControl = { resume: 'ok' | 'throw' | 'mismatch'; registry: 'ok' | 'throw'; command: 'accept' | 'reject' | 'stall' };

async function openFixture(input: {
  threadId: string;
  config: Record<string, unknown>;
  available: 'unsupported' | ReturnType<typeof fixtureModel>[];
  control: FixtureControl;
}) {
  const cwd = process.cwd();
  const { threadId, control } = input;
  const topic = 'conversation/' + threadId;
  const subscriptionId = 'fixture-sub';
  const workspace = { workspacePath: cwd, workspaceKey: cwd };
  let revision = 11;
  let config = { ...input.config };
  let rows: Record<string, unknown>[] = [];
  let cursor = 0;
  let emit: (wire: Record<string, unknown>) => void = () => { throw new Error('fixture wire is not ready'); };
  const resumes: unknown[] = [];
  const commands: Record<string, unknown>[] = [];
  const publish = (next?: { revision?: number; config?: Record<string, unknown>; rows?: Record<string, unknown>[]; sessionId?: string; control?: Record<string, unknown> }) => {
    const nextRevision = next?.revision ?? revision;
    cursor = nextRevision;
    emit({ topic, subscriptionId, wireVersion: 3, kind: 'complete', frame: { topic, subscriptionId, fromSeq: 0, toSeq: nextRevision, payload: {
      kind: 'snapshot', snapshot: { sessionId: next?.sessionId ?? threadId, revision: nextRevision, config: next?.config ?? config,
        rows: { window: next?.rows ?? rows }, pendingInteractions: [], control: next?.control },
    } } });
  };
  const request = vi.fn(async (name: string, arg: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (name === 'session/list') return { sessions: [{ sessionId: threadId, workspace, updatedAt: 1 }] };
    if (name === 'session/resume') {
      resumes.push(arg.sessionId);
      if (control.resume === 'throw') throw new Error('fixture unavailable');
      if (control.resume === 'mismatch') return { session: { sessionId: 'sess_other' }, settings: { model: { available: [] } } };
      if (input.available === 'unsupported') return { session: { sessionId: threadId }, settings: {
        capabilities: { desktopAccount: true, token: fixtureSecret },
        model: { desktopCatalog: [{ ref: { providerId: 'desktop', modelId: 'desktop-only-model', apiKey: fixtureSecret } }] },
      } };
      return { session: { sessionId: threadId }, settings: {
        capabilities: { desktopAccount: true, token: fixtureSecret },
        desktopCatalog: [{ ref: { providerId: 'desktop', modelId: 'desktop-only-model' } }],
        model: { available: input.available },
      } };
    }
    if (name === 'provider/refreshRegistry') {
      expect(arg).toMatchObject({ reason: 'dovun-model-picker' });
      if (control.registry === 'throw') throw new Error('registry down');
      return {};
    }
    if (name === 'v4/conversation/subscribe' || name === 'v4/conversation/resync') {
      publish();
      return { ack: { subscriptionId } };
    }
    expect(name).toBe('v4/command');
    commands.push(arg);
    if (control.command === 'reject') return { commandId: arg.commandId, status: 'rejected' };
    if (control.command === 'accept') {
      if (arg.type === 'switchModelConfig') {
        config = { ...config, ...(arg.payload as Record<string, unknown>) };
        revision += 1;
      } else if (arg.type === 'switchCollaborationMode') {
        const requested = String((arg.payload as { mode?: string }).mode ?? '');
        config = requested === 'plan' ? { ...config, planEnabled: true } : { ...config, planEnabled: false, mode: requested };
        revision += 1;
      } else if (arg.type === 'sendText') {
        const header = { rowId: rows.length + 1, kind: 'turnHeader', turnId: 'turn-1', state: 'running' };
        const user = { rowId: rows.length + 2, kind: 'userInput', turnId: 'turn-1', text: String((arg.payload as { text?: string }).text ?? ''), sourceCommandId: String(arg.commandId) };
        rows = [...rows, header, user];
        const fromSeq = cursor;
        cursor += 1;
        emit({ topic, subscriptionId, wireVersion: 3, kind: 'complete', frame: { topic, subscriptionId, fromSeq, toSeq: cursor, payload: {
          kind: 'deltas', deltas: [{ op: 'row.appended', row: header }, { op: 'row.appended', row: user }],
        } } });
      }
    }
    return { commandId: arg.commandId, status: 'accepted' };
  });
  vi.mocked(openZCode).mockImplementation(async (_cwd, onMessage, _onExit, accountAware) => {
    expect(accountAware).toBe(false);
    emit = (wire) => onMessage('v4/conversation/frame', wire);
    return { request, close: vi.fn(async () => undefined) } as unknown as Awaited<ReturnType<typeof openZCode>>;
  });
  const live = await ZCodeLiveConversation.open(cwd, threadId, vi.fn(), vi.fn(), () => true, vi.fn(async () => undefined));
  return { live, request, resumes, commands, publish, cwd, threadId, state: { get config() { return config; }, get rows() { return rows; } } };
}

it('projects a fresh stock catalogue as partial and re-reads the same session', async () => {
  const control: FixtureControl = { resume: 'ok', registry: 'ok', command: 'accept' };
  const { live, resumes, commands } = await openFixture({
    threadId: 'sess_partial', control,
    config: { provider: 'glm', model: 'GLM-4.6', thought: 'high', mode: 'guarded', planEnabled: false },
    available: [fixtureModel('glm', 'GLM-4.6', ['low', 'high'], 'high'), fixtureModel('glm', 'GLM-4.5', ['medium'], 'medium')],
  });
  try {
    expect(vi.mocked(openZCode).mock.calls.at(-1)?.[3]).toBe(false);
    const initial = live.settings()!;
    expect(initial).toMatchObject({
      model: 'glm/GLM-4.6', effort: 'high', mode: 'default', permissionMode: 'guarded', permissionModes: ['build', 'guarded', 'yolo'],
      models: [
        { id: 'glm/GLM-4.6', efforts: ['low', 'high'], defaultEffort: 'high' },
        { id: 'glm/GLM-4.5', efforts: ['medium'], defaultEffort: 'medium' },
      ],
      zcodeSession: { sessionId: 'sess_partial', route: 'stock-native', catalog: 'personal-provider', desktopAccountCatalog: 'unavailable',
        blocker: 'missing-desktop-host-provider-registry', status: 'partial' },
    });
    expect(initial.zcodeSession?.status).not.toBe('confirmed');
    expect(JSON.stringify(initial)).not.toContain(fixtureSecret);
    expect(JSON.stringify(initial)).not.toContain('desktop-only-model');
    const refreshed = await live.selectModel(undefined, 'reload', initial.revision);
    expect(refreshed).toMatchObject({ model: 'glm/GLM-4.6', effort: 'high', revision: initial.revision, zcodeSession: { status: 'partial', sessionId: 'sess_partial' } });
    expect(resumes).toEqual(['sess_partial', 'sess_partial']);
    expect(commands.map((command) => command.type)).not.toContain('switchModelConfig');
  } finally { await live.close(); }
});

it('confirms model, effort, and mode from the fresh snapshot and lets a later reread clear not-confirmed', async () => {
  const control: FixtureControl = { resume: 'ok', registry: 'ok', command: 'stall' };
  const { live } = await openFixture({
    threadId: 'sess_confirm', control,
    config: { provider: 'glm', model: 'GLM-4.6', thought: 'high', mode: 'guarded', planEnabled: false },
    available: [fixtureModel('glm', 'GLM-4.6', ['low', 'high'], 'high'), fixtureModel('glm', 'GLM-4.5', ['medium'], 'medium')],
  });
  try {
    const before = live.settings()!;
    await expect(live.selectModel('glm/GLM-4.5', 'stall-model', before.revision, 'medium')).rejects.toThrow('操作结果待核实');
    expect(live.settings()).toMatchObject({ model: 'glm/GLM-4.6', effort: 'high', mode: 'default', permissionMode: 'guarded' });
    expect(live.settings()?.zcodeSession?.status).toBe('not-confirmed');
    expect(live.settings()?.permissionModes).toBeUndefined();
    control.resume = 'mismatch';
    await expect(live.selectModel(undefined, 'mismatch', before.revision)).rejects.toThrow('ZCode 返回了不同的会话');
    expect(live.settings()?.zcodeSession?.status).toBe('not-confirmed');
    expect(live.settings()?.model).toBe('glm/GLM-4.6');
    control.resume = 'ok';
    const reread = (await live.selectModel(undefined, 'reread', before.revision))!;
    expect(reread).toMatchObject({ model: 'glm/GLM-4.6', effort: 'high', permissionModes: ['build', 'guarded', 'yolo'], zcodeSession: { status: 'partial' } });
    control.command = 'accept';
    const picked = (await live.selectModel('glm/GLM-4.5', 'pick', reread.revision, 'medium'))!;
    expect(picked).toMatchObject({ model: 'glm/GLM-4.5', effort: 'medium', mode: 'default', permissionMode: 'guarded', zcodeSession: { status: 'partial' } });
    control.command = 'stall';
    await expect(live.selectPermission({ mode: 'plan' }, 'stall-mode', picked.revision)).rejects.toThrow('操作结果待核实');
    expect(live.settings()).toMatchObject({ mode: 'default', permissionMode: 'guarded', model: 'glm/GLM-4.5', effort: 'medium' });
    expect(live.settings()?.zcodeSession?.status).toBe('not-confirmed');
    control.command = 'accept';
    const cleared = (await live.selectModel(undefined, 'reread-mode', live.settings()!.revision))!;
    expect(cleared).toMatchObject({ mode: 'default', permissionMode: 'guarded', model: 'glm/GLM-4.5', zcodeSession: { status: 'partial' } });
    const plan = await live.selectPermission({ mode: 'plan' }, 'plan', cleared.revision);
    expect(plan).toMatchObject({ mode: 'plan', permissionMode: 'guarded', model: 'glm/GLM-4.5', effort: 'medium', zcodeSession: { status: 'partial' } });
    control.command = 'reject';
    await expect(live.selectModel('glm/GLM-4.6', 'reject-model', plan.revision, 'high')).rejects.toThrow('本机 ZCode 拒绝了会话操作');
    expect(live.settings()).toMatchObject({ model: 'glm/GLM-4.5', effort: 'medium', mode: 'plan', permissionMode: 'guarded' });
    expect(live.settings()?.zcodeSession?.status).toBe('partial');
    await expect(live.selectModel('glm/GLM-4.6', 'stale', picked.revision, 'high')).rejects.toThrow('会话设置已变更');
    expect(live.settings()?.model).toBe('glm/GLM-4.5');
  } finally { await live.close(); }
});

it('keeps history and the previous selection when a change is rejected, stale, offline, unsupported, or from an old snapshot', async () => {
  const control: FixtureControl = { resume: 'ok', registry: 'ok', command: 'accept' };
  const config = { provider: 'glm', model: 'GLM-4.6', thought: 'high', mode: 'guarded', planEnabled: false };
  const available = [fixtureModel('glm', 'GLM-4.6', ['low', 'high'], 'high'), fixtureModel('glm', 'GLM-4.5', ['medium'], 'medium')];
  const first = await openFixture({ threadId: 'sess_history', control, config, available });
  try {
    await first.live.send('keep this history', 'message-1');
    const texts = async () => (await first.live.view()).view.messages.map((message) => message.text);
    expect(await texts()).toContain('keep this history');
    control.command = 'reject';
    await expect(first.live.selectModel('glm/GLM-4.5', 'reject', first.live.settings()!.revision, 'medium')).rejects.toThrow('本机 ZCode 拒绝了会话操作');
    expect(first.live.settings()).toMatchObject({ model: 'glm/GLM-4.6', effort: 'high', zcodeSession: { status: 'partial' } });
    expect(await texts()).toContain('keep this history');
    first.publish({ revision: 10, config: { provider: 'glm', model: 'OTHER', thought: 'low', mode: 'yolo', planEnabled: true }, rows: [] });
    expect(first.live.settings()).toMatchObject({ model: 'glm/GLM-4.6', effort: 'high', mode: 'default', permissionMode: 'guarded' });
    expect(first.live.settings()?.zcodeSession?.status).toBe('old-snapshot');
    expect(first.live.settings()?.permissionModes).toBeUndefined();
    expect(await texts()).toContain('keep this history');
    first.publish({ revision: 11, config, rows: first.state.rows });
    expect(first.live.settings()?.zcodeSession?.status).toBe('partial');
    expect(await texts()).toContain('keep this history');
    control.command = 'accept';
    const changed = await first.live.selectModel('glm/GLM-4.5', 'apply', first.live.settings()!.revision, 'medium');
    expect(changed).toMatchObject({ model: 'glm/GLM-4.5', effort: 'medium', zcodeSession: { status: 'partial' } });
    expect(await texts()).toContain('keep this history');
    expect(JSON.stringify(first.live.settings())).not.toContain(fixtureSecret);
  } finally { await first.live.close(); }

  const offlineControl: FixtureControl = { resume: 'ok', registry: 'ok', command: 'stall' };
  const second = await openFixture({ threadId: 'sess_offline', control: offlineControl, config, available });
  try {
    const before = second.live.settings()!;
    await expect(second.live.selectModel('glm/GLM-4.5', 'stall', before.revision, 'medium')).rejects.toThrow('操作结果待核实');
    expect(second.live.settings()?.zcodeSession?.status).toBe('not-confirmed');
    offlineControl.registry = 'throw';
    const offline = await second.live.selectModel(undefined, 'offline', before.revision);
    expect(offline).toMatchObject({ model: 'glm/GLM-4.6', effort: 'high', models: [], catalogAvailable: false, permissionMode: 'guarded' });
    expect(offline?.permissionModes).toBeUndefined();
    expect(offline?.zcodeSession).toMatchObject({ status: 'offline', catalog: 'unavailable', desktopAccountCatalog: 'unavailable', blocker: 'missing-desktop-host-provider-registry' });
  } finally { await second.live.close(); }

  const unsupported = await openFixture({
    threadId: 'sess_unsupported', control: { resume: 'ok', registry: 'ok', command: 'accept' }, config, available: 'unsupported',
  });
  try {
    const settings = unsupported.live.settings()!;
    expect(settings.models).toEqual([]);
    expect(settings.permissionModes).toBeUndefined();
    expect(settings.permissionMode).toBe('guarded');
    expect(settings.model).toBe('glm/GLM-4.6');
    expect(settings.zcodeSession).toMatchObject({ status: 'not-supported', catalog: 'unavailable', desktopAccountCatalog: 'unavailable', blocker: 'missing-desktop-host-provider-registry', route: 'stock-native' });
    expect(JSON.stringify(settings)).not.toContain(fixtureSecret);
    expect(JSON.stringify(settings)).not.toContain('desktop-only-model');
    await expect(unsupported.live.selectPermission({ permissionMode: 'guarded' }, 'modes', settings.revision)).rejects.toThrow('本机不支持这个会话操作');
  } finally { await unsupported.live.close(); }
});

it('checks the original ZCode command after lost receipt and protects it until its native failure', async () => {
  const fixture = await openFixture({
    threadId: 'sess_receipt',
    control: { resume: 'ok', registry: 'ok', command: 'accept' },
    config: { provider: 'glm', model: 'GLM-4.6' },
    available: [fixtureModel('glm', 'GLM-4.6', ['low'], 'low')],
  });
  const { live, request, publish } = fixture;
  const normal = request.getMockImplementation()!;
  let originalVisible = false;
  const failedAt = 1770000000000;
  const original = [
    { rowId: 1, kind: 'turnHeader', turnId: 'original', sourceCommandId: 'original-command', state: 'running' },
    { rowId: 2, kind: 'userInput', turnId: 'original', sourceCommandId: 'original-command', text: 'same prompt' },
  ];
  request.mockImplementation(async (method, params) => {
    if (method === 'v4/command') throw new Error('native response timed out');
    if (method === 'v4/commands/query') return { results: [
      { key: { sessionId: 'another-session', commandId: 'original-command' }, result: { commandId: 'original-command', status: 'accepted' } },
    ] };
    if (method === 'v4/conversation/resync') {
      publish({ revision: 12, rows: originalVisible ? original : [
        { ...original[0], sourceCommandId: 'another-command', turnId: 'unrelated' },
        { ...original[1], sourceCommandId: 'another-command', turnId: 'unrelated' },
      ] });
      return {};
    }
    return normal(method, params);
  });
  try {
    await expect(live.send('same prompt', 'original-command')).rejects.toThrow('native response timed out');
    expect(request).toHaveBeenCalledWith('v4/commands/query', { commands: [{ sessionId: 'sess_receipt', commandId: 'original-command' }] });
    expect(request.mock.calls.filter(([method]) => method === 'v4/conversation/resync')).toHaveLength(1);
    expect(live.hasUnsettledTurn()).toBe(true);
    await expect(live.send('same prompt', 'original-command')).rejects.toThrow('操作结果待核实');
    originalVisible = true;
    publish({ revision: 13, rows: original });
    await expect(live.send('same prompt', 'original-command')).resolves.toBe('duplicate');
    publish({ revision: 14, rows: [{ ...original[0], state: 'failed', endedAt: failedAt }, original[1]],
      control: { lastError: { at: failedAt, code: 'fault.provider.overloaded',
        message: 'Provider overloaded Bearer fixture-token', detail: 'raw-response-body' } } });
    expect((await live.view()).view.turn).toEqual({
      id: 'original', status: 'failed', error: 'fault.provider.overloaded · Provider overloaded [REDACTED]',
    });
    expect(live.hasUnsettledTurn()).toBe(false);
    expect(request.mock.calls.filter(([method]) => method === 'v4/command')).toHaveLength(1);
    request.mockImplementation(async (method, params) => {
      if (method === 'v4/command') throw new Error('second response lost');
      if (method === 'v4/commands/query') return { results: [{ key: { sessionId: 'sess_receipt', commandId: 'second-command' },
        result: { commandId: 'second-command', status: 'accepted' }, turn: { turnId: 'second', state: 'running' } }] };
      if (method === 'v4/conversation/resync') {
        publish({ revision: 15, rows: [
          { ...original[0], state: 'failed', endedAt: failedAt }, original[1],
          { rowId: 3, kind: 'turnHeader', turnId: 'second', sourceCommandId: 'second-command', state: 'running' },
        ] });
        return {};
      }
      return normal(method, params);
    });
    await expect(live.send('second prompt', 'second-command')).resolves.toBe('accepted');
    expect((await live.view()).view.turns).toMatchObject([
      { id: 'original', status: 'failed', error: 'fault.provider.overloaded · Provider overloaded [REDACTED]' },
      { id: 'second', status: 'inProgress' },
    ]);
    expect(request.mock.calls.filter(([method]) => method === 'v4/command')).toHaveLength(2);
  } finally { await live.close(); }
});
