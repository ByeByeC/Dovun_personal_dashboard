import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { HarnessSettingsView } from '../../../../server/src/node-agent/harness-protocol.js';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
import { HarnessSettings } from './HarnessSettings.js';
import { OpenCodeSessionSettings } from './OpenCodeSessionSettings.js';

const settings: HarnessSettingsView = {
  model: 'codex', effort: 'medium', mode: 'default', permission: 'workspace', revision: 1,
  models: [{ id: 'codex', label: 'Codex', defaultEffort: 'medium', efforts: ['low', 'medium'] }],
  planAvailable: true, catalogAvailable: true,
  approvalPolicies: ['on-request', 'untrusted', 'never'], sandboxChoices: ['readOnly', 'workspace', 'fullAccess'],
};
const noop = () => {};

describe('session settings header triggers', () => {
  it('stay text pills by default', () => {
    expect(renderToStaticMarkup(<HarnessSettings trigger="pill" settings={settings} harness="codex" disabled={false} saving={false} error={null} onChange={noop} />))
      .toContain('data-size="sm"');
    expect(renderToStaticMarkup(<OpenCodeSessionSettings settings={settings} online supported busy={false} refreshing="ready" refreshError={null}
      saving={false} saved={false} error={null} onRefresh={noop} onSave={noop} />)).toContain('data-size="sm"');
  });

  it('become round icon buttons on the phone, without dropping their accessible name', () => {
    const pill = renderToStaticMarkup(<HarnessSettings trigger="pill" iconButton settings={settings} harness="codex" disabled={false} saving={false} error={null} onChange={noop} />);
    expect(pill).toContain('data-size="icon-sm"');
    expect(pill).toContain('aria-label="harness.settings.title"');
    const confirmed = renderToStaticMarkup(<OpenCodeSessionSettings iconButton settings={settings} online supported busy={false} refreshing="ready" refreshError={null}
      saving={false} saved={false} error={null} onRefresh={noop} onSave={noop} />);
    expect(confirmed).toContain('data-size="icon-sm"');
    expect(confirmed).toContain('aria-label="harness.settings.title"');
  });
});
