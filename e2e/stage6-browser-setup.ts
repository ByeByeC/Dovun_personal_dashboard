// Refuses to run the stage 6 browser acceptance against anything but an
// unbound synthetic workspace. It seeds the same fake owner session the suite
// uses, so no real Dovun/Hub credential exists in this environment.
import { e2eDatabase, resetE2eDatabase } from './database.js';

export default async function globalSetup() {
  const api = process.env.E2E_API_URL;
  if (!api) throw new Error('Stage 6 browser acceptance needs E2E_API_URL from its config');
  await resetE2eDatabase();
  try {
    const response = await fetch(`${api}/api/v1/sync/status`, {
      headers: { Cookie: 'dovun_session=wwa-e2e-owner-session' },
    });
    if (!response.ok) throw new Error(`Stage 6 sync status read failed: HTTP ${response.status}`);
    const body = await response.json();
    if (body?.data?.bound !== false) {
      throw new Error(`Stage 6 browser acceptance requires an unbound workspace, got bound=${String(body?.data?.bound)}`);
    }
    console.log(JSON.stringify({ event: 'stage6-sync-status', mode: body.data.mode, bound: body.data.bound, api }));
  } finally {
    await e2eDatabase.$disconnect();
  }
}
