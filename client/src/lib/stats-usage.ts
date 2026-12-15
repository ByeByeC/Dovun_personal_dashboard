import type { StatsSectionError, StatsUsageSection } from './api.js';
import { isSectionError } from './stats-range.js';

const unavailable: StatsSectionError = { error: { code: 'USAGE_UNAVAILABLE', message: '' } };

function isUsageSection(value: object): value is StatsUsageSection {
  const section = value as Partial<StatsUsageSection>;
  const retention = section.retention;
  return !!section.businessActiveDays
    && !!section.interfaceActiveDays
    && !!section.sessions
    && !!section.views
    && Array.isArray(section.viewBreakdown)
    && typeof section.detailRolledUp === 'boolean'
    && !!retention
    && typeof retention.rawDays === 'number'
    && typeof retention.dailyDays === 'number';
}

/** Older hubs omit usage. A missing or partial section stays unavailable instead of looking like measured zeros. */
export function presentUsageSection(usage: unknown): StatsUsageSection | StatsSectionError {
  if (!usage || typeof usage !== 'object') return unavailable;
  if (isSectionError(usage)) return usage;
  if (isUsageSection(usage)) return usage;
  return unavailable;
}
