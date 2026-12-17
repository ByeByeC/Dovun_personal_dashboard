// 统一图谱评测的图谱决议（工作项 #128）。全部走产品代码：工作实体和派生边由 syncLabelEntities 生成，
// 别名经 entity.alias.add 命令（所有者会话，带证据快照），个人实体经 personal.entity.create 命令，提及边由同一套规则推导。
// 只对合成库使用；由 memory-graph-eval.ts --decide 调用。
import { ownerActor } from '../server/src/application/security.js';
import { syncLabelEntities } from '../server/src/application/knowledge.js';
import { registerKnowledgeCommands } from '../server/src/application/knowledge.js';
import { registerGraphCommands } from '../server/src/application/knowledge-graph.js';
import { CommandService } from '../server/src/application/commands.js';
import { PERSONAL, THEMES } from './memory-graph-eval-data.js';

export async function writeGraphDecisions(dbPath: string) {
  process.env.DATABASE_URL = `file:${dbPath}`;
  process.env.DOVUN_SYNC_URL = ''; process.env.DOVUN_SYNC_TOKEN = ''; process.env.DOVUN_SERVER_MODE = '0';
  const { personalStore } = await import('../server/src/infrastructure/prisma.js');
  registerKnowledgeCommands();
  registerGraphCommands();
  const memories = await personalStore.memory.findMany({ where: { identityId: 'work' }, orderBy: { id: 'asc' } });
  await personalStore.$transaction(async (tx) => { for (const memory of memories) await syncLabelEntities(tx, { ...memory, labels: JSON.parse(memory.labels) }); });
  const commands = new CommandService();
  let sequence = 0;
  const submit = (command: Record<string, unknown>) => commands.submit(ownerActor, { requestId: `g128-decide-${++sequence}`, commands: [command as never] });
  for (const theme of THEMES) {
    const topicKey = theme.topicId ?? '';
    const entity = await personalStore.entity.findUniqueOrThrow({ where: { topicKey_name: { topicKey, name: theme.keyword } } });
    await submit({ kind: 'entity.alias.add', targetId: entity.id, expectedRevision: entity.revision, input: { entityId: entity.id, alias: theme.alias } });
  }
  for (const group of PERSONAL) await submit({ kind: 'personal.entity.create', input: { name: group.name, aliases: [group.alias] } });
  await personalStore.$disconnect();
}
