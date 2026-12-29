// Private child of withDesktopSample. Never take an arbitrary existing workspace as input.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { PrismaClient } from '@prisma/client';

const [action, profile] = process.argv.slice(2);
const root = process.cwd();
const data = join(root, 'Application Support', 'dovun');
const url = (file: string) => 'file:' + file.replaceAll('\\', '/');
if (!basename(root).startsWith('dovun-upgrade-') || process.env.DOVUN_DATA_DIR !== data
    || process.env.DATABASE_URL !== url(join(data, 'dovun.db')) || process.env.HOME !== root) {
  throw Error('仅允许在独立的临时升级样本中运行');
}

const { prisma } = await import('../../src/infrastructure/prisma.js');
const { syncWorkspaceIdentity, appendGroupSyncOps } = await import('../../src/application/sync-log.js');
const { activeSyncBinding, syncStatus, workRecordBinding, writeSyncBinding } = await import('../../src/application/sync-replica.js');
const { desktopOwnerKeyPair } = await import('../../src/application/desktop-owner-proof.js');
const { ownerActor } = await import('../../src/application/security.js');
const { ResourceService } = await import('../../src/application/resources/service.js');

const peer = existsSync('peer.db') ? new PrismaClient({ datasourceUrl: url(join(root, 'peer.db')) }) : null;
const server = 'https://peer.invalid';
const stamp = '2026-12-01T00:00:00.000Z';
const times = { createdAt: stamp, updatedAt: stamp };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const nodeConfig = join(data, 'node', 'config.json');
const nodeState = join(data, 'node', 'state.json');

async function seed() {
  if (profile === 'empty') return;
  await syncWorkspaceIdentity();
  const task = await prisma.task.create({ data: { title: '核对清单', description: '保留这条备注', ...times } });
  if (profile === 'documents') {
    await prisma.task.create({ data: { title: '已核对', status: 'done', completedAt: stamp, ...times } });
    const service = new ResourceService();
    const doc = await service.create(ownerActor, {
      requestId: randomUUID(), title: '交接文档', format: 'markdown', content: '第一版',
    });
    await service.save(ownerActor, doc.id, {
      requestId: randomUUID(), expectedRevision: 1, format: 'markdown', content: '第二版',
    });
    await prisma.materialTaskLink.create({ data: {
      taskId: task.id, materialId: doc.id, manual: true, createdBy: ownerActor.id, createdAt: stamp,
    } });
  }
  // Exercise both non-default settings and explicitly saved defaults.
  await prisma.reviewRule.create({ data: {
    name: '合成复盘', frequency: 'daily', timeOfDay: '21:00', timeZone: 'Asia/Shanghai',
    includeInbox: true, enabled: profile !== 'hub', revision: 2, ...times,
  } });
  await prisma.autoMemoryScope.create({ data: {
    id: 'inbox', enabled: profile !== 'documents', revision: 2, ...times,
  } });

  if (!peer) return;
  const workspaceId = randomUUID();
  await peer.syncWorkspace.create({ data: { id: 'workspace', workspaceId, createdAt: stamp } });
  const token = randomBytes(32).toString('base64url');
  const device = { name: '合成设备', tokenHash: digest(token), createdAt: stamp };
  if (profile === 'hub') {
    await peer.syncDevice.create({ data: { ...device, id: randomUUID() } });
    await peer.task.create({ data: task });
    const empty = { tasks: {}, topics: {}, tags: {} };
    await peer.$transaction(tx => appendGroupSyncOps(tx, randomUUID(), { entities: empty },
      { entities: { ...empty, tasks: { [task.id]: { ...task, tagIds: [] } } } }));
    await prisma.syncState.create({ data: { id: 'local', baselineReady: true, appliedHubSeq: 1, updatedAt: stamp } });
    writeSyncBinding({ workspaceId, url: server, token, ownerKey: desktopOwnerKeyPair() });
  } else {
    const node = await peer.agentNode.create({ data: { ...device, updatedAt: stamp, pairingRevision: 2 } });
    mkdirSync(join(data, 'node'), { mode: 0o700 });
    writeFileSync(nodeConfig, JSON.stringify({ server, token, maxConcurrent: 2 }), { mode: 0o600 });
    writeFileSync(nodeState, JSON.stringify({ nodeId: node.id, server, updatedAt: stamp }), { mode: 0o600 });
  }
}

function privateFile(path: string) {
  if (!existsSync(path)) return null;
  if (process.platform !== 'win32' && (statSync(path).mode & 0o077)) throw Error('样本绑定文件权限过宽');
  return JSON.parse(readFileSync(path, 'utf8'));
}

async function inspect() {
  const tasks = await prisma.task.findMany({ orderBy: { id: 'asc' } });
  const materials = await prisma.material.findMany({
    orderBy: { id: 'asc' }, include: { versions: { orderBy: { revision: 'asc' } }, taskLinks: true },
  });
  const rules = await prisma.reviewRule.findMany({ orderBy: { id: 'asc' } });
  const scopes = await prisma.autoMemoryScope.findMany({ orderBy: { id: 'asc' } });
  const workspace = await prisma.syncWorkspace.findUnique({ where: { id: 'workspace' } });
  const remote = await peer?.syncWorkspace.findUnique({ where: { id: 'workspace' } });
  const status = await syncStatus();
  const binding = activeSyncBinding();
  const device = await peer?.syncDevice.findFirst();
  const config = privateFile(nodeConfig);
  const state = privateFile(nodeState);
  const syncFile = privateFile(join(data, 'sync-device.json'));
  const work = await workRecordBinding();
  if (status.mode !== 'local' || Boolean(device) !== Boolean(binding) || Boolean(syncFile) !== Boolean(binding) ||
      status.bound !== Boolean(binding) || work?.workspaceId !== binding?.workspaceId) {
    throw Error('同步绑定与实际工作区不一致');
  }
  if (binding) {
    const tip = await peer?.syncOp.findFirst({ orderBy: { seq: 'desc' } });
    if (!device || device.tokenHash !== digest(binding.token) || !remote || remote.workspaceId !== binding.workspaceId || binding.url !== server ||
        remote.workspaceId === workspace?.workspaceId || !binding.ownerKey || !tip || tip.seq !== status.appliedHubSeq ||
        tip.entityId !== tasks[0]?.id) throw Error('Hub 工作区、设备或同步位置不匹配');
  }
  const node = await peer?.agentNode.findFirst();
  if (config || state || node) {
    if (!config || !state || !node || !remote || config.server !== server || state.server !== config.server ||
        state.nodeId !== node.id || node.tokenHash !== digest(config.token) || node.status !== 'active' ||
        node.deletedAt || config.revokedAt || existsSync(join(data, 'node', 'revoked-token.sha256'))) {
      throw Error('执行端配对身份不匹配或已撤销');
    }
  }
  const summary = {
    tasks: tasks.length, completed: tasks.filter(t => t.status === 'done').length, materials: materials.length,
    versions: materials.reduce((n, m) => n + m.versions.length, 0), links: materials.reduce((n, m) => n + m.taskLinks.length, 0),
    localIdentity: Boolean(workspace), bound: status.bound, baselineReady: status.baselineReady,
    hubSeq: status.appliedHubSeq, pending: status.pending, imports: await prisma.syncImport.count(),
    pairingRevision: node?.pairingRevision ?? null,
    review: rules.map(r => r.enabled), autoMemory: scopes.map(s => s.enabled),
  };
  // Compare exact identities, content and private files across processes without emitting their values.
  const records = { tasks, materials, workspace, remote, rules, scopes, syncFile, device, config, state, node };
  const witness = digest(JSON.stringify(records));
  // A first pairing creates the empty profile's local workspace identity.
  // Compare everything else against the full witness from before pairing.
  const beforeIdentity = profile === 'empty' && workspace ? digest(JSON.stringify({ ...records, workspace: null })) : undefined;
  return { summary, witness, beforeIdentity };
}

try {
  if (action === 'seed') await seed();
  else if (action === 'inspect') process.stdout.write(JSON.stringify(await inspect()));
  else throw Error('未知样本操作');
} finally {
  await prisma.$disconnect();
  await peer?.$disconnect();
}
