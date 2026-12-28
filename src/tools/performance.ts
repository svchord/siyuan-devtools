/** 当前页面性能指标与 Chrome DevTools Trace 录制、Insight 与自定义扩展轨分析。 */
import { z } from 'zod';
import { READ_ONLY, MUTATING } from './categories.ts';
import { definePageTool, pageIdField, type AnyToolDefinition, type ResolvedArgs } from './ToolDefinition.ts';

export const performanceMetricsSchema = {
  pageId: pageIdField,
};
export type PerformanceMetricsArgs = ResolvedArgs<typeof performanceMetricsSchema>;

export const performanceStartTraceSchema = {
  pageId: pageIdField,
  reload: z.boolean().optional().describe('启动 trace 后是否立即 reload 页面以采集加载指标（默认 false）'),
  autoStop: z.boolean().optional().describe('true 时启动后等待 5 秒自动停止并直接返回 stop 结果（默认 false，立即返回方便 click/hover）'),
  ignoreCache: z.boolean().optional().describe('只在 reload=true 时有效：刷新期间临时禁用缓存并在 finally 恢复'),
  filePath: z.string().min(1).optional().describe('保存 .json 或 .json.gz（.json.gz 真 gzip）；省略写受管 .json.gz'),
};
export type PerformanceStartTraceArgs = ResolvedArgs<typeof performanceStartTraceSchema>;

export const performanceStopTraceSchema = {
  pageId: pageIdField,
  filePath: z.string().min(1).optional().describe('覆盖保存路径（.json 或 .json.gz）；省略优先沿用 start 的 filePath，再省略写受管 .json.gz'),
};
export type PerformanceStopTraceArgs = ResolvedArgs<typeof performanceStopTraceSchema>;

export const performanceAnalyzeInsightSchema = {
  pageId: pageIdField,
  insightSetId: z.string().min(1).describe('上次 stop 摘要 insightSets[].id（如 NAVIGATION_0 / NO_NAVIGATION）'),
  insightName: z.string().min(1).describe('该 insightSet 的 insights[].name（如 LCPBreakdown / ForcedReflow）'),
};
export type PerformanceAnalyzeInsightArgs = ResolvedArgs<typeof performanceAnalyzeInsightSchema>;

export const performanceAnalyzeCustomTrackSchema = {
  pageId: pageIdField,
  trackName: z.string().min(1).describe('自定义扩展轨名称（performance.measure detail.devtools.track 或 console.timeStamp track）'),
  trackGroup: z.string().min(1).optional().describe('可选轨道分组名（同名出现在多个分组时消歧）'),
  min: z.number().finite().optional().describe('按条目起始 ts 过滤的最小 trace 绝对时间戳（微秒 µs）'),
  max: z.number().finite().optional().describe('最大 trace 绝对时间戳（微秒 µs）'),
  pageIdx: z.number().int().min(0).optional().describe('页码（0 起，默认 0）'),
  pageSize: z.number().int().min(1).max(500).optional().describe('每页条数（默认 50，最大 500）'),
};
export type PerformanceAnalyzeCustomTrackArgs = ResolvedArgs<typeof performanceAnalyzeCustomTrackSchema>;

const getPerformanceMetrics = definePageTool(performanceMetricsSchema);
const startPerformanceTrace = definePageTool(performanceStartTraceSchema);
const stopPerformanceTrace = definePageTool(performanceStopTraceSchema);
const analyzeInsight = definePageTool(performanceAnalyzeInsightSchema);
const analyzeCustomTrack = definePageTool(performanceAnalyzeCustomTrackSchema);

export const performanceTools: AnyToolDefinition[] = [
  getPerformanceMetrics({
    name: 'get_performance_metrics',
    title: 'Get performance metrics',
    description: '读取当前文档导航/Paint/LCP/资源/内存与 CDP 累计指标；不重载页面、不启动 trace。',
    annotations: READ_ONLY,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, signal }) => page.getPerformanceMetrics(signal ? { signal } : {}),
  }),

  startPerformanceTrace({
    name: 'performance_start_trace',
    title: 'Start performance trace',
    description:
      '开始 Chrome trace 立即返回 recordingId（默认不刷新不自动停）。reload 复用导航回放外观，ignoreCache 仅随 reload 临时禁用并恢复；autoStop 等 5s 直接返回 stop 结果。浏览器级会话。',
    annotations: MUTATING,
    concurrency: 'exclusive',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => page.startPerformanceTrace(params, signal ? { signal } : {}),
  }),

  stopPerformanceTrace({
    name: 'performance_stop_trace',
    title: 'Stop performance trace',
    description:
      '停止本页 trace 并写 .json 或 .json.gz（真 gzip，优先本 filePath 否则 start 路径，省略写受管 .json.gz），返回离线摘要 summary 并保留原始 trace 文件。',
    annotations: MUTATING,
    concurrency: 'exclusive',
    handler: async ({ page, params, signal }) => page.stopPerformanceTrace(params, signal ? { signal } : {}),
  }),

  analyzeInsight({
    name: 'performance_analyze_insight',
    title: 'Analyze performance insight',
    description:
      '深入本页上次 trace 摘要中的某个 insight（insightSetId/insightName 须存在于上次 summary.insightSets）：给 title/description、savings、模型数值与脚本栈等证据。',
    annotations: READ_ONLY,
    concurrency: 'page',
    handler: async ({ page, params, signal }) => page.analyzePerformanceInsight(params, signal ? { signal } : {}),
  }),

  analyzeCustomTrack({
    name: 'performance_analyze_custom_track',
    title: 'Analyze custom track',
    description:
      '查本页上次 trace 自定义扩展轨（不含 Main/Frames）：min/max 按起始 ts 过滤绝对微秒，pageIdx 0 起、pageSize 默认 50 最大 500，给按名称 inclusive 汇总与歧义提示。',
    annotations: READ_ONLY,
    concurrency: 'page',
    handler: async ({ page, params, signal }) => page.analyzePerformanceCustomTrack(params, signal ? { signal } : {}),
  }),
];
