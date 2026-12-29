// Opt-in only, in a disposable Windows x64 test account. Use resources from
// a verified build, with no pre-existing Dovun data. Never contacts a relay.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { verifyDesktopNode } from '../desktop-runtime.mjs';

assert.ok(process.platform === 'win32' && process.arch === 'x64', '需要 Windows x64 实机环境');
assert.ok(process.argv.length === 4 && process.argv[2] === '--disposable' && isAbsolute(process.argv[3]),
  '仅在隔离测试账户运行 windows-registration-check.mjs --disposable <已核验的资源目录绝对路径>');
const root = realpathSync(process.argv[3]);
const node = join(root, 'node.exe'), server = join(root, 'server');
verifyDesktopNode(node, 'win32-x64');

const scratch = mkdtempSync(join(tmpdir(), 'dovun-reg-'));
const first = join(scratch, 'first'), second = join(scratch, 'second');
const entry = join(server, 'dist/mobile-access/provision-windows.js');
function run(directory, args, input, expect = 0) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(DOVUN_|WWA_|NODE_|DATABASE_URL$)/i.test(key)));
  Object.assign(env, { DOVUN_PACKAGED: '1', DOVUN_SERVER_MODE: '0', DOVUN_DATA_DIR: directory });
  const result = spawnSync(node, args, { env, cwd: server, input, timeout: 15000, windowsHide: true });
  // Do not print child output, including on failure.
  assert.equal(result.status, expect, '子进程检查失败，请核实包内模块和当前 Windows 测试账户');
  return result.stdout.toString().trim();
}
function check(directory, input = Buffer.alloc(0)) {
  const probe = [
    "import { readFileSync } from 'node:fs';",
    "import { mobileEndpoint } from './dist/mobile-access/endpoint.js';",
    "import { windowsRegistration } from './dist/mobile-access/windows-registration.js';",
    "windowsRegistration();",
    "const expected = readFileSync(0, 'utf8');",
    "const actual = mobileEndpoint();",
    "if (!expected ? actual !== undefined : actual?.web !== JSON.parse(expected).web ||",
    "    actual?.network?.token !== JSON.parse(expected).token) process.exit(1);",
    "console.log('OK');",
  ].join('\n');
  assert.ok(run(directory, ['--input-type=module', '--eval', probe], input) === 'OK');
}

const sample = () => Buffer.from(JSON.stringify({
  web: 'https://example.invalid/phone/mobile.html', token: randomBytes(32).toString('hex'),
}));
let attempted = false;
try {
  mkdirSync(first);
  mkdirSync(second);
  check(first);
  check(second);
  for (let i = 0; i < 2; i++) {
    const input = sample();
    try {
      attempted = true;
      run(first, [entry, 'set'], input);
      check(first, input);
      check(second);
      run(first, [entry, 'set'], Buffer.from('{}'), 1);
      check(first, input);
    } finally { input.fill(0); }
  }
} finally {
  if (attempted) {
    // Keep the temporary directory for targeted cleanup if removal fails.
    run(first, [entry, 'remove'], Buffer.alloc(0));
    check(first);
  }
  rmSync(scratch, { recursive: true, force: true });
}
console.log('PASS Windows x64 bundled registration, independent processes, isolation, rotation, invalid input and removal');
