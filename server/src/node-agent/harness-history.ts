import { asObject } from './harness-codex.js';
import { nativeFailureSummary } from './harness-native-failure.js';
import { dshTurnError } from './harness-dsh-failure.js';
import { readHarnessArtifacts } from './harness-artifacts.js';
import { codexHarnessTool } from './harness-tools.js';
import {
  HARNESS_ARTIFACTS, HARNESS_ATTACHMENT_TEXT_PREFIX, HARNESS_MESSAGES, HARNESS_TEXT_LIMIT, HARNESS_TOOLS, harnessMessagePhase, harnessNames,
  type HarnessArtifact, type HarnessKind, type HarnessMessage, type HarnessTool, type HarnessTurn, type HarnessView,
} from './harness-protocol.js';

export const codexText = (value: unknown) => typeof value === 'string' ? value : '';
export const codexItems = (value: unknown) => Array.isArray(value) ? value.map(asObject) : [];

export function codexMessage(item: Record<string, unknown>, turnId: string, streaming = false): HarnessMessage | null {
  const id = codexText(item.id);
  if (!id || !turnId) return null;
  if (item.type === 'agentMessage') {
    const phase = harnessMessagePhase.safeParse(item.phase);
    return { id, turnId, role: 'assistant', text: codexText(item.text).slice(0, HARNESS_TEXT_LIMIT), streaming,
      ...(phase.success ? { phase: phase.data } : {}) };
  }
  if (item.type === 'userMessage') {
    const parts = codexItems(item.content).filter((part) => part.type === 'text').map((part) => codexText(part.text));
    const names: string[] = [];
    const text = parts.filter((part, index) => {
      if (index === 0 || !part.startsWith(HARNESS_ATTACHMENT_TEXT_PREFIX)) return true;
      const name = part.slice(HARNESS_ATTACHMENT_TEXT_PREFIX.length).split('\n', 1)[0].slice(0, 255);
      if (name) names.push(name);
      return false;
    }).join('\n');
    const clientCommandId = codexText(item.clientId);
    return { id, turnId, role: 'user', text: text.slice(0, HARNESS_TEXT_LIMIT),
      ...(clientCommandId && clientCommandId.length <= 200 ? { clientCommandId } : {}),
      ...(names.length ? { attachmentNames: names.slice(0, 2) } : {}) };
  }
  return null;
}

const settled = new Set(['completed', 'interrupted']);

function turnMessages(view: HarnessView, turnId: string) {
  return view.messages.filter((message) => message.turnId === turnId);
}

/**
 * Adopt the live turn id for the newest native history turns that the live snapshot already rendered.
 *
 * Kimi Code and Grok replay native history under synthetic ids, while the same turn sent by Dovun
 * keeps the command id in the live snapshot. Within one runtime the prompts are serialized and the native
 * store appends exactly one turn per prompt, so the tail of the native page corresponds one-to-one to the
 * tail of the live turns that carry a client command id. The pairing is only accepted when both turns
 * settled with the same status and every message keeps its role and user text; identical text in different
 * turns therefore stays two turns, and a native turn written elsewhere is left alone.
 */
/** History pages for these harnesses use synthetic turn ids and omit the command id the live snapshot has. */
export function adoptsLiveTurnIdentities(harness: string) {
  return harness === 'kimi' || harness === 'grok';
}

export function adoptLiveTurnIdentities(history: HarnessView, live: HarnessView): HarnessView {
  const liveTurns = new Map((live.turns ?? []).map((turn) => [turn.id, turn]));
  const liveIds = [...liveTurns.values()].flatMap((turn) =>
    turnMessages(live, turn.id).some((message) => message.role === 'user' && message.clientCommandId) ? [turn.id] : []);
  const historyTurns = history.turns ?? [];
  const pairs = new Map<string, string>();
  const messageIds = new Map<string, string>();
  for (let offset = 1; offset <= liveIds.length && offset <= historyTurns.length; offset++) {
    const liveTurn = liveTurns.get(liveIds[liveIds.length - offset])!;
    const historyTurn = historyTurns[historyTurns.length - offset];
    if (historyTurn.id === liveTurn.id || pairs.has(historyTurn.id)) continue;
    if (!settled.has(liveTurn.status) || historyTurn.status !== liveTurn.status) continue;
    const liveMessages = turnMessages(live, liveTurn.id);
    const historyMessages = turnMessages(history, historyTurn.id);
    if (!liveMessages.length || liveMessages.length !== historyMessages.length) continue;
    const sameShape = liveMessages.every((message, index) => message.role === historyMessages[index].role
      && (message.role !== 'user' || message.text === historyMessages[index].text));
    if (!sameShape) continue;
    pairs.set(historyTurn.id, liveTurn.id);
    liveMessages.forEach((message, index) => messageIds.set(historyMessages[index].id, message.id));
  }
  if (!pairs.size) return history;
  const turnId = (id: string) => pairs.get(id) ?? id;
  const liveMessage = new Map(live.messages.map((message) => [message.id, message]));
  const messages = history.messages.map((message) => {
    if (!pairs.has(message.turnId)) return message;
    const id = messageIds.get(message.id) ?? message.id;
    const origin = liveMessage.get(id)?.clientCommandId;
    return { ...message, id, turnId: turnId(message.turnId),
      ...(message.role === 'user' && !message.clientCommandId && origin ? { clientCommandId: origin } : {}) };
  });
  const tools = history.tools?.map((tool) => pairs.has(tool.turnId) ? { ...tool, turnId: turnId(tool.turnId) } : tool);
  return {
    ...history,
    messages,
    ...(tools ? { tools } : {}),
    ...(history.turns ? { turns: history.turns.map((turn) => pairs.has(turn.id) ? { ...turn, id: turnId(turn.id) } : turn) } : {}),
    ...(history.plan && pairs.has(history.plan.turnId) ? { plan: { ...history.plan, turnId: turnId(history.plan.turnId) } } : {}),
    ...(history.artifacts ? { artifacts: history.artifacts.map((artifact) => pairs.has(artifact.turnId)
      ? { ...artifact, turnId: turnId(artifact.turnId), messageId: messageIds.get(artifact.messageId) ?? artifact.messageId } : artifact) } : {}),
  };
}

export function codexTurn(value: Record<string, unknown>, harness: HarnessKind = 'codex'): HarnessTurn | null {
  const id = codexText(value.id);
  if (!id) return null;
  const status = value.status;
  if (status === 'inProgress' || status === 'completed' || status === 'interrupted') return { id, status };
  if (status === 'failed' && harness === 'opencode' && codexText(value.error)) {
    return { id, status, error: codexText(value.error).slice(0, 500) };
  }
  if (status === 'failed') {
    if (harness === 'dsh') return { id, status, error: dshTurnError(value.dshFailure) };
    const detail = harness === 'codex' || harness === 'zcode' || harness === 'kimi' ? nativeFailureSummary(value.error)
      : harness === 'claude' ? codexText(value.error) : '';
    return { id, status, error: detail || (harness === 'zcode'
      ? 'ZCode 当前轮执行失败，请检查本机模型和登录状态' : `${harnessNames[harness]} 当前轮执行失败`) };
  }
  return { id, status: 'unknown' };
}

/** A live snapshot fits the event window; a history page keeps all of its message rows. */
export async function projectCodexHistory(data: unknown, cwd: string, roots: string[], liveSnapshot: boolean,
  subscribed = false, projectTool = codexHarnessTool, harness: HarnessKind = 'codex') {
  const messages: HarnessMessage[] = [];
  const tools: HarnessTool[] = [];
  const turns: HarnessTurn[] = [];
  let plan: HarnessView['plan'];
  const clients = new Set<string>();
  const artifactMessages: HarnessMessage[] = [];
  let order = 0;
  for (const entry of codexItems(data).reverse()) {
    const raw = codexTurn(entry, harness);
    if (!raw) continue;
    const turn: HarnessTurn = liveSnapshot && !subscribed && raw.status === 'inProgress' ? { ...raw, status: 'unknown' } : raw;
    turns.push(turn);
    let answer: HarnessMessage | undefined;
    for (const item of codexItems(entry.items)) {
      if (item.type === 'userMessage' && typeof item.clientId === 'string') clients.add(item.clientId);
      // A live attachment can list a partial answer as a regular history item.
      // Preserve its ability to receive subsequent deltas until item/completed.
      const message = codexMessage(item, turn.id, subscribed && turn.status === 'inProgress' && item.status !== 'completed');
      if (message) {
        messages.push({ ...message, order: ++order });
        if (message.role === 'assistant' && message.phase !== 'commentary') answer = message;
      }
      const tool = projectTool(item, turn.id, true);
      if (tool) tools.push({ ...tool, order: ++order, status: tool.status !== 'running' || turn.status === 'inProgress'
        ? tool.status : turn.status === 'interrupted' ? 'interrupted' : 'unknown' });
      if (item.type === 'plan' && typeof item.text === 'string') {
        plan = { turnId: turn.id, text: item.text.slice(0, HARNESS_TEXT_LIMIT), ready: turn.status === 'completed', steps: [] };
      }
    }
    if (answer?.text && raw.status !== 'inProgress') artifactMessages.push(answer);
  }
  const visible = liveSnapshot ? messages.slice(-HARNESS_MESSAGES) : messages;
  const visibleIds = new Set(visible.map((item) => item.id));
  const artifacts: HarnessArtifact[] = [];
  for (const answer of artifactMessages.reverse()) {
    if (!visibleIds.has(answer.id)) continue;
    const found = await readHarnessArtifacts(answer, cwd, roots);
    artifacts.unshift(...found.slice(0, HARNESS_ARTIFACTS - artifacts.length));
    if (artifacts.length === HARNESS_ARTIFACTS) break;
  }
  const view: HarnessView = { messages: visible, tools: tools.slice(-HARNESS_TOOLS),
    turns: liveSnapshot ? turns.slice(-HARNESS_MESSAGES) : turns, artifacts, ...(plan ? { plan } : {}),
    turn: liveSnapshot ? turns.at(-1) ?? null : null, approvals: [], error: null };
  return { view, clients };
}
