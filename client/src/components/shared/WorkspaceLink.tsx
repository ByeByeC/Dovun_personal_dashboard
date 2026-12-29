import { useEffect, useState, type ComponentPropsWithoutRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button.js';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog.js';
import { workspaceFetch } from '@/lib/paired-workspace.js';
import { downloadWorkspaceFile, workspaceResourcePath } from '@/lib/workspace-files.js';

// Browser navigation to the raw evidence URL would read the private Web
// session. Read text inside this App to retain the computer's identity.
function CitationText({ href }: { href: string }) {
  const { t } = useTranslation('workspace');
  const [text, setText] = useState<string | null>();
  useEffect(() => {
    const controller = new AbortController();
    void workspaceFetch(href, { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error('CITATION_UNAVAILABLE');
      const body = await response.text();
      if (!controller.signal.aborted) setText(body);
    }).catch(() => { if (!controller.signal.aborted) setText(null); });
    return () => controller.abort();
  }, [href]);
  if (text === undefined) return <p role="status">{t('materialPreview.loading')}</p>;
  if (text === null) return <p role="alert">{t('app:api.requestFailed')}</p>;
  return <p className="max-h-[65dvh] overflow-y-auto whitespace-pre-wrap break-words text-sm">{text || t('materialPreview.empty')}</p>;
}

export function WorkspaceLink({ href, children, ...props }: ComponentPropsWithoutRef<'a'>) {
  if (!href || !workspaceResourcePath(href)) return <a href={href} {...props}>{children}</a>;
  const url = new URL(href, location.href);
  if (url.pathname.startsWith('/api/v1/knowledge/chat-evidence/')) {
    return <Dialog>
      <DialogTrigger asChild><Button variant="link" size="sm" type="button" className={props.className}>{children}</Button></DialogTrigger>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader><DialogTitle>{children}</DialogTitle></DialogHeader>
        <CitationText key={href} href={href} />
      </DialogContent>
    </Dialog>;
  }
  return <Button variant="link" size="bare" type="button" className={props.className}
    onClick={() => void downloadWorkspaceFile(href, url.pathname.split('/').pop() || 'Dovun')}>{children}</Button>;
}
