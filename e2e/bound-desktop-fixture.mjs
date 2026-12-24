// Shared by the launcher, the config and the spec: the names of the two synthetic services and the Hub
// owner session the spec uses to approve a desktop. It is a made-up session, like the fixture's other one.
import { createHash } from 'node:crypto';

export const tag = 'item23-bound';
export const databaseFile = 'item23-bound-browser.db';
export const hubPort = Number(process.env.E2E_HUB_PORT ?? '3316');
export const hubOrigin = `http://127.0.0.1:${hubPort}`;
export const hubSession = 'wwa-e2e-bound-hub-session';
export const hubCsrf = createHash('sha256').update('csrf:' + hubSession).digest('hex');
