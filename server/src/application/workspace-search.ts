import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../infrastructure/prisma.js';
import { assertOwner, type Actor } from './security.js';
import type { DiscoveryHit, DiscoveryResults, SearchGroup } from '../domain/workspace-discovery.js';

const input = z
  .object({
    q: z.string().trim().min(1).max(200),
    group: z.enum(['task', 'topic', 'conversation', 'harness']).optional(),
    offset: z.coerce.number().int().min(0).max(10000000).default(0),
  })
  .strict();
const size = 16;
const groups: SearchGroup[] = ['task', 'topic', 'conversation', 'harness'];

// instr treats %, _ and backslashes literally. Never fetch an entire transcript or an
// attachment to display a result. Choose a single matching visible turn per conversation.
export async function workspaceSearch(actor: Actor, query: unknown): Promise<DiscoveryResults> {
  assertOwner(actor);
  const { q, group, offset } = input.parse(query);
  const page = Prisma.sql`LIMIT ${size + 1} OFFSET ${offset}`;
  const needle = Prisma.sql`lower(${q})`;
  async function hits(name: SearchGroup): Promise<DiscoveryHit[]> {
    if (name === 'task') {
      const rows = await prisma.$queryRaw<{ id: string; title: string; dueDate: string | null; status: string }[]>`
    SELECT t.id,substr(t.title,1,240) AS title,t.due_date AS dueDate,t.status
    FROM tasks t LEFT JOIN topics p ON t.topic_id=p.id
    WHERE t.deleted_at IS NULL AND p.archived_at IS NULL AND
      (instr(lower(t.title),${needle}) OR instr(lower(t.description),${needle}) OR instr(lower(t.result_summary),${needle}))
    ORDER BY instr(lower(t.title),${needle})>0 DESC,t.updated_at DESC,t.id ${page}`;
      return rows.map((r) => ({
        title: r.title,
        target: { kind: 'task', id: r.id },
        note: r.dueDate,
        done: r.status === 'done',
      }));
    }
    if (name === 'topic') {
      const rows = await prisma.$queryRaw<{ id: string; name: string }[]>`
    SELECT id,name FROM topics WHERE archived_at IS NULL AND
       (instr(lower(name),${needle}) OR instr(lower(description),${needle}) OR instr(lower(goal),${needle}))
    ORDER BY instr(lower(name),${needle})>0 DESC,updated_at DESC,id ${page}`;
      return rows.map((r) => ({ title: r.name, target: { kind: 'topic', id: r.id } }));
    }
    if (name === 'conversation') {
      const rows = await prisma.$queryRaw<
        { id: string; identity: 'work' | 'study'; messageId: string; excerpt: string }[]
      >`
    WITH matches AS (
     SELECT c.id,c.identity_id AS identity,m.id AS messageId,m.created_at AS at,
       row_number() OVER (PARTITION BY c.id ORDER BY m.created_at DESC,m.id DESC) AS position
     FROM messages m JOIN conversations c ON c.id=m.conversation_id
     WHERE c.identity_id IN ('work','study') AND m.role IN ('user','assistant') AND instr(lower(m.content),${needle})
    )
    SELECT x.id,x.identity,x.messageId,substr(m.content,max(1,instr(lower(m.content),${needle})-28),160) AS excerpt
    FROM matches x JOIN messages m ON m.id=x.messageId WHERE x.position=1
    ORDER BY x.at DESC,x.id ${page}`;
      return rows.map((r) => ({
        title: r.excerpt.trim(),
        target: { kind: 'conversation', id: r.id, messageId: r.messageId, identity: r.identity },
      }));
    }
    const rows = await prisma.$queryRaw<
      { id: string; label: string; harness: string; locationId: string; projectName: string }[]
    >`
   WITH names AS (
    SELECT s.id,s.harness,s.locationId,s.projectName,s.updatedAt,
     coalesce(nullif(s.title,''),nullif(s.nativeTitle,''),(
       SELECT CASE WHEN json_valid(c.payload) THEN substr(json_extract(c.payload,'$.text'),1,48) END
       FROM harness_commands c WHERE c.sessionId=s.id AND c.status='accepted' AND instr(c.payload,'"operation":"send"')>0
       ORDER BY c.createdAt,c.commandId LIMIT 1
     ),s.projectName) AS label
    FROM harness_sessions s WHERE s.archivedAt IS NULL
   )
   SELECT id,substr(label,1,200) AS label,harness,locationId,projectName FROM names
    WHERE instr(lower(label),${needle}) OR instr(lower(projectName),${needle})
    ORDER BY updatedAt DESC,id ${page}`;
    return rows.map((r) => ({
      title: r.label,
      note: r.projectName,
      target: { kind: 'harness', id: r.id, harness: r.harness, project: r.locationId },
    }));
  }
  const results: DiscoveryResults = {};
  await Promise.all(
    (group ? [group] : groups).map(async (kind) => {
      const rows = await hits(kind);
      results[kind] = { items: rows.slice(0, size), next: rows.length > size ? offset + size : null };
    }),
  );
  return results;
}
