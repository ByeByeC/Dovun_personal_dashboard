import { describe, expect, it } from 'vitest';
import { parseHash } from '../hooks/useHashRoute.js';
import { chatEntryMatches, chatReturnAt, pushChatHistory, readChatHistory, replaceChatHistory, type ChatReturn } from './chat-return.js';

class HistoryFixture {
  entries: { state: unknown; url: string }[] = [{ state: { other: 'kept' }, url: '/#/chat' }];
  index = 0;
  get state() { return this.entries[this.index].state; }
  get url() { return this.entries[this.index].url; }
  pushState(state: unknown, _title: string, url?: string | URL | null) {
    this.entries.splice(++this.index, Infinity, { state: structuredClone(state), url: String(url) });
  }
  replaceState(state: unknown, _title: string, url?: string | URL | null) {
    this.entries[this.index] = { state: structuredClone(state), url: url ? String(url) : this.url };
  }
  back() { this.index--; }
  forward() { this.index++; }
}

const record: ChatReturn = {
  id: 'journey', owner: { scope: 'actor/workspace', identity: 'work', visit: 'visit', conversationId: 'A' },
  route: 'chat', hash: '#/chat', main: 'plan', taskId: '',
  expandedFrom: { route: 'plan', hash: '#/plan' },
  position: { kind: 'turn', id: 'message', offset: -13, scrollTop: 400 },
  taskView: { selectedTopicId: 'topic', selectedTag: '', filters: { q: '', status: 'open', topic: 'all', dueFrom: '', dueTo: '', tag: '' }, layout: 'board', sortMode: 'date', showCompleted: true },
  sourcePlan: { anchor: '2026-12-16', mode: 'week' },
  destination: 'task', destinationRoute: 'plan', destinationHash: '#/plan', destinationTaskId: 'task-a', destinationPlan: null,
};

function read(history: HistoryFixture) {
  const hash = history.url.slice(history.url.indexOf('#'));
  const route = parseHash(hash.slice(2), new URLSearchParams()).view;
  const entry = readChatHistory(history.state);
  return entry && chatEntryMatches(entry, route, hash, record.owner) ? entry : null;
}

describe('paired browser entries for chat navigation', () => {
  it('uses the same record after destination reload, Back, and Forward', () => {
    const history = new HistoryFixture();
    pushChatHistory(history, '/', record);
    expect(read(history)).toMatchObject({ phase: 'destination', record: { destinationTaskId: 'task-a' } });
    const reloaded = new HistoryFixture();
    reloaded.entries = JSON.parse(JSON.stringify(history.entries)); reloaded.index = history.index;
    expect(read(reloaded)).toEqual(read(history));
    reloaded.back();
    expect(read(reloaded)).toMatchObject({ phase: 'source', record: { expandedFrom: record.expandedFrom, position: record.position, taskView: record.taskView, sourcePlan: record.sourcePlan } });
    reloaded.forward();
    expect(read(reloaded)).toEqual(read(history));
  });

  it('distinguishes same-hash task entries and drops mismatched workspace, visit, route or task', () => {
    const history = new HistoryFixture();
    pushChatHistory(history, '/', { ...record, route: 'plan', hash: '#/plan' });
    const entry = read(history)!;
    expect(entry.phase).toBe('destination');
    history.back();
    expect(read(history)?.phase).toBe('source');
    expect(chatEntryMatches(entry, 'plan', '#/plan', { ...record.owner, scope: 'actor/another-workspace' })).toBe(false);
    expect(chatEntryMatches(entry, 'plan', '#/plan', { ...record.owner, visit: 'other' })).toBe(false);
    expect(chatEntryMatches(entry, 'plan', '#/plan?unrelated=1', record.owner)).toBe(false);
    expect(chatReturnAt(record, 'plan', record.owner, 'task-b')).toBeNull();
    replaceChatHistory(history, null);
    expect(read(history)).toBeNull();
    expect(history.state).toEqual({ other: 'kept' });
    expect(readChatHistory({ dovunChatReturn: { phase: 'source', record: {} } })).toBeNull();
  });
});

it('keeps the plan selection and restores panel state only for the original task', () => {
  const history = new HistoryFixture();
  const journey: ChatReturn = {
    ...record, taskId: 'task-a', sourceScroll: 280,
    sourceTaskPanel: { taskId: 'task-a', section: 'materials', scrollTop: 60 },
    destination: 'plan', destinationTaskId: 'task-b',
    destinationPlan: { anchor: '2026-12-17', mode: 'week', trayOpen: true, stagedIds: ['task-b'],
      scroll: { 'timeline-scroll': { top: 300, left: 120 } } },
  };
  pushChatHistory(history, '/', journey);
  expect(read(history)?.record).toEqual(journey);
  history.back();
  expect(read(history)?.record.sourceTaskPanel).toEqual(journey.sourceTaskPanel);
  replaceChatHistory(history, { phase: 'source', record: { ...journey, taskId: 'task-c' } });
  expect(read(history)).toBeNull();
});
