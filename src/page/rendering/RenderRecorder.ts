/**
 * Render 时间线录制管理（Node 侧）：
 * - 每页最多一个 active 录制；selector/语义目标在页面闭包内连续重匹配（创建/消失/替换/多义），uid 跟随原节点；
 *   rAF + 超时兜底在页面闭包内采样，Node 周期性分块拉取（互斥串行），不做每帧 evaluate；
 * - 独立 deadline 定时器负责 maxDuration（不依赖拉取 tick）；maxDuration/导航/样本上限/dispose 都立即封存视觉帧
 *   并发出 Page.stopScreencast，随后限时冻结页面并释放句柄；后续 stop 只写归档与摘要，get_render_frame 仍可查冻结历史；
 * - 会话后台操作全部经同一条 Promise 链串行，杜绝在途 pull 晚于冻结/归档或乱序、重复；
 * - 写盘前纯摘要计算全量 events 写入 .json.gz（异步 zlib.gzip）；MCP 返回 compactRenderSummary 紧凑预览。
 */
import { randomUUID } from 'node:crypto';
import type { Frame, JSHandle, Page } from 'playwright-core';
import { defaultArtifactStore } from '../../ArtifactStore.ts';
import type {
  RenderIncludeKind,
  RenderPullChunk,
  RenderSessionConfig,
} from '../../page-scripts/rendering.ts';
import type { GetRenderFrameArgs, RenderStartRecordingArgs, RenderStopRecordingArgs } from '../../tools/schemas/rendering.ts';
import { UserError } from '../../utils/errors.ts';
import type { PathPolicy } from '../../utils/path-policy.ts';
import { withTimeout } from '../../utils/async.ts';
import { gzipBuffer } from '../../utils/compression.ts';
import type { ElementResolver } from '../ElementResolver.ts';
import {
  compactRenderSummary,
  computeRenderSummary,
  type RenderSummary,
  type StoredRenderData,
} from './renderSummary.ts';
import { createEngineHandle, prepareTargets, type PreparedTarget } from './renderHelpers.ts';
import {
  RenderVisualFrames,
  type NearestVisualFrame,
  type VisualFramesStopSummary,
} from './RenderScreenshots.ts';

const DEFAULT_INCLUDE: RenderIncludeKind[] = ['geometry', 'visibility', 'clipping', 'animations'];
const ALL_INCLUDE: readonly RenderIncludeKind[] = [
  'geometry',
  'visibility',
  'clipping',
  'animations',
  'occlusion',
  'screenshots',
];
const MAX_FRAMES = 3600;
const MAX_TARGET_SAMPLES = 24_000;
const MAX_HISTORY = 2;
const MAX_EXPIRED_TRACKED = 32;
const PULL_INTERVAL_MS = 200;

interface LiveRecording {
  data: StoredRenderData;
  targetsInfo: PreparedTarget[];
  include: RenderIncludeKind[];
  maxDurationMs: number;
  engineHandle: JSHandle | null;
  sessionHandle: JSHandle | null;
  pageFrozen: boolean;
  disposed: boolean;
  visualFrames: RenderVisualFrames | null;
  visualStopPromise: Promise<VisualFramesStopSummary | null> | null;
  visualSummary: VisualFramesStopSummary | null;
  pullTimer: NodeJS.Timeout | null;
  deadlineTimer: NodeJS.Timeout | null;
  serial: Promise<unknown>;
  /** 当前在途 pull（合并并发 pull，最多一个在途；冻结后排队 pull 不再执行） */
  pullInFlight: Promise<RenderPullChunk | null> | null;
  drainPromise: Promise<void> | null;
  freezeRequested: boolean;
  freezePromise: Promise<void> | null;
  archivePromise: Promise<Record<string, unknown>> | null;
  fullSummary: RenderSummary | null;
  samplesFilePath: string | null;
  samplesFileBytes: number | null;
  samplesFileUncompressedBytes: number | null;
  nodeStartPerf: number;
}

export interface RenderRecordingOptions {
  page: Page;
  pageId: number;
  resolver: ElementResolver;
  pathPolicy: PathPolicy;
}

export type RenderStartArgs = RenderStartRecordingArgs;

export class RenderRecorder {
  readonly #page: Page;
  readonly #pageId: number;
  readonly #resolver: ElementResolver;
  readonly #pathPolicy: PathPolicy;
  #active: LiveRecording | null = null;
  #history: LiveRecording[] = [];
  #expired = new Map<string, number>();
  /** 主文档导航单调计数：启动期间发生导航则不得继续后台采集新文档 */
  #navCounter = 0;
  #disposed = false;
  #disposedPromise: Promise<void> | null = null;

  constructor(options: RenderRecordingOptions) {
    this.#page = options.page;
    this.#pageId = options.pageId;
    this.#resolver = options.resolver;
    this.#pathPolicy = options.pathPolicy;
    this.#page.on('framenavigated', this.#onFrameNavigated);
  }

  get isRecording(): boolean {
    return this.#active !== null && this.#active.data.status === 'recording' && !this.#active.freezeRequested;
  }

  get activeRecordingId(): string | null {
    return this.#active?.data.recordingId ?? null;
  }

  readonly #onFrameNavigated = (frame: Frame): void => {
    try {
      if (frame === this.#page.mainFrame()) {
        this.#navCounter += 1;
        const active = this.#active;
        if (active && active.data.status === 'recording' && !active.freezeRequested) {
          active.data.interrupted = true;
          active.data.truncated = true;
          if (!active.data.truncatedReasons.includes('navigation_interrupted')) {
            active.data.truncatedReasons.push('navigation_interrupted');
          }
          // #freeze 在第一个 await 前立即封存视觉帧并发出 stopScreencast
          void this.#freeze(active, 'navigation').catch(() => undefined);
        }
      }
    } catch {
      // 页面关闭期间 mainFrame 抛错时忽略。
    }
  };

  #assertUsable(signal?: AbortSignal): void {
    if (signal?.aborted) throw signal.reason;
    if (this.#disposed) throw new UserError('页面已关闭，无法启动 render 录制', 'PAGE_CLOSED');
  }

  /** 同一条 Promise 链串行执行后台会话操作，避免在途 pull 与 freeze/stop 交错或乱序。 */
  #enqueue<T>(live: LiveRecording, task: () => Promise<T>): Promise<T> {
    const next = live.serial.then(task, task);
    live.serial = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  async start(args: RenderStartArgs, options: { signal?: AbortSignal } = {}): Promise<Record<string, unknown>> {
    this.#assertUsable(options.signal);
    if (!Array.isArray(args.targets) || args.targets.length < 1 || args.targets.length > 8) {
      throw new UserError(`targets 需要 1–8 个目标：当前 ${Array.isArray(args.targets) ? args.targets.length : typeof args.targets}`, 'INVALID_ARGUMENT');
    }
    const maxDurationMs = args.maxDuration ?? 15_000;
    if (!Number.isInteger(maxDurationMs) || maxDurationMs < 50 || maxDurationMs > 60_000) {
      throw new UserError(`maxDuration 必须是 50–60000 ms 的整数：${String(args.maxDuration)}`, 'INVALID_ARGUMENT');
    }
    const include = args.include ? normalizeInclude(args.include) : [...DEFAULT_INCLUDE];

    if (this.#active) {
      if (this.#active.data.status === 'recording' && !this.#active.freezeRequested) {
        throw new UserError(
          `本页已有进行中的 render 录制（recordingId=${this.#active.data.recordingId}），请先 render_stop_recording`,
          'RENDER_ALREADY_RECORDING'
        );
      }
      // 已冻结但尚未归档的录制先归档保留，再开新录制。
      await this.#finalize(this.#active, 'replaced_by_new_start');
    }
    this.#assertUsable(options.signal);

    let engineHandle: JSHandle | null = null;
    let sessionHandle: JSHandle | null = null;
    let visualFrames: RenderVisualFrames | null = null;
    const navCountAtStart = this.#navCounter;
    try {
      engineHandle = await createEngineHandle(this.#page);
      this.#assertUsable(options.signal);
      const prepared = await prepareTargets(this.#resolver, engineHandle, args.targets);
      this.#assertUsable(options.signal);

      const config: RenderSessionConfig = {
        include,
        maxDurationMs,
        maxFrames: MAX_FRAMES,
        maxSamples: MAX_TARGET_SAMPLES,
        targets: prepared.specs,
      };
      const evalHandleInPage = (
        engineHandle as unknown as {
          evaluateHandle(fn: (on: unknown, arg: unknown) => unknown, arg: unknown): Promise<JSHandle>;
        }
      ).evaluateHandle.bind(engineHandle);
      type CreateSessionArg = { config: RenderSessionConfig; fixedElements: Element[] };
      sessionHandle = await withTimeout(
        evalHandleInPage(
          (engine, rawInput) => {
            const e = engine as { createSession(c: RenderSessionConfig, els: Array<Element | null>): unknown };
            const input = rawInput as CreateSessionArg;
            return e.createSession(input.config, input.fixedElements as Array<Element | null>);
          },
          { config, fixedElements: prepared.fixedElements as unknown as Element[] } satisfies CreateSessionArg
        ),
        15_000,
        () => new UserError('页面内 render 录制会话启动超时', 'RENDER_START_FAILED')
      );
      this.#assertUsable(options.signal);

      const typedSession = sessionHandle as unknown as JSHandle<{ pull(): RenderPullChunk }>;
      // 单调锚点：在发出 init pull 之前记录 Node performance.now()，配合 initChunk.currentTMs 估算会话已耗时，
      // 不依赖 Date.now 时钟跳变，也不会因为后面启动 JPEG 视觉帧而推迟 deadline。
      const initPullStartNodePerf = performance.now();
      const initChunk = await withTimeout(
        typedSession.evaluate((s) => s.pull()),
        10_000,
        () => new UserError('页面内 render 初始样本拉取超时', 'RENDER_START_FAILED')
      );
      this.#assertUsable(options.signal);

      const timeOrigin = Number(initChunk.timeOrigin ?? Date.now());
      const startPerfNow = Number(initChunk.startPerfNow ?? 0);
      const recordingId = `rec-${randomUUID()}`;
      const startEpochMs = timeOrigin + startPerfNow;
      const startedAtEpochMs = Date.now();
      const initCurrentTMs = typeof initChunk.currentTMs === 'number' && Number.isFinite(initChunk.currentTMs) ? Math.max(0, initChunk.currentTMs) : 0;
      const nodeStartPerf = initPullStartNodePerf - initCurrentTMs;
      const isSessionValid = (): boolean => this.#navCounter === navCountAtStart && !this.#disposed;
      const remainingBeforeCaptureMs = maxDurationMs - (performance.now() - nodeStartPerf);
      // 启动初始拉取时已冻结、已超 maxDuration 或已导航/释放：不启动 startScreencast，直接走下方冻结封存路径。
      const skipVisualCaptureStart = Boolean(initChunk.frozen) || !isSessionValid() || remainingBeforeCaptureMs <= 0;

      if (include.includes('screenshots') && !skipVisualCaptureStart) {
        visualFrames = new RenderVisualFrames({
          page: this.#page,
          recordingId,
          getStartEpochMs: () => startEpochMs,
          maxDurationMs,
          canAcceptFrame: isSessionValid,
        });
        await visualFrames.start(options);
      }
      this.#assertUsable(options.signal);

      const data: StoredRenderData = {
        recordingId,
        pageId: this.#pageId,
        status: 'recording',
        include: [...include],
        targets: prepared.infos.map((info) => ({
          kind: info.kind,
          label: info.label,
          ...(info.selector ? { selector: info.selector } : {}),
          ...(info.uid ? { uid: info.uid } : {}),
        })),
        frames: [],
        markers: [],
        animationEvents: [],
        truncated: false,
        truncatedReasons: [],
        stopReason: null,
        interrupted: false,
        timeOrigin,
        startPerfNow,
        startEpochMs,
        startedAtEpochMs,
        endedAtEpochMs: null,
        durationMs: 0,
      };

      const live: LiveRecording = {
        data,
        targetsInfo: prepared.infos,
        include,
        maxDurationMs,
        engineHandle,
        sessionHandle,
        pageFrozen: false,
        disposed: false,
        visualFrames,
        visualStopPromise: null,
        visualSummary: null,
        pullTimer: null,
        deadlineTimer: null,
        serial: Promise.resolve(),
        pullInFlight: null,
        drainPromise: null,
        freezeRequested: false,
        freezePromise: null,
        archivePromise: null,
        fullSummary: null,
        samplesFilePath: null,
        samplesFileBytes: null,
        samplesFileUncompressedBytes: null,
        nodeStartPerf,
      };
      engineHandle = null;
      sessionHandle = null;
      visualFrames = null;
      this.#mergeChunk(live, initChunk);

      const buildStartResponse = (recording: boolean) => ({
        ok: true,
        pageId: this.#pageId,
        recordingId,
        recording,
        status: live.data.status,
        startedAtEpochMs,
        maxDurationMs,
        include,
        targets: prepared.infos.map((info) => ({ ...info })),
        screenshots: {
          enabled: include.includes('screenshots'),
          note: include.includes('screenshots')
            ? '已通过独立 CDP Page.startScreencast 采集 JPEG 视觉帧（仅收 [0, maxDuration] 窗口内帧）'
            : '未开启视觉帧（在 include 加 screenshots 才采集）',
        },
        timeOrigin,
        startPerfNow,
        startEpochMs,
        timeNote: `样本 tMs 为相对录制起点的毫秒（performance.now() 差值）；epochMs ≈ ${startEpochMs.toFixed(0)} + tMs（timeOrigin=${timeOrigin}）`,
        ...(live.data.interrupted ? { interrupted: true, truncated: live.data.truncated } : {}),
        notice: recording
          ? '录制在页面闭包内连续采集，不阻塞后续 click/hover 等工具调用；默认约 15s 到时自动冻结并停止视觉帧，也可提前调用 render_stop_recording 取回摘要与完整 .json.gz 样本路径。'
          : '启动期间会话已冻结或发生主文档导航：已立即停止视觉帧与页面采样封存窗口内样本（不会继续采集新文档）；可直接 get_render_frame 或 render_stop_recording 取回。',
      });

      // 启动期已经冻结、已过剩余时长或发生主文档导航：绝不开启后台录制/定时拉取采集新文档。
      const remainingMs = maxDurationMs - (performance.now() - live.nodeStartPerf);
      const navigatedDuringStart = this.#navCounter !== navCountAtStart;
      if (initChunk.frozen || navigatedDuringStart || remainingMs <= 0) {
        this.#active = live;
        if (navigatedDuringStart) {
          live.data.interrupted = true;
          live.data.truncated = true;
          if (!live.data.truncatedReasons.includes('navigation_interrupted')) live.data.truncatedReasons.push('navigation_interrupted');
        }
        await this.#freeze(live, navigatedDuringStart ? 'navigation' : (initChunk.stopReason ?? 'max_duration'));
        return buildStartResponse(false);
      }

      this.#active = live;
      // 独立 deadline 定时器：只设 init pull 锚点算出的剩余时长（不受视觉帧启动耗时推迟）。
      live.deadlineTimer = setTimeout(() => {
        void this.#freeze(live, 'max_duration').catch(() => undefined);
      }, remainingMs);
      live.deadlineTimer.unref?.();
      live.pullTimer = setInterval(() => {
        void this.#tickPull(live).catch(() => undefined);
      }, PULL_INTERVAL_MS);
      live.pullTimer.unref?.();

      return buildStartResponse(true);
    } catch (cause) {
      if (visualFrames) await visualFrames.stop().catch(() => null);
      if (sessionHandle) {
        await withTimeout(
          (sessionHandle as unknown as JSHandle<{ stop(r: string): unknown }>).evaluate((s) => s.stop('start_failed')),
          2_000,
          () => new Error('start_failed stop timeout')
        ).catch(() => null);
        await withTimeout(sessionHandle.dispose(), 3_000, () => new Error('session dispose timeout')).catch(() => undefined);
      }
      if (engineHandle) await withTimeout(engineHandle.dispose(), 3_000, () => new Error('engine dispose timeout')).catch(() => undefined);
      options.signal?.throwIfAborted();
      throw cause;
    }
  }

  #mergeChunk(live: LiveRecording, chunk: RenderPullChunk): void {
    // 合并时也按 [0, maxDurationMs] 过滤 frames/markers/animationEvents，任何路径都不会混入超窗时间戳。
    const inWindow = (t: unknown): boolean =>
      typeof t === 'number' && Number.isFinite(t) && t >= 0 && t <= live.maxDurationMs + 0.001;
    const newFrames = Array.isArray(chunk.frames) ? chunk.frames.filter((f) => f && inWindow(f.tMs)) : [];
    if (newFrames.length > 0) {
      live.data.frames.push(...newFrames);
      if (live.data.status === 'recording') {
        for (const f of newFrames) {
          if (f.tMs > live.data.durationMs) live.data.durationMs = f.tMs;
        }
      }
    }
    if (live.data.status === 'recording' && typeof chunk.currentTMs === 'number' && Number.isFinite(chunk.currentTMs)) {
      const cap = Math.min(live.maxDurationMs, Math.max(0, chunk.currentTMs));
      if (cap > live.data.durationMs) live.data.durationMs = cap;
    }
    if (Array.isArray(chunk.markers) && chunk.markers.length > 0) {
      const ms = chunk.markers.filter((m) => m && inWindow(m.tMs));
      if (ms.length > 0) live.data.markers.push(...ms);
    }
    if (Array.isArray(chunk.animationEvents) && chunk.animationEvents.length > 0) {
      const as = chunk.animationEvents.filter((a) => a && inWindow(a.tMs));
      if (as.length > 0) live.data.animationEvents.push(...as);
    }
    if (Array.isArray(chunk.truncationReasons) && chunk.truncationReasons.length > 0) {
      for (const reason of chunk.truncationReasons) {
        if (!live.data.truncatedReasons.includes(reason)) live.data.truncatedReasons.push(reason);
      }
    }
    if (chunk.truncated) live.data.truncated = true;
  }

  async #tickPull(live: LiveRecording): Promise<void> {
    // 合并并发/重入 tick：已有在途 pull 或已进入冻结流程时直接跳过本次 tick，不在 serial 链上堆积 evaluate。
    if (
      this.#active !== live ||
      live.data.status !== 'recording' ||
      live.freezeRequested ||
      live.disposed ||
      this.#disposed ||
      live.pullInFlight
    ) {
      return;
    }
    const chunk = await this.#pullSerialized(live);
    if (live.freezeRequested || live.data.status !== 'recording') return;
    // 页面侧兜底 deadline 或样本上限可能已自行冻结：Node 同步封存视觉帧并释放句柄。
    if (chunk && chunk.frozen) {
      await this.#freeze(live, chunk.stopReason ?? 'max_duration');
      return;
    }
    if (performance.now() - live.nodeStartPerf >= live.maxDurationMs) {
      await this.#freeze(live, 'max_duration');
    }
  }

  #pullSerialized(live: LiveRecording): Promise<RenderPullChunk | null> {
    // 并发 pull 共享同一个在途 Promise，绝不向 serial 链重复排队 evaluate。
    if (live.pullInFlight) return live.pullInFlight;
    if (!live.sessionHandle || live.pageFrozen || live.disposed || this.#disposed || live.data.status !== 'recording' || live.freezeRequested) {
      return Promise.resolve(null);
    }
    const run = this.#enqueue(live, async (): Promise<RenderPullChunk | null> => {
      // 真正执行 evaluate 前复查：一旦 freezeRequested 置位，排在前面的 pull 也必须立即跳过。
      if (!live.sessionHandle || live.pageFrozen || live.disposed || this.#disposed || live.data.status !== 'recording' || live.freezeRequested) {
        return null;
      }
      const session = live.sessionHandle as unknown as JSHandle<{ pull(): RenderPullChunk }>;
      try {
        const chunk = await withTimeout(
          session.evaluate((s) => s.pull()),
          8_000,
          () => new Error('render pull timeout')
        );
        this.#mergeChunk(live, chunk);
        return chunk;
      } catch (cause) {
        // 页面卡顿/主线程忙导致单次拉取失败不应让整个录制失败：保留已拉取历史，标记截断与理由。
        const reason = cause instanceof Error && cause.message.includes('timeout') ? 'pull_timeout' : 'pull_error';
        live.data.truncated = true;
        if (!live.data.truncatedReasons.includes(reason)) live.data.truncatedReasons.push(reason);
        return null;
      }
    });
    const tracked: Promise<RenderPullChunk | null> = run.finally(() => {
      if (live.pullInFlight === tracked) live.pullInFlight = null;
    });
    live.pullInFlight = tracked;
    return tracked;
  }

  #sealVisualFrames(live: LiveRecording): Promise<VisualFramesStopSummary | null> {
    if (!live.visualFrames) return Promise.resolve(null);
    if (!live.visualStopPromise) {
      // stop() 同步封存接收并立刻发出 stopScreencast，不等页面 JS。
      live.visualStopPromise = live.visualFrames.stop().catch(() => null);
    }
    return live.visualStopPromise;
  }

  async #freeze(live: LiveRecording, reason: string): Promise<void> {
    if (live.freezePromise) return await live.freezePromise;
    if (live.data.status === 'stopped') return;

    // 在任何 await 之前：封住采样与视觉帧接收、清除定时器；此后任何排队 pull 都会因 freezeRequested 直接跳过。
    live.freezeRequested = true;
    if (live.pullTimer) clearInterval(live.pullTimer);
    live.pullTimer = null;
    if (live.deadlineTimer) clearTimeout(live.deadlineTimer);
    live.deadlineTimer = null;
    if (reason === 'navigation' || live.data.interrupted) {
      live.data.interrupted = true;
      live.data.truncated = true;
      if (!live.data.truncatedReasons.includes('navigation_interrupted')) {
        live.data.truncatedReasons.push('navigation_interrupted');
      }
    }
    const visualPromise = this.#sealVisualFrames(live);

    const drainTask: Promise<void> = this.#enqueue(live, async () => {
      let chunk: RenderPullChunk | null = null;
      let freezeFailed = false;
      if (live.sessionHandle && !live.pageFrozen) {
        const session = live.sessionHandle as unknown as JSHandle<{ freeze(r: string): RenderPullChunk }>;
        try {
          chunk = await withTimeout(
            session.evaluate((s, r) => s.freeze(r), reason),
            5_000,
            () => new Error('render freeze timeout')
          );
          live.pageFrozen = true;
        } catch {
          freezeFailed = true;
          live.pageFrozen = true;
          if (!live.data.truncatedReasons.includes('page_unresponsive_at_freeze')) {
            live.data.truncatedReasons.push('page_unresponsive_at_freeze');
          }
        }
      }
      if (freezeFailed) {
        // 无法拉到页面尾帧：保留已拉取历史与已合并样本，明确标 truncated:true + 理由，不让整份失败。
        live.data.truncated = true;
        if (!live.data.truncatedReasons.includes('tail_drain_unavailable')) {
          live.data.truncatedReasons.push('tail_drain_unavailable');
        }
      }
      if (chunk) this.#mergeChunk(live, chunk);

      const rawFrozen =
        chunk && typeof chunk.frozenTMs === 'number' && Number.isFinite(chunk.frozenTMs)
          ? chunk.frozenTMs
          : chunk && typeof chunk.currentTMs === 'number' && Number.isFinite(chunk.currentTMs)
            ? chunk.currentTMs
            : null;
      const maxKept = (arr: Array<{ tMs: number }>): number =>
        arr.reduce((acc, item) => (typeof item.tMs === 'number' && item.tMs > acc ? item.tMs : acc), 0);
      const basis =
        rawFrozen !== null
          ? Math.max(0, rawFrozen)
          : Math.min(live.maxDurationMs, Math.max(0, performance.now() - live.nodeStartPerf));
      // 以真实 frozenTMs 为准，同时确保已拉取到的窗内样本不丢失且最终窗口不超过 maxDurationMs。
      const durationMs = Math.max(0, Math.min(live.maxDurationMs, Math.max(basis, maxKept(live.data.frames), maxKept(live.data.markers), maxKept(live.data.animationEvents))));
      live.data.durationMs = Math.round(durationMs * 100) / 100;
      // 统一按最终 durationMs 裁剪 final 的 frames / markers / animationEvents，全部不超出窗口与 maxDuration。
      live.data.frames = live.data.frames.filter((f) => f.tMs >= 0 && f.tMs <= live.data.durationMs + 0.001);
      live.data.markers = live.data.markers.filter((m) => m.tMs >= 0 && m.tMs <= live.data.durationMs + 0.001);
      live.data.animationEvents = live.data.animationEvents.filter((a) => a.tMs >= 0 && a.tMs <= live.data.durationMs + 0.001);
      live.data.status = 'frozen';
      if (!live.data.stopReason) live.data.stopReason = chunk?.stopReason ?? reason;
      live.data.endedAtEpochMs = Date.now();

      // 页面 freeze 已解除全部监听/observer/raf/timer，立即释放 Node 侧 JSHandle。
      const sh = live.sessionHandle;
      const eh = live.engineHandle;
      live.sessionHandle = null;
      live.engineHandle = null;
      if (sh) await withTimeout(sh.dispose(), 3_000, () => new Error('session dispose timeout')).catch(() => undefined);
      if (eh) await withTimeout(eh.dispose(), 3_000, () => new Error('engine dispose timeout')).catch(() => undefined);
    }).catch(() => undefined);
    live.drainPromise = drainTask;

    live.freezePromise = (async () => {
      await drainTask;

      // 后台限时收尾视觉帧写入与 CDP detach（不阻塞 get_render_frame 对已冻结样本的读取）。
      await withTimeout(visualPromise, 12_000, () => new Error('visual frames stop timeout'))
        .then((summary) => {
          live.visualSummary = summary;
        })
        .catch(() => undefined);
    })().catch(() => undefined);

    await live.freezePromise;
  }

  async #finalize(live: LiveRecording, reason: string): Promise<Record<string, unknown>> {
    if (!live.archivePromise) {
      // 同一轮并发 stop 共享同一个归档 promise；只有创建者负责失败清理，且只清理本次 promise，避免旧失败清掉新尝试。
      const attempt = this.#performFinalize(live, reason);
      const tracked = attempt.catch((cause: unknown) => {
        if (live.archivePromise === tracked) {
          live.archivePromise = null;
          // 归档失败时保留已冻结的 active 与样本（及 freeze 写入的原 stopReason），供后续 stop/start 重试。
          if (live.data.status === 'stopped') live.data.status = 'frozen';
        }
        throw cause;
      });
      live.archivePromise = tracked;
    }
    return await live.archivePromise;
  }

  async #performFinalize(live: LiveRecording, reason: string): Promise<Record<string, unknown>> {
    await this.#freeze(live, reason);
    if (!live.visualSummary && live.visualStopPromise) {
      live.visualSummary = await withTimeout(live.visualStopPromise, 12_000, () => new Error('visual summary timeout')).catch(() => null);
    }
    live.data.status = 'stopped';
    if (!live.data.endedAtEpochMs) live.data.endedAtEpochMs = Date.now();
    if (!live.data.stopReason) live.data.stopReason = reason;

    // 纯计算返回全量摘要（全量 events / markers）写入压缩归档；MCP 另外裁剪。
    const fullSummary = computeRenderSummary(live.data);
    live.fullSummary = fullSummary;
    const archive = {
      meta: {
        recordingId: live.data.recordingId,
        pageId: live.data.pageId,
        startedAtEpochMs: live.data.startedAtEpochMs,
        endedAtEpochMs: live.data.endedAtEpochMs,
        durationMs: live.data.durationMs,
        timeOrigin: live.data.timeOrigin,
        startPerfNow: live.data.startPerfNow,
        startEpochMs: live.data.startEpochMs,
        include: live.data.include,
        targets: live.data.targets,
        status: live.data.status,
        stopReason: live.data.stopReason,
        interrupted: live.data.interrupted,
        truncated: fullSummary.truncated,
        truncatedReasons: fullSummary.truncatedReasons,
        note: 'summary.events 与 summary.interactionMarkers 为全量未预览裁剪数据',
      },
      summary: fullSummary,
      frames: live.data.frames,
      markers: live.data.markers,
      animationEvents: live.data.animationEvents,
      visualFrames: live.visualSummary
        ? {
            enabled: true,
            count: live.visualSummary.count,
            totalBytes: live.visualSummary.totalBytes,
            indexFilePath: live.visualSummary.indexFilePath,
            truncated: live.visualSummary.truncated,
            frames: live.visualSummary.frames,
          }
        : { enabled: false },
    };
    const json = Buffer.from(JSON.stringify(archive), 'utf8');
    const gz = await gzipBuffer(json);
    const saved = await defaultArtifactStore.saveBuffer(gz, {
      extension: '.json.gz',
      prefix: 'render-samples',
    });
    this.#pathPolicy.resolve(saved.filePath);
    live.samplesFilePath = saved.filePath;
    live.samplesFileBytes = saved.bytes;
    live.samplesFileUncompressedBytes = json.length;

    if (this.#active === live) this.#active = null;
    if (!this.#history.some((item) => item.data.recordingId === live.data.recordingId)) {
      this.#history.unshift(live);
      while (this.#history.length > MAX_HISTORY) {
        const evicted = this.#history.pop();
        if (evicted) {
          this.#expired.set(evicted.data.recordingId, Date.now());
          while (this.#expired.size > MAX_EXPIRED_TRACKED) {
            const oldest = this.#expired.keys().next().value as string | undefined;
            if (oldest === undefined) break;
            this.#expired.delete(oldest);
          }
        }
      }
    }

    return this.#buildStopResult(live, reason === 'replaced_by_new_start');
  }

  #buildStopResult(live: LiveRecording, replaced: boolean): Record<string, unknown> {
    const compact = compactRenderSummary(live.fullSummary!);
    const vs = live.visualSummary;
    const screenshots = vs
      ? {
          ...vs,
          frames: vs.frames.slice(0, 3),
          framesTruncated: vs.frames.length > 3,
          ...(vs.count === 0
            ? { note: '已开启 screenshots 视觉帧采集，但窗口内没有已落盘 JPEG 帧（画面无变化未出新帧或超窗/迟到帧已被时间窗过滤）' }
            : {}),
        }
      : { enabled: false };
    return {
      ok: true,
      ...compact,
      recording: false,
      replacedByNewStart: replaced,
      samplesFilePath: live.samplesFilePath,
      samplesFileBytes: live.samplesFileBytes,
      samplesFileUncompressedBytes: live.samplesFileUncompressedBytes,
      samplesFileCompressed: true,
      screenshots,
      note:
        'samplesFilePath（.json.gz 受管文件）内含全量 frames、全量 summary.events 与全量 markers；MCP 这里仅给紧凑预览（events 最多 50，总上限内优先前 20 条裁剪、前 10 条遮挡，其余按时序补齐；截断标记按实际入选计算；markers 最多 20、截图预览最多 3 张，完整图像路径见 screenshots.indexFilePath）。',
    };
  }

  async stop(args: RenderStopRecordingArgs, options: { signal?: AbortSignal } = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const recordingId = args.recordingId;
    if (recordingId !== undefined) {
      if (this.#active && this.#active.data.recordingId === recordingId) {
        const result = await this.#finalize(this.#active, 'stopped');
        options.signal?.throwIfAborted();
        return result;
      }
      const inHistory = this.#history.find((item) => item.data.recordingId === recordingId);
      if (inHistory) {
        return { ...this.#buildStopResult(inHistory, false), alreadyStopped: true };
      }
      if (this.#expired.has(recordingId)) {
        throw new UserError(
          `render 录制 ${recordingId} 已被更新的录制挤出保留窗口（每页保留最近 ${MAX_HISTORY} 份已结束录制），完整样本请查当时 stop 返回的 samplesFilePath`,
          'RECORDING_EXPIRED'
        );
      }
      const activeHint = this.#active ? `当前本页未结束录制为 ${this.#active.data.recordingId}；` : '当前本页没有未结束录制；';
      throw new UserError(
        `找不到 recordingId=${recordingId} 的 render 录制（可能属于其它 pageId 或已过期）；${activeHint}最近已完成: ${this.#history.map((h) => h.data.recordingId).join(', ') || '(无)'}`,
        'RECORDING_NOT_FOUND'
      );
    }

    if (!this.#active) {
      throw new UserError(
        '本页当前没有 active 或待取回的冻结 render 录制；如需查询已结束录制请显式传 recordingId',
        'RENDER_NOT_RECORDING'
      );
    }
    const result = await this.#finalize(this.#active, 'stopped');
    options.signal?.throwIfAborted();
    return result;
  }

  async getFrame(
    args: GetRenderFrameArgs,
    options: { signal?: AbortSignal } = {}
  ): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    if (!args.recordingId || typeof args.recordingId !== 'string') {
      throw new UserError('get_render_frame 需要非空 recordingId', 'INVALID_ARGUMENT');
    }
    if (typeof args.timeMs !== 'number' || !Number.isFinite(args.timeMs) || args.timeMs < 0) {
      throw new UserError(`timeMs 必须是 >=0 的有限数（毫秒）：${String(args.timeMs)}`, 'INVALID_ARGUMENT');
    }

    const waitDrainIfStarted = async (r: LiveRecording): Promise<boolean> => {
      const p: Promise<void> | null = r.drainPromise;
      if (!p) return false;
      await p.catch(() => undefined);
      return true;
    };
    let record: LiveRecording | null = this.#active && this.#active.data.recordingId === args.recordingId ? this.#active : null;
    if (record) {
      const alreadyDraining = await waitDrainIfStarted(record);
      if (!alreadyDraining) {
        if (record.data.status === 'recording' && !record.freezeRequested) {
          await this.#pullSerialized(record).catch(() => null);
        }
        await waitDrainIfStarted(record);
      }
    }
    if (!record) record = this.#history.find((item) => item.data.recordingId === args.recordingId) ?? null;
    if (!record) {
      if (this.#expired.has(args.recordingId)) {
        throw new UserError(`render 录制 ${args.recordingId} 已过期（超出每页最近 ${MAX_HISTORY} 份保留上限）`, 'RECORDING_EXPIRED');
      }
      throw new UserError(`找不到 recordingId=${args.recordingId}（可能属于其它页面或已被清理）`, 'RECORDING_NOT_FOUND');
    }

    options.signal?.throwIfAborted();
    const durationMs = Math.round(record.data.durationMs * 100) / 100;
    if (args.timeMs > durationMs + 0.001) {
      throw new UserError(
        `timeMs=${args.timeMs}ms 超出该录制的有效时间范围 [0, ${durationMs}]ms（timeMs 相对录制起点，而非绝对 epoch）`,
        'RENDER_TIME_OUT_OF_RANGE'
      );
    }
    if (record.data.frames.length === 0) {
      throw new UserError(`该录制尚未采集到任何样本帧（可能启动后立即导航中断）`, 'RECORDING_NO_SAMPLES');
    }

    const targets = record.data.targets.map((t, targetIndex) => {
      let bestFrameT = -1;
      let bestSample: unknown = null;
      let bestDist = Infinity;
      for (const frame of record!.data.frames) {
        const sample = frame.samples.find((item) => item.targetIndex === targetIndex);
        if (!sample) continue;
        const dist = Math.abs(frame.tMs - args.timeMs);
        if (dist < bestDist - 1e-9) {
          bestDist = dist;
          bestFrameT = frame.tMs;
          bestSample = sample;
        }
      }
      const actualTimeMs = Math.round(bestFrameT * 100) / 100;
      const deltaMs = Math.round((bestFrameT - args.timeMs) * 100) / 100;
      return {
        targetIndex,
        target: t.label,
        requestedTimeMs: Math.round(args.timeMs * 100) / 100,
        actualTimeMs,
        deltaMs,
        absDeltaMs: Math.abs(deltaMs),
        epochMs: Math.round((record!.data.startEpochMs + bestFrameT) * 100) / 100,
        perfNowMs: Math.round((record.data.startPerfNow + bestFrameT) * 1000) / 1000,
        sample: bestSample,
      };
    });

    const screenshot: NearestVisualFrame | null = record.visualFrames
      ? record.visualFrames.nearest(record.data.startEpochMs + args.timeMs, args.timeMs)
      : null;

    const nearbyMarkers = record.data.markers
      .filter((m) => Math.abs(m.tMs - args.timeMs) <= 100)
      .slice(0, 10)
      .map((m) => ({ type: m.type, tMs: m.tMs, target: m.target }));

    options.signal?.throwIfAborted();
    return {
      ok: true,
      pageId: this.#pageId,
      recordingId: record.data.recordingId,
      status: record.data.status,
      stopReason: record.data.stopReason,
      interrupted: record.data.interrupted,
      truncated: record.data.truncated || Boolean(record.fullSummary?.truncated),
      recordingDurationMs: durationMs,
      timeBase: record.fullSummary?.timeBase ?? {
        timeOrigin: record.data.timeOrigin,
        startPerfNow: record.data.startPerfNow,
        startEpochMs: record.data.startEpochMs,
      },
      requestedTimeMs: Math.round(args.timeMs * 100) / 100,
      targets,
      screenshot,
      screenshotNote: screenshot
        ? 'screenshot 为 include 含 screenshots 时独立采集的最近视觉帧；与几何样本按时间就近关联，不保证同帧一一对应'
        : record.visualFrames || record.include.includes('screenshots')
          ? '本次录制已开启 screenshots 视觉帧采集，但当前请求时刻附近暂无已落盘的窗口内 JPEG 帧（可能画面无变化未出新帧、超窗/迟到帧已按 [0, maxDuration] 时间窗过滤或冻结后不再接收）'
          : '本次录制未开启 screenshots 视觉帧（在 render_start_recording 的 include 中加入 screenshots 才会采集）',
      nearbyMarkers,
      evidenceNote: '以上全部来自录制期间存储的历史样本，未查询当前 DOM；页面后续改动或导航不影响本结果。',
    };
  }

  async dispose(): Promise<void> {
    if (this.#disposedPromise) return await this.#disposedPromise;
    this.#disposed = true;
    this.#disposedPromise = (async () => {
      this.#page.off('framenavigated', this.#onFrameNavigated);
      const live = this.#active;
      this.#active = null;
      if (live) {
        live.disposed = true;
        // 立即同步封存视觉帧并发出 stopScreencast。
        this.#sealVisualFrames(live);
        // freeze 会再次经串行链安全封存页面并释放句柄（freezePromise 幂等）。
        await this.#freeze(live, 'dispose');
      }
      this.#history = [];
      this.#expired.clear();
    })();
    await this.#disposedPromise;
  }
}

function normalizeInclude(include: readonly string[]): RenderIncludeKind[] {
  const out: RenderIncludeKind[] = [];
  for (const item of include) {
    if (!ALL_INCLUDE.includes(item as RenderIncludeKind)) {
      throw new UserError(`未知 include 项：${item}`, 'INVALID_ARGUMENT');
    }
    if (!out.includes(item as RenderIncludeKind)) out.push(item as RenderIncludeKind);
  }
  return out.length > 0 ? out : [...DEFAULT_INCLUDE];
}
