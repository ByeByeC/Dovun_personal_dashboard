import { describe, expect, it } from 'vitest';
import { parseHash } from '../hooks/useHashRoute.js';
import { learningHash, readLearningLocation } from './learning-navigation.js';
import { navigationGroups, navigationItem, navigationItems } from './navigation-items.js';

describe('reading navigation', () => {
  it('adds an independent reading route without changing the learning route', () => {
    const learning = parseHash('learning', new URLSearchParams('map=m&node=n&session=s&tab=quiz'));
    expect(learning.view).toBe('learning');
    expect(learning.query).toMatchObject({ map: 'm', node: 'n', session: 's', tab: 'quiz' });
    const reading = parseHash('reading', new URLSearchParams('map=m&resource=doc-a'));
    expect(reading.view).toBe('reading');
    expect(reading.query).toEqual({ map: 'm', resource: 'doc-a' });
    expect(navigationGroups.find(group => group.id === 'knowledge')?.views).toEqual(['library', 'knowledge', 'learning', 'reading', 'reviews']);
    expect(navigationItems.filter(item => item.view === 'learning')).toHaveLength(1);
    expect(navigationItem('reading').view).toBe('reading');
    expect(navigationItem('learning').view).toBe('learning');
    expect(learningHash({ mapId: 'm', nodeId: 'n', sessionId: 's', tab: 'quiz' })).toBe('#/learning?map=m&node=n&session=s&tab=quiz');
    expect(readLearningLocation('#/learning?map=m&node=n&session=s')).toEqual({ mapId: 'm', nodeId: 'n', sessionId: 's', tab: 'note' });
  });
});
