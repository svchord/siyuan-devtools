/** Chrome 原生 MP4 录屏（CDP Page.startScreenRecording；schema 在 ./schemas/rendering.ts）。 */
import { MUTATING } from './categories.ts';
import { definePageTool, type AnyToolDefinition } from './ToolDefinition.ts';
import { screencastStartSchema, screencastStopSchema } from './schemas/rendering.ts';

const screencastStart = definePageTool(screencastStartSchema);
const screencastStop = definePageTool(screencastStopSchema);

export const screencastTools = [
  screencastStart({
    name: 'screencast_start',
    title: 'Start screen recording',
    description:
      'CDP 原生 MP4 录屏（无声音，立即返回，可跨导航，可与 render 同时录）：filePath 为 .mp4；browserWindow 仅显式 true（sandbox-only 禁用）；fps 默认 15。不支持报 SCREENCAST_UNSUPPORTED。',
    annotations: MUTATING,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => page.startScreencast(params, signal ? { signal } : {}),
  }),

  screencastStop({
    name: 'screencast_stop',
    title: 'Stop screen recording',
    description: '停止原生 MP4 录屏并读 IO 流写盘，返回 filePath/bytes/起止时钟；无 active 报 SCREENCAST_NOT_RECORDING。',
    annotations: MUTATING,
    concurrency: 'page',
    handler: async ({ page, signal }) => page.stopScreencast(signal ? { signal } : {}),
  }),
] satisfies AnyToolDefinition[];
