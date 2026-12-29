import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

// One offline creation followed by completion, in a disposable local inbox.
export function checkTaskReceipts(file, title, sent) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 2500');
    const tasks = db.prepare('SELECT id, status, revision FROM tasks WHERE title = ?').all(title);
    assert.deepEqual(tasks.map(task => task.status), sent ? ['done'] : []);
    const receipts = db.prepare("SELECT response FROM RequestReceipt WHERE actorId LIKE 'mobile:%'").all()
      .map(item => JSON.parse(item.response));
    assert.equal(receipts.length, sent ? 2 : 0);
    if (sent) {
      const [task] = tasks;
      assert.ok(receipts.every(receipt => receipt.internalScope === 'mobile-task-v1' &&
        receipt.taskId === task.id && receipt.listId === 'inbox'));
      assert.deepEqual(receipts.map(r => r.revision).sort((a, b) => a - b), [task.revision - 1, task.revision]);
    }
  } finally { db.close(); }
}
