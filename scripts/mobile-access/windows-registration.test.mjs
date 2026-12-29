// No access to the OS credential store. All registrations belong to disposable directories.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { encodeRegistration, readRegistration } from '../../server/src/mobile-access/endpoint.ts';
import { provisionWindows } from '../../server/src/mobile-access/provision-windows.ts';
import { TrustStore } from '../../server/src/mobile-access/trust-store.ts';
import { registrationLimit } from '../../server/src/mobile-access/windows-registration.ts';

const web = 'https://example.invalid/phone/mobile.html';
const input = changes => Buffer.from(JSON.stringify({ web, token: randomBytes(32).toString('hex'), ...changes }));

function isolated(t) {
  const directory = mkdtempSync(join(tmpdir(), 'dovun-endpoint-check-'));
  const previous = { ...process.env };
  Object.assign(process.env, { DOVUN_DATA_DIR: directory, DOVUN_SYNC_URL: '', DOVUN_SYNC_TOKEN: '', DOVUN_SERVER_MODE: '0' });
  t.after(() => {
    rmSync(directory, { recursive: true, force: true });
    for (const key of ['DOVUN_DATA_DIR', 'DOVUN_SYNC_URL', 'DOVUN_SYNC_TOKEN', 'DOVUN_SERVER_MODE']) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  const records = new Map();
  const store = {
    set: (id, value) => records.set(id, Buffer.from(value)),
    read: id => records.has(id) ? Buffer.from(records.get(id)) : undefined,
    remove: id => records.delete(id),
  };
  const id = TrustStore.installation(directory);
  const configure = (bytes, args = ['set'], terminal = false) =>
    provisionWindows(store, args, [bytes], terminal);
  return { directory, id, records, store, configure };
}

test('registration stays on one installation and subsequent checks see rotation and removal', async t => {
  const { id, directory, store, records, configure } = isolated(t);
  const first = input();
  await configure(first);
  assert.ok(first.every(value => !value));
  const lookup = () => readRegistration(store.read(id), id);
  const original = lookup();
  assert.equal(original?.web, web);
  assert.ok(original?.network.token);
  const second = join(directory, 'other');
  mkdirSync(second);
  const next = TrustStore.installation(second);
  assert.notEqual(id, next);
  const copy = store.read(id);
  assert.equal(readRegistration(copy, next), undefined);
  assert.ok(copy.every(value => !value));
  await configure(input());
  const rotated = lookup();
  assert.ok(rotated?.network.token && rotated.network.token !== original.network.token);
  records.set(id, Buffer.from('{bad-content'));
  assert.equal(lookup(), undefined);
  await configure(input());
  await configure(undefined, ['remove']);
  assert.equal(lookup(), undefined);
  assert.equal(records.size, 0);
});

test('only valid fixed HTTPS sites can be provisioned, with no data in errors', async t => {
  const { configure, records } = isolated(t);
  for (const changes of [
    { installation: 'other' }, { web: web + '#fragment' }, { web: web + '?tracking' }, { token: 'invalid' },
    { web: 'https://user:pass@example.invalid/phone/mobile.html' }, { web: web.replace('https:', 'http:') },
    { web: web.replace('/phone', '') }, { extraField: true }, { stun: 'https://example.invalid/' },
  ]) {
    await assert.rejects(configure(input(changes)), { message: 'INVALID_REGISTRATION' });
  }
  await assert.rejects(configure(Buffer.alloc(registrationLimit + 1)), { message: 'INVALID_REGISTRATION' });
  await assert.rejects(configure(input(), ['set', 'extra']), /INVALID_REQUEST/);
  await assert.rejects(configure(input(), ['set'], true), /UNAVAILABLE/);
  assert.equal(records.size, 0);
});

test('operator cannot configure a server, a bound profile or a directory changed mid-input', async t => {
  const { store, directory, configure, records } = isolated(t);
  process.env.DOVUN_SERVER_MODE = '1';
  await assert.rejects(configure(input()), /INVALID_REQUEST/);
  process.env.DOVUN_SERVER_MODE = '0';
  process.env.DOVUN_SYNC_URL = 'https://example.invalid';
  await assert.rejects(configure(input()), /UNAVAILABLE/);
  process.env.DOVUN_SYNC_URL = '';
  async function* changed() {
    yield input();
    writeFileSync(join(directory, 'sync-device.json'), '{}');
  }
  await assert.rejects(provisionWindows(store, ['set'], changed(), false), /UNAVAILABLE/);
  await assert.rejects(configure(input()), /UNAVAILABLE/);
  assert.equal(records.size, 0);
});

test('provisioning verifies readback, clears transient buffers and keeps malformed data out', async t => {
  const { id, store } = isolated(t);
  let copy;
  store.set = (_, bytes) => { copy = bytes; };
  const bytes = input();
  await assert.rejects(provisionWindows(store, ['set'], [bytes], false), /REGISTRATION_VERIFY_FAILED/);
  assert.ok(copy.every(value => !value) && bytes.every(value => !value));
  assert.throws(() => encodeRegistration(Buffer.from('{'), id), { message: 'INVALID_REGISTRATION' });
  for (const corrupt of [input({ installation: id, web: 'http://example.invalid/phone/mobile.html' }),
    input({ installation: id, token: 'x' }), Buffer.alloc(2049, 1)]) {
    assert.equal(readRegistration(corrupt, id), undefined);
    assert.ok(corrupt.every(value => !value));
  }
});
