import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { chatReturnAt, type ChatReturnOwner } from '@/lib/chat-return.js';
import { parseHash } from '@/hooks/useHashRoute.js';
import { TaskRailHeader, WorkRailTabs } from './WorkRailTabs.js';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));

describe('work rail return on an existing route', () => {
  const owner = { scope: 'owner-workspace', identity: 'work', conversationId: 'discussion', visit: 'visit-2' } as const;
  const source = { owner, destinationRoute: 'inbox' };
  const renderRail = (path: string, current: ChatReturnOwner = owner, active: 'task' | 'assistant' = 'task') => {
    const { view } = parseHash(path, new URLSearchParams());
    return renderToStaticMarkup(<WorkRailTabs active={active} hasDraft onSelect={() => {}} onClose={() => {}} returnsToChat={Boolean(chatReturnAt(source, view, current))} />);
  };

  it('shows the existing leading rail action as Back only on the matching route and visit', () => {
    expect(renderRail('inbox')).toContain('aria-label="shell.returnToChat"');
    expect(renderRail('inbox')).not.toContain('aria-label="workRail.closeTask"');
    expect(renderRail('plan')).toContain('aria-label="workRail.closeTask"');
    expect(renderRail('inbox', { ...owner, visit: 'visit-3' })).toContain('aria-label="workRail.closeTask"');
  });

  it('labels the active pane close action instead of closing the whole work rail', () => {
    expect(renderRail('plan', owner, 'task')).toContain('aria-label="workRail.closeTask"');
    expect(renderRail('plan', owner, 'assistant')).toContain('aria-label="workRail.closeAssistant"');
    expect(renderRail('plan', owner, 'assistant')).not.toContain('aria-label="workRail.close"');
  });

  it('renders a task-only header without assistant tabs or a header assistant launcher', () => {
    const html = renderToStaticMarkup(<TaskRailHeader onClose={() => {}} />);
    expect(html).toContain('workRail.taskDetail');
    expect(html).toContain('aria-label="workRail.closeTask"');
    expect(html).not.toContain('role="tablist"');
    expect(html).not.toContain('workRail.assistant');
  });

  it('keeps the bookmark on first ID assignment but rejects another saved conversation', () => {
    expect(chatReturnAt({ ...source, owner: { ...owner, conversationId: '' } }, 'inbox', owner)).toBeTruthy();
    expect(chatReturnAt(source, 'inbox', { ...owner, conversationId: 'another' })).toBeNull();
    expect(chatReturnAt(source, 'inbox', { ...owner, identity: 'study' })).toBeNull();
  });
});
