import type { HTMLAttributes, ReactNode, Ref } from 'react';
import { Maximize2, Minimize2 } from 'lucide-react';

import { BackButton, CloseIconButton, NavIconButton } from '@/components/ui/nav-buttons.js';
import { cn } from '@/lib/utils.js';

type NavAction = { onClick: () => void; label: string; disabled?: boolean; className?: string };

export type PanelNavProps = {
  /** ← goes up one level. `text` makes it a labeled back button; otherwise it is icon-only. */
  back?: NavAction & { text?: string; ariaLabel?: string; labelClassName?: string; pageTitle?: boolean; ref?: Ref<HTMLButtonElement> };
  /** × leaves the panel, sheet or dialog. */
  close?: NavAction;
  /** ⤢ opens the panel as a standalone page. */
  expand?: NavAction;
  /** ⤡ returns a standalone page to its panel. */
  shrink?: NavAction;
  /** Other layout or navigation buttons (built with NavIconButton), placed after the standard ones. */
  extra?: ReactNode;
};

/**
 * Leading layout and navigation cluster, always at the top-left of a header:
 * back or close first, then expand/shrink, then extras. When back and close share a header,
 * PanelHeader moves close to the trailing edge.
 */
export function PanelNav({ back, close, expand, shrink, extra }: PanelNavProps) {
  return <>
    {back && <BackButton ref={back.ref} className={back.className} label={back.text} labelClassName={back.labelClassName} data-page-title={back.pageTitle ? '' : undefined} aria-label={back.ariaLabel ?? (back.text ? undefined : back.label)} title={back.text ? undefined : back.label} disabled={back.disabled} onClick={back.onClick} />}
    {close && !back && <CloseIconButton label={close.label} disabled={close.disabled} className={close.className} onClick={close.onClick} />}
    {expand && <NavIconButton label={expand.label} icon={<Maximize2 />} disabled={expand.disabled} onClick={expand.onClick} />}
    {shrink && <NavIconButton label={shrink.label} icon={<Minimize2 />} disabled={shrink.disabled} onClick={shrink.onClick} />}
    {extra}
  </>;
}

/**
 * Shared header for panels, side rails, sheets and standalone pages:
 * `[nav] [title/children] … [actions] [close when back is also present]`.
 * Navigation and layout actions never go into an overflow menu or the trailing edge.
 */
export function PanelHeader({ nav, children, actions, className, mainClassName, groupControls, as: Tag = 'header', ...props }: Omit<HTMLAttributes<HTMLElement>, 'children'> & {
  nav?: PanelNavProps;
  /** Title area; grows to fill the row. */
  children?: ReactNode;
  /** Trailing, non-navigation actions (history, new, more menu, mode toggles). */
  actions?: ReactNode;
  mainClassName?: string;
  /** Give the leading navigation and trailing actions separate layout slots. */
  groupControls?: boolean;
  as?: 'header' | 'div';
}) {
  return <Tag data-slot="panel-header" className={cn('flex min-w-0 items-center gap-1', className)} {...props}>
    {groupControls
      ? <div data-slot="panel-header-nav">{nav && <PanelNav {...nav} />}</div>
      : nav && <PanelNav {...nav} />}
    <div data-slot="panel-header-main" className={cn('min-w-0 flex-1', mainClassName)}>{children}</div>
    {groupControls ? <div data-slot="panel-header-actions">{actions}</div> : actions}
    {nav?.back && nav.close && <CloseIconButton label={nav.close.label} disabled={nav.close.disabled} className={nav.close.className} onClick={nav.close.onClick} />}
  </Tag>;
}
