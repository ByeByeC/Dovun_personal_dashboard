import { describe, expect, it } from 'vitest';
import { READING_MARK_KIND, appendMark, discussionText, orderedMarks, paintableMarks, selectReadingMarks, type ReadingMark } from './reading-marks.js';

function mark(id: string, start: number, createdAt: number, extra?: Partial<ReadingMark>): ReadingMark {
  return {
    id: `${id}-${start}-${createdAt}`, resourceId: 'doc-a', revision: 2, heading: 'Boundary', quote: 'reader quote',
    whole: 'reader quote and more', partial: true, previous: 'before', following: 'after', createdAt,
    spans: [{ id, start, end: start + 4 }], ...extra,
  };
}

describe('reading marks', () => {
  it('orders by span id numerically, then start', () => {
    const marks = [mark('p-10', 0, 1), mark('p-2', 4, 2), mark('p-2', 0, 3)];
    expect(orderedMarks(marks).map(item => [item.spans[0].id, item.spans[0].start])).toEqual([['p-2', 0], ['p-2', 4], ['p-10', 0]]);
  });

  it('ignores a duplicate span set', () => {
    const first = mark('p-2', 0, 1);
    expect(appendMark([first], { ...first, id: 'other', createdAt: 9 })).toEqual([first]);
    expect(appendMark([first], mark('p-2', 4, 2))).toHaveLength(2);
  });

  it('keeps marks scoped to the account and document', () => {
    const own = mark('p-2', 0, 1);
    const records = [
      { scope: 'account-a', kind: READING_MARK_KIND, id: 'doc-a', value: { schemaVersion: 1, marks: [own, { ...own, resourceId: 'doc-b' }] } },
      { scope: 'account-b', kind: READING_MARK_KIND, id: 'doc-a', value: { schemaVersion: 1, marks: [mark('p-9', 0, 2)] } },
      { scope: 'account-a', kind: READING_MARK_KIND, id: 'doc-b', value: { schemaVersion: 1, marks: [mark('p-8', 0, 3)] } },
      { scope: 'account-a', kind: 'session', id: 'doc-a', value: { schemaVersion: 1, marks: [mark('p-7', 0, 4)] } },
    ];
    expect(selectReadingMarks(records, 'account-a', 'doc-a')).toEqual([own]);
  });

  it('paints a span only when the open revision still contains it', () => {
    const saved = mark('p', 0, 1, { spans: [{ id: 'p', start: 0, end: 4 }] });
    expect(paintableMarks([saved], 2, { p: 4 })).toEqual([saved]);
    expect(paintableMarks([{ ...saved, revision: 3 }], 2, { p: 4 })).toEqual([]);
    expect(paintableMarks([{ ...saved, spans: [{ id: 'p', start: 0, end: 5 }] }], 2, { p: 4 })).toEqual([]);
    expect(paintableMarks([{ ...saved, spans: [{ id: 'missing', start: 0, end: 1 }] }], 2, { p: 4 })).toEqual([]);
  });

  it('includes the quote and surrounding text and caps the attachment', () => {
    const saved = mark('p', 0, 1, { quote: 'Q', previous: 'P', following: 'F', heading: 'H' });
    const text = discussionText(saved, { heading: 'Heading', previous: 'Previous', following: 'Following' });
    expect(text).toContain('Heading\nH');
    expect(text).toContain('Q');
    expect(text).toContain('Previous\nP');
    expect(text).toContain('Following\nF');
    const huge = discussionText({ ...saved, quote: 'x'.repeat(25000) }, { heading: 'Heading', previous: 'Previous', following: 'Following' });
    expect([...huge].length).toBe(20000);
  });
});
