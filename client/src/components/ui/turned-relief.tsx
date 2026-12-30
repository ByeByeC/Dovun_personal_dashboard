import { useId } from 'react';

/** Paired light and shade strokes model impressions in a glazed surface.
 * Keep all contours circular when the surrounding surface changes aspect. */
const grooves = Array.from({ length: 42 }, (_, i) => 126 + i * 5.4 + Math.pow(i, 1.75) * 0.052);
export function TurnedRelief() {
  const id = 'flute-' + useId().replace(/:/g, '');
  return (
    <svg aria-hidden="true" className="turned-relief" viewBox="0 0 720 720" fill="none">
      <defs>
        <linearGradient id={id + '-shade'} x1="0" y1="0" x2=".86" y2=".78">
          <stop offset="0" stopColor="var(--relief-pigment)" stopOpacity=".1" />
          <stop offset=".38" stopColor="var(--relief-pigment)" stopOpacity=".4" />
          <stop offset=".72" stopColor="var(--relief-pigment)" />
          <stop offset="1" stopColor="var(--relief-pigment)" stopOpacity=".3" />
        </linearGradient>
        <radialGradient id={id + '-fade'}>
          <stop offset=".36" stopColor="white" stopOpacity=".96" />
          <stop offset=".69" stopColor="white" stopOpacity=".55" />
          <stop offset="1" stopColor="white" stopOpacity="0" />
        </radialGradient>
        <mask id={id}>
          <circle cx="360" cy="360" r="360" fill={'url(#' + id + '-fade)'} />
        </mask>
      </defs>
      <g mask={'url(#' + id + ')'}>
        {grooves.map((r, i) => (
          <g key={i}>
            <circle cx="360" cy="360" r={r} stroke={'url(#' + id + '-shade)'} strokeWidth={i % 6 === 1 ? 2.2 : 1.6} />
            <circle cx="360" cy="360" r={r + 1.9} stroke="var(--relief-shine)" strokeWidth="2" />
          </g>
        ))}
      </g>
    </svg>
  );
}
