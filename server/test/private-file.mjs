import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { accessSync, constants, lstatSync } from 'node:fs';
import { join } from 'node:path';

// Windows stat() does not model separate owner/group/other permissions.
// Collect only authorization metadata from the disposable test file. Never
// interpolate the path into PowerShell or read/print the file contents.
const aclScript = `
$ErrorActionPreference = 'Stop'
$sidType = [System.Security.Principal.SecurityIdentifier]
$current = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$acl = Get-Acl -LiteralPath $env:DOVUN_TEST_ACL_FILE
$grants = @(foreach ($ace in $acl.GetAccessRules($true, $true, $sidType)) {
  if ($ace.AccessControlType -ne 'Allow' -or ($ace.PropagationFlags -band 2)) { continue }
  [pscustomobject]@{ sid = $ace.IdentityReference.Value; rights = [int]$ace.FileSystemRights }
})
[pscustomobject]@{ current = $current; owner = $acl.GetOwner($sidType).Value; grants = $grants } | ConvertTo-Json -Depth 3 -Compress
`;

// FileSystemRights, plus generic access bits that may not yet be expanded.
const readWrite = 0x01 | 0x02;
const dataAccess = readWrite | 0x04; // AppendData
const control = 0x10000 | 0x40000 | 0x80000; // Delete, ChangePermissions, TakeOwnership
const generic = 0xf0000000;

export function checkWindowsGrants({ current, owner, grants }) {
  assert.ok(typeof current === 'string' && current.startsWith('S-1-') && Array.isArray(grants));
  // System and the local Administrators group can manage a user profile.
  const trusted = new Set([current, 'S-1-5-18', 'S-1-5-32-544']);
  assert.ok(trusted.has(owner), 'Unexpected owner for a private file');
  assert.ok(grants.some(rule => rule.sid === current && (rule.rights & readWrite) === readWrite),
    'The user needs read and write access');
  for (const { sid, rights } of grants) {
    assert.ok(typeof sid === 'string' && Number.isInteger(rights));
    if (!trusted.has(sid)) assert.equal(rights & (dataAccess | control | generic), 0, 'Private file has a wider grant');
  }
}

export function assertPrivateFile(file) {
  const info = lstatSync(file);
  assert.ok(info.isFile() && !info.isSymbolicLink());
  if (process.platform !== 'win32') return assert.equal(info.mode & 0o777, 0o600);
  accessSync(file, constants.R_OK | constants.W_OK);
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const metadata = execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', aclScript], {
    env: { ...process.env, DOVUN_TEST_ACL_FILE: file }, windowsHide: true,
    encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  checkWindowsGrants(JSON.parse(metadata));
}
