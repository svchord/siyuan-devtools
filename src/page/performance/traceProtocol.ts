/**
 * Trace 主线程与离线 worker 之间的消息协议（纯类型模块，所有引用方均用 import type，不产生运行时加载）。
 * customTrack 参数直接复用 traceProjection.CustomTrackQuery 去掉内部 traceMin 后的形状。
 */
import type {
  CustomTrackQuery,
  CustomTrackQueryResult,
  InsightDetailProjection,
  TraceSummaryProjection,
} from './traceProjection.ts';

export type TraceCustomTrackQuery = Omit<CustomTrackQuery, 'traceMin'>;

export type TraceWorkerRequest =
  | { mode: 'summary'; filePath: string }
  | { mode: 'insight'; filePath: string; insightSetId: string; insightName: string }
  | ({ mode: 'customTrack'; filePath: string } & TraceCustomTrackQuery);

/** 各 mode 对应的投影返回类型（仅类型层映射，wire 消息不携带 mode 字段）。 */
export interface TraceWorkerResultMap {
  summary: TraceSummaryProjection;
  insight: InsightDetailProjection;
  customTrack: CustomTrackQueryResult;
}

export type TraceWorkerMessage<M extends TraceWorkerRequest['mode'] = TraceWorkerRequest['mode']> =
  | { ok: true; result: TraceWorkerResultMap[M] }
  | { ok: false; error: { message: string; code: string } };
