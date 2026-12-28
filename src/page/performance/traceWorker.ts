/**
 * Trace Engine 离线解析 worker（node:worker_threads）。
 *
 * - 每次解析都在独立 worker 中执行：trace_engine 的 handler 模块级状态、DOMRect polyfill、CPU 与 console 不污染主进程/MCP stdout；
 * - 仅使用 Node 原生 type-stripping 可擦除的 TS 语法（无 enum/namespace/参数属性），保证 src(.ts) 与 dist(.js) 都能直接运行；
 * - workerData 只传受管文件路径与固定 mode 参数，模块导入路径固定，不接受用户可控模块路径。
 */
import fs from 'node:fs';
import zlib from 'node:zlib';
import { parentPort, workerData } from 'node:worker_threads';
import type * as TraceEngine from '@paulirish/trace_engine/models/trace/trace.js';
import {
  projectInsightDetail,
  projectTraceSummary,
  queryCustomTrack,
} from './traceProjection.ts';
import type {
  TraceCustomTrackQuery,
  TraceWorkerMessage,
  TraceWorkerRequest,
  TraceWorkerResultMap,
} from './traceProtocol.ts';

type InsightSet = TraceEngine.Insights.Types.InsightSet;

function postOk<M extends TraceWorkerRequest['mode']>(mode: M, result: TraceWorkerResultMap[NoInfer<M>]): void {
  // mode 只作编译期类型锚点，wire 消息仍保持 { ok: true, result } 结构。
  const message: TraceWorkerMessage<typeof mode> = { ok: true, result };
  parentPort?.postMessage(message);
}

function polyfillDomRect(): void {
  // 按包内 analyze-trace.mjs 的最小 DOMRect polyfill（worker 局部作用域，随 worker 退出销毁）。
  class LocalDOMRect {
    x: number;
    y: number;
    width: number;
    height: number;
    constructor(x = 0, y = 0, width = 0, height = 0) {
      this.x = Number(x) || 0;
      this.y = Number(y) || 0;
      this.width = Number(width) || 0;
      this.height = Number(height) || 0;
    }
    get left(): number {
      return this.x + Math.min(0, this.width);
    }
    get right(): number {
      return this.x + Math.max(0, this.width);
    }
    get top(): number {
      return this.y + Math.min(0, this.height);
    }
    get bottom(): number {
      return this.y + Math.max(0, this.height);
    }
    toJSON(): Record<string, number> {
      return { x: this.x, y: this.y, width: this.width, height: this.height };
    }
  }
  (globalThis as Record<string, unknown>).DOMRect ??= LocalDOMRect;
}

function readTraceEvents(filePath: string): unknown[] {
  if (!/\.json(?:\.gz)?$/i.test(filePath)) {
    throw Object.assign(new Error(`trace 文件必须是 .json 或 .json.gz：${filePath}`), { code: 'INVALID_ARGUMENT' });
  }
  const MAX_TRACE_FILE_BYTES = 512 * 1024 * 1024;
  const MAX_TRACE_JSON_CHARS = 768 * 1024 * 1024;
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size > MAX_TRACE_FILE_BYTES) {
    throw Object.assign(new Error(`trace 文件不存在或超过大小上限（>${MAX_TRACE_FILE_BYTES} 字节）：${stat.size}`), { code: 'TRACE_FILE_TOO_LARGE' });
  }
  const raw = fs.readFileSync(filePath);
  if (raw.length > MAX_TRACE_FILE_BYTES) {
    throw Object.assign(new Error('trace 文件超过大小上限'), { code: 'TRACE_FILE_TOO_LARGE' });
  }
  const isGzip = raw.length > 3 && raw[0] === 0x1f && raw[1] === 0x8b && raw[2] === 0x08;
  const text = isGzip
    ? zlib.gunzipSync(raw, { maxOutputLength: MAX_TRACE_JSON_CHARS }).toString('utf8')
    : raw.toString('utf8');
  if (text.length > MAX_TRACE_JSON_CHARS) {
    throw Object.assign(new Error('trace JSON 解压后体积超过上限'), { code: 'TRACE_FILE_TOO_LARGE' });
  }
  const parsed: unknown = JSON.parse(text);
  const events = Array.isArray(parsed)
    ? parsed
    : typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { traceEvents?: unknown }).traceEvents)
      ? ((parsed as { traceEvents: unknown[] }).traceEvents)
      : null;
  if (!events) {
    throw Object.assign(new Error('trace 文件 JSON 不含 traceEvents 数组'), { code: 'TRACE_FILE_INVALID' });
  }
  return events;
}

async function main(): Promise<void> {
  const request = workerData as TraceWorkerRequest;
  polyfillDomRect();
  const Trace = await import('@paulirish/trace_engine/models/trace/trace.js');
  const events = readTraceEvents(request.filePath);
  const model = Trace.TraceModel.Model.createWithAllHandlers();
  // 外部 JSON 已确认是数组；具体事件字段与协议结构由 trace_engine 内部解析器处理。
  await model.parse(events as Parameters<typeof model.parse>[0]);
  const parsed = model.parsedTrace();
  if (!parsed) {
    throw Object.assign(new Error('Trace Engine parsedTrace() 返回空'), { code: 'TRACE_PARSE_FAILED' });
  }

  const data = parsed.data;
  const meta = data.Meta;
  const traceMin = Number(meta.traceBounds.min);

  if (request.mode === 'summary') {
    const lcpInpClsBySet = new Map<string, { lcpMs: number | null; inpMs: number | null; cls: number | null }>();
    const insights = parsed.insights;
    if (insights) {
      for (const [key, set] of insights) {
        let lcpMs: number | null = null;
        let inpMs: number | null = null;
        let cls: number | null = null;
        try {
          const lcp = Trace.Insights.Common.getLCP(set);
          lcpMs = lcp ? lcp.value / 1000 : null;
        } catch {
          lcpMs = null;
        }
        try {
          const inp = Trace.Insights.Common.getINP(set);
          inpMs = inp ? inp.value / 1000 : null;
        } catch {
          inpMs = null;
        }
        try {
          const c = Trace.Insights.Common.getCLS(set);
          cls = typeof c?.value === 'number' && Number.isFinite(c.value) ? Math.round(c.value * 10000) / 10000 : null;
        } catch {
          cls = null;
        }
        lcpInpClsBySet.set(String(key), { lcpMs, inpMs, cls });
      }
    }
    const result = projectTraceSummary(
      { data, traceEvents: parsed.traceEvents, insights },
      { lcpInpClsBySet }
    );
    postOk(request.mode, result);
    return;
  }

  if (request.mode === 'insight') {
    const insights = parsed.insights;
    let found: InsightSet | undefined;
    if (insights) {
      for (const [key, candidate] of insights) {
        if (String(key) === request.insightSetId || String(candidate.id) === request.insightSetId) {
          found = candidate;
          break;
        }
      }
    }
    if (!found) {
      throw Object.assign(new Error(`trace 中不存在 insightSetId=${request.insightSetId}`), { code: 'INSIGHT_SET_NOT_FOUND' });
    }
    // 严格校验自有模型属性与值：在 try/catch 外拒绝 __proto__/toString/constructor 等继承键与不存在模型。
    if (Object.hasOwn(found.model, request.insightName)) {
      const key = request.insightName as keyof typeof found.model;
      const m = found.model[key];
      if (m && typeof m === 'object') {
        let insightBounds = found.bounds;
        try {
          const computed = Trace.Insights.Common.insightBounds(m, found.bounds);
          if (computed && Number.isFinite(computed.min) && Number.isFinite(computed.max)) insightBounds = computed;
        } catch {
          insightBounds = found.bounds;
        }
        const result = projectInsightDetail({
          set: found,
          insightSetId: request.insightSetId,
          insightName: request.insightName,
          bounds: insightBounds,
          traceMin,
        });
        postOk(request.mode, result);
        return;
      }
    }
    if (Object.hasOwn(found.modelErrors, request.insightName)) {
      const errorKey = request.insightName as keyof typeof found.modelErrors;
      const modelError: unknown = found.modelErrors[errorKey];
      const detail = modelError instanceof Error ? modelError.message : String(modelError ?? '');
      throw Object.assign(
        new Error(`insight "${request.insightName}" 在引擎计算时出错：${detail}`),
        { code: 'INSIGHT_COMPUTE_ERROR' }
      );
    }
    throw Object.assign(
      new Error(`insightSet "${request.insightSetId}" 中不存在 insightName="${request.insightName}"`),
      { code: 'INSIGHT_NOT_FOUND' }
    );
  }

  const ext = data.ExtensionTraceData;
  const customQuery: TraceCustomTrackQuery = {
    trackName: request.trackName,
    trackGroup: request.trackGroup,
    min: request.min,
    max: request.max,
    pageIdx: request.pageIdx,
    pageSize: request.pageSize,
  };
  const result = queryCustomTrack([...ext.extensionTrackData], { ...customQuery, traceMin });
  postOk(request.mode, result);
}

main().catch((cause: unknown) => {
  const err = cause as { message?: unknown; code?: unknown };
  const message: TraceWorkerMessage = {
    ok: false,
    error: {
      message: typeof err?.message === 'string' ? err.message : String(cause),
      code: typeof err?.code === 'string' ? err.code : 'TRACE_PARSE_FAILED',
    },
  };
  parentPort?.postMessage(message);
});
