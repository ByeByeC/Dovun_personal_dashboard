// Seeds the same made-up owner session the suite uses on the bound local server, then checks that it is
// bound to the fixture Hub and to nothing else.
import { e2eDatabase, resetE2eDatabase } from './database.js';
import { hubOrigin } from './bound-desktop-fixture.mjs';

export default async function globalSetup() {
  const api = process.env.E2E_API_URL;
  if (!api || process.env.DOVUN_BOUND_DESKTOP_FIXTURE !== '1') {
    throw new Error('The bound desktop fixture only runs through playwright.bound-desktop.config.ts');
  }
  await resetE2eDatabase();
  try {
    const response = await fetch(`${api}/api/v1/sync/status`, { headers: { Cookie: 'dovun_session=wwa-e2e-owner-session' } });
    if (!response.ok) throw new Error(`Bound fixture sync status read failed: HTTP ${response.status}`);
    const body = await response.json();
    if (body?.data?.mode !== 'local' || body?.data?.bound !== true || body?.data?.url !== hubOrigin) {
      throw new Error(`The bound desktop fixture requires a local server bound to its Hub, got ${JSON.stringify(body?.data)}`);
    }
    console.log(JSON.stringify({ event: 'bound-desktop-sync-status', mode: body.data.mode, bound: body.data.bound, api, hub: hubOrigin }));
  } finally {
    await e2eDatabase.$disconnect();
  }
}
