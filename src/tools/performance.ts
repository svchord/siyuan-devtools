/** 当前页面性能指标与 Chrome DevTools Trace 录制、Insight 与自定义扩展轨分析（schema 在 ./schemas/performance.ts）。 */
import { MUTATING, READ_ONLY } from './categories.ts';
import { definePageTool, type AnyToolDefinition } from './ToolDefinition.ts';
import {
  performanceAnalyzeCustomTrackSchema,
  performanceAnalyzeInsightSchema,
  performanceMetricsSchema,
  performanceStartTraceSchema,
  performanceStopTraceSchema,
} from './schemas/performance.ts';

const getPerformanceMetrics = definePageTool(performanceMetricsSchema);
const startPerformanceTrace = definePageTool(performanceStartTraceSchema);
const stopPerformanceTrace = definePageTool(performanceStopTraceSchema);
const analyzeInsight = definePageTool(performanceAnalyzeInsightSchema);
const analyzeCustomTrack = definePageTool(performanceAnalyzeCustomTrackSchema);

export const performanceTools = [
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
] satisfies AnyToolDefinition[];
