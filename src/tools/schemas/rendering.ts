/** 渲染时间线/可见性/动画控制与原生 MP4 录屏工具的纯 zod schema 叶层（rendering + animations + screencast）。 */
import { z } from 'zod';
import { pageIdField, targetFields, targetObject, targetObjectCompact, withCompactSchema, type PageInput } from './shared.ts';

function makeRenderTargets(compact: boolean) {
  const base = z.array(compact ? targetObjectCompact : targetObject).min(1).max(8);
  return compact ? base : base.describe('1–8 个目标对象（每项 uid/selector/语义三选一，严格字段）');
}

export const getVisibilityDiagnosticsSchema = {
  pageId: pageIdField,
  ...targetFields,
  includeAncestors: z.boolean().optional().describe('是否展开完整 composed 祖先链（默认 false）'),
};

export const renderStartRecordingSchema = {
  pageId: pageIdField,
  targets: withCompactSchema(makeRenderTargets(false), makeRenderTargets(true)),
  include: z
    .array(z.enum(['geometry', 'visibility', 'clipping', 'animations', 'occlusion', 'screenshots']))
    .min(1)
    .optional()
    .describe('采集项，默认 geometry/visibility/clipping/animations；occlusion 与 screenshots 按需开启'),
  maxDuration: z.number().int().min(50).max(60000).optional().describe('最长录制毫秒数（默认 15000，上限 60000），到时自动冻结'),
};

export const renderStopRecordingSchema = {
  pageId: pageIdField,
  recordingId: z.string().min(1).optional().describe('要停止/取回的录制 ID；省略停本页 active，传已结束 ID 幂等取回'),
};

export const getRenderFrameSchema = {
  pageId: pageIdField,
  recordingId: z.string().min(1).describe('render_start_recording 返回的录制 ID'),
  timeMs: z.number().min(0).describe('相对录制起点的时间（毫秒，0 起，非 epoch）'),
};

export const listAnimationsSchema = {
  pageId: pageIdField,
  ...targetFields,
  subtree: z.boolean().optional().describe('指定目标时是否包含子树内动画（默认 false；不传目标枚举全文档）'),
};

export const controlAnimationsSchema = {
  pageId: pageIdField,
  ...targetFields,
  subtree: z.boolean().optional().describe('指定目标时是否包含子树内动画（默认 false）'),
  all: z.boolean().optional().describe('显式控制全页动画（与目标字段互斥；不传目标时必须 all:true）'),
  action: z.enum(['pause', 'resume', 'seek', 'setPlaybackRate']).describe('pause 暂停 / resume 继续 / seek 定位并暂停 / setPlaybackRate 设置倍速'),
  timeMs: z.number().min(0).optional().describe('action=seek 必填：本地时间毫秒（>=0），定位后保持暂停'),
  playbackRate: z.number().gt(0).max(100).optional().describe('action=setPlaybackRate 必填：倍率（0 < rate <= 100）'),
};

export const screencastStartSchema = {
  pageId: pageIdField,
  filePath: z.string().min(1).optional().describe('保存 .mp4 路径（省略写受管临时 .mp4）；受 PathPolicy 限制'),
  browserWindow: z.boolean().optional().describe('仅显式 true 录制整个浏览器窗口（captureArea=browserWindow）；sandbox-only 禁用'),
  fps: z.number().int().min(1).max(60).optional().describe('最大帧率，默认 15，范围 1–60'),
};

export const screencastStopSchema = {
  pageId: pageIdField,
};

export type GetVisibilityDiagnosticsArgs = PageInput<typeof getVisibilityDiagnosticsSchema>;
export type RenderStartRecordingArgs = PageInput<typeof renderStartRecordingSchema>;
export type RenderStopRecordingArgs = PageInput<typeof renderStopRecordingSchema>;
export type GetRenderFrameArgs = PageInput<typeof getRenderFrameSchema>;
export type ListAnimationsArgs = PageInput<typeof listAnimationsSchema>;
export type ControlAnimationsArgs = PageInput<typeof controlAnimationsSchema>;
export type ScreencastStartArgs = PageInput<typeof screencastStartSchema>;
export type ScreencastStopArgs = PageInput<typeof screencastStopSchema>;
