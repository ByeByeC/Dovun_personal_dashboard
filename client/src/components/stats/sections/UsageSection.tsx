import { useTranslation } from 'react-i18next';
import type { StatsSectionError, StatsUsageSection, View } from '@/lib/api.js';
import { isSectionError } from '@/lib/stats-range.js';
import { navigationItem } from '@/lib/navigation-items.js';
import { Delta, MiniStat, Panel, SectionError, SectionFrame } from '../SectionShell.js';

function viewLabel(view: string, fallback: string) {
  try { return navigationItem(view as View).label; } catch { return fallback; }
}

export function UsageSection({ data, onRetry }: { data: StatsUsageSection | StatsSectionError; onRetry: () => void }) {
  const { t } = useTranslation('stats');
  if (isSectionError(data)) return <SectionError id="usage" title={t('usage.title')} message={data.error.message} onRetry={onRetry} />;
  return (
    <SectionFrame id="usage" title={t('usage.title')} summary={t('usage.summary')}>
      <div className="grid min-w-0 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Panel>
          <div data-testid="stats-usage-business"><MiniStat label={t('usage.business')} value={String(data.businessActiveDays.value)} /></div>
          <Delta current={data.businessActiveDays.value} previous={data.businessActiveDays.previous} />
        </Panel>
        <Panel>
          <div data-testid="stats-usage-interface"><MiniStat label={t('usage.interface')} value={String(data.interfaceActiveDays.value)} /></div>
          <Delta current={data.interfaceActiveDays.value} previous={data.interfaceActiveDays.previous} />
        </Panel>
        <Panel>
          <div data-testid="stats-usage-sessions"><MiniStat label={t('usage.sessions')} value={String(data.sessions.value)} /></div>
          <Delta current={data.sessions.value} previous={data.sessions.previous} />
        </Panel>
        <Panel>
          <div data-testid="stats-usage-views"><MiniStat label={t('usage.views')} value={String(data.views.value)} /></div>
          <Delta current={data.views.value} previous={data.views.previous} />
        </Panel>
      </div>
      {data.viewBreakdown.length > 0 && (
        <Panel>
          <h3 className="text-sm font-medium">{t('usage.breakdown')}</h3>
          <ul className="mt-3 space-y-2 text-sm">
            {data.viewBreakdown.map((row) => (
              <li key={row.view} className="flex items-center justify-between gap-3">
                <span className="min-w-0 truncate">{viewLabel(row.view, row.view)}</span>
                <span className="tabular-nums text-muted-foreground">{row.count}</span>
              </li>
            ))}
          </ul>
        </Panel>
      )}
      {data.detailRolledUp && <p className="text-sm text-muted-foreground">{t('usage.rolledUp')}</p>}
      <p className="text-xs text-muted-foreground">{t('usage.retention', { raw: data.retention.rawDays, daily: data.retention.dailyDays })}</p>
    </SectionFrame>
  );
}
