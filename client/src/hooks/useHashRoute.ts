import { useCallback, useEffect, useState, type RefObject } from 'react';
import { pushRouteState, readChatHistory, routePosition } from '../lib/chat-return.js';
import { createGuardedHistory } from '../lib/guarded-history.js';
import type { View } from '../lib/api.js';
import { parseSettingsCategory, settingsHash, type SettingsCategory } from '../components/settings/settings-categories.js';
import { harnessSessionsHash, type HarnessSessionTarget } from '../lib/harness-navigation.js';

const validViews: View[] = ['board', 'quadrant', 'chat', 'topics', 'inbox', 'settings', 'trash', 'changes', 'today', 'search', 'tags', 'archived', 'connections', 'proposals', 'knowledge', 'library', 'skills', 'runs', 'worktrees', 'reviews', 'plan', 'focus', 'stats', 'learning', 'reading', 'personal'];
const knowledgeSections = ['materials', 'memories', 'brief', 'search', 'tree', 'graph', 'extractions'] as const;
export type KnowledgeSection = (typeof knowledgeSections)[number];

type HashState = {
  view: View;
  knowledgeSection: KnowledgeSection | null;
  /** Empty string is the inbox. Null means the query did not name a scope. */
  knowledgeTopicId: string | null;
  knowledgeTopicExplicit: boolean;
  /** Second segment of `#/settings/<category>`; null for `#/settings` or an unknown category. */
  settingsCategory: SettingsCategory | null;
  /** Query string of the hash, for example `tab` in `#/runs?tab=handoffs`. */
  query: Record<string, string>;
};

function hashPath() {
  return window.location.hash.replace(/^#\/?/, '').split('?')[0] ?? '';
}

function hashQuery() {
  const raw = window.location.hash;
  const index = raw.indexOf('?');
  return new URLSearchParams(index >= 0 ? raw.slice(index + 1) : '');
}

function readTopic(params: URLSearchParams) {
  if (!params.has('topicId')) return { id: null, explicit: false };
  const value = params.get('topicId') ?? '';
  if (value === 'inbox') return { id: '', explicit: true };
  return { id: value, explicit: true };
}

export function knowledgeHash(section: KnowledgeSection, topicId: string) {
  const topic = topicId ? topicId : 'inbox';
  return `/knowledge/${section}?topicId=${encodeURIComponent(topic)}`;
}

export function parseHash(path: string, params: URLSearchParams): HashState {
  const topic = readTopic(params);
  const query = Object.fromEntries(params.entries());
  const [head, ...rest] = path.split('/');
  const section = rest.join('/');
  if (head === 'knowledge') {
    const knowledgeSection = (knowledgeSections as readonly string[]).includes(section) ? section as KnowledgeSection : 'brief';
    return { view: 'knowledge', knowledgeSection, knowledgeTopicId: topic.id, knowledgeTopicExplicit: topic.explicit, settingsCategory: null, query };
  }
  if (head === 'settings') return { view: 'settings', knowledgeSection: null, knowledgeTopicId: null, knowledgeTopicExplicit: false, settingsCategory: parseSettingsCategory(rest[0]), query };
  if ((validViews as string[]).includes(head)) return { view: head as View, knowledgeSection: null, knowledgeTopicId: null, knowledgeTopicExplicit: false, settingsCategory: null, query };
  return { view: 'today', knowledgeSection: null, knowledgeTopicId: null, knowledgeTopicExplicit: false, settingsCategory: null, query };
}

function applyHash(next: string, mode: 'push' | 'replace') {
  const hash = next.startsWith('/') ? next : `/${next}`;
  if (window.location.hash.replace(/^#/, '') === hash) return;
  if (mode === 'replace') {
    history.replaceState(history.state, '', `${window.location.pathname}${window.location.search}#${hash}`);
  } else pushRouteState(history, `${window.location.pathname}${window.location.search}#${hash}`);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

export function readHashLocation() {
  return { ...parseHash(hashPath(), hashQuery()), hash: window.location.hash, chatEntry: readChatHistory(window.history.state), position: routePosition(window.history.state) };
}

type HashLocation = ReturnType<typeof readHashLocation>;
export type HashGuard = (previous: HashLocation, next: HashLocation) => ((accept: () => void) => void) | undefined;

export function useHashRoute(guard?: RefObject<HashGuard>) {
  const [state, setState] = useState(readHashLocation);
  useEffect(() => {
    const controller = guard && createGuardedHistory({
      history: window.history, read: readHashLocation, publish: setState,
      same: (a, b) => a.position === b.position && a.hash === b.hash,
      protect: (previous, next) => guard.current(previous, next),
      url: hash => window.location.pathname + window.location.search + hash,
    });
    const sync = () => {
      // 旧 #/more 导航地图已移除：首段为 more 时（含 query/额外路径）用 replace 回到今天，避免 Back 再回到旧地图。
      if (hashPath().split('/')[0] === 'more') { applyHash('/today', 'replace'); return; }
      if (controller) controller.sync(); else setState(readHashLocation());
    };
    sync();
    window.addEventListener('hashchange', sync);
    window.addEventListener('popstate', sync);
    return () => {
      controller?.dispose();
      window.removeEventListener('hashchange', sync);
      window.removeEventListener('popstate', sync);
    };
  }, [guard]);
  const navigate = useCallback((view: View) => {
    applyHash(view === 'knowledge' ? '/knowledge/brief' : `/${view}`, 'push');
  }, []);
  const openKnowledge = useCallback((section: KnowledgeSection, topicId: string, mode: 'push' | 'replace' = 'push') => {
    applyHash(knowledgeHash(section, topicId), mode);
  }, []);
  const openWorkItem = useCallback((kind: 'proposal' | 'delivery' | 'activity', id: string) => {
    const params = new URLSearchParams(kind === 'proposal' ? { id } : { tab: 'activities', [kind === 'activity' ? 'activityId' : 'delivery']: id });
    applyHash((kind === 'proposal' ? '/proposals?' : '/runs?') + params, 'push');
  }, []);
  const openHarnessSessions = useCallback((target?: HarnessSessionTarget) => {
    applyHash(harnessSessionsHash(target), 'push');
  }, []);
  const openSettings = useCallback((category: SettingsCategory | null, mode: 'push' | 'replace' = 'push') => {
    applyHash(settingsHash(category), mode);
  }, []);
  const setQuery = useCallback((patch: Record<string, string | null>, mode: 'push' | 'replace' = 'replace') => {
    const params = hashQuery();
    for (const [key, value] of Object.entries(patch)) {
      if (value == null || value === '') params.delete(key);
      else params.set(key, value);
    }
    const path = hashPath();
    const qs = params.toString();
    applyHash(qs ? `${path}?${qs}` : path, mode);
  }, []);
  return {
    route: state.view,
    locationHash: state.hash,
    chatEntry: state.chatEntry,
    query: state.query,
    setQuery,
    settingsCategory: state.settingsCategory,
    openSettings,
    knowledgeSection: state.knowledgeSection,
    knowledgeTopicId: state.knowledgeTopicId,
    knowledgeTopicExplicit: state.knowledgeTopicExplicit,
    navigate,
    openHarnessSessions,
    openWorkItem,
    openKnowledge,
  };
}
