import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefCallback } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { SheetGrip } from '@/components/layout/SheetGrip.js';
import { PageNavButton } from '@/components/layout/page-nav.js';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog.js';
import { PanelHeader } from '@/components/ui/panel-header.js';
import { TaskSheetMotion, type TaskSheetSnap } from '@/lib/task-sheet-motion.js';
import { cn } from '@/lib/utils.js';

export type WorkspaceModalView = 'settings' | 'trash' | 'changes';

/** The sidebar is part of the desktop shell, and nested dialogs/popovers sit outside this dialog node. */
function keepWorkspaceInteraction(event: { target: EventTarget | null; preventDefault(): void }) {
  const candidate = event.target;
  const element = candidate instanceof Element ? candidate : candidate instanceof Node ? candidate.parentElement : null;
  if (element?.closest('[data-assistant-floating], [data-slot="popover-content"], [data-radix-popper-content-wrapper], [data-slot="dialog-content"], [data-slot="select-content"], [data-slot="dropdown-menu-content"], .app-sidebar')) event.preventDefault();
}

type WorkspaceModalProps = {
  suspended?: boolean;
  assistantOpen?: boolean;
  assistantSlot?: RefCallback<HTMLDivElement>;
  /** Phones: dragging the assistant sheet down closes it again. */
  onCloseAssistant?: () => void;
  /** Phones: lets the shell know when the in-modal assistant sheet is full screen. */
  onAssistantSnapChange?: (snap: TaskSheetSnap) => void;
  /** Phones: true while the assistant sheet should play its entrance rise. */
  assistantEntrance?: boolean;
  view: WorkspaceModalView;
  /** Below 1024px the modal is full screen: a settings list, detail pages, and a floating assistant button. */
  mobile?: boolean;
  /** Title of the open settings category on phones; null shows the category list. */
  detailTitle?: string | null;
  /** Phones: the "‹" button on a detail page goes back to the settings list. */
  onBack?: () => void;
  onClose: () => void;
  settings: ReactNode;
  trash: ReactNode;
  changes: ReactNode;
};

export function WorkspaceModal({ suspended = false, assistantOpen, assistantSlot, onCloseAssistant, onAssistantSnapChange, assistantEntrance, view, mobile = false, detailTitle = null, onBack, onClose, settings, trash, changes }: WorkspaceModalProps) {
  const { t } = useTranslation('workspace');
  const tabs: { view: WorkspaceModalView; label: string }[] = [
    { view: 'settings', label: t('modal.settings') },
    { view: 'trash', label: t('modal.trash') },
    { view: 'changes', label: t('modal.changes') },
  ];
  const content = view === 'settings' ? settings : view === 'trash' ? trash : changes;
  const currentLabel = tabs.find((tab) => tab.view === view)!.label;
  // Phones: trash and changes are detail pages of the settings list as well.
  const mobileDetail = mobile ? (view === 'settings' ? detailTitle : currentLabel) : null;

  const [businessHost] = useState(() => { const node = document.createElement('div'); node.className = 'flex min-h-0 flex-1 flex-col'; return node; });
  const [businessSlot, setBusinessSlot] = useState<HTMLDivElement | null>(null);
  const [parkingSlot, setParkingSlot] = useState<HTMLDivElement | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const slot = suspended ? parkingSlot : businessSlot;
    if (slot) slot.appendChild(businessHost);
  }, [suspended, parkingSlot, businessSlot, businessHost]);
  // Every page starts at the top, and entering a detail page moves focus to its back button.
  useLayoutEffect(() => { if (scroller.current) scroller.current.scrollTop = 0; }, [view, mobileDetail]);
  const enteredDetail = useRef(false);
  useLayoutEffect(() => {
    if (!mobileDetail) { enteredDetail.current = true; return; }
    if (enteredDetail.current) backButton.current?.focus();
    enteredDetail.current = false;
  }, [mobileDetail]);

  // Close leads the header unless a back button already holds the top-left (then close trails).
  // On phones the assistant bottom sheet covers the modal body but not its header; keep the same main-nav entry there.
  const closeAction = (!mobile || !assistantOpen)
    ? { label: t('modal.close'), onClick: onClose, className: mobile ? 'max-lg:min-h-11 max-lg:min-w-11' : undefined }
    : undefined;

  // 手机上助手以底部抽屉盖在弹层内容上：3/4 起、可拉全屏、下拉收回，弹层内容留在底下可见。
  const assistantSheet = mobile && assistantOpen;
  const [sheetNode, setSheetNode] = useState<HTMLDivElement | null>(null);
  const [sheetMotion] = useState(() => new TaskSheetMotion());
  const [snap, setSnap] = useState<TaskSheetSnap>('half');
  const closeAssistantRef = useRef(onCloseAssistant);
  closeAssistantRef.current = onCloseAssistant;
  const snapChangeRef = useRef(onAssistantSnapChange);
  snapChangeRef.current = onAssistantSnapChange;
  const setSlotNode = useCallback((node: HTMLDivElement | null) => {
    setSheetNode(node);
    return assistantSlot?.(node);
  }, [assistantSlot]);
  useLayoutEffect(() => {
    if (!assistantSheet || !sheetNode) { sheetMotion.attach(null); snapChangeRef.current?.('half'); return; }
    sheetMotion.onSnap = next => { setSnap(next); snapChangeRef.current?.(next); };
    sheetMotion.onRequestClose = () => closeAssistantRef.current?.();
    sheetMotion.attach(sheetNode);
    setSnap('half');
    snapChangeRef.current?.('half');
    return () => { sheetMotion.attach(null); snapChangeRef.current?.('half'); };
  }, [assistantSheet, sheetNode, sheetMotion]);

  // Desktop dialogs are non-modal: let Tab leave the portaled dialog for the sidebar instead of looping inside Radix's focus scope.
  useEffect(() => {
    if (mobile || suspended) return;
    const tabbables = (root: HTMLElement | null) => root ? Array.from(root.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])')).filter((node) =>
      !node.hasAttribute('disabled') && node.getAttribute('aria-hidden') !== 'true' && !node.closest('[inert], [hidden]') && node.getClientRects().length > 0) : [];
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) return;
      const dialog = document.querySelector<HTMLElement>('[data-workspace-dialog-desktop]');
      const sidebar = document.querySelector<HTMLElement>('.app-sidebar');
      if (!dialog || !sidebar) return;
      const inside = tabbables(dialog);
      const outside = tabbables(sidebar);
      const active = document.activeElement;
      if (!event.shiftKey && inside.length && active === inside[inside.length - 1] && outside.length) {
        event.preventDefault();
        event.stopImmediatePropagation();
        outside[0].focus();
      } else if (event.shiftKey && outside.length && active === outside[0] && inside.length) {
        event.preventDefault();
        event.stopImmediatePropagation();
        inside[inside.length - 1].focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [mobile, suspended]);

  const header = mobile ? (
    mobileDetail ? (
      <PanelHeader as="header" className="flex h-14 shrink-0 items-center gap-2 border-b border-[var(--workspace-divider)] px-3"
        nav={{
          back: { label: t('settings:layout.nav.back'), ariaLabel: t('settings:layout.nav.back'), text: mobileDetail, labelClassName: 'workspace-modal-detail-title', pageTitle: true, onClick: () => onBack?.(), ref: backButton, className: 'min-h-11 max-w-[45%]' },
          extra: <PageNavButton className="min-h-11 min-w-11 shrink-0" />,
          close: closeAction,
        }}
        actions={<DialogTitle className="sr-only">{mobileDetail}</DialogTitle>}
      />
    ) : (
      <PanelHeader as="header" className="flex h-14 shrink-0 items-center gap-2 border-b border-[var(--workspace-divider)] px-3"
        nav={{ close: closeAction, extra: <PageNavButton className="min-h-11 min-w-11 shrink-0" /> }}>
        <DialogTitle data-page-title className="workspace-modal-title min-w-0 flex-1 truncate px-1 text-lg font-semibold">{t('modal.settings')}</DialogTitle>
      </PanelHeader>
    )
  ) : (
    <PanelHeader as="header" className="flex shrink-0 items-center gap-3 border-b border-[var(--workspace-divider)] px-5 py-3 sm:px-6" nav={{ close: closeAction }}>
      <DialogTitle data-page-title className="workspace-modal-title min-w-0 flex-1 truncate text-lg font-semibold">{currentLabel}</DialogTitle>
    </PanelHeader>
  );

  return (<>
    <div hidden ref={setParkingSlot} />
    <Dialog open={!suspended} modal={mobile} onOpenChange={(open) => { if (!open) onClose(); }}>
    {createPortal((
      <div className="flex min-h-0 flex-1 flex-col" inert={assistantSheet && snap === 'full' ? true : undefined} aria-hidden={assistantSheet && snap === 'full' ? true : undefined}>
        {header}
        <section className="relative min-h-0 min-w-0 flex-1 overflow-hidden bg-[var(--surface-panel)]">
          <div ref={scroller} data-testid="workspace-modal-scroller" data-page-scroll className="glass-scrollbar h-full min-h-0 overflow-y-auto overscroll-contain">{content}</div>
        </section>
      </div>
    ), businessHost)}
      <DialogContent
        data-mobile-nav-page={mobile || undefined}
        data-workspace-dialog-desktop={!mobile || undefined}
        overlayClassName={mobile ? undefined : 'workspace-modal-overlay'}
        onInteractOutside={keepWorkspaceInteraction}
        showCloseButton={false}
        aria-describedby={undefined}
        className={cn(
          'glass-overlay flex flex-col gap-0 p-0 text-foreground duration-300',
          mobile
            ? 'data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 motion-reduce:!animate-none'
            : 'data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-[0.98] data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-[0.98] motion-reduce:!animate-none',
          mobile
            ? 'h-dvh w-full max-w-none rounded-none pt-[env(safe-area-inset-top)]'
            : 'workspace-modal-desktop h-[80dvh] w-[min(78vw,1120px)] max-w-[min(1120px,calc(100%-2rem))] rounded-xl',
          assistantOpen && 'assistant-workspace-open',
        )}
      >
        <div className="flex min-h-0 flex-1"><div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div ref={setBusinessSlot} className="flex min-h-0 flex-1 flex-col" />
        </div>{assistantSheet ? (
          <div className="dovun-mobile-sheet flex flex-col" data-sheet-snap={snap} data-entrance={assistantEntrance || undefined}>
            <SheetGrip snap={snap} onToggle={() => sheetMotion.moveTo(snap === 'full' ? 'half' : 'full')} />
            <div ref={setSlotNode} id="workspace-assistant-panel" className="dovun-chat-slot min-h-0 min-w-0 flex-1 overflow-hidden" />
          </div>
        ) : (
          <div ref={setSlotNode} id="workspace-assistant-panel" className={cn("dovun-chat-slot min-h-0 min-w-0 overflow-hidden", mobile ? 'hidden' : 'w-[400px] shrink-0', !assistantOpen && 'hidden')} />
        )}</div>
      </DialogContent>
    </Dialog>
  </>);
}
