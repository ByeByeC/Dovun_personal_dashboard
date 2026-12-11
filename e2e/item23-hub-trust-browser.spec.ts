import { spawn, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { expect, test, type BrowserContext } from '@playwright/test';

// Real Chromium context, real cookie/CSRF owner session and the paired-device relay. The Hub
// itself is an isolated loopback process with a temporary SQLite file. No Dovun production
// service or user credential is used.
let hub: ChildProcess | undefined;
let base = '';
let session = '';
let csrf = '';
let deviceToken = '';
const workspaceId = 'browser-hub-scope';

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    privateKey,
  };
}

test.beforeAll(async () => {
  hub = spawn(process.execPath, ['--import', 'tsx', require('node:path').join(process.cwd(), 'e2e/hub-trust-fixture.mjs')], {
    cwd: process.cwd(),
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const line = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Hub trust fixture did not start')), 30_000);
    let buffer = '';
    hub!.stdout!.on('data', (chunk) => {
      buffer += String(chunk);
      for (const row of buffer.split('\n')) {
        if (!row.startsWith('{"port"')) continue;
        clearTimeout(timer);
        resolve(row);
        return;
      }
    });
    hub!.once('exit', (code) => { clearTimeout(timer); reject(new Error('Hub trust fixture exited: ' + code)); });
  });
  const info = JSON.parse(line) as { port: number; session: string; csrf: string; token: string };
  base = 'http://127.0.0.1:' + info.port;
  session = info.session;
  csrf = info.csrf;
  deviceToken = info.token;
});

test.afterAll(async () => {
  if (!hub) return;
  hub.kill('SIGTERM');
  await Promise.race([once(hub, 'exit'), new Promise((resolve) => setTimeout(resolve, 5_000))]);
});

async function ownerContext(context: BrowserContext) {
  await context.addCookies([{ name: 'dovun_session', value: session, domain: '127.0.0.1', path: '/' }]);
  return context.request;
}

test('browser owner approves, replaces and revokes the desktop dispatch trust', async ({ browser }) => {
  const context = await browser.newContext();
  const request = await ownerContext(context);
  const device = keyPair();
  const replacement = keyPair();
  const deviceHeaders = { authorization: 'Bearer ' + deviceToken, 'x-dovun-workspace-id': workspaceId };
  const ownerHeaders = { 'x-csrf-token': csrf };

  const pending = await context.request.post(base + '/api/v1/sync/relay/api/v1/work-dispatch-authority/desktop-trust', {
    headers: deviceHeaders, data: { publicKey: device.publicKey },
  });
  expect(pending.status()).toBe(200);
  const pendingBody = await pending.json();
  expect(pendingBody.data).toMatchObject({ workspaceId, state: 'pending' });
  const firstId = pendingBody.data.id as string;

  const listed = await request.get(base + '/api/v1/work-dispatch-authority/desktop-trusts?workspaceId=' + workspaceId);
  expect(listed.status()).toBe(200);
  expect((await listed.json()).data).toMatchObject([{ id: firstId, state: 'pending' }]);

  const noCsrf = await context.request.post(base + '/api/v1/work-dispatch-authority/desktop-trusts/' + firstId + '/approve', {
    data: { workspaceId },
  });
  expect(noCsrf.status()).toBe(403);
  const wrongWorkspace = await context.request.post(base + '/api/v1/work-dispatch-authority/desktop-trusts/' + firstId + '/approve', {
    headers: ownerHeaders, data: { workspaceId: 'other-scope' },
  });
  expect(wrongWorkspace.status()).toBe(409);
  const approved = await context.request.post(base + '/api/v1/work-dispatch-authority/desktop-trusts/' + firstId + '/approve', {
    headers: ownerHeaders, data: { workspaceId },
  });
  expect(approved.status()).toBe(200);
  expect((await approved.json()).data).toMatchObject({ id: firstId, state: 'active', ownerId: 'local-owner', revision: 2 });

  const second = await context.request.post(base + '/api/v1/sync/relay/api/v1/work-dispatch-authority/desktop-trust', {
    headers: deviceHeaders, data: { publicKey: replacement.publicKey },
  });
  expect(second.status()).toBe(200);
  const secondId = (await second.json()).data.id as string;
  const replaced = await context.request.post(base + '/api/v1/work-dispatch-authority/desktop-trusts/' + secondId + '/approve', {
    headers: ownerHeaders, data: { workspaceId },
  });
  expect(replaced.status()).toBe(200);
  expect((await replaced.json()).data).toMatchObject({ id: secondId, state: 'active', revision: 2 });
  const afterReplace = (await (await request.get(base + '/api/v1/work-dispatch-authority/desktop-trusts?workspaceId=' + workspaceId)).json()).data as Array<{ id: string; state: string; revision: number }>;
  expect(afterReplace.find((row) => row.id === firstId)).toMatchObject({ state: 'revoked' });
  expect(afterReplace.filter((row) => row.state === 'active').map((row) => row.id)).toEqual([secondId]);

  const revoked = await context.request.post(base + '/api/v1/work-dispatch-authority/desktop-trusts/' + secondId + '/revoke', {
    headers: ownerHeaders, data: { workspaceId },
  });
  expect(revoked.status()).toBe(200);
  expect((await revoked.json()).data).toMatchObject({ id: secondId, state: 'revoked', revision: 3 });
  const finalRows = (await (await request.get(base + '/api/v1/work-dispatch-authority/desktop-trusts?workspaceId=' + workspaceId)).json()).data as Array<{ state: string }>;
  expect(finalRows.filter((row) => row.state === 'active')).toEqual([]);

  await test.info().attach('browser-owner-trust', { body: JSON.stringify({
    workspaceId, firstId, secondId, finalStates: finalRows.map((row) => row.state),
    steps: ['pending', 'list', 'csrf-rejected', 'workspace-rejected', 'approved', 'replacement-approved', 'old-revoked', 'revoked'],
  }, null, 2), contentType: 'application/json' });
  await context.close();
});
