import type { CSSProperties } from 'react';
import type { PlanTimeBand, TimeBandColor } from '@/lib/api.js';
import { isoWeekday, planMinutePx, resolveTimeBandSegments, timeBandGeometry, timeBandSegmentLabels } from '@/lib/plan-time-bands.js';

const segmentStyle = (color: TimeBandColor, top: number, height: number): CSSProperties => ({
  top, height,
  backgroundColor: `color-mix(in srgb, var(--time-band-${color}-bg) 48%, var(--card))`,
} as CSSProperties);

export function TimeBandLayer({ bands, dateKey, occupied, startMinute = 0, endMinute = 1440 }: {
  bands: readonly PlanTimeBand[];
  dateKey: string;
  occupied: readonly { start: number; end: number }[];
  startMinute?: number;
  endMinute?: number;
}) {
  const segments = resolveTimeBandSegments(bands, isoWeekday(dateKey))
    .filter(segment => segment.endMinute > startMinute && segment.startMinute < endMinute);
  const labels = timeBandSegmentLabels(bands, segments.map(segment => ({
    ...segment,
    startMinute: Math.max(segment.startMinute, startMinute),
    endMinute: Math.min(segment.endMinute, endMinute),
  })));
  return <div data-testid="time-band-layer" className="pointer-events-none absolute inset-0 z-0">
    {segments.map((segment, index) => {
      const from = Math.max(segment.startMinute, startMinute);
      const to = Math.min(segment.endMinute, endMinute);
      const geometry = timeBandGeometry({ startMinute: from - startMinute, endMinute: to - startMinute });
      const label = labels[index];
      const hasTasks = occupied.some(range => range.start < to && range.end > from);
      // Keep the name out of the task paint when the first line of the band is already occupied.
      const labelBlocked = occupied.some(range => range.start < from + 22 / planMinutePx && range.end > from);
      return <div key={`${segment.bandId}:${segment.startMinute}:${segment.endMinute}`} data-testid="time-band-segment" data-band-id={segment.bandId} data-start-minute={segment.startMinute} data-end-minute={segment.endMinute} data-color={segment.color} className="plan-time-band absolute inset-x-0" style={segmentStyle(segment.color, geometry.top, geometry.height)}>
        {label && <span role="group" aria-label={label.text} data-testid="time-band-label" data-band-state={hasTasks ? 'occupied' : 'free'} data-on-axis={labelBlocked || undefined} data-label-mode={label.range && !labelBlocked ? 'both' : 'name'} className="plan-band-label">
          <span aria-hidden="true" data-testid="time-band-label-name" className="plan-band-label-name">{label.name}</span>
          {label.range && !labelBlocked && <span aria-hidden="true" data-testid="time-band-label-range" className="plan-band-label-range">{label.range}</span>}
        </span>}
      </div>;
    })}
  </div>;
}
