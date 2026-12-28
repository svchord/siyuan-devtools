/**
 * Render 录制的可选视觉帧采集（opt-in：仅当 include 包含 screenshots 时启用）。
 * - 独立 CDP 会话 Page.startScreencast，收帧立即 Page.screencastFrameAck（不阻塞合成器）；
 * - 与原生 MP4 Page.startScreenRecording 完全独立；不做滚动、不等 settle/动画结束；
 * - 上限同时约束总帧数与包含排队待写在内的总字节数/队列数，超限立即 truncated、拒收并停止接收；
 * - stop() 同步封存接收并立即发出 stopScreencast（不等待页面 JS），严格幂等 memoize，不重复落盘/重复写索引。
 */
import type { CDPSession, Page } from 'playwright-core';
import { defaultArtifactStore } from '../../ArtifactStore.ts';
import { EnvironmentError, UserError, describeError } from '../../utils/errors.ts';
import { withTimeout } from '../../utils/async.ts';

export const MAX_VISUAL_FRAMES = 800;
export const MAX_VISUAL_BYTES = 80 * 1024 * 1024;
export const MAX_PENDING_VISUAL_WRITES = 60;

export interface VisualFrameRecord {
  index: number;
  filePath: string;
  epochMs: number;
  timeMs: number;
  bytes: number;
  approx: boolean;
}

export interface NearestVisualFrame {
  filePath: string;
  timeMs: number;
  epochMs: number;
  deltaMs: number;
  approx: boolean;
  index: number;
}

export interface VisualFramesStopSummary {
  enabled: true;
  count: number;
  totalBytes: number;
  directory: string;
  truncated: boolean;
  writeErrors: number;
  frames: VisualFrameRecord[];
  framesTruncated: boolean;
  indexFilePath: string | null;
  limitation: string;
}

export class RenderVisualFrames {
  #cdp: CDPSession | null = null;
  readonly #recordingId: string;
  readonly #getStartEpochMs: () => number | null;
  readonly #frames: VisualFrameRecord[] = [];
  #writeChain: Promise<void> = Promise.resolve();
  #pendingCount = 0;
  /** 包含排队待写在内的已接收总字节数（预算判断依据） */
  #reservedBytes = 0;
  #totalBytes = 0;
  #acceptedCount = 0;
  #writeErrors = 0;
  #truncated = false;
  #started = false;
  #stopped = false;
  readonly #maxDurationMs: number;
  #stopSent = false;
  #listener: ((payload: unknown) => void) | null = null;
  #stopPromise: Promise<VisualFramesStopSummary> | null = null;
  readonly #cdpFactory: () => Promise<CDPSession>;
  readonly #canAcceptFrame: (() => boolean) | undefined;

  constructor(options: {
    page: Page;
    recordingId: string;
    getStartEpochMs: () => number | null;
    /** 相对会话起点的时间窗上限（ms）；只接收 [0, maxDurationMs] 内的视觉帧 */
    maxDurationMs?: number;
    /** 会话有效性 gate：返回 false 时拒收后续新帧（仍 ack，不解码/落盘），不影响此前已入队的帧 */
    canAcceptFrame?: () => boolean;
  }) {
    this.#recordingId = options.recordingId;
    this.#getStartEpochMs = options.getStartEpochMs;
    this.#canAcceptFrame = options.canAcceptFrame;
    this.#maxDurationMs = typeof options.maxDurationMs === 'number' && Number.isFinite(options.maxDurationMs)
      ? Math.max(0, options.maxDurationMs)
      : Number.POSITIVE_INFINITY;
    this.#cdpFactory = () => options.page.context().newCDPSession(options.page);
  }

  #canAcceptNewFrame(): boolean {
    if (!this.#canAcceptFrame) return true;
    try {
      return this.#canAcceptFrame();
    } catch {
      return false;
    }
  }

  async start(options: { signal?: AbortSignal } = {}): Promise<void> {
    options.signal?.throwIfAborted();
    if (!this.#canAcceptNewFrame()) {
      await this.stop();
      return;
    }
    const cdp = await this.#cdpFactory();
    if (options.signal?.aborted || this.#stopped || this.#stopPromise) {
      await cdp.detach().catch(() => undefined);
      options.signal?.throwIfAborted();
      throw new UserError('视觉帧会话在启动时已被停止/页面关闭', 'PAGE_CLOSED');
    }
    this.#cdp = cdp;
    this.#listener = (payload: unknown): void => {
      this.#onFrame(payload as { data?: string; sessionId?: number; metadata?: { timestamp?: number } });
    };
    (cdp as unknown as { on(event: 'Page.screencastFrame', listener: (payload: unknown) => void): void }).on(
      'Page.screencastFrame',
      this.#listener
    );
    if (!this.#canAcceptNewFrame()) {
      // 等待创建 CDP session 期间已导航/释放：不发送 startScreencast，由 stop() 解绑监听并只 detach 一次（不冒充失败）。
      await this.stop();
      return;
    }
    try {
      await withTimeout(
        cdp.send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: 1280, maxHeight: 960, everyNthFrame: 2 }, { timeout: 15_000 }),
        16_000,
        () => new EnvironmentError('Page.startScreencast 超时', 'VISUAL_FRAMES_UNSUPPORTED')
      );
      this.#started = true;
      if (options.signal?.aborted || this.#stopped) {
        // startScreencast 明确成功后已取消或外部调用了 stop()：确保发一次 stopScreencast 并完整封存/清理。
        this.#stopCdpCaptureNow();
        await this.stop();
        options.signal?.throwIfAborted();
        return;
      }
    } catch (cause) {
      // startScreencast 未 resolve 失败时 #started 仍为 false：stop() 只解绑监听与 detach，绝不误发 stopScreencast。
      await this.stop();
      options.signal?.throwIfAborted();
      if (cause instanceof EnvironmentError || cause instanceof UserError) throw cause;
      throw new UserError(`当前目标不支持 Page.startScreencast 视觉帧采集：${describeError(cause)}`, 'VISUAL_FRAMES_UNSUPPORTED');
    }
  }

  #stopCdpCaptureNow(): void {
    const cdp = this.#cdp;
    // 只有 Page.startScreencast 明确 resolve 成功后（#started=true）才允许发 stopScreencast，且整个生命周期只发一次。
    if (!cdp || !this.#started || this.#stopSent) return;
    this.#stopSent = true;
    try {
      void withTimeout(cdp.send('Page.stopScreencast', {}, { timeout: 3_000 }), 3_500, () => new Error('stopScreencast timeout')).catch(() => undefined);
    } catch {
      // 会话已断开时忽略。
    }
  }

  #onFrame(payload: { data?: string; sessionId?: number; metadata?: { timestamp?: number } }): void {
    const cdp = this.#cdp;
    // 即使已封存也对在途帧及时 ack，防止合成器等待；封存后绝不接收任何新数据。
    if (cdp && typeof payload.sessionId === 'number') {
      void cdp.send('Page.screencastFrameAck', { sessionId: payload.sessionId }).catch(() => undefined);
    }
    if (this.#stopped || this.#stopPromise) return;
    // 已导航/释放后到达的新文档帧：ack 之后直接拒收，不解码、不落盘、不增加索引记录（此前已入队图像保留）。
    if (!this.#canAcceptNewFrame()) return;
    if (!payload.data || typeof payload.data !== 'string') return;
    const buf = Buffer.from(payload.data, 'base64');
    if (buf.length === 0) return;

    const metaTs = payload.metadata?.timestamp;
    const approx = !(typeof metaTs === 'number' && Number.isFinite(metaTs) && metaTs > 0);
    const epochMs = approx ? Date.now() : metaTs * 1000;
    const startEpoch = this.#getStartEpochMs();
    const timeMs = startEpoch !== null ? epochMs - startEpoch : 0;
    // 时间窗 [0, maxDurationMs] 之外（过期启动帧或冻结/deadline 之后的迟到帧）：已 ack，但不写入索引也不参与 nearest。
    if (startEpoch !== null && (timeMs < 0 || timeMs > this.#maxDurationMs)) return;

    if (
      this.#acceptedCount + 1 > MAX_VISUAL_FRAMES ||
      this.#pendingCount >= MAX_PENDING_VISUAL_WRITES ||
      this.#reservedBytes + buf.length > MAX_VISUAL_BYTES
    ) {
      // 超过队列/字节/帧数上限：立即标 truncated 并停止接收，不再继续堆积。
      this.#truncated = true;
      void this.stop();
      return;
    }

    this.#acceptedCount += 1;
    this.#reservedBytes += buf.length;
    this.#pendingCount += 1;

    this.#writeChain = this.#writeChain
      .then(async () => {
        const saved = await defaultArtifactStore.saveBuffer(buf, {
          extension: '.jpg',
          prefix: `render-frame-${this.#recordingId.slice(-8)}`,
        });
        this.#totalBytes += saved.bytes;
        this.#frames.push({
          index: this.#frames.length,
          filePath: saved.filePath,
          epochMs: Math.round(epochMs * 100) / 100,
          timeMs: Math.round(timeMs * 100) / 100,
          bytes: saved.bytes,
          approx,
        });
      })
      .catch(() => {
        this.#writeErrors += 1;
      })
      .finally(() => {
        this.#pendingCount -= 1;
      });
  }

  nearest(targetEpochMs: number, requestedTimeMs: number): NearestVisualFrame | null {
    let best: VisualFrameRecord | null = null;
    let bestDist = Infinity;
    for (const frame of this.#frames) {
      if (frame.timeMs < 0 || frame.timeMs > this.#maxDurationMs) continue;
      const dist = Math.abs(frame.epochMs - targetEpochMs);
      if (dist < bestDist) {
        bestDist = dist;
        best = frame;
      }
    }
    if (!best) return null;
    return {
      filePath: best.filePath,
      timeMs: best.timeMs,
      epochMs: best.epochMs,
      deltaMs: Math.round((best.timeMs - requestedTimeMs) * 100) / 100,
      approx: best.approx,
      index: best.index,
    };
  }

  /** 幂等停止：同步封存接收并立刻发出 stopScreencast，保留在途帧 ack 直到 detach 完成；收尾严格只跑一次。 */
  stop(): Promise<VisualFramesStopSummary> {
    if (this.#stopPromise) return this.#stopPromise;
    this.#stopped = true;
    this.#stopCdpCaptureNow();
    const cdp = this.#cdp;
    this.#stopPromise = this.#finalizeStop(cdp);
    return this.#stopPromise;
  }

  async #finalizeStop(cdp: CDPSession | null): Promise<VisualFramesStopSummary> {
    await withTimeout(this.#writeChain, 10_000, () => new Error('visual frames write flush timeout')).catch(() => undefined);
    if (cdp) {
      if (this.#listener) {
        (cdp as unknown as { off(event: 'Page.screencastFrame', listener: (payload: unknown) => void): void }).off(
          'Page.screencastFrame',
          this.#listener
        );
        this.#listener = null;
      }
      await withTimeout(cdp.detach(), 3_000, () => new Error('detach timeout')).catch(() => undefined);
    }
    if (this.#cdp === cdp) this.#cdp = null;

    this.#frames.sort((a, b) => a.timeMs - b.timeMs || a.index - b.index);
    const inWindowFrames = this.#frames.filter((f) => f.timeMs >= 0 && f.timeMs <= this.#maxDurationMs);
    let indexFilePath: string | null = null;
    if (inWindowFrames.length > 0) {
      const indexPayload = JSON.stringify(
        { recordingId: this.#recordingId, count: inWindowFrames.length, frames: inWindowFrames },
        null,
        2
      );
      const saved = await defaultArtifactStore
        .saveBuffer(Buffer.from(indexPayload, 'utf8'), { extension: '.json', prefix: `render-frames-index-${this.#recordingId.slice(-8)}` })
        .catch(() => null);
      indexFilePath = saved?.filePath ?? null;
    }

    return {
      enabled: true,
      count: inWindowFrames.length,
      totalBytes: this.#totalBytes,
      directory: defaultArtifactStore.directory,
      truncated: this.#truncated,
      writeErrors: this.#writeErrors,
      frames: inWindowFrames,
      framesTruncated: false,
      indexFilePath,
      limitation:
        '视觉帧来自独立 CDP Page.startScreencast（JPEG），帧数受画面变化与上限约束；与几何样本按 epoch 时间就近关联，不承诺一一对应。完整索引见 indexFilePath。',
    };
  }
}
