import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

const migrationRoot = fileURLToPath(new URL('../prisma/migrations/', import.meta.url));
const migrationName = '20261211000000_work_execution_receipts';
const reviewMigrationName = '20261211030000_work_activity_review_receipts';
const names = readdirSync(migrationRoot, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
const legacyTables = ['tasks', 'conversations', 'messages', 'Handoff', 'Run', 'Orchestration', 'harness_sessions'];

function migrate(db: DatabaseSync, name: string) {
  db.exec(readFileSync(join(migrationRoot, name, 'migration.sql'), 'utf8'));
}
function digest(db: DatabaseSync) {
  const rows = Object.fromEntries(legacyTables.map(table => [table, db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all()]));
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

describe('work execution additive migration', () => {
  it('preserves legacy rows and native branch IDs and keeps rollback non-destructive', () => {
    const db = new DatabaseSync(':memory:');
    try {
      for (const name of names.filter(name => name < migrationName)) migrate(db, name);
      db.exec(`
        INSERT INTO tasks (id, title, revision, created_at, updated_at) VALUES ('legacy-task', '旧任务', 7, '2026-01-01', '2026-01-02');
        INSERT INTO conversations (id, created_at, updated_at) VALUES ('legacy-conversation', '2026-01-01', '2026-01-02');
        INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ('legacy-message', 'legacy-conversation', 'user', '旧交代', '2026-01-01');
        INSERT INTO Handoff (id, taskId, provider, instruction, inputSnapshot, inputHash, revision, createdAt, updatedAt)
          VALUES ('legacy-handoff', 'legacy-task', 'codex', '旧接力', '{"taskId":"legacy-task"}', 'legacy-hash', 3, '2026-01-01', '2026-01-02');
        INSERT INTO Run (id, handoffId, provider, mode, status, createdAt, updatedAt)
          VALUES ('legacy-run', 'legacy-handoff', 'codex', 'manual', 'completed', '2026-01-01', '2026-01-02');
        INSERT INTO Orchestration (id, taskId, round, projectId, integrationBranch, revision, createdAt, updatedAt)
          VALUES ('legacy-orchestration', 'legacy-task', 2, 'legacy-project', 'integration/legacy', 4, '2026-01-01', '2026-01-02');
        INSERT INTO AgentNode (id, name, tokenHash, createdAt, updatedAt) VALUES ('legacy-node', '旧电脑', 'hash', '2026-01-01', '2026-01-02');
        INSERT INTO harness_sessions (id, nodeId, locationId, projectName, startCommandId, sourceSessionId, sourceTurnId, createdAt, updatedAt)
          VALUES ('legacy-parent', 'legacy-node', 'legacy-location', '旧项目', 'legacy-start', NULL, NULL, '2026-01-01', '2026-01-02');
        INSERT INTO harness_sessions (id, nodeId, locationId, projectName, startCommandId, sourceSessionId, sourceTurnId, createdAt, updatedAt)
          VALUES ('legacy-branch', 'legacy-node', 'legacy-location', '旧项目', 'legacy-branch-start', 'legacy-parent', 'legacy-turn', '2026-01-01', '2026-01-02');
      `);
      const before = digest(db);
      const beforeTask = db.prepare('SELECT id, revision, title FROM tasks WHERE id = ?').get('legacy-task');

      migrate(db, migrationName);

      expect(digest(db)).toBe(before);
      expect(db.prepare('SELECT id, revision, title FROM tasks WHERE id = ?').get('legacy-task')).toEqual(beforeTask);
      expect(db.prepare('SELECT sourceSessionId, sourceTurnId FROM harness_sessions WHERE id = ?').get('legacy-branch'))
        .toEqual({ sourceSessionId: 'legacy-parent', sourceTurnId: 'legacy-turn' });
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      for (const table of ['work_requests', 'work_attempts', 'work_activity_reviews', 'work_artifact_references']) {
        expect(db.prepare(`SELECT count(*) AS count FROM "${table}"`).get()).toEqual({ count: 0 });
      }

      const sql = readFileSync(join(migrationRoot, migrationName, 'migration.sql'), 'utf8');
      expect(sql).not.toMatch(/^\s*(?:ALTER|DROP|DELETE|UPDATE)\b/im);
      expect(db.prepare('SELECT id, status FROM Run WHERE id = ?').get('legacy-run')).toEqual({ id: 'legacy-run', status: 'completed' });
      expect(db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'work_requests'").get()).toEqual({ count: 1 });

      // Recording a dispatch must not change permanent task deletion or leave a
      // blocking foreign key on legacy rows. The frozen snapshots keep the history.
      db.exec(`
        INSERT INTO work_requests (id, owner_id, request_id, request_hash, source_kind, source_task_id,
          source_snapshot_json, brief_json, brief_hash, target_node_id, target_location_id, target_harness,
          target_json, group_id, created_at)
        VALUES ('legacy-work-request', 'local-owner', 'legacy-request', 'request-hash', 'task', 'legacy-task',
          '{"kind":"task"}', '{"instruction":"旧任务派发"}', 'brief-hash', 'legacy-node', 'legacy-location', 'codex',
          '{"kind":"project"}', 'legacy-group', '2026-01-03');
      `);
      db.exec("DELETE FROM tasks WHERE id = 'legacy-task'");
      expect(db.prepare('SELECT id, source_task_id FROM work_requests WHERE id = ?').get('legacy-work-request'))
        .toEqual({ id: 'legacy-work-request', source_task_id: 'legacy-task' });
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { db.close(); }
  });

  it('adds scoped review receipts without treating older opinions as verified or changing the legacy tables', () => {
    const db = new DatabaseSync(':memory:');
    try {
      for (const name of names.filter(name => name < reviewMigrationName)) migrate(db, name);
      db.exec(`
        INSERT INTO tasks (id, title, revision, created_at, updated_at)
          VALUES ('review-task', '旧任务', 7, '2026-01-01', '2026-01-02');
        INSERT INTO work_requests (id, owner_id, request_id, request_hash, source_kind, source_task_id,
          source_snapshot_json, brief_json, brief_hash, target_node_id, target_location_id, target_harness,
          target_json, group_id, created_at)
          VALUES ('request', 'owner', 'client', 'request-hash', 'task', 'review-task', '{}', '{}',
            'hash', 'node', 'location', 'codex', '{}', 'group', '2026-01-03');
        INSERT INTO work_attempts (id, request_id, sequence, created_at) VALUES
          ('attempt', 'request', 1, '2026-01-03'), ('retry', 'request', 2, '2026-01-04');
        INSERT INTO work_activity_reviews (id, request_id, attempt_id, decision, comment, actor_id, created_at) VALUES
          ('old-review', 'request', 'attempt', 'reject', '旧意见', 'owner', '2026-01-03'),
          ('another-old-review', 'request', 'attempt', 'accept', '旧确认', 'owner', '2026-01-04');
      `);
      const legacy = digest(db);
      const oldColumns = 'id, request_id, attempt_id, decision, comment, actor_id, created_at';
      const oldReviews = db.prepare(`SELECT ${oldColumns} FROM work_activity_reviews ORDER BY id`);
      const before = oldReviews.all();
      migrate(db, reviewMigrationName);
      expect(digest(db)).toBe(legacy);
      expect(oldReviews.all()).toEqual(before);
      expect(db.prepare('SELECT workspace_id, operation_id, operation_hash, result_id FROM work_activity_reviews').all())
        .toEqual(Array(2).fill({ workspace_id: null, operation_id: null, operation_hash: null, result_id: null }));
      const insert = db.prepare(`INSERT INTO work_activity_reviews
        (id, request_id, attempt_id, decision, actor_id, created_at, workspace_id, operation_id, operation_hash, result_id)
        VALUES (?, 'request', ?, 'accept', 'owner', '2026-01-05', 'workspace', ?, 'operation-hash', 'verified-result')`);
      insert.run('receipt', 'retry', 'operation');
      expect(() => insert.run('duplicate-operation', 'attempt', 'operation')).toThrow(/UNIQUE/);
      expect(() => insert.run('another-decision', 'retry', 'next-operation')).toThrow(/UNIQUE/);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { db.close(); }
  });
});
