/**
 * Trace Engine 解析结果的有界投影（纯函数，不 import trace_engine 运行时，便于单测与 worker 复用）。
 *
 * 所有输出都保证 JSON 可序列化（无 Infinity/NaN/循环引用/函数/DOM 节点），且对数组、字符串、键数、深度与总节点数设上限。
 */

export interface TraceWindowBounds {
  /** 原始微秒 */
  min: number;
  /** 原始微秒 */
  max: number;
  /** 原始微秒 */
  range: number;
}

export interface TraceSummaryProjection {
  traceEventCount: number;
  bounds: TraceWindowBounds;
  durationMs: number;
  mainFrameUrl: string | null;
  mainFrameId: string | null;
  viewportRect: { x: number; y: number; width: number; height: number } | null;
  /** 页面加载指标：unit='ms' 时为毫秒，unit='score' 时为分数（CLS）。 */
  metrics: Record<string, { value: number; unit: 'ms' | 'score'; valueMs: number | null; classification: string }>;
  longTasks: {
    scope: string;
    scopeNote: string;
    count: number;
    totalDurationMs: number;
    maxDurationMs: number;
    top: Array<{ pid: number | null; tid: number | null; startUs: number; durationUs: number; durationMs: number; startRelativeMs: number }>;
  };
  /** 长任务与渲染耗时统计所针对的 renderer 主线程集合与 scope 说明（含 pid/tid，不混 GPU/浏览器线程） */
  rendererThreadScope: {
    scope: 'main_frame_renderer_main' | 'all_renderer_main_threads' | 'unresolved_unfiltered';
    description: string;
    threads: Array<{ pid: number; tid: number; name: string; url: string | null }>;
  };
  rendering: Array<{ name: string; count: number; totalDurationMs: number; maxDurationMs: number }>;
  insightSets: Array<{
    id: string;
    name: string;
    url: string | null;
    bounds: TraceWindowBounds;
    metrics: { lcpMs: number | null; inpMs: number | null; cls: number | null };
    insights: Array<{
      id: string;
      name: string;
      title: string;
      state: string;
      category: string | null;
      metricSavings: Record<string, number> | null;
      wastedBytes: number | null;
      docs: string | null;
    }>;
    errors: Array<{ name: string; message: string }>;
  }>;
  insightSetsTotal: number;
  insightSetsTruncated: boolean;
  customTracks: Array<{ trackName: string; trackGroup: string | null; count: number; firstTs: number; lastTs: number }>;
  customTrackTotals: { tracks: number; entries: number; truncated: boolean };
  unitsNote: string;
}

export interface InsightDetailProjection {
  insightSetId: string;
  insightName: string;
  url: string | null;
  title: string;
  description: string;
  docs: string | null;
  state: string;
  category: string | null;
  metricSavings: Record<string, number> | null;
  wastedBytes: number | null;
  warnings: string[];
  bounds: TraceWindowBounds;
  model: Record<string, unknown>;
  relatedEvents: unknown[];
  relatedEventsTotal: number;
  relatedEventsTruncated: boolean;
}

export interface CustomTrackQuery {
  trackName: string;
  trackGroup?: string | undefined;
  min?: number | undefined;
  max?: number | undefined;
  pageIdx: number;
  pageSize: number;
  traceMin: number;
}

export interface CustomTrackEntryView {
  name: string;
  track: string;
  trackGroup: string | null;
  /** trace 绝对时间戳（微秒） */
  ts: number;
  /** 持续时长（微秒） */
  dur: number;
  /** 相对 trace bounds.min 的起始时间（毫秒） */
  startMs: number;
  durationMs: number;
  color: string | null;
  tooltipText: string | null;
  properties: Array<[string, unknown]> | null;
  userDetail: unknown;
}

export interface CustomTrackQueryResult {
  trackName: string;
  trackGroup: string | null;
  filter: { minUs: number | null; maxUs: number | null };
  matchedGroups: string[];
  ambiguous: boolean;
  ambiguityHint: string | null;
  total: number;
  pageIdx: number;
  pageSize: number;
  byName: Array<{
    name: string;
    count: number;
    inclusiveDurationUs: number;
    inclusiveDurationMs: number;
    avgDurationMs: number;
    maxDurationMs: number;
  }>;
  byNameTruncated: boolean;
  matchedWallTimeMs: number;
  entries: CustomTrackEntryView[];
  availableTracks: Array<{ trackName: string; trackGroup: string | null; count: number }>;
}

type UnknownRecord = Record<string, unknown>;

function isObj(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null;
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  const result = Math.round(value * factor) / factor;
  return Object.is(result, -0) ? 0 : result;
}

function clipString(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/** DevTools LocalizedString 在 trace_engine Node stub 下是 {i18nId, values}；i18nId 即英文模板，{KEY} 为插值。 */
export function formatLocalized(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!isObj(value)) return String(value ?? '');
  const template = typeof value.i18nId === 'string' ? value.i18nId : '';
  const rawValues = isObj(value.values) ? value.values : {};
  let out = template;
  for (const [key, raw] of Object.entries(rawValues)) {
    const formatted = formatI18nValue(raw);
    out = out.split(`{${key}}`).join(formatted);
  }
  return out || template;
}

function formatI18nValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(round(value)) : String(value);
  if (typeof value === 'boolean' || value === null) return String(value);
  if (isObj(value)) {
    if (typeof value.__i18nMillis === 'number') return `${round(value.__i18nMillis)} ms`;
    if (typeof value.__i18nBytes === 'number') {
      const bytes = value.__i18nBytes;
      return bytes >= 1024 * 1024
        ? `${round(bytes / (1024 * 1024))} MB`
        : bytes >= 1024
          ? `${round(bytes / 1024)} kB`
          : `${round(bytes)} B`;
    }
    if ('i18nId' in value) return formatLocalized(value);
    if (Array.isArray(value)) return value.map(formatI18nValue).join(', ');
    const json = JSON.stringify(value);
    return clipString(json ?? '', 120);
  }
  return String(value ?? '');
}

interface ProjectCtx {
  depth: number;
  maxDepth: number;
  maxArray: number;
  maxKeys: number;
  maxString: number;
  budget: { nodes: number };
  seen: WeakSet<object>;
  traceMin: number;
}

/** 紧凑投影 trace 事件：保留名称/类别/微秒时间戳/相对毫秒/URL/函数名/调用栈（有界），不展开 args 树。 */
export function projectTraceEvent(event: UnknownRecord, traceMin: number): Record<string, unknown> {
  const ts = typeof event.ts === 'number' && Number.isFinite(event.ts) ? event.ts : 0;
  const dur = typeof event.dur === 'number' && Number.isFinite(event.dur) ? event.dur : null;
  const out: Record<string, unknown> = {
    name: clipString(String(event.name ?? ''), 120),
    ts,
    tsRelativeMs: round((ts - traceMin) / 1000),
  };
  if (dur !== null) {
    out.dur = dur;
    out.durationMs = round(dur / 1000);
  }
  if (typeof event.ph === 'string') out.ph = event.ph;
  const args = isObj(event.args) ? event.args : null;
  const data = args && isObj(args.data) ? args.data : null;
  if (data) {
    if (typeof data.url === 'string' && data.url) out.url = clipString(data.url, 300);
    if (typeof data.functionName === 'string' && data.functionName) out.functionName = clipString(data.functionName, 120);
    if (typeof data.frame === 'string') out.frame = clipString(data.frame, 80);
    if (typeof data.navigationId === 'string') out.navigationId = data.navigationId;
    if (typeof data.score === 'number' && Number.isFinite(data.score)) out.score = round(data.score, 4);
    const rawFrames = Array.isArray(data.callFrames)
      ? data.callFrames
      : Array.isArray(data.stackTrace)
        ? data.stackTrace
        : Array.isArray(data.stack)
          ? data.stack
          : null;
    if (rawFrames) {
      out.callFrames = rawFrames.slice(0, 6).map((frame) => {
        if (!isObj(frame)) return clipString(String(frame), 120);
        return {
          functionName: typeof frame.functionName === 'string' ? clipString(frame.functionName, 100) : '',
          url: typeof frame.url === 'string' ? clipString(frame.url, 250) : '',
          line: typeof frame.lineNumber === 'number' ? frame.lineNumber : undefined,
          column: typeof frame.columnNumber === 'number' ? frame.columnNumber : undefined,
        };
      });
      if (rawFrames.length > 6) out.callFramesTruncated = true;
    }
  }
  return out;
}

export function safeProject(value: unknown, traceMin: number, options?: Partial<ProjectCtx>): unknown {
  const ctx: ProjectCtx = {
    depth: 0,
    maxDepth: options?.maxDepth ?? 6,
    maxArray: options?.maxArray ?? 40,
    maxKeys: options?.maxKeys ?? 40,
    maxString: options?.maxString ?? 500,
    budget: options?.budget ?? { nodes: 6000 },
    seen: new WeakSet<object>(),
    traceMin,
  };
  return projectInner(value, ctx);
}

function projectInner(value: unknown, ctx: ProjectCtx): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return clipString(value, ctx.maxString);
  if (typeof value === 'number') return Number.isFinite(value) ? round(value, 4) : String(value);
  if (typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (ctx.budget.nodes <= 0) return '[budget-exceeded]';
  if (ctx.depth >= ctx.maxDepth) return '[max-depth]';
  if (ctx.seen.has(value)) return '[circular]';
  ctx.budget.nodes -= 1;
  ctx.seen.add(value);
  try {
    if (value instanceof Error) return { name: value.name, message: clipString(value.message, 400) };
    if (value instanceof URL) return value.href;
    if (value instanceof Map) {
      const entries: Array<[unknown, unknown]> = [];
      let index = 0;
      for (const [k, v] of value) {
        if (index++ >= ctx.maxArray) break;
        const key = typeof k === 'string' || typeof k === 'number' ? k : safeProject(k, ctx.traceMin);
        const nextCtx: ProjectCtx = { ...ctx, depth: ctx.depth + 1 };
        entries.push([key, projectInner(v, nextCtx)]);
      }
      return { mapSize: value.size, entries, ...(value.size > ctx.maxArray ? { truncated: true } : {}) };
    }
    if (value instanceof Set) {
      const items: unknown[] = [];
      const nextCtx: ProjectCtx = { ...ctx, depth: ctx.depth + 1 };
      let index = 0;
      for (const item of value) {
        if (index++ >= ctx.maxArray) break;
        items.push(projectInner(item, nextCtx));
      }
      return { setSize: value.size, items, ...(value.size > ctx.maxArray ? { truncated: true } : {}) };
    }
    if (Array.isArray(value)) {
      const nextCtx: ProjectCtx = { ...ctx, depth: ctx.depth + 1 };
      const items = value.slice(0, ctx.maxArray).map((item) => projectInner(item, nextCtx));
      return value.length > ctx.maxArray
        ? { length: value.length, items, truncated: true }
        : items;
    }
    const rec = value as UnknownRecord;
    // trace 事件（原生或 synthetic 扩展条目）统一紧凑投影，避免 rawSourceEvent 环与巨大 args。
    if (typeof rec.ts === 'number' && typeof rec.name === 'string' && typeof rec.cat === 'string') {
      return projectTraceEvent(rec, ctx.traceMin);
    }
    if (typeof rec.href === 'string' && rec.constructor?.name === 'URL') return rec.href;
    const out: Record<string, unknown> = {};
    let keys = 0;
    const nextCtx: ProjectCtx = { ...ctx, depth: ctx.depth + 1 };
    for (const key of Object.keys(rec)) {
      if (key === 'rawSourceEvent' || key === 'createOverlays' || key === 'strings' || key === 'syntheticEventsManager') {
        continue;
      }
      if (keys >= ctx.maxKeys) {
        out.__truncatedKeys = true;
        break;
      }
      keys += 1;
      const child = rec[key];
      if (key === 'children' && Array.isArray(child)) {
        out.childrenCount = child.length;
        continue;
      }
      const projected = projectInner(child, nextCtx);
      if (projected !== undefined) out[key] = projected;
    }
    return out;
  } finally {
    ctx.seen.delete(value);
  }
}

const RENDERING_EVENT_NAMES = new Set([
  'Layout',
  'UpdateLayoutTree',
  'RecalculateStyles',
  'Paint',
  'PrePaint',
  'CompositeLayers',
  'UpdateLayerTree',
  'Layerize',
  'LayoutShift',
  'Draw',
  'PaintImage',
  'DecodeImage',
]);

export interface SummaryExtras {
  lcpInpClsBySet: Map<string, { lcpMs: number | null; inpMs: number | null; cls: number | null }>;
}

export function projectTraceSummary(
  parsed: { data?: unknown; traceEvents?: unknown; insights?: unknown },
  extras: SummaryExtras
): TraceSummaryProjection {
  const data = isObj(parsed.data) ? parsed.data : {};
  const meta = isObj(data.Meta) ? data.Meta : {};
  const rawBounds = isObj(meta.traceBounds) ? meta.traceBounds : { min: 0, max: 0, range: 0 };
  const min = typeof rawBounds.min === 'number' ? rawBounds.min : 0;
  const max = typeof rawBounds.max === 'number' ? rawBounds.max : 0;
  const range = typeof rawBounds.range === 'number' ? rawBounds.range : Math.max(0, max - min);
  const bounds: TraceWindowBounds = { min, max, range };
  const traceEvents = Array.isArray(parsed.traceEvents) ? (parsed.traceEvents as UnknownRecord[]) : [];
  const mainFrameId = typeof meta.mainFrameId === 'string' ? meta.mainFrameId : null;
  const mainFrameUrl = typeof meta.mainFrameURL === 'string' ? meta.mainFrameURL : null;
  const viewportRect = isObj(meta.viewportRect)
    ? {
        x: Number(meta.viewportRect.x ?? 0),
        y: Number(meta.viewportRect.y ?? 0),
        width: Number(meta.viewportRect.width ?? 0),
        height: Number(meta.viewportRect.height ?? 0),
      }
    : null;

  const metrics: TraceSummaryProjection['metrics'] = {};
  const plm = isObj(data.PageLoadMetrics) ? data.PageLoadMetrics : null;
  const metricScoresByFrameId = plm && plm.metricScoresByFrameId instanceof Map ? plm.metricScoresByFrameId : null;
  if (metricScoresByFrameId) {
    const frameMap =
      (mainFrameId && metricScoresByFrameId.get(mainFrameId)) || metricScoresByFrameId.values().next().value || null;
    if (frameMap instanceof Map) {
      for (const perNav of frameMap.values()) {
        if (!(perNav instanceof Map)) continue;
        for (const [metricName, score] of perNav) {
          if (!isObj(score)) continue;
          const timing = typeof score.timing === 'number' && Number.isFinite(score.timing) ? score.timing : null;
          const classification = typeof score.classification === 'string' ? score.classification : '';
          const key = String(metricName);
          if (key === 'CLS') {
            metrics[key] = { value: timing ?? 0, unit: 'score', valueMs: null, classification };
          } else if (timing !== null) {
            const ms = round(timing / 1000);
            metrics[key] = { value: ms, unit: 'ms', valueMs: ms, classification };
          }
        }
      }
    }
  }

  // 解析 renderer 主线程（CrRendererMain）集合，排除 GPU/浏览器 IO/工作线程混入长任务与渲染耗时。
  const threadNames = new Map<string, string>();
  const metaThreads = meta.threadsInProcess;
  if (metaThreads instanceof Map) {
    for (const [pid, tMap] of metaThreads) {
      if (tMap instanceof Map) {
        for (const [tid, name] of tMap) {
          if (typeof name === 'string') threadNames.set(`${String(pid)}:${String(tid)}`, name);
        }
      }
    }
  }
  for (const ev of traceEvents) {
    if (ev && ev.ph === 'M' && ev.name === 'thread_name' && isObj(ev.args) && typeof ev.args.name === 'string') {
      threadNames.set(`${String(ev.pid)}:${String(ev.tid)}`, ev.args.name);
    }
  }

  const mainFramePids = new Set<string>();
  const rByFrame = meta.rendererProcessesByFrame;
  if (rByFrame instanceof Map && mainFrameId) {
    const frameEntry = rByFrame.get(mainFrameId);
    if (frameEntry instanceof Map) {
      for (const pid of frameEntry.keys()) mainFramePids.add(String(pid));
    }
  }
  const rendererProcesses = isObj(data.Renderer) && data.Renderer.processes instanceof Map ? data.Renderer.processes : null;
  if (rendererProcesses) {
    for (const [pid, proc] of rendererProcesses) {
      if (isObj(proc) && proc.isOnMainFrame === true) mainFramePids.add(String(pid));
    }
  }

  // 候选 CrRendererMain 线程（线程名元数据 + Renderer handler 线程表并集）
  const candidateByKey = new Map<string, { pid: number; tid: number; name: string; url: string | null; isMainFrame: boolean }>();
  for (const [key, name] of threadNames) {
    if (name !== 'CrRendererMain') continue;
    const sep = key.indexOf(':');
    const pidStr = key.slice(0, sep);
    const tidStr = key.slice(sep + 1);
    candidateByKey.set(key, { pid: Number(pidStr), tid: Number(tidStr), name, url: null, isMainFrame: mainFramePids.has(pidStr) });
  }
  if (rendererProcesses) {
    for (const [pid, proc] of rendererProcesses) {
      if (!isObj(proc) || !(proc.threads instanceof Map)) continue;
      const url = typeof proc.url === 'string' ? proc.url : null;
      for (const [tid, th] of proc.threads) {
        if (!isObj(th) || th.name !== 'CrRendererMain') continue;
        const key = `${String(pid)}:${String(tid)}`;
        if (!candidateByKey.has(key)) {
          candidateByKey.set(key, { pid: Number(pid), tid: Number(tid), name: 'CrRendererMain', url, isMainFrame: mainFramePids.has(String(pid)) || proc.isOnMainFrame === true });
        } else {
          const cur = candidateByKey.get(key)!;
          if (url && !cur.url) cur.url = url;
        }
      }
    }
  }
  // 回填 URL
  if (rendererProcesses) {
    for (const c of candidateByKey.values()) {
      const proc = rendererProcesses.get(c.pid);
      if (isObj(proc) && typeof proc.url === 'string' && !c.url) c.url = proc.url;
    }
  }

  const mainFrameCandidates = [...candidateByKey.values()].filter((t) => t.isMainFrame);
  let scopeKind: TraceSummaryProjection['rendererThreadScope']['scope'];
  let scopeDescription: string;
  let selectedThreads: Array<{ pid: number; tid: number; name: string; url: string | null }>;
  const threadKeySet = new Set<string>();
  if (mainFrameCandidates.length > 0) {
    scopeKind = 'main_frame_renderer_main';
    scopeDescription = '仅统计主框架所在 renderer 进程的主线程（CrRendererMain，含 pid/tid）';
    selectedThreads = mainFrameCandidates.map((t) => ({ pid: t.pid, tid: t.tid, name: t.name, url: t.url }));
  } else if (candidateByKey.size > 0) {
    scopeKind = 'all_renderer_main_threads';
    scopeDescription = '未定位到唯一主框架进程，统计 trace 中全部 CrRendererMain 线程（可能含同浏览器其它页面，已列出 pid/tid）';
    selectedThreads = [...candidateByKey.values()].map((t) => ({ pid: t.pid, tid: t.tid, name: t.name, url: t.url }));
  } else {
    scopeKind = 'unresolved_unfiltered';
    scopeDescription = 'trace 缺少 CrRendererMain 线程名元数据，无法定位主线程：未按主线程过滤，每条长任务附 pid/tid，请勿当作某页主线程定论';
    selectedThreads = [];
  }
  for (const t of selectedThreads) threadKeySet.add(`${t.pid}:${t.tid}`);

  const longTasksAll: Array<{ pid: number | null; tid: number | null; startUs: number; durationUs: number; durationMs: number; startRelativeMs: number }> = [];
  const renderAgg = new Map<string, { count: number; totalUs: number; maxUs: number }>();
  for (const event of traceEvents) {
    if (!event || event.ph !== 'X' || typeof event.dur !== 'number' || event.dur < 0) continue;
    const key = `${String(event.pid)}:${String(event.tid)}`;
    const onSelectedThread = scopeKind === 'unresolved_unfiltered' || threadKeySet.has(key);
    if (!onSelectedThread) continue;
    if (event.name === 'RunTask' && event.dur >= 50_000) {
      longTasksAll.push({
        pid: typeof event.pid === 'number' ? event.pid : null,
        tid: typeof event.tid === 'number' ? event.tid : null,
        startUs: Number(event.ts ?? 0),
        durationUs: event.dur,
        durationMs: round(event.dur / 1000),
        startRelativeMs: round((Number(event.ts ?? 0) - min) / 1000),
      });
    }
    if (typeof event.name === 'string' && RENDERING_EVENT_NAMES.has(event.name)) {
      const bucket = renderAgg.get(event.name) ?? { count: 0, totalUs: 0, maxUs: 0 };
      bucket.count += 1;
      bucket.totalUs += event.dur;
      bucket.maxUs = Math.max(bucket.maxUs, event.dur);
      renderAgg.set(event.name, bucket);
    }
  }
  longTasksAll.sort((a, b) => b.durationUs - a.durationUs);
  const longTotalMs = longTasksAll.reduce((sum, item) => sum + item.durationMs, 0);
  const rendering = [...renderAgg.entries()]
    .map(([name, bucket]) => ({
      name,
      count: bucket.count,
      totalDurationMs: round(bucket.totalUs / 1000),
      maxDurationMs: round(bucket.maxUs / 1000),
    }))
    .sort((a, b) => b.totalDurationMs - a.totalDurationMs);

  // Insight sets
  const insightSets: TraceSummaryProjection['insightSets'] = [];
  const insightsMap = parsed.insights instanceof Map ? (parsed.insights as Map<unknown, UnknownRecord>) : null;
  if (insightsMap) {
    for (const [mapKey, set] of insightsMap) {
      if (!isObj(set)) continue;
      const id = typeof set.id === 'string' ? set.id : String(mapKey);
      const url = set.url instanceof URL ? set.url.href : typeof set.url === 'string' ? set.url : null;
      const sb = isObj(set.bounds) ? set.bounds : bounds;
      const setBounds: TraceWindowBounds = {
        min: Number(sb.min ?? min),
        max: Number(sb.max ?? max),
        range: Number(sb.range ?? range),
      };
      const insightItems: TraceSummaryProjection['insightSets'][number]['insights'] = [];
      const model = isObj(set.model) ? set.model : {};
      for (const [insightName, rawModel] of Object.entries(model)) {
        if (!isObj(rawModel)) continue;
        let savings: Record<string, number> | null = null;
        if (isObj(rawModel.metricSavings)) {
          savings = {};
          for (const [sk, sv] of Object.entries(rawModel.metricSavings)) {
            if (typeof sv === 'number' && Number.isFinite(sv)) savings[sk] = round(sv);
          }
          if (Object.keys(savings).length === 0) savings = null;
        }
        insightItems.push({
          id: insightName,
          name: insightName,
          title: clipString(formatLocalized(rawModel.title) || insightName, 200),
          state: typeof rawModel.state === 'string' ? rawModel.state : 'unknown',
          category: typeof rawModel.category === 'string' ? rawModel.category : null,
          metricSavings: savings,
          wastedBytes: typeof rawModel.wastedBytes === 'number' && Number.isFinite(rawModel.wastedBytes) ? rawModel.wastedBytes : null,
          docs: typeof rawModel.docs === 'string' ? clipString(rawModel.docs, 300) : null,
        });
      }
      insightItems.sort((a, b) => a.name.localeCompare(b.name));
      const errors: Array<{ name: string; message: string }> = [];
      if (isObj(set.modelErrors)) {
        for (const [errName, err] of Object.entries(set.modelErrors)) {
          if (err === undefined || err === null) continue;
          errors.push({
            name: errName,
            message: clipString(err instanceof Error ? err.message : String(err), 300),
          });
        }
      }
      const extraMetrics = extras.lcpInpClsBySet.get(String(mapKey)) ?? { lcpMs: null, inpMs: null, cls: null };
      insightSets.push({
        id,
        name: id === 'NO_NAVIGATION' ? `${id}（无导航时段）` : url ? `${id} · ${clipString(url, 160)}` : id,
        url: url ? clipString(url, 500) : null,
        bounds: setBounds,
        metrics: extraMetrics,
        insights: insightItems,
        errors,
      });
    }
  }

  // Custom tracks（只来自 ExtensionTraceData，不含 Main/Frames）
  const ext = isObj(data.ExtensionTraceData) ? data.ExtensionTraceData : null;
  const trackGroups = new Map<string, { trackName: string; trackGroup: string | null; count: number; firstTs: number; lastTs: number }>();
  const customRaw = ext && Array.isArray(ext.extensionTrackData) ? ext.extensionTrackData : [];
  let customEntryCount = 0;
  for (const item of customRaw) {
    if (!isObj(item) || !isObj(item.entriesByTrack)) continue;
    for (const [trackKey, rawEntries] of Object.entries(item.entriesByTrack)) {
      if (!Array.isArray(rawEntries) || rawEntries.length === 0) continue;
      const first = rawEntries[0];
      const firstGroup = isObj(first) && isObj(first.devtoolsObj) && first.devtoolsObj.trackGroup !== undefined
        ? String(first.devtoolsObj.trackGroup)
        : item.isTrackGroup
          ? String(item.name)
          : null;
      const key = `${firstGroup ?? ''}\u0000${trackKey}`;
      const bucket = trackGroups.get(key) ?? {
        trackName: trackKey,
        trackGroup: firstGroup,
        count: 0,
        firstTs: Number.MAX_SAFE_INTEGER,
        lastTs: 0,
      };
      for (const entry of rawEntries) {
        if (!isObj(entry)) continue;
        bucket.count += 1;
        customEntryCount += 1;
        const ts = Number(entry.ts ?? 0);
        const end = ts + Number(entry.dur ?? 0);
        bucket.firstTs = Math.min(bucket.firstTs, ts);
        bucket.lastTs = Math.max(bucket.lastTs, end);
      }
      trackGroups.set(key, bucket);
    }
  }
  const allInsightSets = insightSets.slice();
  const allCustomTracks = [...trackGroups.values()].sort(
    (a, b) => a.trackGroup === b.trackGroup ? a.trackName.localeCompare(b.trackName) : String(a.trackGroup).localeCompare(String(b.trackGroup))
  );

  return {
    traceEventCount: traceEvents.length,
    bounds,
    durationMs: round(range / 1000),
    mainFrameUrl,
    mainFrameId,
    viewportRect,
    metrics,
    longTasks: {
      scope: scopeKind,
      scopeNote: scopeDescription,
      count: longTasksAll.length,
      totalDurationMs: round(longTotalMs),
      maxDurationMs: longTasksAll[0]?.durationMs ?? 0,
      top: longTasksAll.slice(0, 30),
    },
    rendererThreadScope: { scope: scopeKind, description: scopeDescription, threads: selectedThreads.slice(0, 32) },
    rendering,
    insightSets: allInsightSets.slice(0, 20),
    insightSetsTotal: allInsightSets.length,
    insightSetsTruncated: allInsightSets.length > 20,
    customTracks: allCustomTracks.slice(0, 200),
    customTrackTotals: { tracks: allCustomTracks.length, entries: customEntryCount, truncated: allCustomTracks.length > 200 },
    unitsNote:
      'bounds / bounds.min / ts / dur 为 Chrome trace 单调时钟微秒（µs）；durationMs/startRelativeMs/metrics(LCP/FCP 等, CLS 除外)/metricSavings(FCP/LCP/TBT/INP 为 ms, CLS 为分数) 已标注单位。',
  };
}

/** 深入单个 insight：给出 title/description、savings、模型关键数值与相关事件/脚本/调用栈证据。 */
export function projectInsightDetail(input: {
  set: { model?: unknown; modelErrors?: unknown; url?: unknown; bounds?: unknown };
  insightSetId: string;
  insightName: string;
  bounds: TraceWindowBounds;
  traceMin: number;
}): InsightDetailProjection {
  const { set, insightSetId, insightName, bounds, traceMin } = input;
  const models = isObj(set.model) ? set.model : undefined;
  const candidate = models && Object.hasOwn(models, insightName) ? models[insightName] : undefined;
  const model = isObj(candidate) ? candidate : undefined;
  const setBounds = isObj(set.bounds) ? set.bounds : bounds;
  const rawMin = Number(setBounds.min ?? traceMin);
  const url = set.url instanceof URL ? set.url.href : typeof set.url === 'string' ? set.url : null;
  if (!model) {
    const modelErrors = isObj(set.modelErrors) ? set.modelErrors : undefined;
    const err = modelErrors && Object.hasOwn(modelErrors, insightName) ? modelErrors[insightName] : undefined;
    return {
      insightSetId,
      insightName,
      url,
      title: insightName,
      description: err ? `insight 计算失败：${err instanceof Error ? err.message : String(err)}` : 'insight 模型不存在',
      docs: null,
      state: 'error',
      category: null,
      metricSavings: null,
      wastedBytes: null,
      warnings: [],
      bounds: { min: rawMin, max: Number(setBounds.max ?? bounds.max), range: Number(setBounds.range ?? bounds.range) },
      model: {},
      relatedEvents: [],
      relatedEventsTotal: 0,
      relatedEventsTruncated: false,
    };
  }

  const skipKeys = new Set([
    'title',
    'description',
    'docs',
    'category',
    'state',
    'metricSavings',
    'wastedBytes',
    'warnings',
    'relatedEvents',
    'insightKey',
    'navigation',
    'frameId',
    'strings',
  ]);
  const modelFields: Record<string, unknown> = {};
  const budget = { nodes: 5000 };
  for (const key of Object.keys(model)) {
    if (skipKeys.has(key)) continue;
    const projected = safeProject(model[key], traceMin, {
      budget,
      maxDepth: 6,
      maxArray: 25,
      maxKeys: 40,
      maxString: 500,
    });
    if (projected !== undefined) modelFields[key] = projected;
  }

  const related: unknown[] = [];
  let relatedTotal = 0;
  if (Array.isArray(model.relatedEvents)) {
    relatedTotal = model.relatedEvents.length;
    for (const ev of model.relatedEvents.slice(0, 40)) {
      related.push(
        isObj(ev) && typeof ev.ts === 'number'
          ? projectTraceEvent(ev, traceMin)
          : safeProject(ev, traceMin, { budget })
      );
    }
  } else if (model.relatedEvents instanceof Map) {
    relatedTotal = model.relatedEvents.size;
    let i = 0;
    for (const [ev, reasons] of model.relatedEvents) {
      if (i++ >= 40) break;
      related.push({
        event: isObj(ev) && typeof ev.ts === 'number' ? projectTraceEvent(ev, traceMin) : safeProject(ev, traceMin, { budget }),
        reasons: Array.isArray(reasons) ? reasons.slice(0, 5).map((r) => formatLocalized(r)) : formatLocalized(reasons),
      });
    }
  }

  let savings: Record<string, number> | null = null;
  if (isObj(model.metricSavings)) {
    savings = {};
    for (const [k, v] of Object.entries(model.metricSavings)) {
      if (typeof v === 'number' && Number.isFinite(v)) savings[k] = round(v);
    }
    if (Object.keys(savings).length === 0) savings = null;
  }

  return {
    insightSetId,
    insightName,
    url: url ? clipString(url, 500) : null,
    title: clipString(formatLocalized(model.title) || insightName, 300),
    description: clipString(formatLocalized(model.description), 2000),
    docs: typeof model.docs === 'string' ? model.docs : null,
    state: typeof model.state === 'string' ? model.state : 'unknown',
    category: typeof model.category === 'string' ? model.category : null,
    metricSavings: savings,
    wastedBytes: typeof model.wastedBytes === 'number' && Number.isFinite(model.wastedBytes) ? model.wastedBytes : null,
    warnings: Array.isArray(model.warnings) ? model.warnings.slice(0, 10).map(String) : [],
    bounds: {
      min: Number(bounds.min),
      max: Number(bounds.max),
      range: Number(bounds.range),
    },
    model: modelFields,
    relatedEvents: related,
    relatedEventsTotal: relatedTotal,
    relatedEventsTruncated: relatedTotal > related.length,
  };
}

function effectiveEntryGroup(item: UnknownRecord, entry: UnknownRecord): string | null {
  const obj = isObj(entry.devtoolsObj) ? entry.devtoolsObj : null;
  if (obj && obj.trackGroup !== undefined && obj.trackGroup !== null) return String(obj.trackGroup);
  return item.isTrackGroup ? String(item.name) : null;
}

export function queryCustomTrack(extensionTrackData: unknown[], query: CustomTrackQuery): CustomTrackQueryResult {
  const allAvailable = new Map<string, { trackName: string; trackGroup: string | null; count: number }>();
  const matchingGroups = new Set<string>();
  const matched: Array<{
    ts: number;
    dur: number;
    name: string;
    trackGroup: string | null;
    entry: UnknownRecord;
  }> = [];

  for (const rawItem of extensionTrackData) {
    if (!isObj(rawItem) || !isObj(rawItem.entriesByTrack)) continue;
    for (const [trackKey, rawEntries] of Object.entries(rawItem.entriesByTrack)) {
      if (!Array.isArray(rawEntries) || rawEntries.length === 0) continue;
      for (const rawEntry of rawEntries) {
        if (!isObj(rawEntry)) continue;
        const group = effectiveEntryGroup(rawItem, rawEntry);
        const groupKey = `${group ?? ''}`;
        const availKey = `${groupKey}\u0000${trackKey}`;
        const avail = allAvailable.get(availKey) ?? { trackName: trackKey, trackGroup: group, count: 0 };
        avail.count += 1;
        allAvailable.set(availKey, avail);

        if (trackKey !== query.trackName) continue;
        if (query.trackGroup !== undefined && group !== query.trackGroup) continue;
        const ts = Number(rawEntry.ts ?? 0);
        if (query.min !== undefined && ts < query.min) continue;
        if (query.max !== undefined && ts > query.max) continue;
        const durRaw = Number(rawEntry.dur ?? 0);
        const dur = Number.isFinite(durRaw) && durRaw > 0 ? durRaw : 0;
        matchingGroups.add(group ?? '(ungrouped)');
        matched.push({
          ts,
          dur,
          name: clipString(String(rawEntry.name ?? trackKey), 200),
          trackGroup: group,
          entry: rawEntry,
        });
      }
    }
  }

  matched.sort((a, b) => a.ts - b.ts);
  const nameAgg = new Map<string, { name: string; count: number; totalUs: number; maxUs: number }>();
  for (const item of matched) {
    const bucket = nameAgg.get(item.name) ?? { name: item.name, count: 0, totalUs: 0, maxUs: 0 };
    bucket.count += 1;
    bucket.totalUs += item.dur;
    bucket.maxUs = Math.max(bucket.maxUs, item.dur);
    nameAgg.set(item.name, bucket);
  }
  const allByName = [...nameAgg.values()]
    .map((b) => ({
      name: b.name,
      count: b.count,
      inclusiveDurationUs: b.totalUs,
      inclusiveDurationMs: round(b.totalUs / 1000),
      avgDurationMs: round(b.totalUs / b.count / 1000),
      maxDurationMs: round(b.maxUs / 1000),
    }))
    .sort((a, b) => b.inclusiveDurationUs - a.inclusiveDurationUs || a.name.localeCompare(b.name));

  // 合并区间求不重叠墙钟时长（避免嵌套条目重复计时）。
  let wallUs = 0;
  let curStart = -1;
  let curEnd = -1;
  const intervals = matched
    .map((m) => [m.ts, m.ts + Math.max(m.dur, 1)] as const)
    .sort((a, b) => a[0] - b[0]);
  for (const [s, e] of intervals) {
    if (curStart === -1) {
      curStart = s;
      curEnd = e;
    } else if (s <= curEnd) {
      curEnd = Math.max(curEnd, e);
    } else {
      wallUs += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  if (curStart !== -1) wallUs += curEnd - curStart;

  const total = matched.length;
  const start = query.pageIdx * query.pageSize;
  const page = matched.slice(start, start + query.pageSize);
  const entries: CustomTrackEntryView[] = page.map(({ entry, ts, dur, name, trackGroup }) => {
    const obj = isObj(entry.devtoolsObj) ? entry.devtoolsObj : {};
    let properties: Array<[string, unknown]> | null = null;
    if (Array.isArray(obj.properties)) {
      properties = obj.properties.slice(0, 20).map((pair): [string, unknown] => {
        if (Array.isArray(pair)) return [clipString(String(pair[0] ?? ''), 100), safeProject(pair[1], query.traceMin, { maxDepth: 3, maxArray: 10, budget: { nodes: 80 } })];
        return [clipString(String(pair), 100), null];
      });
    }
    return {
      name,
      track: query.trackName,
      trackGroup,
      ts,
      dur,
      startMs: round((ts - query.traceMin) / 1000),
      durationMs: round(dur / 1000),
      color: typeof obj.color === 'string' ? obj.color : null,
      tooltipText: typeof obj.tooltipText === 'string' ? clipString(obj.tooltipText, 300) : null,
      properties,
      userDetail: safeProject(entry.userDetail, query.traceMin, { maxDepth: 4, maxArray: 20, maxKeys: 20, budget: { nodes: 200 } }),
    };
  });

  const ambiguous = query.trackGroup === undefined && matchingGroups.size > 1;
  const availableTracks = [...allAvailable.values()].sort(
    (a, b) => String(a.trackGroup).localeCompare(String(b.trackGroup)) || a.trackName.localeCompare(b.trackName)
  );

  return {
    trackName: query.trackName,
    trackGroup: query.trackGroup ?? null,
    filter: { minUs: query.min ?? null, maxUs: query.max ?? null },
    matchedGroups: [...matchingGroups].sort(),
    ambiguous,
    ambiguityHint: ambiguous
      ? `trackName="${query.trackName}" 同时出现在 ${matchingGroups.size} 个轨道分组中（${[...matchingGroups].join('、')}）；建议传 trackGroup 指定分组`
      : null,
    total,
    pageIdx: query.pageIdx,
    pageSize: query.pageSize,
    byName: allByName.slice(0, 200),
    byNameTruncated: allByName.length > 200,
    matchedWallTimeMs: round(wallUs / 1000),
    entries,
    availableTracks: total === 0 || ambiguous ? availableTracks.slice(0, 100) : [],
  };
}
