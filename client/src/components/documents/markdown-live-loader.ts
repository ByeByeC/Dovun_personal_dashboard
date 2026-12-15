export const isInternalMarkdownLiveEnabled = import.meta.env.VITE_DOVUN_INTERNAL_MARKDOWN_LIVE === '1';
export const isInternalEntryMarkdownEnabled = import.meta.env.VITE_DOVUN_INTERNAL_ENTRY_MARKDOWN === '1';

type LiveModule = typeof import('./MarkdownLiveEditor.js');
let loaded: LiveModule | undefined;
let loading: Promise<LiveModule> | undefined;

export function loadedMarkdownLiveEditor() { return loaded; }

export function preloadMarkdownLiveEditor() {
  if (!isInternalMarkdownLiveEnabled && !isInternalEntryMarkdownEnabled) return;
  loading ??= import('./MarkdownLiveEditor.js').then(module => {
    loaded = module;
    return module;
  }, error => {
    loading = undefined;
    throw error;
  });
  return loading;
}
