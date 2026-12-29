// 在 1.2 的一次性桌面样本中单独运行。网络试验本身不会导入应用或打开数据库。
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';

const root = process.cwd();
const data = join(root, 'Application Support', 'dovun');
if (!basename(root).startsWith('dovun-upgrade-') || process.env.HOME !== root ||
    process.env.DOVUN_DATA_DIR !== data || process.env.DATABASE_URL !== 'file:' + join(data, 'dovun.db').replaceAll('\\', '/')) {
  throw Error('请通过桌面升级样本运行');
}
const { CommandService } = await import('../../server/src/application/commands.ts');
const { ownerActor } = await import('../../server/src/application/security.ts');
const { prisma } = await import('../../server/src/infrastructure/prisma.ts');
try {
  const title = '断开连接后，在电脑上记一件事';
  await new CommandService().submit(ownerActor, {
    requestId: randomUUID(), commands: [{ kind: 'task.create', input: { title } }],
  });
  if (await prisma.task.count({ where: { title } }) !== 1) throw Error('本机任务未正确保存');
} finally {
  await prisma.$disconnect();
}
