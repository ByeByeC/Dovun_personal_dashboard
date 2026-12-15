import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

/** 阅读预览里的宽表格：窄侧栏内自己横向滚动，方向键不改正文。 */
export function TaskReadingTable({ children }: { children?: ReactNode }) {
  const { t } = useTranslation('tasks');
  const scroller = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  useEffect(() => {
    const node = scroller.current;
    if (!node) return;
    const measure = () => setOverflow(node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    const table = node.querySelector('table');
    if (table) observer.observe(table);
    return () => observer.disconnect();
  }, [children]);
  const scrollWithKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    const node = scroller.current;
    if (!node) return;
    switch (event.key) {
      case 'ArrowLeft': node.scrollLeft -= 56; break;
      case 'ArrowRight': node.scrollLeft += 56; break;
      case 'Home': node.scrollLeft = 0; break;
      case 'End': node.scrollLeft = node.scrollWidth; break;
      case 'Tab': event.stopPropagation(); return;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  };
  return <div ref={scroller} className="task-reading-table" data-mobile-nav-ignore="" role={overflow ? 'region' : undefined} aria-label={overflow ? t('descriptionEditor.scrollTable') : undefined}>
    {overflow && <div role="group" tabIndex={0} contentEditable="false" aria-label={t('descriptionEditor.scrollTableWithKeys')} data-task-table-scroll-control="" onKeyDown={scrollWithKeys} />}
    <table className="task-reading-table-grid">{children}</table>
  </div>;
}
