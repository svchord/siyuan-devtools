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
import {
  projectInsightDetail,
  projectTraceSummary,
  queryCustomTrack,
} from './traceProjection.ts';

type WorkerRequest =
  | { mode: 'summary'; filePath: string }
  | { mode: 'insight'; filePath: string; insightSetId: string; insightName: string }
  | {
      mode: 'customTrack';
      filePath: string;
      trackName: string;
      trackGroup?: string;
      min?: number;
      max?: number;
      pageIdx: number;
      pageSize: number;
    };

function polyfillDomRect(): void {
  // 按包内 analyze-trace.mjs 的最小 DOMRect  polyfill（worker 局部作用域，随 worker 退出销毁）。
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
  const request = workerData as WorkerRequest;
  polyfillDomRect();
  const Trace = await import('@paulirish/trace_engine/models/trace/trace.js');
  const events = readTraceEvents(request.filePath);
  const model = Trace.TraceModel.Model.createWithAllHandlers();
  await model.parse(events as never);
  const parsed = model.parsedTrace();
  if (!parsed) {
    throw Object.assign(new Error('Trace Engine parsedTrace() 返回空'), { code: 'TRACE_PARSE_FAILED' });
  }

  const data = parsed.data as unknown as Record<string, unknown>;
  const meta = (data.Meta ?? {}) as Record<string, unknown>;
  const metaBounds = (meta.traceBounds ?? { min: 0, max: 0, range: 0 }) as { min: number; max: number; range: number };
  const traceMin = Number(metaBounds.min ?? 0);

  if (request.mode === 'summary') {
    const lcpInpClsBySet = new Map<string, { lcpMs: number | null; inpMs: number | null; cls: number | null }>();
    const insights = parsed.insights as Map<unknown, never> | null;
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
    const result = projectTraceSummary(parsed as unknown as Record<string, unknown>, { lcpInpClsBySet });
    parentPort?.postMessage({ ok: true, result });
    return;
  }

  if (request.mode === 'insight') {
    const insights = parsed.insights as Map<unknown, Record<string, unknown>> | null;
    let found: Record<string, unknown> | undefined;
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
    let insightBounds = found.bounds as { min: number; max: number; range: number };
    try {
      const models = (found.model ?? {}) as Record<string, unknown>;
      if (!(request.insightName in models)) {
        throw Object.assign(new Error(`insightSet ${request.insightSetId} 中不存在 insightName=${request.insightName}`), { code: 'INSIGHT_NOT_FOUND' });
      }
      const m = models[request.insightName];
      if (m) {
        const computed = Trace.Insights.Common.insightBounds(m as never, found.bounds as never) as { min: number; max: number; range: number };
        if (computed && Number.isFinite(computed.min) && Number.isFinite(computed.max)) insightBounds = computed;
      }
    } catch {
      insightBounds = found.bounds as { min: number; max: number; range: number };
    }
    const result = projectInsightDetail({
      set: found,
      insightSetId: request.insightSetId,
      insightName: request.insightName,
      bounds: insightBounds,
      traceMin,
    });
    parentPort?.postMessage({ ok: true, result });
    return;
  }

  const ext = (data.ExtensionTraceData ?? {}) as { extensionTrackData?: unknown[] };
  const result = queryCustomTrack(ext.extensionTrackData ?? [], {
    trackName: request.trackName,
    trackGroup: request.trackGroup,
    min: request.min,
    max: request.max,
    pageIdx: request.pageIdx,
    pageSize: request.pageSize,
    traceMin,
  });
  parentPort?.postMessage({ ok: true, result });
}

main().catch((cause: unknown) => {
  const err = cause as { message?: unknown; code?: unknown };
  parentPort?.postMessage({
    ok: false,
    error: {
      message: typeof err?.message === 'string' ? err.message : String(cause),
      code: typeof err?.code === 'string' ? err.code : 'TRACE_PARSE_FAILED',
    },
  });
});
