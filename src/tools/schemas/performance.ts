/** 性能指标与 Chrome Trace 录制、Insight、自定义扩展轨工具的纯 zod schema 叶层。 */
import { z } from 'zod';
import { pageIdField, type PageInput } from './shared.ts';

export const performanceMetricsSchema = {
  pageId: pageIdField,
};

export const performanceStartTraceSchema = {
  pageId: pageIdField,
  reload: z.boolean().optional().describe('启动 trace 后是否立即 reload 页面以采集加载指标（默认 false）'),
  autoStop: z.boolean().optional().describe('true 时启动后等待 5 秒自动停止并直接返回 stop 结果（默认 false，立即返回方便 click/hover）'),
  ignoreCache: z.boolean().optional().describe('只在 reload=true 时有效：刷新期间临时禁用缓存并在 finally 恢复'),
  filePath: z.string().min(1).optional().describe('保存 .json 或 .json.gz（.json.gz 真 gzip）；省略写受管 .json.gz'),
};

export const performanceStopTraceSchema = {
  pageId: pageIdField,
  filePath: z.string().min(1).optional().describe('覆盖保存路径（.json 或 .json.gz）；省略优先沿用 start 的 filePath，再省略写受管 .json.gz'),
};

export const performanceAnalyzeInsightSchema = {
  pageId: pageIdField,
  insightSetId: z.string().min(1).describe('上次 stop 摘要 insightSets[].id（如 NAVIGATION_0 / NO_NAVIGATION）'),
  insightName: z.string().min(1).describe('该 insightSet 的 insights[].name（如 LCPBreakdown / ForcedReflow）'),
};

export const performanceAnalyzeCustomTrackSchema = {
  pageId: pageIdField,
  trackName: z.string().min(1).describe('自定义扩展轨名称（performance.measure detail.devtools.track 或 console.timeStamp track）'),
  trackGroup: z.string().min(1).optional().describe('可选轨道分组名（同名出现在多个分组时消歧）'),
  min: z.number().finite().optional().describe('按条目起始 ts 过滤的最小 trace 绝对时间戳（微秒 µs）'),
  max: z.number().finite().optional().describe('最大 trace 绝对时间戳（微秒 µs）'),
  // 自定义扩展轨分页上限独立（最大 500，默认 50），与普通列表分页区分。
  pageIdx: z.number().int().min(0).optional().describe('页码（0 起，默认 0）'),
  pageSize: z.number().int().min(1).max(500).optional().describe('每页条数（默认 50，最大 500）'),
};

export type PerformanceMetricsArgs = PageInput<typeof performanceMetricsSchema>;
export type PerformanceStartTraceArgs = PageInput<typeof performanceStartTraceSchema>;
export type PerformanceStopTraceArgs = PageInput<typeof performanceStopTraceSchema>;
export type PerformanceAnalyzeInsightArgs = PageInput<typeof performanceAnalyzeInsightSchema>;
export type PerformanceAnalyzeCustomTrackArgs = PageInput<typeof performanceAnalyzeCustomTrackSchema>;
