import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { RequestHandler } from 'express';
import { desktopDataDir, isDesktopPackage, isServerMode } from '../application/desktop-paths.js';
import { syncBindingPath } from '../application/sync-replica.js';
import { prisma } from '../infrastructure/prisma.js';
import { runtimeEnv } from '../shared/runtime-env.js';

async function eligibleForFirstTask() {
  if (!isDesktopPackage() || isServerMode()) return false;
  // A binding may be offline, revoked or only partially imported. Never open or repair it here.
  if (runtimeEnv('SYNC_URL') || runtimeEnv('SYNC_TOKEN') || existsSync(syncBindingPath())) return false;
  const data = desktopDataDir();
  if (['node/config.json', 'node/state.json', '.dovun-migration.json', 'legacy-draft-import.json']
    .some(file => existsSync(join(data, file)))) return false;

  // Today omits undated, completed, future and deleted tasks. Probe the workspace in one
  // read without counting rows or loading any content. Ignore automatically created
  // sessions, workspace identity, usage counters, migrated root and default inbox scheduler.
  const [row] = await prisma.$queryRaw<Array<{ used: number | bigint }>>`
    SELECT EXISTS (
      SELECT 1 FROM tasks UNION ALL SELECT 1 FROM topics UNION ALL SELECT 1 FROM tags
      UNION ALL SELECT 1 FROM change_records UNION ALL SELECT 1 FROM conversations
      UNION ALL SELECT 1 FROM Material UNION ALL SELECT 1 FROM Memory
      UNION ALL SELECT 1 FROM LibraryFolder WHERE id != 'migration-library-root-v1' OR revision > 1
      UNION ALL SELECT 1 FROM LibraryTag
      UNION ALL SELECT 1 FROM ReviewRule UNION ALL SELECT 1 FROM PersonalSchedule
      UNION ALL SELECT 1 FROM PersonalTurn UNION ALL SELECT 1 FROM PluginConnection
      UNION ALL SELECT 1 FROM AutoMemoryScope WHERE id != 'inbox' OR revision > 1 OR enabled = 0
      UNION ALL SELECT 1 FROM Connection UNION ALL SELECT 1 FROM AgentNode
      UNION ALL SELECT 1 FROM desktop_dispatch_trusts UNION ALL SELECT 1 FROM push_subscriptions
      UNION ALL SELECT 1 FROM sync_devices UNION ALL SELECT 1 FROM sync_imports
      UNION ALL SELECT 1 FROM sync_state UNION ALL SELECT 1 FROM work_requests
      UNION ALL SELECT 1 FROM Project UNION ALL SELECT 1 FROM harness_sessions
      UNION ALL SELECT 1 FROM learning_maps UNION ALL SELECT 1 FROM Skill
      UNION ALL SELECT 1 FROM focus_sessions UNION ALL SELECT 1 FROM plan_time_bands
      UNION ALL SELECT 1 FROM app_settings WHERE active_model_profile_id != '' OR model_profiles_json != '[]'
    ) AS used`;
  return Number(row.used) === 0;
}

export const desktopFirstUse: RequestHandler = async (_req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json({ data: { eligible: await eligibleForFirstTask() }, error: null });
  } catch (error) { next(error); }
};
