import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { withDesktopSample } from '../server/test/fixtures/desktop-upgrade.mjs';

const baseline = JSON.parse(readFileSync(new URL('../server/test/fixtures/desktop-upgrade-baseline.json', import.meta.url), 'utf8'));

function edit(data, sql) {
  const db = new DatabaseSync(join(data, 'dovun.db'));
  try { db.exec(sql); } finally { db.close(); }
}

// Negative controls run after migration, only on the disposable copy.
const examples = {
  empty({ data, inspect }) {
    assert.equal(existsSync(join(data, 'sync-device.json')), false);
    assert.equal(existsSync(join(data, 'node', 'config.json')), false);
    edit(data, "INSERT INTO sync_state(id, baseline_ready) VALUES ('local', 1)");
    assert.throws(inspect, /WORK_BINDING_INVALID/);
  },
  documents({ data, inspect }, before) {
    edit(data, "UPDATE MaterialVersion SET content='改动正文' WHERE revision=1");
    const changed = inspect();
    assert.deepEqual(changed.summary, before.summary);
    assert.ok(changed.witness !== before.witness, '数量不变时也要发现旧版正文变化');
    edit(data, 'UPDATE ReviewRule SET enabled=0; UPDATE AutoMemoryScope SET enabled=1');
    const reset = inspect().summary;
    assert.deepEqual(reset.review, [false]);
    assert.deepEqual(reset.autoMemory, [true]);
  },
  hub({ data, inspect }, before) {
    edit(data, "UPDATE sync_workspace SET workspace_id='replaced' WHERE id='workspace'");
    const changed = inspect();
    assert.deepEqual(changed.summary, before.summary);
    assert.ok(changed.witness !== before.witness, 'Hub 绑定不变时也要发现本机身份变化');
    const path = join(data, 'sync-device.json');
    const config = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify({ ...config, workspaceId: 'other' }));
    assert.throws(inspect, /Hub 工作区、设备或同步位置不匹配/);
  },
  executor({ data, inspect }) {
    const path = join(data, 'node', 'state.json');
    const state = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify({ ...state, nodeId: 'other' }));
    assert.throws(inspect, /执行端配对身份不匹配/);
  },
};

for (const [name, challenge] of Object.entries(examples)) {
  test('桌面升级样本 · ' + name, async () => {
    let home;
    await withDesktopSample(name, sample => {
      home = sample.env.HOME;
      const before = sample.inspect();
      assert.deepEqual(before.summary, baseline[name]);
      sample.upgrade();
      const after = sample.inspect();
      assert.deepEqual(after.summary, before.summary);
      assert.ok(after.witness === before.witness, '升级后内容、身份或设置发生变化');
      challenge(sample, before);
    });
    assert.equal(existsSync(home), false);
  });
}
