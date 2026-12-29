// node --import tsx --test scripts/mobile-access/endpoint.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { mobileEndpoint } from '../../server/src/mobile-access/endpoint.ts';
import { TrustStore } from '../../server/src/mobile-access/trust-store.ts';

test('registration is private, tied to one data directory, and never sourced from a Hub', { skip: !process.getuid }, t => {
  const home = mkdtempSync(join(tmpdir(), 'phone-install-'));
  const original = { ...process.env };
  t.after(() => {
    for (const key of ['HOME', 'DOVUN_DATA_DIR', 'DOVUN_MOBILE_WEB_URL', 'DOVUN_SYNC_URL']) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    rmSync(home, { recursive: true, force: true });
  });
  const data = join(home, 'data');
  const dir = join(home, '.config', 'dovun');
  const file = join(dir, 'mobile-endpoint.json');
  const web = 'https://example.invalid/phone/mobile.html';
  mkdirSync(dir, { recursive: true });
  mkdirSync(data);
  Object.assign(process.env, { HOME: home, DOVUN_DATA_DIR: data, DOVUN_MOBILE_WEB_URL: '', DOVUN_SYNC_URL: web });
  const check = () => mobileEndpoint()?.web;
  assert.equal(check(), undefined);
  const config = { web, installation: TrustStore.installation(data), token: randomBytes(32).toString('hex') };
  const save = changes => writeFileSync(file, JSON.stringify({ ...config, ...changes }), { mode: 0o600 });
  for (const patch of [{ installation: 'other' }, { token: 'invalid' }, { web: web + '?a' },
    { web: web.replace('https', 'http') }, { web: web.replace('/phone/', '/') }, { extra: true }]) {
    save(patch);
    assert.equal(check(), undefined);
  }
  save({});
  assert.equal(check(), web);
  chmodSync(file, 0o644);
  assert.equal(check(), undefined);
  chmodSync(file, 0o600);
  const copy = join(dir, 'alias');
  linkSync(file, copy);
  assert.equal(check(), undefined);
  rmSync(file);
  symlinkSync(copy, file);
  assert.equal(check(), undefined);
  rmSync(file);
  save({});
  assert.equal(check(), web);
  process.env.DOVUN_MOBILE_WEB_URL = web;
  assert.equal(check(), undefined);
  process.env.DOVUN_MOBILE_WEB_URL = 'http://127.0.0.1:1234/mobile.html';
  assert.deepEqual(mobileEndpoint(), { web: process.env.DOVUN_MOBILE_WEB_URL });
});

test('fresh packaged profile is offline until enabled, and its automatic route survives only on that profile',
  { skip: !process.getuid }, async t => {
    const home = mkdtempSync(join(tmpdir(), 'phone-auto-'));
    const data = join(home, 'local');
    const config = join(home, '.config/dovun/mobile-endpoint.json');
    mkdirSync(data);
    const vars = { HOME: home, DOVUN_DATA_DIR: data, DOVUN_SERVER_MODE: '0', DOVUN_PACKAGED: '1',
      DOVUN_SYNC_URL: '', DOVUN_SYNC_TOKEN: '', DOVUN_MOBILE_WEB_URL: '', DOVUN_MOBILE_AUTO: '',
      DOVUN_MOBILE_TEST_ORIGIN: '', DOVUN_PAIRED_WEB: '' };
    const old = { ...process.env };
    t.after(() => {
      for (const k of Object.keys(vars)) {
        if (old[k] === undefined) delete process.env[k];
        else process.env[k] = old[k];
      }
      rmSync(home, { recursive: true, force: true });
    });
    Object.assign(process.env, vars);
    assert.deepEqual(mobileEndpoint(), { web: 'https://wwa.cby.red/phone/mobile.html', automatic: true });
    const { existsSync } = await import('node:fs');
    const workspace = randomBytes(32).toString('hex');
    const first = await TrustStore.load(data, workspace, true);
    assert.ok(!first.enabled && !existsSync(config) && !existsSync(TrustStore.path(data)));
    first.commit({ enabled: true });
    const next = await TrustStore.load(data, workspace, true);
    assert.ok(next.enabled && next.routingKey && first.routingKey === next.routingKey);
    await assert.rejects(TrustStore.load(data, workspace), /IDENTITY_CHANGED/);
    await assert.rejects(TrustStore.load(data, randomBytes(32).toString('hex'), true), /IDENTITY_CHANGED/);
    const other = join(home, 'other');
    mkdirSync(other);
    const second = await TrustStore.load(other, workspace, true);
    assert.ok(second.routingKey && second.routingKey !== next.routingKey);
    for (const [key, value] of Object.entries({ DOVUN_SERVER_MODE: '1', DOVUN_PACKAGED: '0', DOVUN_SYNC_URL: 'https://private.invalid',
      DOVUN_SYNC_TOKEN: 'set', DOVUN_MOBILE_AUTO: '0', DOVUN_MOBILE_TEST_ORIGIN: 'https://not-local.invalid' })) {
      process.env[key] = value;
      assert.equal(mobileEndpoint(), undefined);
      Object.assign(process.env, vars);
    }
    mkdirSync(join(home, '.config/dovun'), { recursive: true });
    writeFileSync(config, '{}', { mode: 0o600 });
    assert.equal(mobileEndpoint(), undefined);
    rmSync(config);
    symlinkSync(join(home, 'missing'), config);
    assert.equal(mobileEndpoint(), undefined);
  });
