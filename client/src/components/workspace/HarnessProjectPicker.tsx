import { useRef } from 'react';
import { Check, ChevronDown, Folder, FolderOpen, List, Pin } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button.js';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog.js';
import { Surface } from '@/components/ui/surface.js';

export type HarnessProject = { id: string; nodeId: string; path: string; projectName: string; computerName: string; pinOrder?: number; unavailableLabel?: string };
export type ProjectComputer = { id: string; name: string; online: boolean; canBrowse?: boolean };
type Props = {
  open: boolean;
  returnFocusTo?: HTMLElement | null;
  onOpenChange: (open: boolean) => void;
  projects: HarnessProject[];
  value?: string;
  onChange: (project: HarnessProject | null) => void;
  loading?: boolean;
  error?: string;
  allowAll?: boolean;
  hasMore?: boolean;
  onLoadMore?: () => void;
  onRetry?: () => void;
};
type ListProps = Pick<Props, 'projects' | 'value' | 'loading' | 'error' | 'allowAll' | 'hasMore' | 'onLoadMore' | 'onRetry'> & {
  onChoose: (project: HarnessProject | null) => void;
};
const row = 'workspace-row flex min-h-11 w-full items-center gap-3 px-2 py-2 text-left';

export function ChatProjectButton({ name, open }: { name: string; open: () => void }) {
  const { t } = useTranslation('workspace');
  return <Button type="button" variant="ghost" size="sm" className="min-h-11 min-w-0 max-w-full justify-start gap-1.5 px-2"
    aria-haspopup="dialog" aria-label={t('harness.chatProject', { project: name })} onClick={open}>
    <FolderOpen className="size-3.5" /><span className="truncate">{name}</span><ChevronDown className="size-3" />
  </Button>;
}

export function NativeProjectList({ projects, value, loading, error, allowAll = true, hasMore, onLoadMore, onRetry, onChoose }: ListProps) {
  const { t } = useTranslation('workspace');
  return <div className="glass-scrollbar min-h-0 space-y-3 overflow-y-auto" data-testid="harness-native-projects">
    <Surface tone="sheet" className="workspace-rows">
      {allowAll && <Button type="button" variant="row" size="bare" className={row} onClick={() => onChoose(null)}>
        <List className="size-4 text-muted-foreground" />{t('harness.allProjects')}{!value && <Check className="ml-auto size-4 text-brand-link" />}
      </Button>}
      {projects.map((item) => <Button key={item.id} type="button" variant="row" size="bare" className={row}
        disabled={!!item.unavailableLabel} onClick={() => onChoose(item)} data-selected={item.id === value || undefined}>
        <Folder className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">
          <span className="block break-words text-sm font-medium">{item.projectName}{item.unavailableLabel && ` · ${item.unavailableLabel}`}</span>
          <span className="block text-xs text-muted-foreground [overflow-wrap:anywhere]">{item.computerName} · {item.path}</span>
        </span>
        {item.pinOrder !== undefined && <Pin className="size-4 shrink-0 text-muted-foreground" aria-label={t('harness.pinnedProject')} />}
        {item.id === value && <Check className="size-4 text-brand-link" />}
      </Button>)}
    </Surface>
    {!projects.length && !loading && !error && <p className="px-2 py-3 text-sm text-muted-foreground">{t('harness.noNativeProjects')}</p>}
    {loading && <p role="status" className="px-2 py-3 text-sm text-muted-foreground">{t('harness.loading')}</p>}
    {hasMore && <Button type="button" variant="outline" disabled={loading} onClick={onLoadMore}>{t('harness.moreProjects')}</Button>}
    {error && <div className="space-y-2" role="alert">
      <p className="text-sm text-destructive">{error}</p>
      {onRetry && <Button type="button" variant="outline" onClick={onRetry}>{t('settings:actions.retry')}</Button>}
    </div>}
  </div>;
}

export function HarnessProjectPicker({ open, returnFocusTo, onOpenChange, projects, value, onChange, loading, error, allowAll = true, hasMore, onLoadMore, onRetry }: Props) {
  const { t } = useTranslation('workspace');
  const opener = useRef<HTMLElement | null>(null);
  function choose(project: HarnessProject | null) {
    onChange(project);
    onOpenChange(false);
  }
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="flex max-h-[85dvh] flex-col overflow-hidden"
      onOpenAutoFocus={() => { opener.current = returnFocusTo ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null); }}
      onCloseAutoFocus={(event) => {
        if (opener.current && opener.current !== document.body && opener.current.getClientRects().length) {
          event.preventDefault();
          opener.current.focus({ preventScroll: true });
        }
      }}>
      <DialogHeader>
        <DialogTitle>{t('harness.chooseProject')}</DialogTitle>
        <DialogDescription>{t('harness.projectPickerHint')}</DialogDescription>
      </DialogHeader>
      <NativeProjectList projects={projects} value={value} loading={loading} error={error} allowAll={allowAll}
        hasMore={hasMore} onLoadMore={onLoadMore} onRetry={onRetry} onChoose={choose} />
    </DialogContent>
  </Dialog>;
}
