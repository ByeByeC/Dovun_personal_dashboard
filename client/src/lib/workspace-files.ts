import { toast } from 'sonner';
import { t } from '../i18n/index.js';
import { pairedWorkspace, workspaceFetch } from './paired-workspace.js';

// Raw <a href="/api/..."> and <img src="/api/..."> would bypass the device
// connection and send a private Hub cookie. Expose only a local object URL.
export async function downloadWorkspaceFile(path: string, filename: string) {
  let blobUrl: string | undefined;
  try {
    const link = document.createElement('a');
    if (pairedWorkspace()) {
      const result = await workspaceFetch(path, { signal: AbortSignal.timeout(120_000) });
      if (!result.ok) throw new Error('FILE_UNAVAILABLE');
      blobUrl = URL.createObjectURL(await result.blob());
    }
    link.href = blobUrl ?? path;
    link.download = filename;
    link.click();
  } catch { toast.error(t('app:api.requestFailed')); }
  finally {
    const release = blobUrl;
    if (release) setTimeout(() => URL.revokeObjectURL(release), 1000);
  }
}

export function workspaceResourcePath(src: string) {
  if (!pairedWorkspace()) return false;
  try {
    const url = new URL(src, location.href);
    return url.origin === location.origin && url.pathname.startsWith('/api/');
  } catch { return false; }
}

/** Caller owns the preview's lifetime. Swapping the document or node aborts
 * the read and releases the old preview even if later chunks still arrive. */
export function mountWorkspaceImage(image: HTMLImageElement, src: string) {
  if (!workspaceResourcePath(src)) {
    image.src = src;
    return () => image.removeAttribute('src');
  }
  const controller = new AbortController();
  let preview: string | undefined;
  void (async () => {
    const response = await workspaceFetch(src, { signal: controller.signal });
    if (!response.ok) throw new Error('IMAGE_UNAVAILABLE');
    const bytes = await response.blob();
    if (controller.signal.aborted) return;
    preview = URL.createObjectURL(bytes);
    image.src = preview;
  })().catch(() => {
    if (!controller.signal.aborted) image.dispatchEvent(new Event('error'));
  });
  return () => {
    controller.abort();
    image.removeAttribute('src');
    if (preview) URL.revokeObjectURL(preview);
  };
}
