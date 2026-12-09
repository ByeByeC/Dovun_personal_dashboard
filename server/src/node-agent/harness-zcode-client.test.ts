import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';

// Fixture only. It does not prove a signed-in Desktop login or a trusted Desktop host catalogue.
// The optional packaged account host is the legacy 4.0.0 build and must not be selected for follow-Mac.
const { accessMock, readFileMock, execFileMock } = vi.hoisted(() => ({
  accessMock: vi.fn(),
  readFileMock: vi.fn(),
  execFileMock: vi.fn(),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, access: accessMock as typeof actual.access, readFile: readFileMock as typeof actual.readFile };
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: execFileMock as unknown as typeof actual.execFile };
});

import { resolveZCodeFollowMac } from './harness-zcode-client.js';

const root = '/fixture/ZCode-4.1.2.app/Contents';
const stockScript = resolve(root, 'Resources/glm/zcode.cjs');
const helper = resolve(root, 'Frameworks/ZCode Helper.app/Contents/MacOS/ZCode Helper');
const builtIn = resolve(root, 'Resources/config/provider/zcode-builtin.json');
const plist = resolve(root, 'Info.plist');
const packagedDir = fileURLToPath(new URL('../../zcode-account-host/', import.meta.url));
const packagedHost = resolve(packagedDir, 'zcode.cjs');

function installFixtureAccess() {
  const allowed = new Set([stockScript, helper, builtIn]);
  accessMock.mockReset();
  readFileMock.mockReset();
  execFileMock.mockReset();
  accessMock.mockImplementation(async (path: unknown) => {
    if (!allowed.has(String(path))) throw new Error('fixture access denied: ' + String(path));
  });
  readFileMock.mockImplementation(async () => {
    throw new Error('follow-mac must not read account files');
  });
  execFileMock.mockImplementation((file: unknown, args: unknown, options: unknown, callback?: unknown) => {
    const done = (typeof options === 'function' ? options : callback) as ((error: Error | null, stdout?: string) => void) | undefined;
    const list = Array.isArray(args) ? args.map(String) : [];
    if (file === '/usr/bin/plutil' && list.at(-1) === plist) done?.(null, '4.1.2\n');
    else done?.(new Error('unexpected exec ' + String(file)), '');
  });
}

async function withEnv(values: Record<string, string | undefined>, run: () => Promise<void>) {
  const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

it('follows the installed 4.1.2 stock app and drops inherited Dovun account-host paths', async () => {
  installFixtureAccess();
  await withEnv({
    DOVUN_ZCODE_BIN: packagedHost,
    DOVUN_ZCODE_ACCOUNT_HOST_DIR: packagedDir,
    DOVUN_ZCODE_BUNDLED_CLI: packagedHost,
    ZCODE_CREDENTIALS_FILE: '/opt/zcode-account-host/credentials.json',
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: '/opt/dovun-account/provider_config.json',
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: '/opt/zcode-account-host/zcode-builtin.json',
    ZCODE_DATA_BASE_DIR: '/fixture/home',
  }, async () => {
    const resolved = await resolveZCodeFollowMac([root]);
    expect(resolved.script).toBe(stockScript);
    expect(resolved.script).not.toContain('zcode-account-host');
    expect(resolved.node).toBe(helper);
    expect(resolved.route).toBe('stock-native');
    expect(resolved.accountHost).toBe(false);
    expect(resolved.installedVersion).toBe('4.1.2');
    expect(resolved.installedVersion).not.toBe('4.0.0');
    expect(resolved.home).toBe('/fixture/home');
    expect(resolved.env.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(resolved.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).toBe(builtIn);
    expect(resolved.env.DOVUN_ZCODE_BUNDLED_CLI).toBeUndefined();
    expect(resolved.env.ZCODE_CREDENTIALS_FILE).toBeUndefined();
    expect(resolved.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE).toBe('/fixture/home/.zcode/v2/provider_config.json');
    expect(readFileMock).not.toHaveBeenCalled();
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });
});

it('keeps unrelated credential and provider paths while still refusing the packaged 4.0 host', async () => {
  installFixtureAccess();
  await withEnv({
    DOVUN_ZCODE_BIN: packagedHost,
    DOVUN_ZCODE_ACCOUNT_HOST_DIR: packagedDir,
    DOVUN_ZCODE_BUNDLED_CLI: packagedHost,
    ZCODE_CREDENTIALS_FILE: '/fixture/home/.zcode/v2/credentials.json',
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: '/fixture/custom/provider_config.json',
    ZCODE_DATA_BASE_DIR: '/fixture/home',
  }, async () => {
    const resolved = await resolveZCodeFollowMac([root]);
    expect(resolved.script).toBe(stockScript);
    expect(resolved.accountHost).toBe(false);
    expect(resolved.installedVersion).toBe('4.1.2');
    expect(resolved.env.ZCODE_CREDENTIALS_FILE).toBe('/fixture/home/.zcode/v2/credentials.json');
    expect(resolved.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE).toBe('/fixture/custom/provider_config.json');
    expect(resolved.env.DOVUN_ZCODE_BUNDLED_CLI).toBeUndefined();
    expect(readFileMock).not.toHaveBeenCalled();
  });
});
