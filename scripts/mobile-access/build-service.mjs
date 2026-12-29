// Build in a clean checkout. Output is a standalone Node 20+ service.
// No remote dependencies, desktop credentials or workspace files in the release.
import { build } from 'esbuild';
import { mkdir, copyFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { buildMobileWeb } from '../build-mobile-web.mjs';

if (process.argv.length !== 3) throw Error('Expected an unused output directory');
const out = resolve(process.argv[2]);
await mkdir(out);
await buildMobileWeb(join(out, 'static'));
const shell = 'client/src/mobile/shell-worker.js';
await mkdir(join(out, 'client/src/mobile'), { recursive: true });
await copyFile(new URL('../../' + shell, import.meta.url), join(out, shell));
const built = await build({
  entryPoints: [join(import.meta.dirname, 'phone-service.mjs')], format: 'esm', platform: 'node',
  target: 'node20', bundle: true, outfile: join(out, 'scripts/mobile-access/phone-service.mjs'),
  banner: { js: "import {createRequire as moduleRequire} from 'node:module';const require=moduleRequire(import.meta.url);" },
  metafile: true, define: { 'process.env.WS_NO_BUFFER_UTIL': 'true', 'process.env.WS_NO_UTF_8_VALIDATE': 'true' },
});
const sources = Object.keys(built.metafile.inputs);
if (sources.some(file => /prisma|desktop-write|desktop-read|desktop-harness|express\//.test(file))) {
  throw Error('Unexpected application dependency in phone service');
}
await writeFile(join(out, 'inputs.txt'), sources.sort().join('\n') + '\n');
