import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { assertPrivateFile, checkWindowsGrants } from './private-file.mjs';

it('checks a private file in a temporary directory with spaces and brackets', () => {
  const root = mkdtempSync(join(tmpdir(), 'dovun-private-'));
  const file = join(root, '测试 [1].txt');
  try {
    writeFileSync(file, 'test', { mode: 0o600 });
    assertPrivateFile(file);
    if (process.platform !== 'win32') {
      chmodSync(file, 0o644);
      expect(() => assertPrivateFile(file)).toThrow();
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('checks the Windows policy independently of host file mode', () => {
  const current = 'S-1-5-21-1-2-3-1001';
  const grants = [current, 'S-1-5-18', 'S-1-5-32-544'].map(sid => ({ sid, rights: 2032127 }));
  const acl = { current, owner: current, grants };
  checkWindowsGrants(acl);
  const everyone = 'S-1-1-0';
  for (const rights of [1, 2, 4, 65536, 262144, 524288, 0x10000000, 0x80000000]) {
    assert.throws(() => checkWindowsGrants({ ...acl, grants: [...grants, { sid: everyone, rights }] }));
  }
  assert.throws(() => checkWindowsGrants({ ...acl, owner: everyone }));
  assert.throws(() => checkWindowsGrants({ ...acl, grants: grants.slice(1) }));
  assert.throws(() => checkWindowsGrants({ ...acl, grants: [{ sid: current, rights: 1 }] }));
});
