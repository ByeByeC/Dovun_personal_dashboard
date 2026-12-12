import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import dns from 'node:dns/promises';
import { once } from 'node:events';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { launchHarnessFixture, provisionHarnessFixture } from './run-harness-isolated.mjs';

const dummyToken = 'synthetic-harness-sync-token';
const testPath = fileURLToPath(import.meta.url);
const launcher = fileURLToPath(new URL('./run-harness-isolated.mjs', import.meta.url));

export async function exerciseIsolation({ origin, ownerHeaders, root, db, workspace, listenLoopback }, fakeOrigin) {
  const post = (path, body, headers = ownerHeaders) => fetch(origin + path, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  });
  async function data(response) {
    assert.equal(response.status, 200, `${new URL(response.url).pathname} should return 200`);
    return (await response.json()).data;
  }

  assert.equal(process.env.VITEST, undefined);
  assert.equal(process.env.OPENCODE_SERVICE_URL, undefined);
  assert.equal(process.env.HTTPS_PROXY, undefined);
  assert.equal(process.env.PORT, new URL(origin).port);
  assert.equal(process.env.HOME, join(root, 'home'));
  assert.equal(process.env.DATABASE_URL, `file:${join(root, 'fixture.db')}`);
  assert.equal((await data(await fetch(`${origin}/api/v1/sync/status`, { headers: ownerHeaders }))).bound, false);
  assert.equal(await db.agentNode.count(), 0);
  assert.equal(await db.project.count(), 0);

  const { node, token, serverUrl } = await data(await post('/api/nodes', { name: 'Synthetic Harness node' }));
  assert.equal(serverUrl, origin);
  const project = await data(await post('/api/projects', { name: 'Synthetic Harness workspace' }));
  const { location, jobId } = await data(await post(`/api/projects/${project.id}/locations`, { nodeId: node.id, path: workspace }));
  const nodeHeaders = { Authorization: `Node ${token}` };
  const { jobs } = await data(await post('/api/v1/node/lease', {
    capabilities: { protocol: 2, allowedRoots: [workspace], providers: [] },
  }, nodeHeaders));
  const [job] = jobs;
  assert.equal(job.id, jobId);
  assert.equal(job.kind, 'probe');
  await data(await post(`/api/v1/node/jobs/${jobId}/result`, {
    leaseToken: job.leaseToken, ok: true,
    result: { toplevel: workspace, rootCommit: null, originUrl: null, branches: [], head: null, dirtyCount: 0 },
  }, nodeHeaders));
  assert.deepEqual((await db.agentNode.findMany()).map(row => row.id), [node.id]);
  assert.deepEqual((await db.project.findMany()).map(row => row.id), [project.id]);
  const [storedLocation] = await db.projectLocation.findMany();
  assert.equal(storedLocation.id, location.id);
  assert.equal(storedLocation.projectId, project.id);
  assert.equal(storedLocation.nodeId, node.id);
  assert.equal(storedLocation.status, 'verified');
  assert.equal((await db.nodeJob.findUniqueOrThrow({ where: { id: jobId } })).status, 'done');

  const mockedProvider = await listenLoopback((req, res) => {
    if (req.url === '/redirect') res.writeHead(302, { Location: fakeOrigin }).end();
    else res.end('local model fixture');
  });
  const blockedByFixture = error => error.cause?.code === 'HARNESS_FIXTURE_NETWORK_DENIED';
  try {
    assert.equal(await (await fetch(mockedProvider.origin)).text(), 'local model fixture');
    await assert.rejects(fetch(`${mockedProvider.origin}/redirect`, { signal: AbortSignal.timeout(5_000) }), blockedByFixture);
  } finally {
    await mockedProvider.close();
  }
  await assert.rejects(fetch(fakeOrigin, { signal: AbortSignal.timeout(5_000) }), blockedByFixture);
  await assert.rejects(fetch('http://192.0.2.1', { signal: AbortSignal.timeout(1000) }), blockedByFixture);
  assert.throws(() => dns.lookup('harness-isolation.invalid'), { code: 'HARNESS_FIXTURE_NETWORK_DENIED' });

  const binding = { url: fakeOrigin, token: dummyToken };
  assert.equal((await post('/api/v1/sync/bind', binding)).status, 503);
  writeFileSync(join(root, 'data', 'sync-device.json'), JSON.stringify(binding), { mode: 0o600 });
  assert.equal((await post('/api/nodes', { name: 'Blocked late binding' })).status, 503);
  assert.equal(await db.agentNode.count(), 1);
  console.log('Isolated DB: 1 node, 1 project, 1 verified location, 1 succeeded probe; binding and unlisted network denied');
}

if (process.argv[1] === testPath) {
  test('Harness launcher isolates inherited desktop relay configuration and local writes', { timeout: 60_000 }, async t => {
    let fakeRequests = 0;
    const fake = createServer((_req, res) => {
      fakeRequests++;
      res.writeHead(500).end();
    });
    fake.listen(0, '127.0.0.1');
    await once(fake, 'listening');
    t.after(() => fake.close());
    const fakeOrigin = `http://127.0.0.1:${fake.address().port}`;
    const shadow = provisionHarnessFixture();
    const shadowBinding = JSON.stringify({ url: fakeOrigin, token: dummyToken });
    writeFileSync(join(shadow.env.DOVUN_DATA_DIR, 'sync-device.json'), shadowBinding, { mode: 0o600 });
    mkdirSync(join(shadow.root, 'server'));
    for (const file of ['.env', 'server/.env']) {
      writeFileSync(join(shadow.root, file), `DOVUN_SYNC_URL=${fakeOrigin}\nDOVUN_SYNC_TOKEN=${dummyToken}\n`, { mode: 0o600 });
    }
    const driver = join(shadow.root, 'driver.mjs');
    writeFileSync(driver, `import { exerciseIsolation } from ${JSON.stringify(import.meta.url)};\n`
      + `export default fixture => exerciseIsolation(fixture, ${JSON.stringify(fakeOrigin)});\n`);
    const child = spawn(process.execPath, [launcher, driver], {
      cwd: shadow.root, stdio: 'inherit', env: {
        ...shadow.env, DOVUN_SYNC_URL: fakeOrigin, DOVUN_SYNC_TOKEN: dummyToken,
        DOVUN_SERVER_MODE: '1', DOVUN_CONTAINER: '1', DOVUN_PUBLIC_URL: fakeOrigin,
        OPENCODE_SERVICE_URL: fakeOrigin, HTTPS_PROXY: fakeOrigin, VITEST: '1',
      },
    });
    t.after(() => child.kill());
    assert.deepEqual(await once(child, 'exit'), [0, null]);
    assert.equal(fakeRequests, 0);
    assert.equal(existsSync(join(shadow.root, 'fixture.db')), false);
    t.diagnostic('Fake official endpoint received 0 requests; shadow database was never created');

    const cases = {
      'existing binding, even on loopback': ({ env }) => writeFileSync(join(env.DOVUN_DATA_DIR, 'sync-device.json'), shadowBinding),
      'non-loopback sync destination': ({ env }) => Object.assign(env, { DOVUN_SYNC_URL: 'https://harness-isolation.invalid', DOVUN_SYNC_TOKEN: dummyToken }),
      'production-like path': ({ env }) => { env.DOVUN_DATA_DIR = shadow.env.DOVUN_DATA_DIR; },
      'incomplete configuration': ({ env }) => { delete env.DATABASE_URL; },
      'binding symlink out of the run': ({ env }) => {
        symlinkSync(shadow.env.DOVUN_DATA_DIR, join(env.DOVUN_DATA_DIR, 'sync-device.json'));
      },
      'dotenv in the fixture cwd': ({ root }) => {
        writeFileSync(join(root, '.env'), `DOVUN_SYNC_URL=${fakeOrigin}\nDOVUN_SYNC_TOKEN=${dummyToken}\n`, { mode: 0o600 });
      },
    };
    for (const [name, alter] of Object.entries(cases)) {
      await t.test(`refuses ${name} before initializing SQLite`, async () => {
        const fixture = provisionHarnessFixture();
        alter(fixture);
        const rejected = launchHarnessFixture(fixture, driver);
        assert.deepEqual(await once(rejected, 'exit'), [1, null]);
        assert.equal(existsSync(join(fixture.root, 'fixture.db')), false);
        assert.equal(fakeRequests, 0);
      });
    }
  });
}
