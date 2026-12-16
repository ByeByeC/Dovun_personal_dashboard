import { describe, expect, it } from 'vitest';
import { presentUsageSection } from './stats-usage.js';

const zero = { value: 0, previous: 0 };
const measured = {
  businessActiveDays: zero,
  interfaceActiveDays: zero,
  sessions: zero,
  views: zero,
  viewBreakdown: [],
  detailRolledUp: false,
  retention: { rawDays: 90, dailyDays: 400 },
};

describe('present usage section', () => {
  it('keeps a complete section, including real zeros', () => {
    expect(presentUsageSection(measured)).toEqual(measured);
  });

  it('shows an older overview without usage as unavailable, not zeros', () => {
    const unavailable = { error: { code: 'USAGE_UNAVAILABLE', message: '' } };
    expect(presentUsageSection(undefined)).toEqual(unavailable);
    expect(presentUsageSection(null)).toEqual(unavailable);
    expect(presentUsageSection({ businessActiveDays: zero })).toEqual(unavailable);
  });

  it('keeps a temporary section failure instead of replacing it with zeros', () => {
    const failed = { error: { code: 'USAGE_FAILED', message: '暂不可用' } };
    expect(presentUsageSection(failed)).toEqual(failed);
  });
});
