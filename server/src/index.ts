import { personalIntegration, personalWorkerScopes } from './personal/runtime/integration.js';
import { startPersonalWorker } from './personal/runtime/worker.js';
import { coordinatorWork } from './application/coordinator-work.js';
import './shared/runtime-bootstrap.js';
import { registerDataWriter } from './shared/data-guard.js';
import { runtimeEnv } from './shared/runtime-env.js';
import { agent, app, reviewService } from './app.js';
import { DESKTOP_PORT, isDesktopPackage, isServerMode, publicWorkspaceUrl, desktopDataDir } from './application/desktop-paths.js';
import { resolveOwnerKeyHash } from './application/security.js';
import { connectDesktopLogin, developmentLoginFile } from './desktop-login.js';
import { resumeMobileAccess, stopMobileAccess } from './mobile-access/runtime.js';
import { reconcileLocalRuns } from './application/runs.js';
import { startReviewScheduler } from './application/reviews.js';
import { startReminderScheduler } from './application/reminders.js';
import { sharedAutoMemoryService, startAutoMemoryScheduler } from './application/auto-memory.js';
import { recoverInterruptedUploads } from './application/library/uploads.js';
import { startLibraryWorker } from './application/library/worker.js';
import { mountDesktopStatic } from './desktop-static.js';
import { startOrchestrationScheduler } from './application/orchestration/service.js';
import { activeSyncBinding } from './application/sync-replica.js';
import { workspaceEvents } from './application/workspace-events.js';
import { startPracticeWorker } from './application/learning-practice/worker.js';
import { startWorkDispatchWorker } from './application/work-dispatch.js';
import { startProductUsageMaintenance } from './application/product-usage.js';

async function start() {
  process.title = 'dovun-server';
  if (isDesktopPackage() || isServerMode()) await registerDataWriter(desktopDataDir());
  if (isDesktopPackage() || isServerMode()) {
    // Finish a snapshot import staged by the previous process, then restore seed.zip
    // on a fresh deployment, both before the first migration touches the database.
    const { applyPendingImport, maybeSeedSnapshot } = await import('./application/snapshots.js');
    applyPendingImport();
    await maybeSeedSnapshot().catch((error) => console.error('seed 快照导入失败：', error));
    const { migrateDatabase } = await import('./db-migrate.js');
    await migrateDatabase();
    const { recoverDesktopUnbind } = await import('./application/desktop-unbind.js');
    await recoverDesktopUnbind();
  }
  // A generated server key is kept in the private data directory.
  if (isServerMode()) resolveOwnerKeyHash();
  const staticDir = runtimeEnv('STATIC_DIR') ?? (process.env.DOVUN_CONTAINER === '1' ? '/app/client-dist' : undefined);
  if (staticDir) mountDesktopStatic(app, staticDir);
  const autoMemory = sharedAutoMemoryService();
  const validationOnly = runtimeEnv('COORDINATOR_DISABLED') === '1';
  let replica = Boolean(activeSyncBinding()) || validationOnly;
  console.log(`Workspace execution: ${validationOnly ? 'validation candidate; scheduling paused' : replica ? 'local replica; cloud schedules' : 'workspace coordinator'}`);
  if (!replica) { await autoMemory.prepareStartup(); await agent.boot(); }

  const port = Number(process.env.PORT) || (isDesktopPackage() ? DESKTOP_PORT : 3016);
  const host = isServerMode() ? runtimeEnv('BIND_HOST') ?? '0.0.0.0' : '127.0.0.1';
  process.env.CLIENT_ORIGIN ??= isDesktopPackage()
    ? `http://127.0.0.1:${port}`
    : isServerMode()
      ? publicWorkspaceUrl()
      : 'http://127.0.0.1:5176,http://localhost:5176';
  const server = app.listen(port, host, () => {
    const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
    console.log(`API listening on http://${displayHost}:${port}`);
    console.log(`MCP listening on http://${displayHost}:${port}/mcp`);
    if (isDesktopPackage() && !isServerMode()) {
      connectDesktopLogin(process.stdin, process.stdout);
      console.log('dovun-local-ready');
      resumeMobileAccess();
    } else if (!isServerMode()) {
      console.log('Development login file:', developmentLoginFile(process.env.CLIENT_ORIGIN!.split(',')[0].trim()));
    }
    if (!replica) void coordinatorWork(() => reconcileLocalRuns());
  });
  server.on('error', (error: NodeJS.ErrnoException) => {
    console.error(error.code === 'EADDRINUSE' ? `端口 ${port} 已被占用` : error);
    process.exit(1);
  });
  if (isDesktopPackage()) {
    process.stdin.resume();
    process.stdin.on('end', () => {
      stopMobileAccess();
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 1_500).unref();
    });
  }
  const timer = setInterval(() => { if (!replica) void coordinatorWork(() => reconcileLocalRuns()); }, 2_000);
  timer.unref();
  const stopOrchestrations = replica ? () => {} : startOrchestrationScheduler();
  const stopReviews = replica ? () => {} : startReviewScheduler(reviewService);
  const stopReminders = replica ? () => {} : startReminderScheduler();
  const stopPersonal = replica ? () => {} : startPersonalWorker({
    ...personalIntegration, scopes: personalWorkerScopes,
    onError: code => console.error('Personal assistant worker:', code),
  });
  const stopAutoMemory = replica ? () => {} : startAutoMemoryScheduler(autoMemory);
  if (!replica) void coordinatorWork(() => recoverInterruptedUploads());
  const stopLibrary = replica ? () => {} : startLibraryWorker();
  const stopPractice = replica ? () => {} : startPracticeWorker();
  const stopWorkDispatch = replica ? () => {} : startWorkDispatchWorker();
  const bound = () => { replica = true; stopOrchestrations(); stopReviews(); stopReminders(); stopPersonal(); stopAutoMemory(); stopLibrary(); stopPractice(); stopWorkDispatch(); agent.stopScheduler(); };
  workspaceEvents.on('sync-bound', bound);
  const { startSnapshotScheduler } = await import('./application/snapshots.js');
  const stopSnapshots = startSnapshotScheduler();
  // Each database expires its own usage rows, including a bound Mac's leftovers. Binding does not stop it.
  const stopUsageMaintenance = startProductUsageMaintenance();
  const { startReplicaSync } = await import('./application/sync-replica.js');
  const stopSync = startReplicaSync();
  server.on('close', () => { workspaceEvents.off('sync-bound', bound); clearInterval(timer); stopOrchestrations(); stopReviews(); stopReminders(); stopPersonal(); stopAutoMemory(); stopLibrary(); stopPractice(); stopWorkDispatch(); stopSnapshots(); stopUsageMaintenance(); stopSync(); agent.stopScheduler(); });
}

start().catch((error) => {
  console.error(error);
  process.exit(1);
});
