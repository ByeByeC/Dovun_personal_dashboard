import type { Actor } from '../security.js';
import { memoryGraphEnabled } from './flag.js';
import { GRAPH_PERSPECTIVES, type GraphPerspective } from './model.js';

/** 开关关闭时是旧工作图，能读的视角只有原工作范围的全图和工作视角。 */
export const LEGACY_GRAPH_PERSPECTIVES = ['all', 'work'] as const;

/** 当前调用者此刻可用的图谱视角。图和界面都读取这一份能力声明。 */
export function graphPerspectives(actor: Actor): readonly GraphPerspective[] {
  if (!memoryGraphEnabled()) return LEGACY_GRAPH_PERSPECTIVES;
  return actor.kind === 'user' ? GRAPH_PERSPECTIVES : LEGACY_GRAPH_PERSPECTIVES;
}
