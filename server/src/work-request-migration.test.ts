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

  it('adds attempt evidence without touching existing work or legacy rows', () => {
    const db = new DatabaseSync(':memory:');
    const evidenceMigration = '20261211010000_work_attempt_evidence';
    try {
      for (const name of names.filter(name => name < evidenceMigration)) migrate(db, name);
      db.exec(`
        INSERT INTO tasks (id, title, revision, created_at, updated_at) VALUES ('evidence-task', '旧任务', 2, '2026-01-01', '2026-01-02');
        INSERT INTO AgentNode (id, name, tokenHash, createdAt, updatedAt) VALUES ('evidence-node', '旧电脑', 'evidence-hash', '2026-01-01', '2026-01-02');
        INSERT INTO harness_sessions (id, nodeId, locationId, projectName, startCommandId, createdAt, updatedAt)
          VALUES ('evidence-session', 'evidence-node', 'evidence-location', '旧项目', 'evidence-start', '2026-01-01', '2026-01-02');
        INSERT INTO work_requests (id, owner_id, request_id, request_hash, source_kind, source_task_id,
          source_snapshot_json, brief_json, brief_hash, target_node_id, target_location_id, target_harness,
          target_json, group_id, created_at)
        VALUES ('evidence-request', 'local-owner', 'evidence-request', 'request-hash', 'task', 'evidence-task',
          '{"kind":"task"}', '{"instruction":"旧任务派发"}', 'brief-hash', 'evidence-node', 'evidence-location', 'codex',
          '{"kind":"project"}', 'evidence-group', '2026-01-03');
        INSERT INTO work_attempts (id, request_id, sequence, session_id, command_id, created_at)
          VALUES ('evidence-attempt', 'evidence-request', 1, 'evidence-session', 'evidence-command', '2026-01-04');
      `);
      const before = digest(db);
      const beforeWork = db.prepare('SELECT id, request_id, session_id, command_id FROM work_attempts').all();

      migrate(db, evidenceMigration);

      expect(digest(db)).toBe(before);
      expect(db.prepare('SELECT id, request_id, session_id, command_id FROM work_attempts').all()).toEqual(beforeWork);
      expect(db.prepare('SELECT count(*) AS count FROM work_attempt_evidence').get()).toEqual({ count: 0 });
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      db.exec(`INSERT INTO work_attempt_evidence (id, attempt_id, session_id, command_id, epoch, seq, native_turn_id, turn_status, observed_at, source)
        VALUES ('evidence-row', 'evidence-attempt', 'evidence-session', 'evidence-command', 1, 1, 'native-turn', 'completed', '2026-01-05', 'snapshot')`);
      expect(db.prepare('SELECT turn_status FROM work_attempt_evidence WHERE id = ?').get('evidence-row')).toEqual({ turn_status: 'completed' });
      const sql = readFileSync(join(migrationRoot, evidenceMigration, 'migration.sql'), 'utf8');
      expect(sql).not.toMatch(/^\s*(?:ALTER|DROP|DELETE|UPDATE)\b/im);
    } finally { db.close(); }
  });

  it('adds the dispatch outbox without changing frozen attempts or legacy rows', () => {
    const db = new DatabaseSync(':memory:');
    const dispatchMigration = '20261211020000_harness_dispatches';
    try {
      for (const name of names.filter(name => name < dispatchMigration)) migrate(db, name);
      db.exec(`
        INSERT INTO tasks (id, title, revision, created_at, updated_at) VALUES ('dispatch-task', '旧任务', 1, '2026-01-01', '2026-01-02');
        INSERT INTO work_requests (id, owner_id, request_id, request_hash, source_kind, source_task_id,
          source_snapshot_json, brief_json, brief_hash, target_node_id, target_location_id, target_harness,
          target_json, group_id, created_at)
        VALUES ('dispatch-request', 'local-owner', 'dispatch-request', 'request-hash', 'task', 'dispatch-task',
          '{"kind":"task"}', '{"instruction":"旧任务派发"}', 'brief-hash', 'dispatch-node', 'dispatch-location', 'codex',
          '{"kind":"project"}', 'dispatch-group', '2026-01-03');
      `);
      const before = digest(db);
      migrate(db, dispatchMigration);
      expect(digest(db)).toBe(before);
      expect(db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'harness_dispatches'").get()).toEqual({ count: 1 });
      db.exec(`INSERT INTO harness_dispatches (id, work_request_id, owner_id, conversation_id, source_message_id,
        target_json, brief_hash, start_command_id, send_command_id, created_at, updated_at)
        VALUES ('dispatch-row', 'dispatch-request', 'local-owner', 'dispatch-conversation', 'dispatch-message',
        '{"nodeId":"dispatch-node"}', 'brief-hash', 'dispatch-start', 'dispatch-send', '2026-01-04', '2026-01-04')`);
      expect(db.prepare('SELECT state, attempt_count FROM harness_dispatches WHERE id = ?').get('dispatch-row')).toEqual({ state: 'pending_session', attempt_count: 0 });
      migrate(db, '20261211030000_dispatch_pinned_session');
      expect(db.prepare('SELECT pinned_session FROM harness_dispatches WHERE id = ?').get('dispatch-row')).toEqual({ pinned_session: 0 });
      migrate(db, '20261211040000_dispatch_input_evidence');
      expect(db.prepare('SELECT operation_id, input_json, workspace_id FROM harness_dispatches WHERE id = ?').get('dispatch-row'))
        .toEqual({ operation_id: null, input_json: '{}', workspace_id: null });
      migrate(db, '20261211050000_dispatch_plans');
      expect(db.prepare('SELECT authorized_at, authorization_id FROM harness_dispatches WHERE id = ?').get('dispatch-row'))
        .toEqual({ authorized_at: null, authorization_id: null });
      expect(db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'harness_dispatch_plans'").get()).toEqual({ count: 1 });
      migrate(db, '20261211060000_dispatch_authorization_hash');
      expect(db.prepare('SELECT authorization_hash FROM harness_dispatches WHERE id = ?').get('dispatch-row')).toEqual({ authorization_hash: '' });
      migrate(db, '20261211070000_work_final_results');
      expect(db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'work_attempt_final_results'").get()).toEqual({ count: 1 });
      migrate(db, '20261211080000_activity_dispatch_outbox');
      db.exec(`INSERT INTO harness_dispatches (id, work_request_id, owner_id, conversation_id, source_message_id,
        target_json, brief_hash, start_command_id, send_command_id, created_at, updated_at, operation_id)
        VALUES ('dispatch-row-2', 'dispatch-request', 'local-owner', 'dispatch-conversation', 'dispatch-message',
        '{"nodeId":"dispatch-node"}', 'brief-hash', 'dispatch-start-2', 'dispatch-send-2', '2026-01-05', '2026-01-05', 'op-2')`);
      expect(db.prepare("SELECT count(*) AS count FROM harness_dispatches WHERE work_request_id = 'dispatch-request'").get()).toEqual({ count: 2 });
      migrate(db, '20261213000000_delivery_response');
      expect(db.prepare('SELECT count(*) AS count FROM harness_dispatches WHERE response_json IS NULL').get()).toEqual({ count: 2 });
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      const sql = readFileSync(join(migrationRoot, dispatchMigration, 'migration.sql'), 'utf8');
      expect(sql).not.toMatch(/^\s*(?:ALTER|DROP|DELETE|UPDATE)\b/im);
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
