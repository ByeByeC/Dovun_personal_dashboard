import { useRef, type ReactNode } from 'react';
import { Button } from './button';

/** A local-date month grid. Layout and event marks are supplied by the host. */
export function MonthGrid({
  month,
  value,
  today,
  weekdays,
  firstDay = 1,
  label,
  onPick,
  renderMark,
  className,
}: {
  month: Date;
  value: string;
  today: string;
  weekdays: readonly string[];
  firstDay?: number;
  label: (day: string) => string;
  onPick: (day: string) => void;
  renderMark?: (day: string) => ReactNode;
  className?: string;
}) {
  const root = useRef<HTMLDivElement>(null);
  const year = month.getFullYear(),
    index = month.getMonth();
  const offset = (new Date(year, index, 1).getDay() - firstDay + 7) % 7;
  const count = new Date(year, index + 1, 0).getDate();
  const length = Math.ceil((offset + count) / 7) * 7;
  return (
    <div ref={root} className={className} data-slot="month-grid">
      {weekdays.map((name, i) => (
        <span key={i} data-weekday="">
          {name}
        </span>
      ))}
      {Array.from({ length }, (_, i) => {
        const d = new Date(year, index, i - offset + 1);
        const day = [
          d.getFullYear(),
          String(d.getMonth() + 1).padStart(2, '0'),
          String(d.getDate()).padStart(2, '0'),
        ].join('-');
        return (
          <Button
            key={day}
            variant="plain"
            size="bare"
            data-outside={index !== d.getMonth() || undefined}
            aria-current={today === day ? 'date' : undefined}
            aria-label={label(day)}
            aria-pressed={day === value}
            onKeyDown={(e) => {
              const delta = ({ ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 } as Record<string, number>)[
                e.key
              ];
              if (delta) {
                e.preventDefault();
                root.current?.querySelectorAll('button')[i + delta]?.focus();
              }
            }}
            onClick={() => onPick(day)}
          >
            <span>{d.getDate()}</span>
            {renderMark?.(day)}
          </Button>
        );
      })}
    </div>
  );
}
