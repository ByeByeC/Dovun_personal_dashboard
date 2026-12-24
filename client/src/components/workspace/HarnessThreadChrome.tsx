import { CircleAlert, LoaderCircle, WifiOff } from 'lucide-react';
import { Badge } from '@/components/ui/badge.js';
import { Button } from '@/components/ui/button.js';
import './harness-thread-chrome.css';

export type HarnessStatusTone = 'ready' | 'running' | 'attention' | 'offline' | 'muted';

const icons = { running: LoaderCircle, attention: CircleAlert, offline: WifiOff } as const;

/**
 * 对话头部的状态胶囊。需要用户处理（attention）时可以点，点了跳到会话流里的确认卡片；
 * 其他状态只是标签，不做成按钮，避免给出不存在的操作。
 * 传入 shortLabel 进入手机紧凑模式：只显示这段短文字（完整状态留给读屏），连接正常时整个胶囊不可见。
 */
export function HarnessStatusPill({ tone, label, onClick, shortLabel }: { tone: HarnessStatusTone; label: string; onClick?: () => void; shortLabel?: string }) {
  const compact = shortLabel !== undefined;
  // 紧凑模式只显示文字，不再渲染图标或圆点。
  const Icon = !compact && tone in icons ? icons[tone as keyof typeof icons] : null;
  const content = <>
    {compact ? null : Icon ? <Icon className={'size-3.5 shrink-0' + (tone === 'running' ? ' animate-spin motion-reduce:animate-none' : '')} aria-hidden="true" />
      : <span className="harness-status-dot" aria-hidden="true" />}
    <span className="truncate">{compact && tone !== 'ready' ? shortLabel : label}</span>
  </>;
  if (onClick) return <Button type="button" variant="ghost" size="sm" className="harness-status-pill" data-tone={tone} data-compact={compact || undefined} aria-label={compact ? label : undefined} title={compact ? label : undefined} onClick={onClick}>{content}</Button>;
  return <Badge variant="outline" className="harness-status-pill" data-tone={tone} data-compact={compact || undefined} aria-label={compact ? label : undefined} title={compact ? label : undefined} role="status">{content}</Badge>;
}
