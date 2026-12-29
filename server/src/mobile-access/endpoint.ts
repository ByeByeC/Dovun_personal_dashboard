// Installation-specific registration, kept out of the app bundle, databases,
// shared settings and QR codes. Never infer an endpoint from an existing Hub.
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { desktopDataDir, isDesktopPackage, isServerMode } from '../application/desktop-paths.js';
import { runtimeEnv } from '../shared/runtime-env.js';
import { PIPE_PATH, pilotEndpoint } from './signaling.js';
import { TrustStore } from './trust-store.js';
import { registrationLimit, windowsRegistration } from './windows-registration.js';

const provisioning = z.object({
  web: z.string().url().max(300).refine(web => {
    try {
      const url = new URL(web);
      return url.protocol === 'https:' && web === url.origin + PIPE_PATH;
    } catch { return false; }
  }),
  token: z.string().regex(/^[a-f0-9]{64}$/),
  stun: z.string().refine(value => pilotEndpoint(value, true)).optional(),
}).strict();
const config = provisioning.extend({ installation: z.string().min(1) });

export type Endpoint = { web: string; network?: { token: string; stun?: string }; automatic?: true };

// Only the desktop owner action can turn this address into a connection.
// A test can substitute a local TLS fixture, never an arbitrary remote host.
function automaticEndpoint(): Endpoint | undefined {
  if (!isDesktopPackage() || isServerMode() || runtimeEnv('SYNC_URL') || runtimeEnv('SYNC_TOKEN') ||
      runtimeEnv('MOBILE_AUTO') === '0') return;
  const test = runtimeEnv('MOBILE_TEST_ORIGIN');
  if (test && (runtimeEnv('PAIRED_WEB') !== '1' || !/^https:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(test) ||
      new URL(test).origin !== test)) return;
  return { web: (test || 'https://wwa.cby.red') + PIPE_PATH, automatic: true };
}

// The deployment input cannot choose the installation it is bound to.
export function encodeRegistration(input: Buffer, installation: string) {
  try {
    if (input.length <= registrationLimit) {
      const values = provisioning.parse(JSON.parse(input.toString('utf8')));
      return Buffer.from(JSON.stringify({ ...values, installation }));
    }
  } catch { /* Do not forward parser errors containing registration data. */ }
  throw Error('INVALID_REGISTRATION');
}

export function readRegistration(bytes: Buffer | undefined, installation: string): Endpoint | undefined {
  if (!bytes) return;
  try {
    if (bytes.length > registrationLimit) return;
    const entry = config.parse(JSON.parse(bytes.toString('utf8')));
    if (entry.installation !== installation) return;
    return { web: entry.web, network: { token: entry.token, stun: entry.stun } };
  } catch { return; }
  finally { bytes.fill(0); }
}

export function mobileEndpoint(): Endpoint | undefined {
  const trial = runtimeEnv('MOBILE_WEB_URL');
  try {
    if (trial) {
      const url = new URL(trial);
      if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port &&
          trial === url.origin + url.pathname && url.pathname.endsWith('/mobile.html')) return { web: url.href };
      return;
    }
    const installation = TrustStore.installation(desktopDataDir());
    if (process.platform === 'win32') {
      const record = windowsRegistration().read(installation);
      return record === undefined ? automaticEndpoint() : readRegistration(record, installation);
    }
    if (!process.getuid) return;
    const file = join(homedir(), '.config', 'dovun', 'mobile-endpoint.json');
    let fd;
    try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) {
      // A damaged, unreadable or unsafe managed configuration is not a new installation.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return automaticEndpoint();
      return;
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid() || ![0o400, 0o600].includes(stat.mode & 0o7777) ||
          stat.nlink !== 1 || stat.size > registrationLimit) return;
      return readRegistration(readFileSync(fd), installation);
    } finally { closeSync(fd); }
  } catch { return; }
}
