import { describe, expect, it } from 'vitest';
import { readChatPosition, restoreChatPosition } from './reading-position.js';

describe('retained chat reading position', () => {
  it('keeps the first visible turn aligned after the thread grows above it', () => {
    let growth = 0;
    const scroll = {
      scrollTop: 350,
      getBoundingClientRect: () => ({ top: 100 }),
      querySelectorAll: () => [
        { dataset: { assistantTurn: 'previous' }, getBoundingClientRect: () => ({ bottom: 65 }) },
        { dataset: { assistantTurn: 'visible' }, getBoundingClientRect: () => ({ top: 73 + growth, bottom: 180 + growth }) },
      ],
    };
    const element = scroll as unknown as HTMLElement;
    const position = readChatPosition(element, false);
    expect(position).toEqual({ kind: 'turn', id: 'visible', offset: -27, scrollTop: 350 });
    growth = 200;
    if (position.kind !== 'turn') throw Error('Expected a reading anchor');
    restoreChatPosition(element, position);
    expect(scroll.scrollTop).toBe(550);
  });

  it('falls back to scrollTop when an anchor disappears and records the bottom pin separately', () => {
    const scroll = { scrollTop: 0, querySelectorAll: () => [] };
    const element = scroll as unknown as HTMLElement;
    expect(readChatPosition(element, true)).toEqual({ kind: 'latest' });
    restoreChatPosition(element, { kind: 'turn', id: 'removed', offset: 0, scrollTop: 120 });
    expect(scroll.scrollTop).toBe(120);
  });
});
