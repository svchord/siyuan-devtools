/** Web Animations API 动画枚举与控制（暂停、恢复、定位、慢放）。 */
import { z } from 'zod';
import { READ_ONLY, MUTATING } from './categories.ts';
import {
  definePageTool,
  pageIdField,
  targetFields,
  type AnyToolDefinition,
  type ResolvedArgs,
} from './ToolDefinition.ts';

export const listAnimationsSchema = {
  pageId: pageIdField,
  ...targetFields,
  subtree: z.boolean().optional().describe('指定目标时是否包含子树内动画（默认 false；不传目标枚举全文档）'),
};
export type ListAnimationsArgs = ResolvedArgs<typeof listAnimationsSchema>;

export const controlAnimationsSchema = {
  pageId: pageIdField,
  ...targetFields,
  subtree: z.boolean().optional().describe('指定目标时是否包含子树内动画（默认 false）'),
  all: z.boolean().optional().describe('显式控制全页动画（与目标字段互斥；不传目标时必须 all:true）'),
  action: z.enum(['pause', 'resume', 'seek', 'setPlaybackRate']).describe('pause 暂停 / resume 继续 / seek 定位并暂停 / setPlaybackRate 设置倍速'),
  timeMs: z.number().min(0).optional().describe('action=seek 必填：本地时间毫秒（>=0），定位后保持暂停'),
  playbackRate: z.number().gt(0).max(100).optional().describe('action=setPlaybackRate 必填：倍率（0 < rate <= 100）'),
};
export type ControlAnimationsArgs = ResolvedArgs<typeof controlAnimationsSchema>;

const listAnimations = definePageTool(listAnimationsSchema);
const controlAnimations = definePageTool(controlAnimationsSchema);

export const animationsTools: AnyToolDefinition[] = [
  listAnimations({
    name: 'list_animations',
    title: 'List animations',
    description: '枚举 WAAPI/CSS 动画（不传目标为 document.getAnimations，传目标用该节点 getAnimations）：含 playState/时间/easing/有界关键帧。',
    annotations: READ_ONLY,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) =>
      page.listAnimations(params, signal ? { signal } : {}),
  }),

  controlAnimations({
    name: 'control_animations',
    title: 'Control animations',
    description:
      '控制动画 pause/resume/seek/setPlaybackRate：需目标字段或显式 all:true（互斥）。seek 须 timeMs（定位后保持暂停便于截图），setPlaybackRate 须 playbackRate。用后请恢复避免停留暂停/慢放。',
    annotations: MUTATING,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) =>
      page.controlAnimations(params, signal ? { signal } : {}),
  }),
];
