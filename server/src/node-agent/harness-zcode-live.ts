import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { crc32 } from 'node:zlib';
import { asObject, CodexRejected, type CodexAppServer } from './harness-codex.js';
import { codexItems as items, codexText as text, projectCodexHistory } from './harness-history.js';
import { applyHarnessEvent, HARNESS_OUTPUT_LIMIT, HARNESS_TEXT_LIMIT, zcodePermissionMode,
  type HarnessApproval, type HarnessEvent, type HarnessSettingsChange, type HarnessSettingsView, type HarnessView } from './harness-protocol.js';
import { openZCode, zcodeWorkspace } from './harness-zcode-client.js';
import { readZCodeThread, zcodeTurns } from './harness-zcode-library.js';
import {
  buildZCodeSessionSettings, deriveZCodeSessionModelStatus, parseZCodeModelCatalogue, zcodeModelOptionId,
  type ZCodeModelProbe, type ZCodeNativeModel,
} from './harness-zcode-session-model.js';
import { zcodeHarnessTool } from './harness-zcode-tools.js';
import { nativeFailureSummary } from './harness-native-failure.js';

type Fields = Record<string, unknown>;
export type ZCodeSessionTarget = string | { createCommandId: string; threadId?: string; config?: Fields };
const timeout = () => new Error('ZCode 原会话更新超时，操作结果待核实');
const nativeRows = 120;
const limitBytes = 16 * 1024 * 1024;
const clientMode = 'desktop-continuous';
const queryUnavailable = 'fault.command.queryUnavailable';

function commandRejection(ack: Fields, showNative: boolean) {
  if (ack.status === 'stale') return new CodexRejected('ZCode 原会话已变化，请刷新后重试');
  const detail = showNative ? nativeFailureSummary({ code: ack.reasonCode, message: ack.message }) : '';
  return new CodexRejected(detail || '本机 ZCode 拒绝了会话操作');
}

/** Use the shared delta channel whenever it reproduces the native window exactly. */
export function zcodeStreamEvents(previous: HarnessView, next: HarnessView): HarnessEvent[] | null {
  const updates: HarnessEvent[] = [];
  const messages = new Map(previous.messages.map((message) => [message.id, message]));
  for (const message of next.messages) {
    const old = messages.get(message.id);
    if (old && message.role === 'assistant' && message.streaming && message.text.length > old.text.length
        && message.text.startsWith(old.text)) {
      updates.push({ kind: 'delta', id: message.id, turnId: message.turnId, delta: message.text.slice(old.text.length) });
    }
  }
  const tools = new Map((previous.tools ?? []).map((tool) => [tool.id, tool]));
  for (const tool of next.tools ?? []) {
    const old = tools.get(tool.id);
    const output = old?.output ?? '';
    if (old?.status === 'running' && tool.output && tool.output.length > output.length && tool.output.startsWith(output)) {
      updates.push({ kind: 'toolOutput', id: tool.id, turnId: tool.turnId, delta: tool.output.slice(output.length), truncated: Boolean(tool.truncated) });
    }
  }
  return isDeepStrictEqual(updates.reduce(applyHarnessEvent, previous), next) ? updates : null;
}

function waitUntil(check: () => boolean) {
  return new Promise<void>((resolve, reject) => {
    const started = Date.now();
    const interval = setInterval(() => {
      if (check()) { clearInterval(interval); resolve(); }
      else if (Date.now() - started >= 7_000) { clearInterval(interval); reject(timeout()); }
    }, 40);
  });
}

type TopicState = { id: string; seq?: number; fragment?: { id: string; count: number; length: number; parts: Buffer[]; consumed: number } };

function topicFrame(topic: TopicState, wire: Fields): Fields | undefined {
  if (wire.wireVersion !== 3 || (topic.id && wire.subscriptionId !== topic.id)) return;
  if (wire.kind === 'complete') return asObject(wire.frame);
  const { fragmentIndex, fragmentCount, logicalBytes } = wire;
  const id = text(wire.logicalFrameId), encoded = text(wire.dataBase64);
  if (wire.kind !== 'fragment' || !id || !encoded || typeof fragmentCount !== 'number' || !Number.isInteger(fragmentCount)
      || fragmentCount < 1 || fragmentCount > 64 || typeof logicalBytes !== 'number' || !Number.isInteger(logicalBytes)
      || logicalBytes < 1 || logicalBytes > limitBytes) return;
  if (topic.fragment?.id !== id) topic.fragment = { id, count: fragmentCount, length: logicalBytes, parts: [], consumed: 0 };
  const pending = topic.fragment;
  if (fragmentIndex !== pending.parts.length || fragmentCount !== pending.count || logicalBytes !== pending.length) return;
  const bytes = Buffer.from(encoded, 'base64');
  if (!bytes.length || bytes.toString('base64') !== encoded || pending.consumed + bytes.length > pending.length) return;
  pending.parts.push(bytes);
  pending.consumed += bytes.length;
  if (pending.parts.length !== fragmentCount) return;
  topic.fragment = undefined;
  const full = Buffer.concat(pending.parts, pending.consumed);
  const checksum = asObject(wire.checksum);
  if (full.length !== logicalBytes || checksum.algorithm !== 'crc32'
      || checksum.value !== crc32(full).toString(16).padStart(8, '0')) return;
  try { return asObject(JSON.parse(full.toString('utf8'))); } catch { return; }
}

type PermissionOption = NonNullable<HarnessApproval['options']>[number];

function zcodePermissionOption(raw: Fields): PermissionOption | undefined {
  const id = text(raw.optionId);
  if (raw.kind === 'allowOnce' && (id === 'allowOnce' || id === 'allow_once')) return { id, scope: 'once' };
  if (raw.kind === 'allowAlways') {
    if (id === 'allowSession') return { id, scope: 'session' };
    if (id === 'allowAlways' || id === 'allow_project') {
      return { id, scope: raw.label === 'Always allow Computer Use in this project' ? 'projectComputerUse' : 'project' };
    }
  }
  if (raw.kind === 'deny' && id === 'deny') return { id, scope: 'deny' };
}

export class ZCodeLiveConversation {
  private readonly connectionId = randomUUID();
  private readonly workspace: ReturnType<typeof zcodeWorkspace>;
  private readonly conversation: TopicState = { id: '' };
  private rows = new Map<number, Fields>();
  private turnErrors = new Map<number, { turnId: unknown; at: number; detail: string }>();
  private config: Fields = {};
  private control: Fields = {};
  private pendingCommands: Fields[] = [];
  private permissions: HarnessApproval[] = [];
  private options = new Map<string, ZCodeNativeModel>();
  private catalogAvailable = false;
  private probe: ZCodeModelProbe = 'not-confirmed';
  private sawOldSnapshot = false;
  private unconfirmed = false;
  private pendingSend?: string;
  private revision = 0;
  private snapshotNumber = 0;
  private repairing = false;
  private ended = false;
  private closing?: Promise<void>;
  private update?: ReturnType<typeof setTimeout>;

  private constructor(private readonly app: CodexAppServer, private readonly cwd: string,
    readonly threadId: string, private readonly changed: () => void, private readonly offline: () => void,
    private readonly nativePermissions: () => boolean, private readonly assertAvailable: (pid: number | undefined, threadId: string) => Promise<void>) {
    this.workspace = zcodeWorkspace(cwd);
  }

  static async open(cwd: string, target: ZCodeSessionTarget, changed: () => void, offline: () => void,
    nativePermissions: () => boolean, assertAvailable: (pid: number | undefined, threadId: string) => Promise<void>) {
    let conversation: ZCodeLiveConversation | undefined;
    const app = await openZCode(cwd, (method, wire) => {
      if (method === 'v4/conversation/frame') conversation?.accept(wire);
    }, () => conversation?.connectionLost(), false, (method, params) => method === 'interaction/requestPermission'
      && Boolean(conversation?.connected) && params.sessionId === conversation?.threadId);
    try {
      const threadId = typeof target === 'string' ? target : await this.createNativeSession(app, cwd, target);
      const live = conversation = new ZCodeLiveConversation(app, cwd, threadId, changed, offline, nativePermissions, assertAvailable);
      if (typeof target === 'string') await readZCodeThread(app, threadId, cwd);
      await live.readModels();
      const result = await app.request('v4/conversation/subscribe', {
        workspace: live.workspace, topic: 'conversation/' + threadId, connectionId: live.connectionId, clientMode,
      });
      live.conversation.id = text(asObject(result.ack).subscriptionId);
      if (!live.conversation.id) throw timeout();
      await waitUntil(() => live.ended || live.snapshotNumber > 0);
      if (live.ended) throw timeout();
      return live;
    } catch (error) {
      if (conversation) await conversation.close();
      else await app.close();
      throw error;
    }
  }

  private static async createNativeSession(app: CodexAppServer, cwd: string, { createCommandId: commandId, threadId: expected, config }: Exclude<ZCodeSessionTarget, string>) {
    const workspace = zcodeWorkspace(cwd);
    const ack = await app.request('v4/command', { workspace, sessionId: null, clientId: 'dovun', commandId,
      type: 'createSession', payload: { workspaceId: workspace.workspaceKey, ...(expected ? { sessionId: expected } : {}), ...(config ? { config } : {}) },
      issuedAt: Date.now() });
    if (ack.commandId !== commandId) throw timeout();
    if (ack.status === 'rejected' || ack.status === 'failed') throw new CodexRejected('本机 ZCode 拒绝新建会话');
    const result = asObject(ack.result);
    const threadId = text(result.sessionId);
    if ((ack.status !== 'accepted' && ack.status !== 'duplicate') || result.type !== 'createSession'
        || !threadId || threadId.length > 200) throw timeout();
    if (expected && threadId !== expected) throw new CodexRejected('ZCode 返回了不同的会话');
    return threadId;
  }

  get connected() { return !this.ended; }

  private accept(wire: Fields) {
    if (this.ended || wire.topic !== 'conversation/' + this.threadId) return;
    const topic = this.conversation;
    const frame = topicFrame(topic, wire);
    if (!frame || frame.subscriptionId !== wire.subscriptionId || frame.topic !== wire.topic) return;
    const payload = asObject(frame.payload);
    const sequence = frame.toSeq;
    if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence)) return;
    if (payload.kind === 'snapshot') {
      const snapshot = asObject(payload.snapshot);
      if (snapshot.sessionId === this.threadId) {
        const nextRevision = typeof snapshot.revision === 'number' && Number.isSafeInteger(snapshot.revision) ? snapshot.revision : 0;
        if (this.snapshotNumber > 0 && nextRevision < this.revision) {
          this.sawOldSnapshot = true;
          return;
        }
        this.sawOldSnapshot = false;
        this.rows.clear();
        for (const row of items(asObject(snapshot.rows).window).slice(-nativeRows)) this.put(row);
        this.config = asObject(snapshot.config);
        this.control = asObject(snapshot.control);
        this.pendingCommands = items(snapshot.pendingCommands);
        this.updatePermissions(snapshot.pendingInteractions);
        this.revision = nextRevision;
        this.snapshotNumber++;
      } else return;
    } else if (payload.kind === 'deltas') {
      if (topic.seq !== undefined && sequence <= topic.seq) return;
      if (frame.fromSeq !== topic.seq) {
        void this.refresh().catch(() => this.connectionLost());
        return;
      }
      for (const delta of items(payload.deltas)) this.apply(delta);
    } else return;
    topic.seq = sequence;
    this.captureTurnError();
    if (!this.update) {
      this.update = setTimeout(() => { this.update = undefined; if (this.connected) this.changed(); }, 100);
      this.update.unref();
    }
  }

  private put(row: Fields) {
    if (typeof row.rowId !== 'number' || !Number.isSafeInteger(row.rowId)) return;
    this.rows.set(row.rowId, row);
    if (this.rows.size > nativeRows) this.rows.delete(this.rows.keys().next().value!);
  }

  private apply(delta: Fields) {
    if (delta.op === 'row.appended') this.put(asObject(delta.row));
    if (delta.op === 'row.upserted' && this.rows.has(asObject(delta.row).rowId as number)) this.put(asObject(delta.row));
    if (delta.op === 'row.removed' && typeof delta.fromRowId === 'number') {
      for (const id of this.rows.keys()) if (id >= delta.fromRowId) this.rows.delete(id);
    }
    if (delta.op === 'row.delta' && typeof delta.rowId === 'number') {
      const row = this.rows.get(delta.rowId);
      if (row?.kind === 'assistantText' && delta.path === 'text') {
        this.put({ ...row, text: (text(row.text) + text(delta.append)).slice(0, HARNESS_TEXT_LIMIT) });
      }
      if (row?.kind === 'toolCall' && row.output && delta.path === 'output.text') {
        const output = asObject(row.output);
        const value = text(output.text) + text(delta.append);
        this.put({ ...row, output: { ...output, text: value.slice(-HARNESS_OUTPUT_LIMIT * 2),
          truncated: output.truncated || value.length > HARNESS_OUTPUT_LIMIT * 2 } });
      }
    }
    if (delta.op === 'state.updated') {
      const patch = asObject(delta.patch);
      const next = patch.revision;
      if (typeof next === 'number' && Number.isSafeInteger(next) && next < this.revision) {
        this.sawOldSnapshot = true;
        return;
      }
      this.sawOldSnapshot = false;
      if (patch.config) this.config = asObject(patch.config);
      if (patch.control) this.control = asObject(patch.control);
      if (Array.isArray(patch.pendingCommands)) this.pendingCommands = items(patch.pendingCommands);
      if (Array.isArray(patch.pendingInteractions)) this.updatePermissions(patch.pendingInteractions);
      if (typeof next === 'number' && Number.isSafeInteger(next)) this.revision = Math.max(this.revision, next);
    }
  }

  private updatePermissions(pending: unknown) {
    this.permissions = items(pending).flatMap<HarnessApproval>((request) => {
      const id = text(request.interactionId);
      const payload = asObject(request.payload);
      if (!id || id.length > 200 || request.kind !== payload.kind) return [];
      const row = typeof request.anchorRowId === 'number' ? this.rows.get(request.anchorRowId) : undefined;
      const turnId = text(row?.turnId).slice(0, 200) || id;
      if (request.kind === 'userInput' && asObject(payload.schema).interaction === 'plan_approval') {
        const input = asObject(payload.input);
        const plan = text(input.plan).trim();
        const prompts = items(input.allowedPrompts).map((item) => `${text(item.tool)} · ${text(item.prompt)}`);
        const details = [plan, ...prompts].filter(Boolean).join('\n\n');
        const canAccept = plan.length > 0 && details.length <= HARNESS_TEXT_LIMIT && items(payload.questions).some((question) =>
          items(question.options).some((option) => option.value === 'approve'));
        return [{ id, turnId, kind: 'plan', details: details.slice(0, HARNESS_TEXT_LIMIT) || text(payload.prompt).slice(0, 8_000), canAccept,
          options: [{ id: 'decline', scope: 'deny' }, ...(canAccept ? [{ id: 'approve', scope: 'approvePlan' } as const] : [])] }];
      }
      if (request.kind !== 'permission') return [];
      const options = new Map<string, PermissionOption>();
      for (const raw of items(payload.options)) {
        const option = zcodePermissionOption(raw);
        if (option && !options.has(option.scope)) options.set(option.scope, option);
      }
      if (!options.size) return [];
      const tool = text(payload.toolName);
      const input = asObject(payload.detail);
      const kind = tool.toLowerCase() === 'bash' ? 'command'
        : ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool) ? 'fileChange' : 'permissions';
      const details = [tool, text(payload.summary), text(input.command), text(input.file_path) || text(input.path) || text(input.url)];
      return [{ id, turnId, kind, details: [...new Set(details.filter(Boolean))].join('\n').slice(0, 8_000),
        canAccept: [...options.keys()].some((scope) => scope !== 'deny'), options: [...options.values()] }];
    }).slice(0, 32);
  }

  private markCatalogueUnread(probe: 'offline' | 'not-supported') {
    this.catalogAvailable = false;
    this.probe = probe;
    this.options.clear();
  }

  private async readModels() {
    await this.assertAvailable(this.app.pid, this.threadId);
    const resumed = await this.app.request('session/resume', { sessionId: this.threadId, workspace: this.workspace }).catch(() => null);
    await this.assertAvailable(this.app.pid, this.threadId);
    if (!resumed) {
      this.markCatalogueUnread('offline');
      return;
    }
    const session = asObject(resumed.session);
    if ((session.sessionId ?? session.id) !== this.threadId) throw new CodexRejected('ZCode 返回了不同的会话');
    const parsed = parseZCodeModelCatalogue(resumed.settings);
    if (!parsed.supported) {
      this.markCatalogueUnread('not-supported');
      return;
    }
    this.options = new Map(parsed.models.map((model) => [model.id, model]));
    this.catalogAvailable = true;
    this.probe = 'read';
  }

  private currentModelId() {
    const provider = text(this.config.provider), model = text(this.config.model);
    const id = provider && model ? zcodeModelOptionId(provider, model) : '';
    return id && id.length <= 200 ? id : null;
  }

  settings(): HarnessSettingsView {
    const models = [...this.options.values()];
    const status = deriveZCodeSessionModelStatus({
      oldSnapshot: this.sawOldSnapshot,
      unconfirmed: this.unconfirmed,
      probe: this.probe,
    });
    // Effective settings stay on the last native snapshot. Stock personal providers are a partial
    // projection: this process has no trusted Desktop host catalogue, so the status is never confirmed.
    return buildZCodeSessionSettings({
      sessionId: this.threadId,
      config: this.config,
      models,
      catalogAvailable: this.catalogAvailable,
      nativePermissions: this.nativePermissions(),
      status,
      offerModes: this.probe === 'read' && !this.unconfirmed && !this.sawOldSnapshot,
    });
  }

  private captureTurnError() {
    for (const [id, recorded] of this.turnErrors) {
      const row = this.rows.get(id);
      if (!row || row.turnId !== recorded.turnId || row.endedAt !== recorded.at || row.state !== 'failed') this.turnErrors.delete(id);
    }
    const error = asObject(this.control.lastError);
    // The native projector stamps the failed header and control error with the same terminal event time.
    if (typeof error.at !== 'number') return;
    const failed = [...this.rows.entries()].filter(([, row]) => row.kind === 'turnHeader' && row.state === 'failed' && row.endedAt === error.at);
    if (failed.length !== 1) return;
    const [id, row] = failed[0];
    const detail = nativeFailureSummary(error);
    if (detail) this.turnErrors.set(id, { turnId: row.turnId, at: error.at, detail });
  }

  turns() {
    return zcodeTurns([...this.rows.entries()].map(([id, row]) => {
      const cached = this.turnErrors.get(id);
      return cached ? { ...row, error: cached.detail } : row;
    }));
  }

  async view() {
    const { view, clients } = await projectCodexHistory(this.turns(), this.cwd, [this.cwd], true, true, zcodeHarnessTool, 'zcode');
    if (view.turn?.status === 'inProgress') {
      const latest = view.messages.filter((item) => item.role === 'assistant' && item.turnId === view.turn?.id).at(-1);
      if (latest) view.messages = view.messages.map((item) => item === latest ? { ...item, streaming: true } : item);
    }
    return { view: { ...view, settings: this.settings(), approvals: this.nativePermissions() ? this.permissions : view.approvals }, clients };
  }

  private async refresh() {
    const previous = this.snapshotNumber;
    if (!this.conversation.id) throw timeout();
    if (!this.repairing) {
      this.repairing = true;
      try {
        await this.app.request('v4/conversation/resync', {
          topic: 'conversation/' + this.threadId, connectionId: this.connectionId,
          subscriptionId: this.conversation.id, base: null, forceSnapshot: true,
        });
        await waitUntil(() => !this.connected || this.snapshotNumber > previous);
      } finally { this.repairing = false; }
    } else await waitUntil(() => !this.connected || this.snapshotNumber > previous);
    if (!this.connected) throw timeout();
  }

  private async command(commandId: string, type: 'sendText' | 'switchModelConfig' | 'switchCollaborationMode' | 'resolveInteraction' | 'stop', payload: Fields, revision?: number) {
    await this.assertAvailable(this.app.pid, this.threadId);
    return this.submitCommand(commandId, type, payload, revision);
  }

  private async submitCommand(commandId: string, type: 'sendText' | 'switchModelConfig' | 'switchCollaborationMode' | 'resolveInteraction' | 'stop',
    payload: Fields, revision?: number) {
    const ack = await this.app.request('v4/command', {
      workspace: this.workspace, sessionId: this.threadId, clientId: 'dovun', commandId,
      type, payload, issuedAt: Date.now(), ...(revision !== undefined ? { baseRevision: revision } : {}),
    });
    if (ack.commandId !== commandId) throw timeout();
    if (type === 'sendText' && ack.reasonCode === queryUnavailable) throw timeout();
    if (ack.status === 'stale' || ack.status === 'rejected' || ack.status === 'failed') throw commandRejection(ack, type === 'sendText');
    if (ack.status !== 'accepted' && ack.status !== 'duplicate' && ack.status !== 'noop') throw timeout();
    return ack.status;
  }

  hasUnsettledTurn() {
    const turns = this.turns();
    if (this.pendingSend) {
      const original = turns.find((turn) => turn.sourceCommandId === this.pendingSend || turn.items.some((item) => item.clientId === this.pendingSend));
      if (original?.status === 'completed' || original?.status === 'failed' || original?.status === 'interrupted') this.pendingSend = undefined;
    }
    return this.pendingSend !== undefined || turns[0]?.status === 'inProgress'
      || items(this.control.activeWorks).some((work) => work.kind === 'primaryTurn');
  }

  private hasOriginalSend(commandId: string) {
    return this.pendingCommands.some((entry) => entry.commandId === commandId && entry.clientId === 'dovun' && entry.type === 'sendText')
      || items(this.control.activeWorks).some((work) => work.kind === 'primaryTurn' && work.sourceCommandId === commandId && work.clientId === 'dovun')
      || [...this.rows.values()].some((row) => (row.kind === 'userInput' || row.kind === 'turnHeader') && row.sourceCommandId === commandId);
  }

  private async checkOriginalSend(commandId: string) {
    const key = { sessionId: this.threadId, commandId };
    const answer = await this.app.request('v4/commands/query', { commands: [key] }).catch(() => undefined);
    const entry = items(answer?.results).find((row) => {
      const original = asObject(row.key);
      return original.sessionId === key.sessionId && original.commandId === key.commandId;
    });
    await this.refresh().catch(() => undefined);
    const native = asObject(entry?.turn);
    const state = text(native.turnId) ? native.state : undefined;
    if (state === 'completedSuccess' || state === 'completedInterrupted' || state === 'failed') {
      this.pendingSend = undefined;
      return 'accepted';
    }
    if (state === 'running' || this.hasOriginalSend(commandId)) return 'accepted';
    const ack = asObject(entry?.result);
    if (ack.commandId !== commandId || ack.reasonCode === queryUnavailable) return;
    if (ack.status === 'accepted' || ack.status === 'duplicate') return ack.status;
    if (ack.status === 'noop') {
      this.pendingSend = undefined;
      return 'noop';
    }
    if (ack.status === 'stale' || ack.status === 'rejected' || ack.status === 'failed') {
      this.pendingSend = undefined;
      throw commandRejection(ack, true);
    }
  }

  async send(value: string, commandId: string) {
    await this.assertAvailable(this.app.pid, this.threadId);
    const model = this.currentModelId();
    if (model && !this.options.has(model)) throw new CodexRejected('当前 ZCode 模型在 Mac 上不可用，请先切换模型');
    this.hasUnsettledTurn();
    if (this.pendingSend === commandId) {
      if (this.hasOriginalSend(commandId)) return 'duplicate';
      throw timeout();
    }
    if (this.pendingSend) throw new CodexRejected('当前轮仍在运行，请稍候再试');
    this.pendingSend = commandId;
    try {
      const result = await this.submitCommand(commandId, 'sendText', { text: value });
      if (result === 'noop' && !this.hasOriginalSend(commandId)) this.pendingSend = undefined;
      return result;
    } catch (error) {
      if (error instanceof CodexRejected) {
        this.pendingSend = undefined;
        throw error;
      }
      const result = await this.checkOriginalSend(commandId);
      if (result) return result;
      throw error;
    }
  }

  async stop(commandId: string, turnId: string) {
    await this.refresh();
    if (!this.turns().some((turn) => turn.id === turnId && turn.status === 'inProgress')) {
      throw new CodexRejected('当前轮次已结束');
    }
    const execution = items(this.control.activeWorks).find((work) => work.kind === 'primaryTurn');
    const executionId = text(execution?.foregroundExecutionId);
    if (!executionId) throw new CodexRejected('当前轮次已结束');
    await this.command(commandId, 'stop', { expectedForegroundExecutionId: executionId });
  }

  async selectModel(model: string | undefined, commandId: string, expectedSettingsRevision?: number, effort?: string | null) {
    if (model === undefined && effort === undefined) {
      const refreshed = await this.app.request('provider/refreshRegistry', { reason: 'dovun-model-picker' }).then(() => true, () => false);
      if (refreshed) await this.readModels();
      else this.markCatalogueUnread('offline');
      await this.refresh();
      // A completed reread is the authority. Timeout stays not-confirmed until this succeeds.
      this.unconfirmed = false;
      const current = this.settings();
      if (expectedSettingsRevision !== undefined && expectedSettingsRevision !== current?.revision) {
        throw new CodexRejected('会话设置已变更，请刷新后重试');
      }
      return current;
    }
    await this.refresh();
    const current = this.settings();
    if (expectedSettingsRevision !== undefined && expectedSettingsRevision !== current?.revision) {
      throw new CodexRejected('会话设置已变更，请刷新后重试');
    }
    const currentId = current?.model ?? '';
    const next = model !== undefined ? this.options.get(model) : undefined;
    if (model !== undefined && model !== currentId && !next) throw new CodexRejected('这个模型在本机 ZCode 中不可用');
    const modelChanged = Boolean(next) && model !== currentId;
    const target = next ?? (currentId ? this.options.get(currentId) : undefined);
    if (effort !== undefined && (effort === null || !target?.levels.includes(effort))) {
      throw new CodexRejected('这个模型不支持所选思考档位');
    }
    const currentThought = text(this.config.thought);
    // An explicit effort wins; otherwise a model change adopts the new model's native default thought.
    const targetThought = effort ? effort : modelChanged && target ? target.thought : currentThought;
    if (target && (modelChanged || targetThought !== currentThought)) {
      if (targetThought && !target.levels.includes(targetThought)) throw new CodexRejected('这个模型不支持所选思考档位');
      this.unconfirmed = true;
      try {
        await this.command(commandId, 'switchModelConfig', {
          provider: target.provider, model: target.model, thought: targetThought,
        }, this.revision);
        await this.refresh();
        const intendedModel = modelChanged ? model ?? null : (currentId || null);
        const confirmed = this.currentModelId() === intendedModel && (text(this.config.thought) || null) === (targetThought || null);
        if (!confirmed) throw timeout();
        this.unconfirmed = false;
      } catch (error) {
        if (error instanceof CodexRejected) this.unconfirmed = false;
        throw error;
      }
    }
    return this.settings();
  }

  async selectPermission(changes: HarnessSettingsChange, commandId: string, expectedSettingsRevision: number) {
    await this.refresh();
    const current = this.settings();
    if (expectedSettingsRevision !== current?.revision) throw new CodexRejected('会话设置已变更，请刷新后重试');
    const base = zcodePermissionMode.safeParse(current.permissionMode).data;
    const requested = changes.permissionMode ?? base;
    if (!base || !requested || !current.permissionModes?.includes(requested) || changes.permissionMode && current.mode === 'plan') {
      throw new CodexRejected('本机不支持这个会话操作');
    }
    const mode = changes.mode ?? 'default';
    if (mode === current.mode && requested === base) return current;
    this.unconfirmed = true;
    try {
      await this.command(commandId, 'switchCollaborationMode', { mode: mode === 'plan' ? 'plan' : requested }, this.revision);
      await this.refresh();
      const updated = this.settings();
      if (updated?.mode !== mode || updated.permissionMode !== requested) throw timeout();
      this.unconfirmed = false;
      return this.settings();
    } catch (error) {
      if (error instanceof CodexRejected) this.unconfirmed = false;
      throw error;
    }
  }

  async choosePermission(interactionId: string, optionId: string, commandId: string) {
    await this.refresh();
    const request = this.permissions.find((item) => item.id === interactionId);
    const option = request?.options?.find((item) => item.id === optionId);
    if (!this.nativePermissions() || !option) {
      throw new CodexRejected('这条权限请求已处理或决定无效');
    }
    const answer = request?.kind === 'plan'
      ? option.scope === 'approvePlan' ? { action: 'accept', content: { answer: optionId } } : { action: 'decline' }
      : { optionId };
    const status = await this.command(commandId, 'resolveInteraction', { interactionId, answer });
    await this.refresh();
    if (status === 'noop') throw new CodexRejected('这条权限请求已处理或决定无效');
  }

  private connectionLost() {
    if (!this.ended) {
      void this.close().catch(() => undefined);
      this.offline();
    }
  }

  close() {
    if (!this.closing) {
      this.ended = true;
      clearTimeout(this.update);
      this.closing = this.app.close();
    }
    return this.closing;
  }
}
