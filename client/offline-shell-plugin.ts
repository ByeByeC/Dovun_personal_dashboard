import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Plugin } from 'vite';

export function offlineShell(): Plugin {
  return {
    name: 'dovun-offline-shell', enforce: 'post', apply: 'build',
    // Hash the final chunks after Vite has populated dynamic import paths.
    generateBundle: { order: 'post', handler(_options, bundle) {
      const assets = ['/index.html', ...Object.keys(bundle).filter(name => /\.(?:js|css|woff2?|ttf|svg|png|ico)$/.test(name)).map(name => `/${name}`)];
      const integrity = assets.map(path => {
        const file = bundle[path.slice(1)];
        return 'sha256-' + createHash('sha256').update(file.type === 'asset' ? file.source : file.code).digest('base64');
      });
      const version = createHash('sha256').update(JSON.stringify([assets, integrity])).digest('hex').slice(0, 16);
      const worker = readFileSync(new URL('./offline-worker.js', import.meta.url), 'utf8');
      this.emitFile({ type: 'asset', fileName: 'offline-worker.js', source: `const SHELL = ${JSON.stringify('dovun-shell-' + version)};\nconst ASSETS = ${JSON.stringify(assets)};\nconst INTEGRITY = ${JSON.stringify(integrity)};\n${worker}` });
    } },
  };
}
