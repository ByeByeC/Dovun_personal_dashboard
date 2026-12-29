// node --import tsx scripts/mobile-access/upgrade-check.mjs [--permissions]
// Only the child ever imports Dovun runtime modules, with cwd, HOME and data under a disposable root.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { withDesktopSample } from '../../server/test/fixtures/desktop-upgrade.mjs';

const entry = fileURLToPath(import.meta.url);
const token = () => randomBytes(32).toString('hex');
const loader = import.meta.resolve('tsx');

function run({ env }, action, input) {
  execFileSync(process.execPath, ['--import', loader, entry, action], {
    env: { ...env, DOVUN_PACKAGED: '1' }, input, cwd: env.HOME, timeout: 60_000, stdio: ['pipe', 'pipe', 'pipe'],
  });
}

async function exerciseSamples() {
  const expected = JSON.parse(readFileSync(new URL('../../server/test/fixtures/desktop-upgrade-baseline.json', import.meta.url), 'utf8'));
  for (const profile of ['empty', 'documents', 'hub', 'executor']) {
    await withDesktopSample(profile, async sample => {
      const baseline = sample.inspect();
      assert.deepEqual(baseline.summary, expected[profile]);
      sample.upgrade();
      const migrated = sample.inspect();
      assert.deepEqual(migrated.summary, expected[profile]);
      assert.ok(migrated.witness === baseline.witness);
      if (profile === 'documents') run(sample, 'history');
      const before = sample.inspect();
      assert.equal(before.summary.imports, profile === 'documents' ? 1 : 0);
      run(sample, profile);
      const after = sample.inspect();
      assert.deepEqual(after.summary, { ...before.summary, localIdentity: true });
      if (profile !== 'empty') assert.ok(after.witness === before.witness, 'Workspace changed while pairing');
      else assert.equal(before.summary.localIdentity, false);
      console.log(JSON.stringify({
        profile, result: profile === 'hub' ? 'hub-denied' : 'paired',
        existingIdentityPreserved: profile !== 'empty', initialIdentityCreated: profile === 'empty',
        ...after.summary,
      }));
      if (profile !== 'documents') return;
      run(sample, 'legacy-web');
      const snapshot = readFileSync(join(sample.env.HOME, 'trial.zip'));
      await withDesktopSample('empty', async target => {
        run(target, 'stage', snapshot);
        run(target, 'fresh-restore');
        const restored = target.inspect();
        assert.deepEqual(restored.summary, after.summary);
        assert.ok(restored.witness === after.witness);
      });
      await withDesktopSample('empty', async target => {
        run(target, 'empty');
        run(target, 'stage', snapshot);
        run(target, 'foreign-restore');
        assert.ok(target.inspect().witness === after.witness);
      });
      run(sample, 'identity-change');
      run(sample, 'bind');
      console.log(JSON.stringify({
        restoredData: true, noTrustInSnapshot: true, copiedDirectoryDenied: true,
        mismatchedWorkspaceDenied: true, hubBindingStopsAccess: true, legacySessionRequests: true,
      }));
    });
  }
}

// The authority sees an in-memory ordered channel. Signatures, approval, persistence
// and task reads use the application implementation. Transport has a separate check.
async function pair(store, url, expectedTasks, trust) {
  const { MobileAuthority } = await import('../../server/src/mobile-access/authority.ts');
  const { digest, identify, generateIdentity, confirmationCode } = await import('../../server/src/mobile-access/handshake.ts');
  const { readMobileFrame } = await import('../../server/src/mobile-access/desktop-read.ts');
  let open, receive, rooms, closed = false;
  const auth = new MobileAuthority(store, url, (_url, accept) => {
    open = accept;
    return { update(next) { rooms = next; }, close() { rooms = []; } };
  }, async () => true, readMobileFrame);
  const messages = [];
  async function exchange(text) {
    receive(text);
    const deadline = Date.now() + 3000;
    while (!messages.length && !closed && Date.now() < deadline) await tick();
    await tick();
    if (closed || !messages.length) throw Error('Missing pairing response');
    return messages.shift();
  }
  try {
    const invitation = (await auth.act({ op: 'invite' })).invite;
    const secret = new URL(invitation.url).hash.slice('#invite='.length);
    const room = await digest(secret);
    const binding = token() + '.' + token();
    assert.ok(rooms.includes(room));
    open(room, {
      binding, onMessage(fn) { receive = fn; }, onClose() {},
      send(text) { messages.push(JSON.parse(text)); }, close() { closed = true; },
    });
    const hello = await exchange('hello.v1');
    const ctx = { room, secret, binding };
    const answer = await identify(ctx, hello, await generateIdentity(false));
    assert.equal((await exchange(JSON.stringify(answer))).op, 'confirm');
    const pending = auth.status().invite;
    assert.ok(pending.code === await confirmationCode(ctx, hello, answer.browser));
    await auth.act({ op: 'approve', claimId: pending.claimId, lists: ['inbox'] });
    assert.equal(messages.shift().op, 'granted');
    const reply = await exchange(JSON.stringify({ v: 1, requestId: randomUUID(), op: 'tasks.list', listId: 'inbox' }));
    assert.equal(reply.op, 'tasks.page');
    assert.equal(reply.tasks.length, expectedTasks);
    assert.ok(!JSON.stringify(reply).includes('交接文档') && !JSON.stringify(reply).includes('保留这条备注'));
    assert.ok(!readFileSync(trust, 'utf8').includes(secret));
  } finally {
    auth.close();
  }
  assert.ok(closed);
}

async function child(action) {
  const root = process.cwd();
  const data = join(root, 'Application Support', 'dovun');
  if (!basename(root).startsWith('dovun-upgrade-') || process.env.HOME !== root ||
      process.env.DOVUN_DATA_DIR !== data || process.env.DOVUN_PACKAGED !== '1' ||
      process.env.DATABASE_URL !== 'file:' + join(data, 'dovun.db').replaceAll('\\', '/')) {
    throw Error('Only temporary upgrade fixtures are accepted');
  }
  const { default: express } = await import('express');
  const { default: JSZip } = await import('jszip');
  const { attachSignalService } = await import('./signal-service.mjs');
  const { prisma } = await import('../../server/src/infrastructure/prisma.ts');
  const { createSnapshot, importSnapshot, applyPendingImport } = await import('../../server/src/application/snapshots.ts');
  const { readSyncSnapshot, syncWorkspaceIdentity } = await import('../../server/src/application/sync-log.ts');
  const { syncBindingPath, writeSyncBinding } = await import('../../server/src/application/sync-replica.ts');
  const { identityMiddleware, securityRouter, registerDesktopLogin } = await import('../../server/src/application/security.ts');
  const { mobileAccessRouter, stopMobileAccess, resumeMobileAccess } = await import('../../server/src/mobile-access/runtime.ts');
  const { digest } = await import('../../server/src/mobile-access/handshake.ts');
  const { TrustStore } = await import('../../server/src/mobile-access/trust-store.ts');
  const trust = TrustStore.path(data);
  const protectedRows = async () => digest(JSON.stringify([
    await prisma.connection.findMany({ orderBy: { id: 'asc' } }),
    await prisma.syncImport.findMany({ orderBy: { id: 'asc' } }),
    await prisma.syncImportArchive.findMany({ orderBy: { id: 'asc' } }),
    await prisma.syncDevice.findMany({ orderBy: { id: 'asc' } }),
    await prisma.agentNode.findMany({ orderBy: { id: 'asc' } }),
  ]));
  const app = express();
  app.use(express.json());
  app.use('/api/v1', securityRouter, identityMiddleware);
  app.use('/api/v1/desktop/mobile-access', mobileAccessRouter);
  app.use((error, _req, res, _next) => res.status(error.status || 500).end());
  const server = createServer(app);
  const signal = attachSignalService(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  process.env.CLIENT_ORIGIN = origin;
  const web = process.env.DOVUN_MOBILE_WEB_URL = origin + '/mobile.html';
  try {
    if (action === 'history') {
      const stamp = '2026-12-01T00:00:00.000Z';
      await prisma.connection.create({ data: {
        name: 'existing', host: 'test', tokenHash: await digest(token()), createdAt: stamp, updatedAt: stamp,
      } });
      await prisma.syncImport.create({ data: { id: randomUUID(), source: 'fixture', fingerprint: token(), createdAt: stamp } });
      await prisma.syncImportArchive.create({ data: {
        id: randomUUID(), source: 'fixture', tableName: 'tasks', entityKey: randomUUID(), payload: '{}', createdAt: stamp,
      } });
      return;
    }
    if (action === 'stage') {
      const result = await importSnapshot(readFileSync(0), { mode: 'replace' });
      assert.equal(result.mode, 'replace');
      return;
    }
    if (action.endsWith('-restore')) assert.equal(applyPendingImport(), true);

    // Replay the two session request shapes used by v0.6.0 SessionGate. Only the
    // current desktop's one-use ticket is eligible on today's packaged server.
    const credential = token();
    const remote = action === 'legacy-web';
    if (remote) {
      process.env.DOVUN_PACKAGED = '0';
      process.env.DOVUN_SERVER_MODE = '1';
      process.env.DOVUN_OWNER_KEY = credential;
    } else assert.ok(registerDesktopLogin(credential));
    const login = await fetch(origin + '/api/v1/auth/session', {
      method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify(remote ? { ownerKey: credential } : { bootstrapToken: credential }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const csrf = (await login.json()).data.csrfToken;
    const session = await fetch(origin + '/api/v1/auth/session', { headers: { cookie } });
    const state = (await session.json()).data;
    assert.ok(state.authenticated && state.csrfToken === csrf && state.actor.kind === 'user');
    async function manage(op, expected = 200) {
      const result = await fetch(origin + '/api/v1/desktop/mobile-access', {
        method: op ? 'POST' : 'GET',
        headers: { origin, cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' },
        body: op ? JSON.stringify({ op }) : undefined,
      });
      assert.equal(result.status, expected);
      assert.equal(result.headers.get('cache-control'), 'no-store');
      return (await result.json()).data;
    }
    async function inactive(mode) {
      const state = await manage();
      assert.ok(state.mode === mode && !state.enabled && !state.devices.length && !state.invite, 'Unexpected active identity');
    }

    const before = await protectedRows();
    resumeMobileAccess();
    if (remote) {
      await inactive('web');
      await manage('invite', 403);
      return;
    }
    if (action === 'fresh-restore') {
      await inactive('local');
      assert.ok(!existsSync(trust));
      assert.equal(await prisma.connection.count(), 1);
      assert.equal(await prisma.syncImportArchive.count(), 1);
      return;
    }
    if (action === 'foreign-restore') {
      assert.ok(existsSync(trust));
      await inactive('unavailable');
      await manage('invite', 409);
      return;
    }
    if (action === 'bind' || action === 'identity-change') {
      assert.equal((await manage()).devices.length, 1);
      assert.ok((await manage('invite')).invite);
      if (action === 'bind') {
        writeSyncBinding({ url: origin, token: token(), workspaceId: randomUUID() });
        assert.ok(existsSync(syncBindingPath()));
        await inactive('hub');
        await manage('invite', 403);
      } else {
        const { workspaceId: previous } = await syncWorkspaceIdentity();
        await prisma.syncWorkspace.update({ where: { id: 'workspace' }, data: { workspaceId: randomUUID() } });
        await inactive('unavailable');
        await manage('invite', 409);
        // Subsequent binding checks use the original synthetic workspace in a new process.
        await prisma.syncWorkspace.update({ where: { id: 'workspace' }, data: { workspaceId: previous } });
      }
      return;
    }
    if (action === 'hub') {
      await inactive('hub');
      await manage('enable', 403);
      await manage('invite', 403);
      assert.ok(!existsSync(trust));
    } else {
      await inactive('local');
      assert.ok(!existsSync(trust));
      assert.ok((await manage('enable')).enabled);
      const invitation = (await manage('invite')).invite;
      assert.ok(invitation.url.startsWith(web + '#invite='));
      assert.ok(invitation.expiresAt > Date.now() && invitation.expiresAt <= Date.now() + 120_000);
      assert.ok(!(await manage('cancel')).invite);
      stopMobileAccess();
      await tick();

      const { workspaceId } = await syncWorkspaceIdentity();
      const hash = await digest(workspaceId);
      const store = await TrustStore.load(data, hash);
      await pair(store, web, await prisma.task.count(), trust);
      if (process.platform !== 'win32') assert.equal(statSync(trust).mode & 0o077, 0);
      resumeMobileAccess();
      const status = await manage();
      assert.ok(status.enabled && !status.invite && status.devices.length === 1);
      assert.deepEqual(status.devices[0].lists, ['inbox']);
      assert.ok(!status.devices[0].online);
      if (action === 'documents') {
        const copy = join(root, 'copy');
        mkdirSync(join(copy, 'mobile-access'), { recursive: true });
        copyFileSync(trust, TrustStore.path(copy));
        await assert.rejects(TrustStore.load(copy, hash), /IDENTITY_CHANGED/);
        const { bytes } = await createSnapshot();
        const zip = await JSZip.loadAsync(bytes);
        assert.ok(zip.file('dovun.db') && zip.file('manifest.json'));
        const privateState = JSON.parse(readFileSync(trust, 'utf8'));
        const sync = JSON.stringify(await readSyncSnapshot());
        for (const key of [privateState.privateKey, privateState.devices[0].browser, privateState.devices[0].id]) {
          assert.ok(!sync.includes(key));
          for (const file of Object.values(zip.files)) {
            assert.ok(!file.name.includes('mobile-access') && !file.name.includes('trust.json'));
            if (!file.dir) assert.ok(!(await file.async('nodebuffer')).includes(key));
          }
        }
        writeFileSync(join(root, 'trial.zip'), bytes, { mode: 0o600 });
      }
    }
    assert.ok(before === await protectedRows(), 'An existing connection or import record changed');
  } finally {
    stopMobileAccess();
    await tick();
    signal.close();
    server.close();
    server.closeAllConnections();
    await prisma.$disconnect();
  }
}

if (process.argv[2] === '--permissions') {
  // The repository Vitest setup clears its configured database before loading any
  // test file. Give the runner its own migrated scratch DB as well as the test's.
  await withDesktopSample('empty', async ({ env }) => {
    const vitest = fileURLToPath(new URL('./vitest.mjs', import.meta.resolve('vitest/package.json')));
    const root = fileURLToPath(new URL('../../server', import.meta.url));
    execFileSync(process.execPath, [vitest, 'run', '--root', root, 'src/mobile-access.test.ts', 'src/mobile-access-write.test.ts',
      'src/mobile-question.test.ts', 'src/mobile-harness.test.ts', 'src/harness-relay.test.ts'], {
      cwd: env.HOME, env: { ...env, NODE_ENV: 'test' }, stdio: 'inherit', timeout: 120_000,
    });
  });
} else if (process.argv[2]) await child(process.argv[2]);
else await exerciseSamples();
