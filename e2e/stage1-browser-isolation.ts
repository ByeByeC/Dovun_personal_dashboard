// Shared loopback-only browser runtime for the stage 1 baseline acceptance.
// It mirrors the verified stage 6 entry (e3a904b): native browser sandbox,
// disposable HOME/TMPDIR/XDG, a deny-only proxy for anything off loopback,
// and a DNS blackhole for everything except 127.0.0.1.
import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

export function isolatedBrowserRuntime(databaseFile: string) {
  const root = process.cwd();
  const home = resolve(root, 'test-results', `stage1-browser-home-${databaseFile}`);
  rmSync(home, { recursive: true, force: true });
  for (const directory of ['tmp', 'config', 'cache']) {
    mkdirSync(join(home, directory), { recursive: true, mode: 0o700 });
  }
  return {
    home,
    env: {
      ...process.env,
      HOME: home,
      TMPDIR: join(home, 'tmp'),
      XDG_CONFIG_HOME: join(home, 'config'),
      XDG_CACHE_HOME: join(home, 'cache'),
    },
  };
}

export function loopbackProxy(port: string | number) {
  return { server: `http://127.0.0.1:${port}`, bypass: '127.0.0.1,localhost' };
}

export const isolatedChromiumArgs = [
  '--disable-background-networking', '--disable-component-update', '--disable-sync',
  '--disable-default-apps', '--no-first-run', '--no-default-browser-check',
  '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  '--disable-features=OptimizationHints,MediaRouter',
];

export function chromiumLaunchOptions(env: NodeJS.ProcessEnv) {
  return { chromiumSandbox: true, args: isolatedChromiumArgs, env };
}

export function refuseSyncCredentials() {
  if (process.env.DOVUN_SYNC_URL || process.env.DOVUN_SYNC_TOKEN) {
    throw new Error('Stage 1 baseline acceptance refuses a shell with Dovun sync credentials');
  }
}
