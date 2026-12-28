/** 渲染状态与裁剪/可见性/运动时间线录制与历史帧查询。 */
import { z } from 'zod';
import { READ_ONLY, MUTATING } from './categories.ts';
import {
  compactTargetFields,
  definePageTool,
  pageIdField,
  targetFields,
  withCompactSchema,
  type AnyToolDefinition,
  type ResolvedArgs,
} from './ToolDefinition.ts';

const strictTargetObject = z.object(targetFields).strict();

export const getVisibilityDiagnosticsSchema = {
  pageId: pageIdField,
  ...targetFields,
  includeAncestors: z.boolean().optional().describe('是否展开完整 composed 祖先链（默认 false）'),
};
export type GetVisibilityDiagnosticsArgs = ResolvedArgs<typeof getVisibilityDiagnosticsSchema>;

export const renderStartRecordingSchema = {
  pageId: pageIdField,
  targets: withCompactSchema(
    z.array(strictTargetObject).min(1).max(8).describe('1–8 个目标对象（每项 uid/selector/语义三选一，严格字段）'),
    z.array(z.object(compactTargetFields).strict()).min(1).max(8)
  ),
  include: z
    .array(z.enum(['geometry', 'visibility', 'clipping', 'animations', 'occlusion', 'screenshots']))
    .min(1)
    .optional()
    .describe('采集项，默认 geometry/visibility/clipping/animations；occlusion 与 screenshots 按需开启'),
  maxDuration: z.number().int().min(50).max(60000).optional().describe('最长录制毫秒数（默认 15000，上限 60000），到时自动冻结'),
};
export type RenderStartRecordingArgs = ResolvedArgs<typeof renderStartRecordingSchema>;

export const renderStopRecordingSchema = {
  pageId: pageIdField,
  recordingId: z.string().min(1).optional().describe('要停止/取回的录制 ID；省略停本页 active，传已结束 ID 幂等取回'),
};
export type RenderStopRecordingArgs = ResolvedArgs<typeof renderStopRecordingSchema>;

export const getRenderFrameSchema = {
  pageId: pageIdField,
  recordingId: z.string().min(1).describe('render_start_recording 返回的录制 ID'),
  timeMs: z.number().min(0).describe('相对录制起点的时间（毫秒，0 起，非 epoch）'),
};
export type GetRenderFrameArgs = ResolvedArgs<typeof getRenderFrameSchema>;

const getVisibilityDiagnostics = definePageTool(getVisibilityDiagnosticsSchema);
const renderStartRecording = definePageTool(renderStartRecordingSchema);
const renderStopRecording = definePageTool(renderStopRecordingSchema);
const getRenderFrame = definePageTool(getRenderFrameSchema);

export const renderingTools: AnyToolDefinition[] = [
  getVisibilityDiagnostics({
    name: 'get_visibility_diagnostics',
    title: 'Get visibility diagnostics',
    description:
      '即时诊断目标（uid/selector/语义）可见性/裁剪/遮挡启发式（不 settle 不滚动）：visibleBox、clippedEdges、clippingAncestors、intersectionRatio 等；诊断是证据非因果结论。',
    annotations: READ_ONLY,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) =>
      page.getVisibilityDiagnostics(params, signal ? { signal } : {}),
  }),

  renderStartRecording({
    name: 'render_start_recording',
    title: 'Start render recording',
    description:
      'rAF 连续录制 1–8 个目标（selector/语义允许稍后创建、多义不误判；uid 跟原节点）并立即返回。视觉帧 screenshots 需 opt-in；默认 15s（上限 60s）到时冻结；交互标记不含键值。',
    annotations: MUTATING,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => page.startRenderRecording(params, signal ? { signal } : {}),
  }),

  renderStopRecording({
    name: 'render_stop_recording',
    title: 'Stop render recording',
    description:
      '停止/取回 render 录制（省略 recordingId 停本页 active）：连续裁剪区间、短暂遮挡区间（需 include 含 occlusion）、动画生命周期事件、帧间隔与运动摘要；MCP 为紧凑预览，全量见 .json.gz。',
    annotations: MUTATING,
    concurrency: 'page',
    handler: async ({ page, params, signal }) => page.stopRenderRecording(params, signal ? { signal } : {}),
  }),

  getRenderFrame({
    name: 'get_render_frame',
    title: 'Get render frame',
    description:
      '按录制起点后毫秒 timeMs 查最近已存历史样本（绝不重查实时 DOM）：含 actualTimeMs/deltaMs、该刻裁剪与样式证据、最近视觉帧 filePath 与附近交互标记。越界报 RENDER_TIME_OUT_OF_RANGE。',
    annotations: READ_ONLY,
    concurrency: 'page',
    handler: async ({ page, params, signal }) => page.getRenderFrame(params, signal ? { signal } : {}),
  }),
];
