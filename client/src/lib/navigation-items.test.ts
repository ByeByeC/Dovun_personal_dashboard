import { describe, expect, it } from 'vitest';
import { chatItem, harnessItem, navigationItem, navigationItems } from './navigation-items.js';

describe('fixed sidebar destinations', () => {
  it('counts 23 navigationItems plus chat, personal and harness without double-counting system entries', () => {
    const fixed = [
      ...navigationItems.map((item) => ({ key: `#/${item.view}`, labelKey: item.view })),
      { key: `#/${chatItem.view}`, labelKey: chatItem.view },
      { key: `#/${navigationItem('personal').view}`, labelKey: 'personal' },
      { key: '#/runs?tab=sessions', labelKey: 'harness' },
    ];
    expect(navigationItems).toHaveLength(23);
    expect(new Set(navigationItems.map((item) => item.view)).size).toBe(23);
    // system entries live inside navigationItems; the footer must not be added again.
    for (const view of ['search', 'changes', 'trash', 'settings']) {
      expect(navigationItems.filter((item) => item.view === view)).toHaveLength(1);
    }
    // AI 执行 and Harness 会话 share the runs view but are distinct targets and active states.
    expect(harnessItem.view).toBe(navigationItem('runs').view);
    expect(fixed).toHaveLength(26);
    expect(new Set(fixed.map((item) => item.key)).size).toBe(26);
  });
});
