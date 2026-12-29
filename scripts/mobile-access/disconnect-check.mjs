import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// On a disposable workspace only. Bind to a closed loopback port, not a Hub.
export function seedDisconnect(env) {
  const data = env.DOVUN_DATA_DIR;
  assert.ok(env.HOME !== process.env.HOME && data.startsWith(env.HOME + '/'));
  const file = join(data, 'sync-device.json');
  const trust = join(data, 'mobile-access/trust.json');
  const connect = () => writeFileSync(file, JSON.stringify({
    url: 'http://127.0.0.1:1', token: randomBytes(32).toString('hex'), workspaceId: randomUUID(),
  }), { mode: 0o600 });
  function database(fn) {
    const db = new DatabaseSync(join(data, 'dovun.db'));
    try { db.exec('PRAGMA busy_timeout=2500'); return fn(db); }
    finally { db.close(); }
  }
  function snapshot() {
    return database(db => ['tasks', 'topics', 'Material', 'ReviewRule', 'AutoMemoryScope', 'sync_workspace']
      .map(name => db.prepare('SELECT * FROM "' + name + '" ORDER BY 1').all()));
  }
  database(db => db.exec(`
    INSERT INTO sync_state (id,baseline_ready,applied_hub_seq,updated_at) VALUES ('local',1,4,'2026-01-01');
    INSERT INTO sync_outbox(op_id,entity_type,entity_id,state) VALUES ('pending-change','task','not-sent','pending');
  `));
  mkdirSync(join(data, 'mobile-access'), { recursive: true });
  writeFileSync(trust, 'expired-grant', { mode: 0o600 });
  connect();
  // Simulate interruption immediately after moving both files but before COMMIT.
  const staging = join(data, '.disconnect-sync');
  mkdirSync(staging, { mode: 0o700 });
  renameSync(trust, join(staging, 'trust.json'));
  renameSync(file, join(staging, 'sync-device.json'));
  return async (request, api, headers, state) => {
    const before = snapshot();
    const path = api + '/api/v1/desktop/sync/unbind';
    const status = async () => (await (await request.get(api + '/api/v1/sync/status')).json()).data;
    assert.ok((await state()).mode === 'hub' && existsSync(file) && existsSync(trust));
    const { unbindId } = await status();
    assert.match(unbindId, /^[a-f0-9]{64}$/);
    const data = { unbindId, confirm: true };
    assert.equal((await request.post(path, { data })).status(), 403);
    assert.equal((await request.post(path, { headers, data: { ...data, confirm: false } })).status(), 400);
    const disconnect = async body => request.post(path, { headers, data: body });
    assert.equal((await disconnect(data)).status(), 409);
    assert.ok(existsSync(file));
    database(db => db.exec("UPDATE sync_outbox SET state='acked'"));
    database(db => db.exec(`
      INSERT INTO "Orchestration"(id,taskId,round,status,projectId,integrationBranch,createdAt,updatedAt)
      VALUES ('active-check','fixture',1,'running','test','main','2026-01-01','2026-01-01')
    `));
    assert.equal((await disconnect(data)).status(), 409);
    assert.ok(existsSync(file));
    database(db => db.exec("DELETE FROM Orchestration WHERE id='active-check'"));
    connect();
    assert.equal((await disconnect(data)).status(), 409);
    const fresh = { ...data, unbindId: (await status()).unbindId };
    assert.notEqual(fresh.unbindId, unbindId);
    const result = await disconnect(fresh);
    assert.equal(result.status(), 200);
    assert.equal((await disconnect(fresh)).status(), 409);
    assert.ok(!existsSync(file) && !existsSync(trust) && !existsSync(staging));
    assert.ok(!(await status()).bound && !(await status()).baselineReady && (await state()).mode === 'local');
    assert.equal(database(db => db.prepare("SELECT count(*) AS n FROM sync_outbox WHERE state = 'acked'").get().n), 1);
    assert.deepEqual(snapshot(), before);
    console.log('PASS disconnect recovery, CSRF, cancel, pending edits, running job, stale generation, data retention and old grant removal');
  };
}
