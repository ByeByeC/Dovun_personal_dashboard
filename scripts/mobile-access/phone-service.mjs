// Dedicated static page, signaling and bounded ciphertext forwarding only.
// No Dovun API, database, analytics, ingress listener or request logging.
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startPilotServer } from './pilot-server.mjs';

const port = Number(process.env.PHONE_PORT);
const dailyBytes = Number(process.env.PHONE_DAILY_BYTES);
const origin = process.env.PHONE_ORIGIN;
const guard = process.env.PHONE_RELAY_GUARD ?? '0';
const publicBytes = Number(process.env.PHONE_PUBLIC_DAILY_BYTES ?? '0');
try {
  if (!process.env.CREDENTIALS_DIRECTORY || !process.env.STATE_DIRECTORY ||
      !['0', '1'].includes(guard) || !Number.isSafeInteger(publicBytes) || publicBytes < 0 || publicBytes > 104857600 ||
      !Number.isSafeInteger(port) || port < 1024 || port > 65535 ||
      !Number.isSafeInteger(dailyBytes) || dailyBytes <= 0 || dailyBytes > 1024 ** 3 ||
      !origin || new URL(origin).origin !== origin || new URL(origin).protocol !== 'https:') throw Error();
  const server = await startPilotServer({
    origin, port, proxy: true, staticDir: fileURLToPath(new URL('../../static/', import.meta.url)),
    desktopTokenFile: join(process.env.CREDENTIALS_DIRECTORY, 'registration'),
    ...(publicBytes && { publicAccess: {
      quotaFile: join(process.env.STATE_DIRECTORY, 'public-usage.json'), dailyBytes: publicBytes,
      onBudget: status => console.warn(JSON.stringify({ event: 'public-relay-budget', ...status })),
    } }),
    pipe: {
      quotaFile: join(process.env.STATE_DIRECTORY, 'usage.json'), dailyBytes, pauseAt90: guard === '1',
      onBudget: status => console.warn(JSON.stringify({ event: 'phone-relay-budget', ...status })),
    },
  });
  const stop = () => void server.close().then(() => process.exit(0));
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  process.on('SIGHUP', () => server.pauseNewRelay());
  process.on('SIGWINCH', () => server.pausePublicRelay?.());
  process.on('SIGUSR2', () => server.stopRelay());
  console.log('Dovun phone ready. Accepting new relays:', server.usage().enabled);
  if (publicBytes) console.log('Public phone connections enabled. Accepting new relays:', server.publicUsage().enabled);
} catch {
  console.error('Dovun phone startup failed. Check static files, listener and service configuration.');
  process.exitCode = 1;
}
