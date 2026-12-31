import type { ReactNode } from 'react';
import { Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button.js';
import { PageNavButton } from '@/components/layout/page-nav.js';
import { cn } from '@/lib/utils.js';

type Props = {
  title: string;
  className?: string;
  testId?: string;
  compactTitle?: boolean;
  wrap?: boolean;
  navigation?: ReactNode;
  eyebrow?: ReactNode;
  titleDetail?: ReactNode;
  onNewTask?: () => void;
  more?: ReactNode;
  leading?:ReactNode;
  children?: ReactNode;
};

export function TaskPageHeader({ leading,title, className, testId, compactTitle, wrap, navigation, eyebrow, titleDetail, onNewTask, more, children }: Props) {
  const { t } = useTranslation('tasks');
  return <header className={cn('dovun-page-header mb-5', compactTitle && 'dovun-compact-page-title', className)} data-testid={testId}>
    <div className={cn('flex items-start justify-between gap-3', wrap && 'flex-wrap')}>
      {navigation}
      <PageNavButton />
      <div className="min-w-0 flex-1 space-y-1">
        {eyebrow}
        <h1 tabIndex={-1} data-page-title className={cn('text-xl font-semibold tracking-tight', !wrap && 'truncate')} title={title}>{title}</h1>
        {titleDetail}
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-1">
        {leading}
        {onNewTask && <Button aria-label={t('listPageHeader.newTask')} className="por-create" onClick={onNewTask}><Plus /><span>{t('listPageHeader.newTask')}</span></Button>}
        {more}
      </div>
    </div>
    {children}
  </header>;
}
