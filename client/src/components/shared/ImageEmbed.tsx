import { WorkspaceImage } from '@/components/shared/WorkspaceImage.js';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button.js';

/** A reading image. Stored width is the embed size; the column still caps it, and a missing width does not enlarge the file. */
export function ImageEmbed({ src, alt, width, block, onZoom }: {
  src: string; alt?: string; width?: number; block?: boolean; onZoom?: () => void;
}) {
  const { t } = useTranslation('tasks');
  const frame = width ? { width: `min(${width}px, 100%)` } : undefined;
  const image = <WorkspaceImage src={src} alt={alt ?? ''} draggable={false} style={{ display: 'block', maxWidth: '100%', height: 'auto', width: width ? '100%' : undefined }} />;
  const className = block ? 'task-image image-embed' : 'task-image image-embed-inline';
  if (!onZoom) return <span className={className} style={frame}>{image}</span>;
  return <span className={className} style={frame} onContextMenu={(event) => { event.preventDefault(); onZoom(); }}>
    <Button type="button" variant="plain" size="bare" className={`block h-auto max-w-full border-0 bg-transparent p-0 text-left ${width ? 'w-full' : 'w-fit'}`} aria-label={t('imageZoom.open')} onClick={onZoom}>{image}</Button>
  </span>;
}
