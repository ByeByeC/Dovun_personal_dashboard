import { existsSync, lstatSync, mkdirSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DomainError } from '../domain/task.js';
import { prisma } from '../infrastructure/prisma.js';
import { TrustStore } from '../mobile-access/trust-store.js';
import { desktopDataDir, isDesktopPackage, isServerMode } from './desktop-paths.js';
import { activeRunStatuses } from './handoff-contracts.js';
import { runSerializedCommand } from './commands.js';
import { publishWorkspaceChange, workspaceEvents } from './workspace-events.js';
import { desktopUnbindId, readSyncBinding, syncBindingPath, withWorkspaceBindingLock } from './sync-replica.js';

const invalid = () => new DomainError('SYNC_BINDING_CHANGED', '当前绑定已变化或无法从本机解除，请刷新后核对', 409);

function files() {
  const data = desktopDataDir(), staging = join(data, '.disconnect-sync');
  return { staging, binding: syncBindingPath(), trust: TrustStore.path(data),
    oldBinding: join(staging, 'sync-device.json'), oldTrust: join(staging, 'trust.json') };
}
function finish(rollback: boolean) {
  const { staging, binding, trust, oldBinding, oldTrust } = files();
  for (const [old, original] of [[oldTrust, trust], [oldBinding, binding]]) {
    if (!existsSync(old)) continue;
    if (rollback) {
      if (existsSync(original)) throw invalid();
      renameSync(old, original);
    } else unlinkSync(old);
  }
  rmdirSync(staging);
}

// SQLite commits the cursor removal last. If the process exits between renames
// and COMMIT, SQLite rolls back and the still-present cursor restores the files.
export async function recoverDesktopUnbind() {
  if (!isDesktopPackage() || isServerMode()) return;
  const { staging, oldBinding } = files();
  const dir = lstatSync(staging, { throwIfNoEntry: false });
  if (!dir) return;
  if (!dir.isDirectory()) throw invalid();
  finish(!existsSync(oldBinding) || !!await prisma.syncState.findUnique({ where: { id: 'local' } }));
}

export async function unbindDesktop(unbindId: string) {
  return withWorkspaceBindingLock(async () => {
    const verify = () => {
      if (!unbindId || desktopUnbindId(readSyncBinding()) !== unbindId) throw invalid();
    };
    verify();
    const { staging, binding, trust, oldBinding, oldTrust } = files();
    let staged = false;
    try {
      await runSerializedCommand(async tx => {
        verify();
        if (await tx.syncOutbox.count({ where: { state: { not: 'acked' } } })) {
          throw new DomainError('SYNC_PENDING', '仍有修改没有同步到服务器，请先同步再解除绑定');
        }
        const active = await tx.agentRun.count({ where: { state: { in: ['queued', 'running'] } } })
          + await tx.personalRuntimeTask.count({ where: { state: { in: ['running', 'reconciling'] } } })
          + await tx.run.count({ where: { status: { in: activeRunStatuses } } })
          + await tx.nodeJob.count({ where: { status: { in: ['queued', 'leased'] } } })
          + await tx.harnessCommand.count({ where: { status: { in: ['queued', 'dispatched'] } } })
          + await tx.orchestration.count({ where: { status: 'running' } });
        if (active) throw new DomainError('EXECUTION_ACTIVE', '仍有任务正在执行，请等任务结束后再解除绑定');
        if (!(await tx.syncState.deleteMany({ where: { id: 'local' } })).count) throw invalid();
        verify();
        const previous = lstatSync(trust, { throwIfNoEntry: false });
        if (previous && (!previous.isFile() || previous.nlink !== 1)) throw invalid();
        mkdirSync(staging, { mode: 0o700 });
        staged = true;
        // Never let a pre-binding phone reconnect on a different workspace.
        if (previous) renameSync(trust, oldTrust);
        renameSync(binding, oldBinding);
      });
    } catch (error) {
      if (staged) await recoverDesktopUnbind();
      throw error;
    }
    // End old Hub streams as soon as the transaction has committed, even if
    // post-commit file cleanup needs to be resumed at the next startup.
    try {
      workspaceEvents.emit('sync-unbound');
      publishWorkspaceChange({ kind: 'sync-binding' });
    } finally {
      finish(false);
    }
    return { bound: false };
  });
}
