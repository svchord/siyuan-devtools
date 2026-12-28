/** Chrome 原生 MP4 录屏（CDP Page.startScreenRecording）。 */
import { z } from 'zod';
import { MUTATING } from './categories.ts';
import { definePageTool, pageIdField, type AnyToolDefinition, type ResolvedArgs } from './ToolDefinition.ts';

export const screencastStartSchema = {
  pageId: pageIdField,
  filePath: z.string().min(1).optional().describe('保存 .mp4 路径（省略写受管临时 .mp4）；受 PathPolicy 限制'),
  browserWindow: z.boolean().optional().describe('仅显式 true 录制整个浏览器窗口（captureArea=browserWindow）；sandbox-only 禁用'),
  fps: z.number().int().min(1).max(60).optional().describe('最大帧率，默认 15，范围 1–60'),
};
export type ScreencastStartArgs = ResolvedArgs<typeof screencastStartSchema>;

export const screencastStopSchema = {
  pageId: pageIdField,
};
export type ScreencastStopArgs = ResolvedArgs<typeof screencastStopSchema>;

const screencastStart = definePageTool(screencastStartSchema);
const screencastStop = definePageTool(screencastStopSchema);

export const screencastTools: AnyToolDefinition[] = [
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
];
