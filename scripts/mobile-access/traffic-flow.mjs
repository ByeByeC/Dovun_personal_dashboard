import assert from 'node:assert/strict';
import { join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { checkTaskReceipts } from './task-receipts.mjs';

function seed(env, size) {
  const file = join(env.DOVUN_DATA_DIR, 'dovun.db');
  assert.ok(resolve(env.HOME) !== resolve(process.env.HOME) &&
    resolve(file).startsWith(resolve(env.HOME) + sep) && env.DATABASE_URL === 'file:' + file.replaceAll('\\', '/'));
  const db = new DatabaseSync(file, { readOnly: false });
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 2);
    db.exec('BEGIN');
    const insert = db.prepare('INSERT INTO tasks (id, title, created_at, updated_at) ' +
      'SELECT ?, ?, created_at, updated_at FROM tasks WHERE title = ?');
    for (let i = 3; i <= size; i++) {
      const number = String(i).padStart(3, '0');
      assert.equal(insert.run('meter' + number.padStart(20, '0'), '检查下周出行准备清单第' + number + '项', '核对清单').changes, 1);
    }
    db.exec('COMMIT');
  } finally { db.close(); }
  return file;
}

// A green connection indicator or a locally projected receipt can precede
// the final page. Only replaceList advances the stored snapshot timestamp.
export function listTimestamp({ count, expected = [] }) {
  return new Promise((accept, reject) => {
    const open = indexedDB.open('dovun-mobile-tasks');
    open.onerror = reject;
    open.onsuccess = () => {
      const db = open.result;
      const read = db.transaction('active').objectStore('active').get('current');
      read.onerror = reject;
      read.onsuccess = () => {
        const lists = read.result?.lists;
        const list = lists?.length === 1 && lists[0];
        const matches = list?.id === 'inbox' && list.tasks.length === count &&
          expected.every(({ id, title, completed }) => list.tasks.some(task =>
            task.id === id && task.title === title && task.completed === completed));
        accept(matches ? list.updatedAt : 0);
      };
      db.close();
    };
  });
}

// waitForFunction can consider a Promise truthy even when it resolves to
// false. Await the IndexedDB read before evaluating each timestamp.
export async function waitForSnapshot(read, since, timeout = 30_000) {
  const deadline = performance.now() + timeout;
  do {
    const timestamp = await read();
    if (Number.isSafeInteger(timestamp) && timestamp > since) return timestamp;
    await delay(100);
  } while (performance.now() < deadline);
  throw Error('No new complete sample snapshot');
}

export function trafficTrial(env, site, relay) {
  assert.ok(!site.live && !process.env.DOVUN_CHECK_PHONE_TOKEN_FILE && new URL(site.entry).hostname === '127.0.0.1');
  const workspace = !!site.hub;
  const refresh = workspace && process.argv.includes('--wait-refresh');
  const { sampleSize, meter, usage } = site;
  const file = seed(env, sampleSize);
  const start = usage();
  assert.equal(start.bytes, 0);
  const stages = {};
  let since = 0, previous = 0, reservedBytes = 0;
  let cachedEdits = 0;
  return {
    async beforeReopen() {
      // Keep the original browser identity, cache, server and system clocks.
      // The full app refreshes the secondary task copy after five minutes.
      if (refresh) {
        assert.ok(since > 0);
        await delay(Math.max(0, since + 301_000 - Date.now()));
      }
    },
    async record(stage, page) {
      // The full workflow adds one task on each side. Mac write receipts
      // update individual entries but must not renew the whole snapshot.
      const newCopy = !workspace || stage === 'pair' || (refresh && stage === 'reopen');
      const count = () => workspace
        ? sampleSize + (refresh && ['reopen', 'complete'].includes(stage) ? 2 : cachedEdits)
        : sampleSize + (stage === 'pair' ? 0 : 1);
      await page.waitForFunction(() => !!navigator.serviceWorker.controller);
      const read = () => page.evaluate(listTimestamp, { count: count() });
      if (newCopy) since = await waitForSnapshot(read, since);
      // Include notifications arriving around the write receipt, even when
      // the relay is already pacing the next page in a one-second window.
      if (workspace || stage === 'create' || stage === 'complete') {
        for (let n = 0; ; n++) {
          const before = usage().bytes;
          await delay(1200);
          if (usage().bytes === before) break;
          assert.ok(n < 16, 'Traffic did not settle');
        }
        // Measure both the shipped page (no individual receipts) and the new
        // page. A partial copy, a changed timestamp or a lost row still fails.
        if (workspace && stage === 'edit' && await page.evaluate(listTimestamp, { count: sampleSize + 2 })) {
          cachedEdits = 2;
        }
        const latest = await read();
        if (workspace) assert.equal(latest, since, 'Unexpected offline refresh during measurement');
        else assert.ok(latest >= since);
        since = latest;
      }
      const reading = usage();
      assert.ok(reading.enabled && reading.day === start.day && reading.pending === 0);
      assert.equal(reading.pairs, relay ? 1 : 0);
      const forwarded = reading.bytes - previous;
      assert.ok(relay ? forwarded > 0 : forwarded === 0);
      assert.ok(reading.bytes <= reading.reservedBytes && reading.reservedBytes <= reading.dailyBytes);
      const tls = meter();
      assert.ok(tls.pipe[0] >= forwarded && tls.pipe[1] >= forwarded);
      if (stage === 'pair') assert.ok(tls.web[1] > 0 && tls.signal[1] > 0);
      stages[stage] = { forwarded, tls };
      previous = reading.bytes;
      reservedBytes = reading.reservedBytes;
    },
    finish(title) {
      if (!workspace) checkTaskReceipts(file, title, true);
      else assert.deepEqual(Object.keys(stages), ['pair', 'edit', 'reopen', 'complete']);
      if (site.gzipCount) assert.ok(site.gzipCount() > 0, 'Expected compressed static assets');
      console.log('TRAFFIC', JSON.stringify({ scope: 'loopback', path: relay ? 'pipe' : 'rtc',
        ...(site.gzipCount && { gzipAssets: site.gzipCount() }),
        ...(workspace && { client: 'workspace', copy: refresh ? 'refreshed' : 'warm', cachedEdits }),
        sampleSize, dailyBytes: start.dailyBytes, reservedBytes, forwarded: previous, stages }));
    },
  };
}
