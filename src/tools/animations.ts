/** Web Animations API 动画枚举与控制（schema 在 ./schemas/rendering.ts）。 */
import { MUTATING, READ_ONLY } from './categories.ts';
import { definePageTool, type AnyToolDefinition } from './ToolDefinition.ts';
import { controlAnimationsSchema, listAnimationsSchema } from './schemas/rendering.ts';

const listAnimations = definePageTool(listAnimationsSchema);
const controlAnimations = definePageTool(controlAnimationsSchema);

export const animationsTools = [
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
] satisfies AnyToolDefinition[];
