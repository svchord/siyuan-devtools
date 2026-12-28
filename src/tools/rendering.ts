/** 渲染状态与裁剪/可见性/运动时间线录制与历史帧查询（schema 在 ./schemas/rendering.ts）。 */
import { MUTATING, READ_ONLY } from './categories.ts';
import { definePageTool, type AnyToolDefinition } from './ToolDefinition.ts';
import {
  getRenderFrameSchema,
  getVisibilityDiagnosticsSchema,
  renderStartRecordingSchema,
  renderStopRecordingSchema,
} from './schemas/rendering.ts';

const getVisibilityDiagnostics = definePageTool(getVisibilityDiagnosticsSchema);
const renderStartRecording = definePageTool(renderStartRecordingSchema);
const renderStopRecording = definePageTool(renderStopRecordingSchema);
const getRenderFrame = definePageTool(getRenderFrameSchema);

export const renderingTools = [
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
] satisfies AnyToolDefinition[];
