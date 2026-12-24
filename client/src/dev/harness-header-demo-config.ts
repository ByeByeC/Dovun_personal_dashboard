// i18n-ignore-file: Chinese design demo, not application UI.
// Harness 手机对话页顶栏 demo 的共享配置：控制页和内嵌的对话页都用这一份。

export type HeaderVariant = 'current' | 'proposed';
export type HeaderStatus = 'ready' | 'attention' | 'running' | 'offline' | 'creating' | 'failed' | 'reconnecting' | 'unavailable';

export type DemoConfig = {
  variant: HeaderVariant;
  status: HeaderStatus;
  title: 'short' | 'long';
  /** 方案里「…」还剩什么：full = 选择项目 + 原对话，minimal = 只有选择项目，none = 为空。 */
  menu: 'full' | 'minimal' | 'none';
  theme: 'light' | 'dark' | 'system';
};

export const statuses: { id: HeaderStatus; label: string }[] = [
  { id: 'ready', label: '已连接' },
  { id: 'attention', label: '待确认' },
  { id: 'running', label: '执行中' },
  { id: 'offline', label: '电脑离线' },
  { id: 'creating', label: '正在启动' },
  { id: 'failed', label: '启动失败' },
  { id: 'reconnecting', label: '正在同步' },
  { id: 'unavailable', label: '会话暂不可用' },
];

/** 从地址栏读初始配置，单独打开对话页时也能用。 */
export function readConfig(variant: HeaderVariant): DemoConfig {
  const params = new URLSearchParams(window.location.search);
  const pick = <T extends string>(key: string, allowed: readonly T[], fallback: T): T => {
    const value = params.get(key) as T | null;
    return value && allowed.includes(value) ? value : fallback;
  };
  return {
    variant,
    status: pick('status', statuses.map((item) => item.id), 'ready'),
    title: pick('title', ['short', 'long'] as const, 'short'),
    menu: pick('menu', ['full', 'minimal', 'none'] as const, 'full'),
    theme: pick('theme', ['light', 'dark', 'system'] as const, 'system'),
  };
}
