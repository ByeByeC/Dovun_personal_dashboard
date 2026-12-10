import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { chatReturnAt, type ChatReturnOwner } from '@/lib/chat-return.js';
import { parseHash } from '@/hooks/useHashRoute.js';
import { WorkRailTabs } from './WorkRailTabs.js';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));

describe('work rail return on an existing route', () => {
  const owner = { scope: 'owner-workspace', identity: 'work', conversationId: 'discussion', visit: 'visit-2' } as const;
  const source = { owner, destinationRoute: 'inbox' };
  const renderRail = (path: string, current: ChatReturnOwner = owner) => {
    const { view } = parseHash(path, new URLSearchParams());
    return renderToStaticMarkup(<WorkRailTabs active="task" hasDraft onSelect={() => {}} onClose={() => {}} returnsToChat={Boolean(chatReturnAt(source, view, current))} />);
  };

  it('shows the existing leading rail action as Back only on the matching route and visit', () => {
    expect(renderRail('inbox')).toContain('aria-label="shell.returnToChat"');
    expect(renderRail('inbox')).not.toContain('aria-label="workRail.close"');
    expect(renderRail('plan')).toContain('aria-label="workRail.close"');
    expect(renderRail('inbox', { ...owner, visit: 'visit-3' })).toContain('aria-label="workRail.close"');
  });

  it('keeps the bookmark on first ID assignment but rejects another saved conversation', () => {
    expect(chatReturnAt({ ...source, owner: { ...owner, conversationId: '' } }, 'inbox', owner)).toBeTruthy();
    expect(chatReturnAt(source, 'inbox', { ...owner, conversationId: 'another' })).toBeNull();
    expect(chatReturnAt(source, 'inbox', { ...owner, identity: 'study' })).toBeNull();
  });
});
