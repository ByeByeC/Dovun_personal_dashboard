import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const root = fileURLToPath(new URL('../client/', import.meta.url));

// The classic script must run before fetching React. Authorize only its exact build-time text.
function restrictSources(html) {
  const script = html.match(/<script>([\s\S]+?)<\/script>/)?.[1];
  if (!script) throw Error('Missing mobile fragment handler');
  const digest = createHash('sha256').update(script).digest('base64');
  const policy = "default-src 'none'; script-src 'self' 'sha256-" + digest
    + "'; style-src 'self'; img-src 'self' data:; connect-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'";
  return html.replace('<head>', '<head>\n    <meta http-equiv="Content-Security-Policy" content="' + policy + '" />');
}

export async function buildMobileWeb(outDir = resolve(root, 'dist-mobile')) {
  // Never copy the desktop manifest, development pages or the private workspace worker.
  const bundle = await build({
    root, configFile: false, envFile: false, publicDir: false, base: './',
    plugins: [react(), tailwindcss(), { name: 'mobile-policy', transformIndexHtml: restrictSources }],
    resolve: { alias: { '@': resolve(root, 'src') } },
    build: {
      outDir: resolve(outDir), emptyOutDir: false, copyPublicDir: false, modulePreload: false,
      rollupOptions: { input: resolve(root, 'mobile.html') },
    },
  });
  // Only this build's emitted files are eligible. The output folder can contain
  // old releases or unrelated files and is deliberately never enumerated.
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const files = bundle.output.map(file => {
    if (!/^(mobile\.html|assets\/[a-zA-Z0-9._-]+\.(css|js|svg))$/.test(file.fileName)) {
      throw Error('Unexpected file in the mobile build');
    }
    return [file.fileName, hash(file.type === 'asset' ? file.source : file.code)];
  });
  if (!files.some(([file]) => file === 'mobile.html')) throw Error('Missing mobile entry');
  const worker = await readFile(resolve(root, 'src/mobile/shell-worker.js'), 'utf8');
  const manifest = JSON.stringify(files.sort(([a], [b]) => a.localeCompare(b)));
  const version = hash(manifest + worker);
  await writeFile(resolve(outDir, 'mobile-shell.js'),
    'const MOBILE_BUILD = "' + version + '";\nconst MOBILE_FILES = ' + manifest + ';\n' + worker);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--outDir' || !args[1])) {
    throw Error('Usage: node scripts/build-mobile-web.mjs [--outDir directory]');
  }
  await buildMobileWeb(args[1]);
}
