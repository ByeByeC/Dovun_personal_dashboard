import type { HarnessTool } from '../../../../server/src/node-agent/harness-protocol.js';
import type { Turn } from './HarnessTimeline.js';

export function changedFiles(tools: HarnessTool[]) {
  const files = new Map<string, { path: string; added: number; removed: number; patch?: string; truncated?: boolean }>();
  for (const tool of tools) {
    if (tool.kind !== 'fileChange' || tool.status !== 'completed') continue;
    for (const path of tool.files ?? []) if (!files.has(path)) files.set(path, { path, added: 0, removed: 0 });
    for (const diff of tool.diffs ?? []) {
      const file = files.get(diff.path) ?? { path: diff.path, added: 0, removed: 0 };
      files.set(diff.path, { ...file, added: file.added + diff.added, removed: file.removed + diff.removed,
        patch: file.patch ? file.patch + '\n' + diff.patch : diff.patch, truncated: file.truncated || diff.truncated });
    }
  }
  return [...files.values()];
}

/** The watch bar describes the running turn, or the newest turn once that run has settled. */
export function watchedTurn<T extends { id: string }>(turns: T[], currentId: string | undefined, running: boolean): T | undefined {
  const latest = turns[turns.length - 1];
  if (!latest || !running) return latest;
  return turns.find((turn) => turn.id === currentId) ?? latest;
}

export function reviewTurn(turn: Turn) {
  const tools = turn.rows.flatMap(row => row.kind === 'tool' ? [row.item] : []);
  const messages = turn.rows.flatMap(row => row.kind === 'message' ? [row.item] : []);
  const prompts = messages.filter(m => m.role === 'user');
  const answer = messages.filter(m => m.role === 'assistant' && m.phase !== 'commentary').slice(-1)[0];
  const failures = tools.filter(tool => tool.status === 'failed' || tool.status === 'unknown');
  return { turn, prompts, answer, tools, failures, files: changedFiles(tools) };
}
export type Review = ReturnType<typeof reviewTurn>;
export type ReviewTab = 'turns' | 'files' | 'tools' | 'sessions';

export function filterReview(review: Review, query: string, tab: ReviewTab) {
  const { turn, files, tools } = review;
  const matches = (value?: string) => Boolean(value && value.toLowerCase().includes(query));
  const hits = !query ? turn.rows : turn.rows.filter(({ kind, item }) => kind === 'message'
    ? matches(item.text) || item.attachmentNames?.some(matches)
    : matches(item.title) || matches(item.output) || item.files?.some(matches)
      || item.diffs?.some(diff => matches(diff.path) || matches(diff.patch)));
  const fileHits = query ? files.filter(file => matches(file.path) || matches(file.patch)) : files;
  const toolHits = query ? hits.flatMap(row => row.kind === 'tool' ? [row.item] : []) : tools;
  if (tab === 'files' ? !fileHits.length : tab === 'tools' ? !toolHits.length : query && !hits.length) return null;
  // A hit on the question or answer must still lead to all the evidence in its turn.
  return tab === 'turns' ? { ...review, hits } : { ...review, hits, files: fileHits, tools: toolHits };
}

// Excerpts are plain, editable draft text. Never include hidden arguments or fetch missing files.
export function quoteEvidence(source: string, value: string) {
  const lines = value.trim().slice(0, 1200).split(/\r?\n/);
  if (value.trim().length > 1200) lines.push('…');
  return ['> ' + source, ...lines.map(line => '> ' + line), ''].join('\n');
}
