/**
 * 页面级 Performance Trace 服务：持有 PerformanceTraceRecorder、待写导出路径与最近一次 trace 状态，
 * 负责 start/stop/analyze、受管分析副本的替换与回收，以及 dispose 与在途导出的竞态保护。
 */
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { BrowserContext, CDPSession, Page } from 'playwright-core';
import { defaultArtifactStore } from '../../ArtifactStore.ts';
import type { OperationOptions } from '../../types.ts';
import type {
  PerformanceAnalyzeCustomTrackArgs,
  PerformanceAnalyzeInsightArgs,
  PerformanceStartTraceArgs,
  PerformanceStopTraceArgs,
} from '../../tools/schemas/performance.ts';
import { UserError, describeError } from '../../utils/errors.ts';
import { gzipBuffer } from '../../utils/compression.ts';
import type { PathPolicy } from '../../utils/path-policy.ts';
import { sleepWithSignal } from '../../utils/async.ts';
import { MAX_TRACE_DURATION_MS, PerformanceTraceRecorder } from './PerformanceTraceRecorder.ts';
import { analyzeTraceCustomTrack, analyzeTraceInsight, analyzeTraceSummary } from './TraceAnalyzer.ts';
import type { TraceSummaryProjection } from './traceProjection.ts';

function assertTracePath(filePath: string): void {
  if (!filePath.trim() || !/\.json(?:\.gz)?$/i.test(filePath.trim())) {
    throw new UserError(`trace filePath 必须以 .json 或 .json.gz 结尾：${filePath}`, 'INVALID_ARGUMENT');
  }
}

interface LastTraceState {
  recordingId: string;
  filePath: string;
  analysisPath: string;
  cachePath: string | null;
  summary: TraceSummaryProjection | null;
  parseError: string | null;
}

export interface TraceServiceOptions {
  page: Page;
  context: BrowserContext;
  pageId: number;
  pathPolicy: PathPolicy;
  /** 经 McpPage.navigate 公共入口延迟回调，复用门面统一的导航流程。 */
  reload: (options: OperationOptions) => Promise<unknown>;
  /** 可注入自定义 recorder；默认由本服务创建并持有 PerformanceTraceRecorder。 */
  recorder?: PerformanceTraceRecorder | undefined;
}

export class TraceService {
  readonly #page: Page;
  readonly #context: BrowserContext;
  readonly #pageId: number;
  readonly #pathPolicy: PathPolicy;
  readonly #reload: (options: OperationOptions) => Promise<unknown>;
  readonly #recorder: PerformanceTraceRecorder;
  #pendingTraceFilePath: string | null = null;
  #lastTrace: LastTraceState | null = null;
  /** 当前由本服务持有的额外受管分析副本（prefix trace-cache）路径集合；含在途尚未提交的路径。 */
  readonly #ownedCachePaths = new Set<string>();
  #disposed = false;
  #disposePromise: Promise<void> | null = null;

  constructor(options: TraceServiceOptions) {
    this.#page = options.page;
    this.#context = options.context;
    this.#pageId = options.pageId;
    this.#pathPolicy = options.pathPolicy;
    this.#reload = options.reload;
    this.#recorder = options.recorder ?? new PerformanceTraceRecorder(options.page, options.pageId);
  }

  async start(args: PerformanceStartTraceArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const reload = args.reload === true;
    const autoStop = args.autoStop === true;
    if (args.ignoreCache && !reload) {
      throw new UserError('ignoreCache 仅在 reload=true 时有效（只在刷新期间临时禁用缓存）', 'INVALID_ARGUMENT');
    }
    let plannedPath: string | null = null;
    if (args.filePath !== undefined) {
      assertTracePath(args.filePath);
      plannedPath = this.#pathPolicy.resolve(args.filePath);
    }

    const start = await this.#recorder.start(options);
    this.#pendingTraceFilePath = plannedPath;
    try {
      if (reload) {
        let cacheCdp: CDPSession | null = null;
        try {
          if (args.ignoreCache) {
            cacheCdp = await this.#context.newCDPSession(this.#page);
            await cacheCdp.send('Network.enable');
            await cacheCdp.send('Network.setCacheDisabled', { cacheDisabled: true });
          }
          await this.#reload(options);
        } finally {
          if (cacheCdp) {
            await cacheCdp.send('Network.setCacheDisabled', { cacheDisabled: false }).catch(() => undefined);
            await cacheCdp.detach().catch(() => undefined);
          }
        }
      }
      if (autoStop) {
        await sleepWithSignal(5_000, options.signal);
        const stopped = await this.stop({}, options);
        return { ...stopped, autoStopped: true, autoStopWaitMs: 5000 };
      }
      return {
        ok: true,
        pageId: this.#pageId,
        recordingId: start.recordingId,
        recording: true,
        reload,
        autoStop,
        ignoreCache: reload && args.ignoreCache === true,
        filePath: plannedPath,
        startedAtEpochMs: start.startedAtEpochMs,
        safetyLimitMs: start.safetyLimitMs,
        notice: `trace 正在后台录制（浏览器级 Tracing 会话，可能同时记录同一 Chrome 中其它标签页的活动）；请执行交互后调用 performance_stop_trace 停止并解析。后台安全时长上限 ${start.safetyLimitMs}ms，到时自动 seal 并可在随后 stop 取回。`,
      };
    } catch (cause) {
      this.#pendingTraceFilePath = null;
      await this.#recorder.abort();
      throw cause;
    }
  }

  async stop(args: PerformanceStopTraceArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    if (args.filePath !== undefined) assertTracePath(args.filePath);
    const startPath = this.#pendingTraceFilePath;
    // 在结束录制前先校验路径，避免非法/越界 filePath 白白丢掉已录制的 trace；写盘前还会复查。
    const chosenPath = args.filePath !== undefined ? args.filePath : startPath ?? undefined;
    const finalResolved = chosenPath !== undefined ? this.#pathPolicy.resolve(chosenPath) : null;
    const isGzip = finalResolved !== null ? /\.json\.gz$/i.test(finalResolved) : true;

    const capture = await this.#recorder.stop(options);
    this.#pendingTraceFilePath = null;

    // 只压缩一次（异步 zlib.gzip，不阻塞主线程）；分析输入用不可被外部路径覆盖的受管数据。
    const gzBuf = await gzipBuffer(capture.rawBuffer);
    let filePath: string;
    let exportedBytes: number;
    let autoSaved = false;
    let analysisPath: string;
    let cachePath: string | null = null;
    if (finalResolved !== null) {
      filePath = this.#pathPolicy.resolve(finalResolved);
      await mkdir(dirname(filePath), { recursive: true });
      const outBuf = isGzip ? gzBuf : capture.rawBuffer;
      await writeFile(filePath, outBuf);
      exportedBytes = outBuf.length;
      // 用户自选路径之后可能被其它页面同名覆盖或改动：为离线分析留存独立受管 gzip 副本。
      const cacheSaved = await defaultArtifactStore.saveBuffer(gzBuf, {
        extension: '.json.gz',
        prefix: 'trace-cache',
      });
      cachePath = cacheSaved.filePath;
      analysisPath = cachePath;
      if (this.#disposed) {
        await unlink(cachePath).catch(() => undefined);
        throw new UserError('页面 trace 服务已关闭，丢弃在途归档副本', 'PAGE_CLOSED');
      }
      this.#ownedCachePaths.add(cachePath);
    } else {
      const saved = await defaultArtifactStore.saveBuffer(gzBuf, {
        extension: '.json.gz',
        prefix: 'trace',
      });
      filePath = saved.filePath;
      exportedBytes = saved.bytes;
      autoSaved = true;
      // autoSaved 本身就是带 UUID 的受管临时文件，不会被外部路径覆盖，直接复用避免多余副本。
      analysisPath = filePath;
    }

    let summary: TraceSummaryProjection | null = null;
    let parseError: string | null = null;
    try {
      const safeAnalysisPath = this.#pathPolicy.resolve(analysisPath, 'read');
      summary = await analyzeTraceSummary(safeAnalysisPath, options.signal ? { signal: options.signal } : {});
    } catch (cause) {
      parseError = describeError(cause);
    }
    if (this.#disposed) {
      if (cachePath) {
        this.#ownedCachePaths.delete(cachePath);
        await unlink(cachePath).catch(() => undefined);
      }
      throw new UserError('页面 trace 服务已关闭，丢弃在途分析结果', 'PAGE_CLOSED');
    }
    const prevCache = this.#lastTrace?.cachePath ?? null;
    this.#lastTrace = { recordingId: capture.recordingId, filePath, analysisPath, cachePath, summary, parseError };
    if (prevCache && prevCache !== cachePath) {
      this.#ownedCachePaths.delete(prevCache);
      await unlink(prevCache).catch(() => undefined);
    }

    return {
      ok: true,
      pageId: this.#pageId,
      recordingId: capture.recordingId,
      recording: false,
      filePath,
      autoSaved,
      bytes: exportedBytes,
      rawBytes: capture.rawBuffer.length,
      compressed: isGzip,
      format: isGzip ? '.json.gz' : '.json',
      wallDurationMs: capture.durationMs,
      safetyLimitMs: MAX_TRACE_DURATION_MS,
      autoStoppedBySafetyLimit: capture.sealedByTimeLimit === true,
      dataLossOccurred: capture.dataLossOccurred,
      traceFormat: capture.traceFormat,
      summary,
      ...(parseError
        ? {
            parseError,
            parseErrorNote: `原始 trace 文件已完整保留在 ${filePath}（未因解析失败删除），可在 Chrome DevTools Performance 面板直接打开。`,
          }
        : {}),
    };
  }

  #requireLastTrace(): {
    recordingId: string;
    filePath: string;
    analysisPath: string;
    summary: TraceSummaryProjection;
  } {
    const state = this.#lastTrace;
    if (!state) {
      throw new UserError('本页还没有已完成的 trace；请先 performance_start_trace 并 performance_stop_trace', 'TRACE_NOT_FOUND');
    }
    if (!state.summary) {
      throw new UserError(
        `本页最近一次 trace 离线解析失败：${state.parseError ?? '未知原因'}；原始文件保留在 ${state.filePath}`,
        'TRACE_PARSE_FAILED'
      );
    }
    // 分析读取的始终是受管路径，且每次读取前重新做 PathPolicy 校验。
    const safeAnalysisPath = this.#pathPolicy.resolve(state.analysisPath, 'read');
    return { recordingId: state.recordingId, filePath: state.filePath, analysisPath: safeAnalysisPath, summary: state.summary };
  }

  async analyzeInsight(
    args: PerformanceAnalyzeInsightArgs,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const last = this.#requireLastTrace();
    const set = last.summary.insightSets.find((item) => item.id === args.insightSetId);
    if (!set && last.summary.insightSetsTruncated) {
      // 超出内联预览数量的 insightSet 交给 worker 精确查找校验（未知仍报 INSIGHT_SET_NOT_FOUND / INSIGHT_NOT_FOUND）。
      const detail = await analyzeTraceInsight(last.analysisPath, args.insightSetId, args.insightName, options);
      options.signal?.throwIfAborted();
      return { ok: true, pageId: this.#pageId, traceRecordingId: last.recordingId, traceFilePath: last.filePath, ...detail };
    }
    if (!set) {
      throw new UserError(
        `上次 trace 摘要中没有 insightSetId="${args.insightSetId}"；可用 id：${last.summary.insightSets.map((s) => s.id).join(', ') || '(无 insightSet)'}`,
        'INSIGHT_SET_NOT_FOUND'
      );
    }
    if (!set.insights.some((item) => item.name === args.insightName)) {
      const failed = set.errors.find((e) => e.name === args.insightName);
      if (failed) {
        throw new UserError(`insight "${args.insightName}" 在引擎计算时出错：${failed.message}`, 'INSIGHT_COMPUTE_ERROR');
      }
      throw new UserError(
        `insightSet "${set.id}" 中没有 insightName="${args.insightName}"；可用 name：${set.insights.map((i) => i.name).join(', ') || '(无)'}`,
        'INSIGHT_NOT_FOUND'
      );
    }
    const detail = await analyzeTraceInsight(last.analysisPath, set.id, args.insightName, options);
    options.signal?.throwIfAborted();
    return {
      ok: true,
      pageId: this.#pageId,
      traceRecordingId: last.recordingId,
      traceFilePath: last.filePath,
      ...detail,
      unitsNote:
        'metricSavings 中 FCP/LCP/TBT/INP 单位 ms（CLS 为分数）；事件 ts/dur 为微秒，durationMs/startRelativeMs 为毫秒；model 字段已做有界投影。',
    };
  }

  async analyzeCustomTrack(
    args: PerformanceAnalyzeCustomTrackArgs,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const last = this.#requireLastTrace();
    if (!args.trackName || !args.trackName.trim()) {
      throw new UserError('trackName 不能为空', 'INVALID_ARGUMENT');
    }
    if (args.min !== undefined && args.max !== undefined && args.min > args.max) {
      throw new UserError(`min 不能大于 max：min=${args.min}µs, max=${args.max}µs`, 'INVALID_ARGUMENT');
    }
    const pageIdx = args.pageIdx ?? 0;
    const pageSize = args.pageSize ?? 50;
    if (!Number.isInteger(pageIdx) || pageIdx < 0) {
      throw new UserError(`pageIdx 必须是非负整数（0 起）：${pageIdx}`, 'INVALID_ARGUMENT');
    }
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 500) {
      throw new UserError(`pageSize 必须是 1–500 的整数：${pageSize}`, 'INVALID_ARGUMENT');
    }
    const result = await analyzeTraceCustomTrack(
      last.analysisPath,
      {
        trackName: args.trackName,
        trackGroup: args.trackGroup,
        min: args.min,
        max: args.max,
        pageIdx,
        pageSize,
      },
      options
    );
    options.signal?.throwIfAborted();
    return {
      ok: true,
      pageId: this.#pageId,
      traceRecordingId: last.recordingId,
      traceFilePath: last.filePath,
      ...result,
      unitsNote:
        'min/max/ts/dur/inclusiveDurationUs 为微秒（min/max/ts 是 trace 绝对时间轴 µs）；startMs/durationMs/inclusiveDurationMs 为毫秒。byName 是对过滤后全部条目的 inclusive duration 汇总（重叠条目会重复计入），matchedWallTimeMs 为合并区间后不重叠的墙钟时长。',
    };
  }

  dispose(): Promise<void> {
    if (!this.#disposePromise) this.#disposePromise = this.#dispose();
    return this.#disposePromise;
  }

  async #dispose(): Promise<void> {
    this.#disposed = true;
    this.#pendingTraceFilePath = null;
    // 直接 try/finally 让 recorder 抛出的任意值（含 0/null）原样传播，同时确保缓存副本清理执行。
    try {
      await this.#recorder.dispose();
    } finally {
      const paths = [...this.#ownedCachePaths];
      this.#ownedCachePaths.clear();
      this.#lastTrace = null;
      await Promise.all(paths.map((p) => unlink(p).catch(() => undefined)));
    }
  }
}
