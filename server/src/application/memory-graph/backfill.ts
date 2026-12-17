// 回填（方案第五节、补充条款 A3）：把迁移前的工作图边分类，派生边补证据引用，手工边保留「手工」语义。
// 幂等：只动 sourceType 仍是 legacy 的行；不新建实体，不改记忆行，不覆盖用户决议。重跑两次结果相同。

import { Prisma, type PrismaClient } from '@prisma/client';
import { DERIVED_RELATIONS, GRAPH_ALGORITHM, INBOX_SCOPE, memoryEvidence, topicScope } from './model.js';
import { loadDenials } from './denial.js';

type Db = Prisma.TransactionClient | PrismaClient;
type NodeType = 'memory' | 'material' | 'task' | 'artifact' | 'entity';

export type BackfillReport = { derived: number; manualVerified: number; manualPending: number };

/** 节点所属的清单；节点不存在时返回 undefined。与图谱界面的定位规则一致。 */
export async function locatedTopicId(db: Db, type: NodeType, id: string): Promise<string | null | undefined> {
  if (type === 'memory') return (await db.memory.findUnique({ where: { id }, select: { topicId: true } }))?.topicId;
  if (type === 'material') return (await db.material.findUnique({ where: { id }, select: { topicId: true } }))?.topicId;
  if (type === 'task') return (await db.task.findUnique({ where: { id }, select: { topicId: true } }))?.topicId;
  if (type === 'entity') return (await db.entity.findUnique({ where: { id }, select: { topicId: true } }))?.topicId;
  const artifact = await db.artifact.findUnique({ where: { id }, select: { run: { select: { handoff: { select: { taskId: true } } } } } });
  if (!artifact) return undefined;
  return (await db.task.findUnique({ where: { id: artifact.run.handoff.taskId }, select: { topicId: true } }))?.topicId;
}

/**
 * 手工边的历史清单授权核验：两端都还在它当初建立时的清单里（收集箱算 inbox），才算核验通过。
 * 核验通过只记下那张清单，不补造任何记忆证据；核验不过进入待核对。
 */
export async function verifyManualLink(db: Db, link: { topicId: string | null; fromType: string; fromId: string; toType: string; toId: string }): Promise<string | null> {
  if (!['memory', 'material', 'task', 'artifact', 'entity'].includes(link.fromType) || !['memory', 'material', 'task', 'artifact', 'entity'].includes(link.toType)) return null;
  const [from, to] = await Promise.all([locatedTopicId(db, link.fromType as NodeType, link.fromId), locatedTopicId(db, link.toType as NodeType, link.toId)]);
  if (from === undefined || to === undefined || from !== link.topicId || to !== link.topicId) return null;
  return link.topicId ? topicScope(link.topicId) : INBOX_SCOPE;
}

/** 给一条新派生边用的来源列。被拒版本不写证据，保持不可见。 */
export async function derivedLinkSource(db: Db, memory: { id: string; revision: number; content: string }) {
  const denied = (await loadDenials(db, [memory.id])).some((denial) => denial.audience === null && denial.revision >= memory.revision);
  return { sourceType: 'derived', verification: 'not_required', verifiedScope: null, evidence: JSON.stringify(denied ? [] : memoryEvidence(memory)), algorithm: GRAPH_ALGORITHM };
}

export async function backfillMemoryGraph(db: Db): Promise<BackfillReport> {
  const report: BackfillReport = { derived: 0, manualVerified: 0, manualPending: 0 };
  const rows = await db.graphLink.findMany({ where: { sourceType: 'legacy' }, orderBy: { id: 'asc' } });
  for (const link of rows) {
    if ((DERIVED_RELATIONS as readonly string[]).includes(link.relation) && link.fromType === 'memory') {
      const memory = await db.memory.findUnique({ where: { id: link.fromId } });
      const source = memory ? await derivedLinkSource(db, memory) : { sourceType: 'derived', verification: 'not_required', verifiedScope: null, evidence: '[]', algorithm: GRAPH_ALGORITHM };
      await db.graphLink.update({ where: { id: link.id }, data: { ...source, topicId: link.topicId, revision: { increment: 1 } } });
      report.derived += 1;
      continue;
    }
    // 手工边：证据保持空数组；核验过的只记清单授权，核验不过进入待核对。
    const scope = await verifyManualLink(db, link);
    await db.graphLink.update({ where: { id: link.id }, data: { sourceType: 'manual', verification: scope ? 'verified' : 'pending', verifiedScope: scope, evidence: '[]', algorithm: GRAPH_ALGORITHM, revision: { increment: 1 } } });
    if (scope) report.manualVerified += 1; else report.manualPending += 1;
  }
  return report;
}
