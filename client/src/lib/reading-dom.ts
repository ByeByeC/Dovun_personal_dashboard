import type { ReadingMark, ReadingSpan } from './reading-marks.js';

export type ReadingPosition = { scrollTop: number; width: number; anchorId: string; offset: number };
export type ReadingSelection = {
  spans: ReadingSpan[];
  quote: string;
  heading: string;
  previous: string;
  following: string;
  whole: string;
  partial: boolean;
};

function elementFrom(node: Node | null) {
  if (!node) return null;
  return node instanceof Element ? node : node.parentElement;
}

function textOffset(host: HTMLElement, container: Node, offset: number) {
  if (container === host) {
    let count = 0;
    for (let index = 0; index < offset && index < host.childNodes.length; index += 1) count += host.childNodes[index].textContent?.length ?? 0;
    return count;
  }
  const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
  let count = 0;
  let current = walker.nextNode();
  while (current) {
    if (current === container) return count + offset;
    count += current.textContent?.length ?? 0;
    current = walker.nextNode();
  }
  return null;
}

function pointAt(host: HTMLElement, offset: number) {
  const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
  let remaining = offset;
  let current = walker.nextNode() as Text | null;
  while (current) {
    const length = current.textContent?.length ?? 0;
    if (remaining <= length) return { node: current, offset: remaining };
    remaining -= length;
    current = walker.nextNode() as Text | null;
  }
  return null;
}

/** Selection inside the current article's original text. Code, diagrams, and other articles are ignored. */
export function readSelection(article: HTMLElement, selection: Selection | null): ReadingSelection | null {
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const anchor = elementFrom(selection.anchorNode);
  const focus = elementFrom(selection.focusNode);
  if (!anchor || !focus || !article.contains(anchor) || !article.contains(focus)) return null;
  if (anchor.closest('pre, [data-mermaid-block]') || focus.closest('pre, [data-mermaid-block]')) return null;
  const range = selection.getRangeAt(0);
  const hosts = [...article.querySelectorAll<HTMLElement>('[data-original-text]')];
  const spans: ReadingSpan[] = [];
  for (const host of hosts) {
    if (!host.id) continue;
    let hit = false;
    try { hit = range.intersectsNode(host); } catch { hit = false; }
    if (!hit) continue;
    const length = host.textContent?.length ?? 0;
    const hostRange = document.createRange();
    hostRange.selectNodeContents(host);
    const start = range.compareBoundaryPoints(Range.START_TO_START, hostRange) <= 0 ? 0 : textOffset(host, range.startContainer, range.startOffset) ?? 0;
    const end = range.compareBoundaryPoints(Range.END_TO_END, hostRange) >= 0 ? length : textOffset(host, range.endContainer, range.endOffset) ?? length;
    if (end > start) spans.push({ id: host.id, start, end });
  }
  const quote = selection.toString().trim();
  if (!spans.length || !quote) return null;
  const first = hosts.find(host => host.id === spans[0].id);
  const last = hosts.find(host => host.id === spans[spans.length - 1].id);
  let heading = '';
  if (first) {
    for (const item of article.querySelectorAll<HTMLElement>('[data-article-heading]')) {
      if (item.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING) heading = item.textContent?.trim() ?? '';
    }
  }
  const firstIndex = hosts.indexOf(first ?? hosts[0]);
  const lastIndex = hosts.indexOf(last ?? hosts[0]);
  const previous = firstIndex > 0 ? hosts[firstIndex - 1].textContent?.trim() ?? '' : '';
  const following = lastIndex >= 0 && lastIndex < hosts.length - 1 ? hosts[lastIndex + 1].textContent?.trim() ?? '' : '';
  const whole = spans.length === 1 ? first?.textContent ?? quote : quote;
  const partial = !(spans.length === 1 && spans[0].start === 0 && spans[0].end === (first?.textContent?.length ?? -1));
  return { spans, quote, heading, previous, following, whole, partial };
}

export function clearReadingMarks(root: ParentNode) {
  for (const mark of [...root.querySelectorAll('mark[data-reading-mark]')]) {
    const parent = mark.parentNode;
    while (mark.firstChild) parent?.insertBefore(mark.firstChild, mark);
    mark.remove();
    parent?.normalize();
  }
}

export function paintReadingMarks(root: HTMLElement, marks: readonly ReadingMark[]) {
  clearReadingMarks(root);
  for (const mark of marks) {
    for (const span of mark.spans) {
      const host = root.querySelector<HTMLElement>(`[data-original-text]#${CSS.escape(span.id)}`);
      if (!host) continue;
      const start = pointAt(host, span.start);
      const end = pointAt(host, span.end);
      if (!start || !end) continue;
      const range = document.createRange();
      range.setStart(start.node, start.offset);
      range.setEnd(end.node, end.offset);
      const painted = document.createElement('mark');
      painted.dataset.readingMark = mark.id;
      painted.tabIndex = -1;
      try { range.surroundContents(painted); } catch { /* A span that no longer fits stays in the overview. */ }
    }
  }
}

export function placeReadingParagraph(element: HTMLElement, pad = 16) {
  const scroller = element.closest('[data-reading-scroll]');
  if (!(scroller instanceof HTMLElement)) {
    element.scrollIntoView({ block: 'start' });
    return;
  }
  const top = element.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - pad;
  scroller.scrollTop = Math.max(0, top);
}

export function captureReadingPosition(scroller: HTMLElement): ReadingPosition {
  const position: ReadingPosition = { scrollTop: scroller.scrollTop, width: scroller.clientWidth, anchorId: '', offset: 0 };
  const top = scroller.getBoundingClientRect().top;
  for (const node of scroller.querySelectorAll<HTMLElement>('[data-original-text], [data-article-heading]')) {
    if (!node.id) continue;
    const rect = node.getBoundingClientRect();
    if (rect.bottom > top + 8) {
      position.anchorId = node.id;
      position.offset = rect.top - top;
      break;
    }
  }
  return position;
}

export function restoreReadingPosition(scroller: HTMLElement, position: ReadingPosition | null) {
  if (!position) return;
  if (position.anchorId && scroller.clientWidth !== position.width) {
    const anchor = scroller.querySelector<HTMLElement>(`#${CSS.escape(position.anchorId)}`);
    if (anchor) {
      scroller.scrollTop = Math.max(0, anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - position.offset);
      return;
    }
  }
  scroller.scrollTop = position.scrollTop;
}
