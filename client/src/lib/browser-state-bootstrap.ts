import { pairedWorkspace } from './paired-workspace.js';
import { migratePreferences } from './browser-state-migration.js';
export let preferenceMigrationError: unknown;
if (typeof window !== 'undefined' && !pairedWorkspace()) {
  try { migratePreferences(localStorage); migratePreferences(sessionStorage); }
  catch (error) { preferenceMigrationError = error; }
}
