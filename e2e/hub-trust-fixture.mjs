// Isolated Hub process for the browser owner-trust acceptance. It uses a temporary SQLite
// file and data directory, binds loopback only, and seeds one workspace, one owner session
// and one paired desktop. It prints one JSON line with the port and device token.
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'dovun-hub-trust-'));
process.env.NODE_ENV = 'test';
process.env.CHECKPOINT_DISABLE = '1';
process.env.DOVUN_SERVER_MODE = '1';
process.env.DOVUN_PUBLIC_URL ||= 'http://127.0.0.1';
process.env.CLIENT_ORIGIN ||= 'http://127.0.0.1:5499';
process.env.DOVUN_DATA_DIR = root;
process.env.DATABASE_URL = 'file:' + join(root, 'hub.db');

const hash = (value) => createHash('sha256').update(value).digest('hex');
const { migrateDatabase } = await import('../server/src/db-migrate.ts');
await migrateDatabase(process.env.DATABASE_URL);
const { prisma } = await import('../server/src/infrastructure/prisma.ts');
const { pairSyncDevice } = await import('../server/src/application/sync-log.ts');
const { app } = await import('../server/src/app.ts');

await prisma.syncWorkspace.create({ data: { id: 'workspace', workspaceId: 'browser-hub-scope', createdAt: new Date().toISOString() } });
const session = 'browser-hub-owner-session';
const csrf = hash('csrf:' + session);
await prisma.localSession.create({ data: {
  id: 'browser-hub-owner', tokenHash: hash(session), csrfHash: hash(csrf),
  expiresAt: '2099-01-01T00:00:00.000Z', createdAt: new Date().toISOString(),
} });
app.post('/__fixture/reset-trusts', async (_req, res) => {
  await prisma.desktopDispatchTrust.deleteMany({});
  res.json({ ok: true });
});
const device = await pairSyncDevice('browser trust desktop');
const server = app.listen(0, '127.0.0.1');
server.once('listening', () => {
  const address = server.address();
  console.log(JSON.stringify({
    port: address.port, session, csrf, token: device.token, workspaceId: 'browser-hub-scope',
  }));
});
const stop = async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect().catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
  process.exit(0);
};
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
