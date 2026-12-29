import { useEffect, useRef, type ComponentPropsWithoutRef } from 'react';
import { mountWorkspaceImage, workspaceResourcePath } from '@/lib/workspace-files.js';

export function WorkspaceImage({ src, ...props }: ComponentPropsWithoutRef<'img'>) {
  const ref = useRef<HTMLImageElement>(null);
  const paired = !!src && workspaceResourcePath(src);
  useEffect(() => {
    if (ref.current && paired && src) return mountWorkspaceImage(ref.current, src);
  }, [paired, src]);
  return <img key={paired ? src : undefined} {...props} ref={ref} src={paired ? undefined : src} />;
}
