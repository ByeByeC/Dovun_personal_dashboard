import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { createOwnerBootstrapToken, registerDesktopLogin } from './application/security.js';
import { isDesktopPackage, isServerMode } from './application/desktop-paths.js';

// The parent owns stdin. Only the non-secret correlation number goes to stdout.
// Never accept a ticket over a public endpoint, from a URL, or from a CLI argument.
export function connectDesktopLogin(input: Readable, output: Writable) {
  if (!isDesktopPackage() || isServerMode()) return;
  let last = 0;
  const lines = createInterface({ input, terminal: false });
  lines.on('line', line => {
    const match = /^dovun-login ([1-9]\d{0,14}) ([0-9a-f]{64})$/.exec(line);
    if (!match || Number(match[1]) <= last) return;
    last = Number(match[1]);
    if (registerDesktopLogin(match[2])) output.write('dovun-login-ready ' + match[1] + '\n');
  });
  return lines;
}

// Browser-only source development has no trusted parent. Keep its single-use link out of logs.
export function developmentLoginFile(origin: string) {
  if (isServerMode() || isDesktopPackage()) throw Error('Development login unavailable');
  const folder = mkdtempSync(join(tmpdir(), 'dovun-login-'));
  const file = join(folder, 'workspace.txt');
  const cleanup = () => rmSync(folder, { recursive: true, force: true });
  process.once('exit', cleanup);
  setTimeout(() => { process.off('exit', cleanup); cleanup(); }, 10 * 60_000).unref();
  writeFileSync(file, new URL('/#owner-token=' + createOwnerBootstrapToken(), origin).href + '\n', { mode: 0o600, flag: 'wx' });
  return file;
}
