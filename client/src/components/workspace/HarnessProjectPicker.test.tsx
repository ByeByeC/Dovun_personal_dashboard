import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
import { NativeProjectList } from './HarnessProjectPicker.js';

describe('native Harness project picker', () => {
  it('lists discovered projects and pagination without directory inputs or trust confirmation', () => {
    const html = renderToStaticMarkup(<NativeProjectList onChoose={() => {}} hasMore
      projects={[{ id: 'native-1', nodeId: 'mac-1', path: '/code/native', projectName: 'Native project', computerName: 'Mac' }]} />);
    expect(html).toContain('data-testid="harness-native-projects"');
    expect(html).toContain('Native project');
    expect(html).toContain('/code/native');
    expect(html).not.toContain('<input');
    expect(html).not.toContain('信任并添加');
    expect(html).toContain('harness.moreProjects');
  });
});
