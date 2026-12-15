/** Closed set of pages a usage event may name. Navigation, chat, and personal only. */
export const PRODUCT_USAGE_VIEWS = [
  'inbox',
  'today',
  'quadrant',
  'topics',
  'search',
  'tags',
  'archived',
  'trash',
  'changes',
  'settings',
  'connections',
  'proposals',
  'knowledge',
  'library',
  'learning',
  'reading',
  'skills',
  'runs',
  'worktrees',
  'reviews',
  'plan',
  'focus',
  'stats',
  'chat',
  'personal',
] as const;

export type ProductUsageView = (typeof PRODUCT_USAGE_VIEWS)[number];

export function isProductUsageView(value: string): value is ProductUsageView {
  return (PRODUCT_USAGE_VIEWS as readonly string[]).includes(value);
}
