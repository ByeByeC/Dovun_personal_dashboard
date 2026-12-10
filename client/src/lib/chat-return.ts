import type { View } from './api.js';
import type { TaskFilters } from '../components/tasks/TaskFilterBar.js';
import type { ChatReadingPosition } from '../components/chat/reading-position.js';

export type ChatReturnOwner = { scope: string | undefined; identity: 'work' | 'study'; conversationId: string; visit: string };
export type PlanView = { anchor: string; mode: 'day' | 'week' | 'month' };
export type ChatReturn = {
  id: string;
  owner: ChatReturnOwner;
  hash: string;
  route: View;
  main: View;
  taskId: string;
  expandedFrom: { route: View; hash: string } | null;
  position: ChatReadingPosition | null;
  taskView: { selectedTopicId: string; selectedTag: string; filters: TaskFilters; layout: 'list' | 'board' | 'quadrant'; sortMode: string; showCompleted: boolean };
  sourcePlan: PlanView | null;
  sourceSnap?: 'half' | 'full';
  destination: 'task' | 'plan';
  destinationRoute: View;
  destinationHash: string;
  destinationTaskId: string;
  destinationPlan: PlanView | null;
};
export type ChatHistoryEntry = { phase: 'source' | 'destination'; record: ChatReturn };

const stateField = 'dovunChatReturn';
type State = Record<string, unknown>;
const object = (value: unknown): value is State => Boolean(value && typeof value === 'object' && !Array.isArray(value));
export const isPlanView = (value: unknown): value is PlanView => object(value)
  && typeof value.anchor === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.anchor)
  && (value.mode === 'day' || value.mode === 'week' || value.mode === 'month');

export function readChatHistory(state: unknown): ChatHistoryEntry | null {
  const entry = object(state) ? state[stateField] : null;
  if (!object(entry) || (entry.phase !== 'source' && entry.phase !== 'destination') || !object(entry.record)) return null;
  const record = entry.record;
  const { owner, taskView, position, expandedFrom } = record;
  if (!object(owner) || typeof owner.scope !== 'string' || typeof owner.visit !== 'string' || typeof owner.conversationId !== 'string'
    || (owner.identity !== 'work' && owner.identity !== 'study') || !object(taskView) || !object(taskView.filters)
    || typeof taskView.selectedTopicId !== 'string' || typeof taskView.selectedTag !== 'string'
    || !['list', 'board', 'quadrant'].includes(String(taskView.layout)) || typeof taskView.sortMode !== 'string' || typeof taskView.showCompleted !== 'boolean'
    || !['q', 'status', 'topic', 'dueFrom', 'dueTo', 'tag'].every(key => typeof (taskView.filters as State)[key] === 'string')
    || !['id', 'hash', 'route', 'main', 'taskId', 'destinationRoute', 'destinationHash', 'destinationTaskId'].every(key => typeof record[key] === 'string')
    || (record.destination !== 'task' && record.destination !== 'plan')
    || (record.destination === 'task' && !record.destinationTaskId)
    || (record.destination === 'plan' && (record.destinationRoute !== 'plan' || record.destinationTaskId !== ''))
    || (expandedFrom !== null && (!object(expandedFrom) || typeof expandedFrom.route !== 'string' || typeof expandedFrom.hash !== 'string'))
    || (record.sourceSnap !== undefined && record.sourceSnap !== 'half' && record.sourceSnap !== 'full')
    || (record.sourcePlan !== null && !isPlanView(record.sourcePlan)) || (record.destinationPlan !== null && !isPlanView(record.destinationPlan))
    || (position !== null && (!object(position) || (position.kind !== 'latest' && (position.kind !== 'turn' ||
      !Number.isFinite(position.scrollTop) || !Number.isFinite(position.offset) || (position.id !== undefined && typeof position.id !== 'string')))))) return null;
  return entry as ChatHistoryEntry;
}

/** Explicit conversation changes start another visit. The same temporary visit
 * can receive its first durable conversation ID while the chat is hidden. */
export function ownsChatReturn(source: ChatReturnOwner, current: ChatReturnOwner) {
  return Boolean(source.scope) && source.scope === current.scope && source.identity === current.identity
    && source.visit === current.visit && (!source.conversationId || source.conversationId === current.conversationId);
}

export function chatReturnAt<T extends { owner: ChatReturnOwner; destinationRoute: string; destinationTaskId?: string }>(
  source: T | null, route: string, current: ChatReturnOwner, taskId?: string,
) {
  return source?.destinationRoute === route && ownsChatReturn(source.owner, current)
    && (taskId === undefined || source.destinationTaskId === taskId) ? source : null;
}

export function chatEntryMatches(entry: ChatHistoryEntry, route: string, hash: string, owner: ChatReturnOwner) {
  const { phase, record } = entry;
  return ownsChatReturn(record.owner, owner) && (phase === 'source'
    ? record.route === route && record.hash === hash
    : record.destinationRoute === route && record.destinationHash === hash);
}

type BrowserHistory = Pick<History, 'state' | 'pushState' | 'replaceState'>;
function historyState(history: BrowserHistory, entry: ChatHistoryEntry | null) {
  const state = object(history.state) ? { ...history.state } : {};
  if (entry) state[stateField] = entry;
  else delete state[stateField];
  return state;
}

export function pushChatHistory(history: BrowserHistory, pathname: string, record: ChatReturn) {
  history.replaceState(historyState(history, { phase: 'source', record }), '', pathname + record.hash);
  history.pushState(historyState(history, { phase: 'destination', record }), '', pathname + record.destinationHash);
}

export function replaceChatHistory(history: BrowserHistory, entry: ChatHistoryEntry | null, url?: string) {
  history.replaceState(historyState(history, entry), '', url);
}

export function hasChatHistoryState(state: unknown) {
  return object(state) && Object.prototype.hasOwnProperty.call(state, stateField);
}
