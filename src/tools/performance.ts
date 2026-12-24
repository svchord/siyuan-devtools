/** 当前页面性能指标查询。 */
import { READ_ONLY } from './categories.ts';
import { definePageTool, pageIdField, type AnyToolDefinition, type ResolvedArgs } from './ToolDefinition.ts';

export const performanceMetricsSchema = {
  pageId: pageIdField,
};
export type PerformanceMetricsArgs = ResolvedArgs<typeof performanceMetricsSchema>;

const getPerformanceMetrics = definePageTool(performanceMetricsSchema);

export const performanceTools: AnyToolDefinition[] = [
  getPerformanceMetrics({
    name: 'get_performance_metrics',
    title: 'Get performance metrics',
    description:
      '读取当前文档的轻量性能摘要：Navigation/Paint/LCP 时间、资源请求数量与传输体积（含最慢 5 条）、JS 堆内存，以及 CDP 累计任务/脚本/布局耗时与节点数。\n\n'
      + '不启动 trace 录制、不重载页面；指标反映当前文档从导航开始累计。需要干净的加载指标时先用 navigate_page reload 再读取。',
    annotations: READ_ONLY,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, signal }) => page.getPerformanceMetrics(signal ? { signal } : {}),
  }),
];