import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainError } from '../domain/task.js';

export type SnapshotMergeCounts = { inserted: number; skipped: number };

const mergeScript = String.raw`
import { DatabaseSync } from 'node:sqlite';

const livePath = process.argv[2];
const incomingPath = process.argv[3];
const db = new DatabaseSync(livePath);
const skip = new Set(['_prisma_migrations', 'LocalSession', 'local_sessions', 'app_settings', 'LibraryUpload', 'RequestReceipt', 'app_data_migrations', 'sync_ops', 'sync_devices', 'sync_conflicts', 'sync_outbox', 'sync_state']);
const derived = new Set(['MaterialExtraction', 'MaterialChunk', 'LibrarySearchDocument', 'LibrarySearchNormMap', 'LibrarySearchPosting']);

function q(name) {
  return '"' + String(name).replaceAll('"', '""') + '"';
}
function names(schema) {
  return db.prepare("SELECT name FROM " + schema + ".sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((row) => row.name);
}
function columns(schema, table) {
  return db.prepare('PRAGMA ' + schema + '.table_info(' + q(table) + ')').all().map((row) => row.name);
}
function count(schema, table) {
  return db.prepare('SELECT COUNT(*) AS n FROM ' + schema + '.' + q(table)).get().n;
}

const before = new Map();
const incomingCount = new Map();
const touched = [];
let mainTables = new Set();
let incomingTables = new Set();

function insert(table, whereSql) {
  if (!mainTables.has(table) || !incomingTables.has(table)) return;
  const liveColumns = columns('main', table);
  const incomingColumns = columns('incoming', table);
  if (liveColumns.join('\0') !== incomingColumns.join('\0')) throw new Error('表 ' + table + ' 的列与当前库不一致');
  const cols = liveColumns.map(q).join(', ');
  before.set(table, count('main', table));
  incomingCount.set(table, count('incoming', table));
  touched.push(table);
  db.prepare('INSERT OR IGNORE INTO main.' + q(table) + ' (' + cols + ') SELECT ' + cols + ' FROM incoming.' + q(table) + ' AS src ' + whereSql).run();
}

try {
  db.exec('PRAGMA busy_timeout = 30000');
  db.exec("ATTACH DATABASE '" + incomingPath.replaceAll("'", "''") + "' AS incoming");
  mainTables = new Set(names('main'));
  incomingTables = new Set(names('incoming'));
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN IMMEDIATE');
  if (mainTables.has('MaterialVersion')) {
    db.exec('CREATE TEMP TABLE versions_before (id TEXT PRIMARY KEY)');
    db.exec('INSERT INTO versions_before SELECT id FROM main."MaterialVersion"');
  }
  // 统一图谱的拒绝记录（#128 A2）：并入只补缺失的行，旧快照里已退役、已硬删除的记忆不能借此回来。
  // 先记下并入前这些表的行，并入后再丢弃其中被拒的行。
  const denialGuarded = [['Memory', 'id'], ['MemoryVersion', 'id'], ['EntityAlias', 'id'], ['GraphLink', 'id'], ['PersonalFactAccess', 'memoryId']].filter(([table]) => mainTables.has(table) && incomingTables.has(table));
  for (const [table, key] of denialGuarded) {
    db.exec('CREATE TEMP TABLE before_' + table + ' (id TEXT PRIMARY KEY)');
    db.exec('INSERT INTO before_' + table + ' SELECT ' + q(key) + ' FROM main.' + q(table));
  }
  const versionParents = { MaterialVersion: ['Material', 'materialId'], MemoryVersion: ['Memory', 'memoryId'], SkillVersion: ['Skill', 'skillId'] };
  for (const table of mainTables) {
    if (skip.has(table) || derived.has(table) || !incomingTables.has(table)) continue;
    const parent = versionParents[table];
    // A page ahead of the body we keep would split the pair; leave it out and count it as skipped.
    insert(table, parent ? 'WHERE NOT EXISTS (SELECT 1 FROM main.' + q(parent[0]) + ' b WHERE b.id = src.' + q(parent[1]) + ' AND b.revision < src.revision)' : '');
  }
  if (mainTables.has('MemoryGraphDenial')) {
    const guarded = (table) => denialGuarded.some(([name]) => name === table);
    const inserted = (table, key) => '(SELECT ' + q(key) + ' FROM main.' + q(table) + ' EXCEPT SELECT id FROM before_' + table + ')';
    // 记忆和版本：不带受众的拒绝（退役、硬删除）覆盖到登记的版本为止；更新的版本不受影响。
    for (const [table, key] of [['Memory', 'id'], ['MemoryVersion', 'memoryId']]) {
      if (!guarded(table)) continue;
      db.exec('DELETE FROM main.' + q(table) + ' WHERE id IN ' + inserted(table, 'id') + ' AND EXISTS (SELECT 1 FROM main."MemoryGraphDenial" d WHERE d.audience IS NULL AND d.memoryId = main.' + q(table) + '.' + key + ' AND d.revision >= main.' + q(table) + '.revision)');
    }
    // 个人授权行：记忆已被拒且没有更新的有效版本时，授权行也不回来。
    if (guarded('PersonalFactAccess')) {
      db.exec('DELETE FROM main."PersonalFactAccess" WHERE memoryId IN ' + inserted('PersonalFactAccess', 'memoryId') + ' AND EXISTS (SELECT 1 FROM main."MemoryGraphDenial" d LEFT JOIN main."Memory" m ON m.id = d.memoryId WHERE d.audience IS NULL AND d.memoryId = main."PersonalFactAccess".memoryId AND (m.id IS NULL OR d.revision >= m.revision))');
    }
    // 派生边和别名：证据版本不新于拒绝记录的来源行不保留；证据版本更新（例如退役后撤销产生的新版本）不受影响。
    if (guarded('GraphLink')) {
      db.exec('DELETE FROM main."GraphLink" WHERE id IN ' + inserted('GraphLink', 'id') + ' AND EXISTS (SELECT 1 FROM main."MemoryGraphDenial" d WHERE d.audience IS NULL AND (EXISTS (SELECT 1 FROM json_each(main."GraphLink".evidence) e WHERE json_extract(e.value, \'$.type\') = \'memory\' AND json_extract(e.value, \'$.id\') = d.memoryId AND json_extract(e.value, \'$.revision\') <= d.revision) OR (main."GraphLink".fromType = \'memory\' AND d.memoryId = main."GraphLink".fromId AND json_array_length(main."GraphLink".evidence) = 0)))');
    }
    if (guarded('EntityAlias')) {
      db.exec('DELETE FROM main."EntityAlias" WHERE id IN ' + inserted('EntityAlias', 'id') + ' AND EXISTS (SELECT 1 FROM json_each(main."EntityAlias".evidence) e, main."MemoryGraphDenial" d WHERE d.audience IS NULL AND json_extract(e.value, \'$.type\') = \'memory\' AND json_extract(e.value, \'$.id\') = d.memoryId AND json_extract(e.value, \'$.revision\') <= d.revision)');
    }
  }
  db.exec('CREATE TEMP TABLE merged_material_versions (id TEXT PRIMARY KEY, materialId TEXT, revision INTEGER)');
  if (mainTables.has('MaterialVersion')) {
    db.exec('INSERT INTO merged_material_versions (id, materialId, revision) SELECT id, materialId, revision FROM main."MaterialVersion" WHERE id NOT IN (SELECT id FROM versions_before)');
  }
  if (mainTables.has('MaterialExtraction')) {
    db.exec('CREATE TEMP TABLE extractions_before (id TEXT PRIMARY KEY)');
    db.exec('INSERT INTO extractions_before SELECT id FROM main."MaterialExtraction"');
  }
  insert('MaterialExtraction', 'WHERE EXISTS (SELECT 1 FROM merged_material_versions v WHERE v.materialId = src.materialId AND v.revision = src.revision)');
  db.exec('CREATE TEMP TABLE merged_extractions (id TEXT PRIMARY KEY)');
  if (mainTables.has('MaterialExtraction')) {
    db.exec('INSERT INTO merged_extractions SELECT id FROM main."MaterialExtraction" WHERE id NOT IN (SELECT id FROM extractions_before)');
  }
  insert('MaterialChunk', 'WHERE src.extractionId IN (SELECT id FROM merged_extractions)');
  if (mainTables.has('LibrarySearchDocument')) {
    db.exec('CREATE TEMP TABLE search_docs_before (id TEXT PRIMARY KEY)');
    db.exec('INSERT INTO search_docs_before SELECT id FROM main."LibrarySearchDocument"');
  }
  insert('LibrarySearchDocument', 'WHERE EXISTS (SELECT 1 FROM merged_material_versions v WHERE v.materialId = src.materialId AND v.revision = src.revision)');
  db.exec('CREATE TEMP TABLE merged_search_docs (id TEXT PRIMARY KEY)');
  if (mainTables.has('LibrarySearchDocument')) {
    db.exec('INSERT INTO merged_search_docs SELECT id FROM main."LibrarySearchDocument" WHERE id NOT IN (SELECT id FROM search_docs_before)');
  }
  insert('LibrarySearchNormMap', 'WHERE src.documentId IN (SELECT id FROM merged_search_docs)');
  insert('LibrarySearchPosting', 'WHERE src.documentId IN (SELECT id FROM merged_search_docs)');
  for (let pass = 0; pass < 10; pass += 1) {
    const bad = db.prepare('PRAGMA foreign_key_check').all();
    if (!bad.length) break;
    for (const row of bad) db.prepare('DELETE FROM main.' + q(row.table) + ' WHERE rowid = ?').run(row.rowid);
  }
  const left = db.prepare('PRAGMA foreign_key_check').all();
  if (left.length) throw new Error('并入后仍有 ' + left.length + ' 条外键错误');
  let inserted = 0;
  let skipped = 0;
  for (const table of touched) {
    const gained = Math.max(0, count('main', table) - before.get(table));
    inserted += gained;
    skipped += Math.max(0, incomingCount.get(table) - gained);
  }
  db.exec('COMMIT');
  process.stdout.write(JSON.stringify({ inserted, skipped }));
} catch (error) {
  try { db.exec('ROLLBACK'); } catch { /* The transaction may not have started. */ }
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
} finally {
  db.close();
}
`;

/** Inserts snapshot rows whose primary key is absent. Runs in a child process so node:sqlite can open the live file. */
export async function mergeSnapshotDatabase(livePath: string, incomingPath: string): Promise<SnapshotMergeCounts> {
  const directory = await mkdtemp(join(tmpdir(), 'wwa-merge-script-'));
  const script = join(directory, 'merge.mjs');
  try {
    await writeFile(script, mergeScript);
    const stdout = execFileSync(process.execPath, ['--experimental-sqlite', script, livePath, incomingPath], { encoding: 'utf8' });
    const parsed = JSON.parse(stdout) as Partial<SnapshotMergeCounts>;
    if (typeof parsed.inserted !== 'number' || typeof parsed.skipped !== 'number') throw new Error('并入结果缺少计数');
    return { inserted: parsed.inserted, skipped: parsed.skipped };
  } catch (error) {
    const detail = error instanceof Error && 'stderr' in error && error.stderr ? String(error.stderr).trim() : error instanceof Error ? error.message : String(error);
    throw new DomainError('SNAPSHOT_MERGE_FAILED', `并入快照失败：${detail}`, 500);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
