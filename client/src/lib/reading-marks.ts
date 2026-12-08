import { readLearningRecord, writeLearningRecord } from './learning-storage.js';

/** Account-scoped marks live in the existing learning record store, keyed by document. */
export const READING_MARK_KIND = 'reading-mark';

export type ReadingSpan = { id: string; start: number; end: number };
export type ReadingMark = {
  id: string;
  resourceId: string;
  revision: number;
  spans: ReadingSpan[];
  heading: string;
  quote: string;
  whole: string;
  partial: boolean;
  previous: string;
  following: string;
  createdAt: number;
};
export type ReadingMarkRecord = { schemaVersion: 1; marks: ReadingMark[] };

export function sameSpans(left: readonly ReadingSpan[], right: readonly ReadingSpan[]) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function primarySpan(mark: ReadingMark) {
  return [...mark.spans].sort((left, right) => left.id.localeCompare(right.id, 'en', { numeric: true }) || left.start - right.start)[0];
}

/** Span id (numeric), then start, then the time the mark was saved. */
export function orderedMarks(marks: readonly ReadingMark[]) {
  return [...marks].sort((left, right) => {
    const a = primarySpan(left);
    const b = primarySpan(right);
    if (!a || !b) return left.createdAt - right.createdAt;
    return a.id.localeCompare(b.id, 'en', { numeric: true }) || a.start - b.start || left.createdAt - right.createdAt;
  });
}

/** A repeated span set is the same mark and is not stored twice. */
export function appendMark(marks: readonly ReadingMark[], mark: ReadingMark): ReadingMark[] {
  if (marks.some(existing => sameSpans(existing.spans, mark.spans))) return marks.slice();
  return orderedMarks([...marks, mark]);
}

export function selectReadingMarks(records: readonly { scope: string; kind: string; id: string; value: unknown }[], scope: string, resourceId: string) {
  const marks: ReadingMark[] = [];
  for (const record of records) {
    if (record.scope !== scope || record.kind !== READING_MARK_KIND || record.id !== resourceId) continue;
    const value = record.value as Partial<ReadingMarkRecord> | null;
    if (!value || value.schemaVersion !== 1 || !Array.isArray(value.marks)) continue;
    marks.push(...value.marks.filter(mark => mark.resourceId === resourceId));
  }
  return orderedMarks(marks);
}

function isRecordLength(lengths: ReadonlyMap<string, number> | Record<string, number>): lengths is Record<string, number> {
  return !(lengths instanceof Map);
}

function lengthOf(lengths: ReadonlyMap<string, number> | Record<string, number>, id: string) {
  if (!isRecordLength(lengths)) return lengths.get(id);
  return lengths[id];
}

/** Paint only when this revision still contains every saved span. Other marks stay in the overview. */
export function paintableMarks(marks: readonly ReadingMark[], revision: number, lengths: ReadonlyMap<string, number> | Record<string, number>) {
  return marks.filter(mark => mark.revision === revision && mark.spans.length > 0 && mark.spans.every(span => {
    const length = lengthOf(lengths, span.id);
    return length != null && span.start >= 0 && span.start < span.end && span.end <= length;
  }));
}

/** Heading, quote, and the surrounding paragraphs. Capped at 20,000 code points, the attachment limit. */
export function discussionText(mark: Pick<ReadingMark, 'heading' | 'quote' | 'previous' | 'following'>, labels: { heading: string; previous: string; following: string }) {
  const parts = [`${labels.heading}\n${mark.heading}`, mark.quote];
  if (mark.previous) parts.push(`${labels.previous}\n${mark.previous}`);
  if (mark.following) parts.push(`${labels.following}\n${mark.following}`);
  return [...parts.join('\n\n')].slice(0, 20000).join('');
}

export async function loadReadingMarks(scope: string, resourceId: string) {
  const value = await readLearningRecord<ReadingMarkRecord>(scope, READING_MARK_KIND, resourceId);
  if (!value || value.schemaVersion !== 1 || !Array.isArray(value.marks)) return [];
  return orderedMarks(value.marks.filter(mark => mark.resourceId === resourceId));
}

export async function saveReadingMarks(scope: string, resourceId: string, marks: readonly ReadingMark[]) {
  const record: ReadingMarkRecord = { schemaVersion: 1, marks: marks.filter(mark => mark.resourceId === resourceId) };
  await writeLearningRecord(scope, READING_MARK_KIND, resourceId, record);
}
