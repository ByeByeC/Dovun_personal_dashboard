import { useRef, type PointerEvent, type ReactNode } from 'react';
import './minute-dial.css';

const ticks = Array.from({ length: 60 }, (_, index) => index + 1);
const stops = [15, 25, 45, 60];

/** One turn is one hour. Drag the ring or use the arrow keys, tap the centre for a preset.
 * Omitting onChange turns the same instrument into a read-only countdown. */
export function MinuteDial({
  value,
  max = 60,
  onChange,
  label,
  valueText,
  children,
}: {
  value: number;
  max?: 60 | 120;
  onChange?: (minutes: number) => void;
  label: string;
  valueText: string;
  children: ReactNode;
}) {
  const gesture = useRef<{ id: number; x: number; y: number; centre: boolean; initial: number } | null>(null);
  const previousAngle = useRef(0);
  const position = useRef<number | null>(null);
  const last = useRef(value);
  function dialPoint(e: PointerEvent<HTMLDivElement>) {
    const b = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - b.left - b.width / 2,
      y = e.clientY - b.top - b.height / 2;
    const a = (Math.atan2(x, -y) / (Math.PI * 2) + 1) % 1;
    return { radius: Math.hypot(x, y) / (b.width / 2), angle: a, minutes: Math.round(a * 12) * 5 || 60 };
  }
  function set(n: number) {
    const next = Math.max(5, Math.min(n, max));
    if (last.current !== next) {
      last.current = next;
      onChange?.(next);
    }
  }
  function down(e: PointerEvent<HTMLDivElement>) {
    if (!onChange || e.button !== 0 || !e.isPrimary) return;
    const p = dialPoint(e);
    e.currentTarget.setPointerCapture(e.pointerId);
    previousAngle.current = p.angle;
    // The 12 o'clock mark is a shared end point. Pick the side on the
    // first deliberate movement, independent of fractional pixel rounding.
    position.current = p.minutes === 60 ? null : p.angle;
    last.current = value;
    gesture.current = { id: e.pointerId, x: e.clientX, y: e.clientY, centre: p.radius < 0.61, initial: value };
    if (!gesture.current.centre) set(p.minutes);
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    const g = gesture.current;
    if (!g || e.pointerId !== g.id) return;
    if (Math.hypot(e.clientX - g.x, e.clientY - g.y) < 3 && position.current === null) return;
    if (g.centre && Math.hypot(e.clientX - g.x, e.clientY - g.y) < 5) return;
    const p = dialPoint(e);
    if (p.radius > 0.31) {
      if (g.centre || position.current === null) {
        if (p.minutes === 60) return;
        position.current = p.angle;
      } else {
        const delta = p.angle - previousAngle.current;
        position.current = Math.min(
          max / 60,
          Math.max(0, position.current + (delta > 0.5 ? delta - 1 : delta < -0.5 ? delta + 1 : delta)),
        );
      }
      g.centre = false;
      previousAngle.current = p.angle;
      set(Math.round(position.current * 12) * 5);
    }
  }
  function end(e: PointerEvent<HTMLDivElement>) {
    const g = gesture.current;
    if (!g || e.pointerId !== g.id) return;
    if (e.type === 'pointercancel') set(g.initial);
    else if (g.centre) set(stops.find((m) => m > value) ?? (value < max ? Math.min(value + 30, max) : stops[0]));
    gesture.current = null;
  }
  const arc = value > 60 ? value - 60 : value;
  return (
    <div
      className="minute-dial"
      data-slot="minute-dial"
      title={label}
      aria-label={label}
      role={onChange ? 'slider' : 'timer'}
      tabIndex={onChange ? 0 : undefined}
      aria-valuenow={onChange ? value : undefined}
      aria-valuemin={onChange ? 5 : undefined}
      aria-valuemax={onChange ? max : undefined}
      aria-valuetext={onChange ? valueText : undefined}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onKeyDown={(event) => {
        if (!onChange) return;
        const step = (
          { ArrowLeft: -5, ArrowDown: -5, ArrowRight: 5, ArrowUp: 5, Home: 5 - value, End: max - value } as Record<
            string,
            number
          >
        )[event.key];
        if (step != null) {
          event.preventDefault();
          last.current = value;
          set(value + step);
        }
      }}
    >
      <div className="minute-track" aria-hidden="true">
        <svg viewBox="0 0 160 160" fill="none">
          <circle
            className="minute-inlay"
            cx="80"
            cy="80"
            r="75"
            stroke="var(--link)"
            strokeWidth="2.4"
            strokeLinecap="round"
            pathLength="60"
            strokeDasharray={arc + ' 60'}
            transform="rotate(-90 80 80)"
          />

          <circle cx="80" cy="80" r="75" stroke="var(--workspace-divider)" strokeWidth=".7" />
          {ticks.map((t) => (
            <path
              key={t}
              d={t % 5 === 0 ? 'M80 9V18' : 'M80 10V14'}
              transform={'rotate(' + t * 6 + ' 80 80)'}
              stroke={t <= arc ? 'var(--link)' : 'var(--muted-foreground)'}
              strokeOpacity={t <= arc ? 1 : t % 5 === 0 ? 0.74 : 0.43}
              strokeLinecap="round"
              strokeWidth={t % 5 === 0 ? 1.9 : 1.15}
            />
          ))}
          <g transform={'rotate(' + value * 6 + ' 80 80)'}>
            <circle cx="80" cy="13" r="5" fill="var(--card)" />
            <circle cx="80" cy="13" r="3.6" fill="var(--preview-brass,var(--plan-now-ink))" />
            <circle cx="79" cy="12" r="1.2" fill="var(--glass-highlight)" opacity=".68" />
          </g>
        </svg>
      </div>
      <div className="minute-cap">{children}</div>
    </div>
  );
}
