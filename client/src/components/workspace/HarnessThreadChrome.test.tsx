import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
import { HarnessStatusPill } from './HarnessThreadChrome.js';

const render = (props: Parameters<typeof HarnessStatusPill>[0]) => renderToStaticMarkup(<HarnessStatusPill {...props} />);

describe('HarnessStatusPill', () => {
  it('keeps the desktop and current behaviour when no short label is given', () => {
    const html = render({ tone: 'ready', label: 'harness.status.ready' });
    expect(html).toContain('role="status"');
    expect(html).toContain('data-tone="ready"');
    expect(html).not.toContain('data-compact');
    expect(html).toContain('harness.status.ready');
    expect(html).toContain('harness-status-dot');
    // 非待确认的状态只是标签，不做成按钮。
    expect(html).not.toContain('<button');
  });

  it('turns the approval state into a button that jumps to the approval card', () => {
    const html = render({ tone: 'attention', label: 'harness.waitingApproval', onClick: () => {} });
    expect(html).toContain('<button');
    expect(html).toContain('data-tone="attention"');
  });
});

describe('HarnessStatusPill compact mode', () => {
  it('shows the short text and keeps the full status for assistive technology', () => {
    const html = render({ tone: 'offline', label: 'harness.status.offline', shortLabel: 'harness.statusShort.offline' });
    expect(html).toContain('data-compact');
    expect(html).toContain('aria-label="harness.status.offline"');
    expect(html).toContain('harness.statusShort.offline');
    expect(html).not.toContain('harness-status-dot');
    expect(html).not.toContain('<svg');
  });

  it('stays a status element with the full text when connected', () => {
    const html = render({ tone: 'ready', label: 'harness.status.ready', shortLabel: 'harness.statusShort.ready' });
    expect(html).toContain('role="status"');
    expect(html).toContain('data-compact');
    expect(html).toContain('data-tone="ready"');
    expect(html).toContain('>harness.status.ready</span>');
    expect(html).not.toContain('<button');
  });

  it('keeps the approval state clickable with the short text', () => {
    const html = render({ tone: 'attention', label: 'harness.waitingApproval', shortLabel: 'harness.statusShort.waitingApproval', onClick: () => {} });
    expect(html).toContain('<button');
    expect(html).toContain('aria-label="harness.waitingApproval"');
    expect(html).toContain('harness.statusShort.waitingApproval');
  });
});
