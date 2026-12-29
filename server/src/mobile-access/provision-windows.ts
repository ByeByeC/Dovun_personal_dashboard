// Operator-only utility shipped with the desktop backend. Never import it
// at server startup. It cannot pair a browser or change the local workspace.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { desktopDataDir, isServerMode } from '../application/desktop-paths.js';
import { runtimeEnv } from '../shared/runtime-env.js';
import { encodeRegistration } from './endpoint.js';
import { registrationLimit, windowsRegistration } from './windows-registration.js';
import { TrustStore } from './trust-store.js';

async function readInput(input: AsyncIterable<Buffer>) {
  const bytes = Buffer.alloc(registrationLimit);
  let length = 0;
  try {
    for await (const chunk of input) {
      try {
        if (length + chunk.length > bytes.length) throw Error('INVALID_REGISTRATION');
        length += chunk.copy(bytes, length);
      } finally { chunk.fill(0); }
    }
    return bytes.subarray(0, length);
  } catch {
    bytes.fill(0);
    throw Error('INVALID_REGISTRATION');
  }
}

export async function provisionWindows(
  store: ReturnType<typeof windowsRegistration>, args: string[], input: AsyncIterable<Buffer>, terminal: boolean,
) {
  if (args.length !== 1 || !['set', 'remove'].includes(args[0]) || isServerMode()) throw Error('INVALID_REQUEST');
  const directory = desktopDataDir();
  const installation = TrustStore.installation(directory);
  if (args[0] === 'remove') {
    store.remove(installation);
    return;
  }
  const allowed = () => !runtimeEnv('SYNC_URL') && !runtimeEnv('SYNC_TOKEN') &&
    !existsSync(join(directory, 'sync-device.json')) && TrustStore.installation(directory) === installation;
  if (terminal || !allowed()) throw Error('UNAVAILABLE');
  const data = await readInput(input);
  try {
    const encoded = encodeRegistration(data, installation);
    try {
      if (!allowed()) throw Error('UNAVAILABLE');
      store.set(installation, encoded);
      const saved = store.read(installation);
      try {
        if (!saved?.equals(encoded)) throw Error('REGISTRATION_VERIFY_FAILED');
      } finally { saved?.fill(0); }
    } finally { encoded.fill(0); }
  } finally { data.fill(0); }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    await provisionWindows(windowsRegistration(), process.argv.slice(2), process.stdin, !!process.stdin.isTTY);
    console.log('Dovun phone registration updated. Open Dovun to check the connection settings.');
  } catch {
    console.error('Could not update the local Dovun phone registration. Check the Windows user, installation and input.');
    process.exitCode = 1;
  }
}
