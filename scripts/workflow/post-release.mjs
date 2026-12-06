import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const i18nPath = fileURLToPath(new URL('../i18n-check.mjs', import.meta.url));

function runI18n() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [i18nPath], { cwd: root, stdio: 'inherit', shell: false });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve({ exitCode: code });
      else reject(new Error('i18n:check exited with ' + (signal ?? code)));
    });
  });
}

export function createPostRelease({ i18n = runI18n } = {}) {
  return {
    id: 'post_release',
    version: 1,
    nodes: [{ id: 'i18n', run: i18n }],
  };
}
