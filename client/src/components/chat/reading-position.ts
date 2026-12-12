export type ChatReadingPosition = { kind: 'latest' } | { kind: 'turn'; id?: string; offset: number; scrollTop: number };

const turns = (scroll: HTMLElement) => Array.from(scroll.querySelectorAll<HTMLElement>('[data-assistant-turn]'));
export const hasChatTurn = (scroll: HTMLElement, id: string) => turns(scroll).some(item => item.dataset.assistantTurn === id);

export function firstVisibleTurn(scroll: HTMLElement) {
  const top = scroll.getBoundingClientRect().top;
  return turns(scroll).find((item) => item.dataset.assistantTurn && item.getBoundingClientRect().bottom > top);
}

export function readChatPosition(scroll: HTMLElement, pinned: boolean): ChatReadingPosition {
  if (pinned) return { kind: 'latest' };
  const turn = firstVisibleTurn(scroll);
  return {
    kind: 'turn', id: turn?.dataset.assistantTurn, scrollTop: scroll.scrollTop,
    offset: turn ? turn.getBoundingClientRect().top - scroll.getBoundingClientRect().top : 0,
  };
}

export function restoreChatPosition(scroll: HTMLElement, position: Extract<ChatReadingPosition, { kind: 'turn' }>) {
  const turn = position.id && turns(scroll).find((item) => item.dataset.assistantTurn === position.id);
  scroll.scrollTop = turn
    ? scroll.scrollTop + turn.getBoundingClientRect().top - scroll.getBoundingClientRect().top - position.offset
    : position.scrollTop;
}
