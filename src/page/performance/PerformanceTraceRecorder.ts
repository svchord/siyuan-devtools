/**
 * Chrome Trace 录制器（CDP Tracing，transferMode=ReturnAsStream）。
 *
 * 不变量：
 * - Chrome 同一 Browser 同时只允许一个 Tracing 所有者：按 Browser（无 Browser 时退回 BrowserContext）共享所有权表，
 *   本进程内其它页面正在录制时直接报 TRACE_CONFLICT，外部 DevTools 占用时报 TRACE_CONFLICT / TRACE_START_FAILED；
 * - 只有 Tracing.start 成功的 owner 才在正常 stop 发送 Tracing.end；失败启动、过期 ID 绝不误停别人的 trace；
 * - 设 120s 安全时长上限（与 autoStop 等 5s 不同）：到时后台 seal/stop 保留录制结果供随后 stop 取回并释放浏览器 owner 槽；
 * - start 等待期间若发生取消/dispose，已启动成功的本会话尽力停止并释放资源，不把 active 留在后台；
 * - stop/abort 结束或断开前清理 CDP 监听并 IO.close、detach。
 */
import { randomUUID } from 'node:crypto';
import type { Browser, CDPSession, Page } from 'playwright-core';
import { EnvironmentError, UserError, describeError } from '../../utils/errors.ts';
import { withTimeout } from '../../utils/async.ts';
import { readCdpStreamBuffer } from '../cdpIo.ts';

export const DEVTOOLS_TRACE_CATEGORIES: readonly string[] = [
  'devtools.timeline',
  'disabled-by-default-devtools.timeline',
  'disabled-by-default-devtools.timeline.frame',
  'disabled-by-default-devtools.timeline.stack',
  'disabled-by-default-devtools.timeline.inputs',
  'disabled-by-default-devtools.screenshot',
  'disabled-by-default-devtools.v8-source-location',
  'disabled-by-default-v8.cpu_profiler',
  'disabled-by-default-v8.cpu_profiler.hires',
  'disabled-by-default-v8.inspector',
  'blink.user_timing',
  'blink.console',
  'latencyInfo',
  'disabled-by-default-latencyInfo',
  'loading',
  'disabled-by-default-loading',
  'toplevel',
  'input',
  'disabled-by-default-input',
  'v8.execute',
];

export const MAX_TRACE_RAW_BYTES = 512 * 1024 * 1024;
/** 后台安全捕获时长上限（ms），区别于 autoStop 的前台 5s 自动停。 */
export const MAX_TRACE_DURATION_MS = 120_000;

interface BrowserTraceSlot {
  token: symbol;
  pageId: number;
  startedAtEpochMs: number;
}

const browserTraceSlots = new WeakMap<object, BrowserTraceSlot>();

export interface TraceStopCapture {
  recordingId: string;
  rawBuffer: Buffer;
  durationMs: number;
  startedAtEpochMs: number;
  dataLossOccurred: boolean;
  traceFormat: string;
  traceEventCategoryCount: number;
  sealedByTimeLimit?: boolean;
}

export class PerformanceTraceRecorder {
  readonly #page: Page;
  readonly #pageId: number;
  #cdp: CDPSession | null = null;
  #ownerKey: object | null = null;
  #ownerToken: symbol | null = null;
  #recordingId: string | null = null;
  #startedAtEpochMs = 0;
  #startedAtPerf = 0;
  #recording = false;
  #disposed = false;
  #safetyTimer: NodeJS.Timeout | null = null;
  #sealedCapture: TraceStopCapture | null = null;
  #sealedError: Error | null = null;
  #inFlightStop: Promise<TraceStopCapture | null> | null = null;
  #inFlightStopByLimit = false;

  constructor(page: Page, pageId = 0) {
    this.#page = page;
    this.#pageId = pageId;
  }

  get isRecording(): boolean {
    return this.#recording;
  }

  get activeRecordingId(): string | null {
    return this.#recordingId;
  }

  #browserKey(): object {
    const context = this.#page.context();
    const maybeBrowser = (context as { browser?: unknown }).browser;
    if (typeof maybeBrowser === 'function') {
      try {
        const browser = (maybeBrowser as () => Browser | null).call(context);
        if (browser) return browser;
      } catch {
        // 浏览器已断开时退回 context 键。
      }
    }
    return context as object;
  }

  #clearSafetyTimer(): void {
    if (this.#safetyTimer) clearTimeout(this.#safetyTimer);
    this.#safetyTimer = null;
  }

  async start(options: { signal?: AbortSignal } = {}): Promise<{ recordingId: string; startedAtEpochMs: number; safetyLimitMs: number }> {
    options.signal?.throwIfAborted();
    if (this.#disposed) throw new UserError('页面已释放，无法开始 trace 录制', 'PAGE_CLOSED');
    if (this.#recording) {
      throw new UserError(
        `本页已有进行中的 trace 录制（recordingId=${this.#recordingId}），请先 performance_stop_trace`,
        'TRACE_ALREADY_RECORDING'
      );
    }
    if (this.#inFlightStop) {
      await withTimeout(this.#inFlightStop.catch(() => null), 15_000, () => new Error('previous trace seal timeout')).catch(() => undefined);
    }
    options.signal?.throwIfAborted();
    if (this.#disposed) throw new UserError('页面已释放，无法开始 trace 录制', 'PAGE_CLOSED');
    if (this.#recording) {
      throw new UserError(`本页已有进行中的 trace 录制（recordingId=${this.#recordingId}）`, 'TRACE_ALREADY_RECORDING');
    }

    const key = this.#browserKey();
    const existing = browserTraceSlots.get(key);
    if (existing) {
      throw new UserError(
        `同一浏览器实例已有 trace 正在录制（pageId=${existing.pageId}，开始于 ${new Date(existing.startedAtEpochMs).toISOString()}）；Chrome 同时只允许一个 Tracing 会话，请先停止该录制`,
        'TRACE_CONFLICT'
      );
    }
    const token = Symbol('trace-owner');
    const startEpochMs = Date.now();
    browserTraceSlots.set(key, { token, pageId: this.#pageId, startedAtEpochMs: startEpochMs });
    this.#sealedCapture = null;
    this.#sealedError = null;

    let cdp: CDPSession | null = null;
    let startResolved = false;
    try {
      cdp = await withTimeout(
        this.#page.context().newCDPSession(this.#page),
        15_000,
        () => new EnvironmentError('创建 trace CDP 会话超时', 'TRACE_START_FAILED')
      );
      options.signal?.throwIfAborted();
      if (this.#disposed) throw new UserError('页面在 trace 启动时已关闭', 'PAGE_CLOSED');

      await withTimeout(
        cdp.send('Tracing.start', {
          transferMode: 'ReturnAsStream',
          streamFormat: 'json',
          streamCompression: 'none',
          traceConfig: {
            excludedCategories: ['*'],
            includedCategories: [...DEVTOOLS_TRACE_CATEGORIES],
          },
        }, { timeout: 20_000 }),
        20_000,
        () => new EnvironmentError('Tracing.start 超时', 'TRACE_START_FAILED')
      );
      // 只有 Tracing.start 明确 resolve 成功才置 true：start 拒绝/超时绝不发送 Tracing.end。
      startResolved = true;
      if (options.signal?.aborted || this.#disposed) {
        throw options.signal?.reason ?? new UserError('页面在 trace 启动时已关闭', 'PAGE_CLOSED');
      }
    } catch (cause) {
      const currentSlot = browserTraceSlots.get(key);
      if (currentSlot?.token === token) browserTraceSlots.delete(key);
      this.#releaseOwner();
      if (cdp) {
        if (startResolved) {
          // 仅当 start 已明确 resolve 成功：由 catch 统一发送恰好一次 Tracing.end（不误停他人、不重复发送）。
          await this.#cleanupStartedCdp(cdp);
        }
        await withTimeout(cdp.detach(), 5_000, () => new Error('trace detach timeout')).catch(() => undefined);
      }
      this.#cdp = null;
      this.#recording = false;
      this.#recordingId = null;
      options.signal?.throwIfAborted();
      if (cause instanceof UserError || cause instanceof EnvironmentError) throw cause;
      const message = describeError(cause);
      if (/already|in progress|being traced|another/i.test(message)) {
        throw new UserError(
          `无法启动 trace：浏览器 Tracing 已被外部会话（如已打开的 DevTools Performance 面板）占用（${message}）；请先停止外部录制`,
          'TRACE_CONFLICT'
        );
      }
      throw new UserError(`Tracing.start 失败：${message}`, 'TRACE_START_FAILED');
    }

    this.#cdp = cdp;
    this.#ownerKey = key;
    this.#ownerToken = token;
    this.#recordingId = `trace-${randomUUID()}`;
    this.#startedAtEpochMs = Date.now();
    this.#startedAtPerf = performance.now();
    this.#recording = true;
    this.#clearSafetyTimer();
    this.#safetyTimer = setTimeout(() => {
      void this.#sealAtSafetyLimit();
    }, MAX_TRACE_DURATION_MS);
    this.#safetyTimer.unref?.();
    return { recordingId: this.#recordingId, startedAtEpochMs: this.#startedAtEpochMs, safetyLimitMs: MAX_TRACE_DURATION_MS };
  }

  /** start 已成功 resolve 后的启动期失败/取消清理：发恰好一次 Tracing.end 并尽力 IO.close 产生的流。 */
  async #cleanupStartedCdp(cdp: CDPSession): Promise<void> {
    let streamHandle: string | undefined;
    const onComplete = (payload: { stream?: string }): void => {
      streamHandle = payload?.stream;
    };
    cdp.on('Tracing.tracingComplete', onComplete);
    try {
      await withTimeout(cdp.send('Tracing.end', {}, { timeout: 3_000 }), 3_500, () => new Error('abort end timeout')).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 10));
      if (streamHandle) {
        await withTimeout(cdp.send('IO.close', { handle: streamHandle }, { timeout: 2_000 }), 2_500, () => new Error('IO.close timeout')).catch(() => undefined);
      }
    } finally {
      cdp.off('Tracing.tracingComplete', onComplete);
    }
  }

  async #sealAtSafetyLimit(): Promise<void> {
    if (!this.#recording || this.#disposed || this.#inFlightStop) return;
    this.#recording = false;
    this.#inFlightStopByLimit = true;
    this.#inFlightStop = this.#performStop(true)
      .then((capture) => {
        if (!capture) return null;
        const sealed: TraceStopCapture = { ...capture, sealedByTimeLimit: true };
        this.#sealedCapture = sealed;
        this.#sealedError = null;
        return sealed;
      })
      .catch((cause) => {
        // auto stop 失败：保留一次真实错误供下次 stop 取回，不伪装成普通 TRACE_NOT_RECORDING。
        this.#sealedError = cause instanceof Error ? cause : new Error(String(cause));
        return null;
      })
      .finally(() => {
        this.#inFlightStop = null;
        this.#inFlightStopByLimit = false;
      });
    await this.#inFlightStop.catch(() => undefined);
  }

  async stop(options: { signal?: AbortSignal } = {}): Promise<TraceStopCapture> {
    options.signal?.throwIfAborted();
    if (this.#recording) {
      this.#recording = false;
      if (!this.#inFlightStop) {
        this.#inFlightStopByLimit = false;
        this.#inFlightStop = this.#performStop(true, options.signal).finally(() => {
          this.#inFlightStop = null;
        });
      }
      const inFlight = this.#inFlightStop;
      const result = await inFlight;
      if (!result) throw new UserError('trace 录制在停止过程中已被清理', 'TRACE_NOT_RECORDING');
      return result;
    }
    if (this.#inFlightStop) {
      const inFlight = this.#inFlightStop;
      const byLimit = this.#inFlightStopByLimit;
      const pending = await inFlight;
      if (pending) {
        // stop 在 await 安全时长 seal 的 inFlight 时也带 sealedByTimeLimit:true；
        // 成功取回后清除 #sealedCapture 引用，第二次 stop 报 TRACE_NOT_RECORDING 而不是重复返回大 buffer。
        this.#sealedCapture = null;
        this.#sealedError = null;
        return byLimit ? { ...pending, sealedByTimeLimit: true } : pending;
      }
    }
    if (this.#sealedError) {
      const err = this.#sealedError;
      this.#sealedError = null;
      throw err;
    }
    if (this.#sealedCapture) {
      options.signal?.throwIfAborted();
      const cached = this.#sealedCapture;
      this.#sealedCapture = null;
      return { ...cached, sealedByTimeLimit: true };
    }
    throw new UserError('本页当前没有正在录制的 trace（可能已停止、超时或因页面关闭清理）', 'TRACE_NOT_RECORDING');
  }

  async #performStop(readStream: boolean, signal?: AbortSignal): Promise<TraceStopCapture | null> {
    this.#clearSafetyTimer();
    const cdp = this.#cdp;
    const recordingId = this.#recordingId;
    const startedAtEpochMs = this.#startedAtEpochMs;
    const startedAtPerf = this.#startedAtPerf;
    this.#recording = false;
    if (!cdp || !recordingId) {
      this.#releaseOwner();
      return null;
    }

    const durationMs = Math.max(0, Math.round((performance.now() - startedAtPerf) * 100) / 100);
    try {
      if (readStream) {
        let onComplete!: (payload: { stream?: string; dataLossOccurred: boolean; traceFormat?: string }) => void;
        const completePromise = new Promise<{
          stream?: string;
          dataLossOccurred: boolean;
          traceFormat?: string;
        }>((resolve) => {
          onComplete = resolve;
          cdp.once('Tracing.tracingComplete', onComplete);
        });
        try {
          await withTimeout(
            cdp.send('Tracing.end', {}, { timeout: 20_000 }),
            20_000,
            () => new EnvironmentError('Tracing.end 超时', 'TRACE_STOP_TIMEOUT')
          );
          const complete = await withTimeout(
            completePromise,
            45_000,
            () => new EnvironmentError('等待 Tracing.tracingComplete 超时', 'TRACE_STOP_TIMEOUT')
          );
          if (!complete.stream) {
            throw new EnvironmentError('Tracing.tracingComplete 未返回数据流 handle', 'TRACE_STREAM_MISSING');
          }
          const { buffer } = await readCdpStreamBuffer(cdp, complete.stream, {
            maxBytes: MAX_TRACE_RAW_BYTES,
            ...(signal ? { signal } : {}),
          });
          return {
            recordingId,
            rawBuffer: buffer,
            durationMs,
            startedAtEpochMs,
            dataLossOccurred: complete.dataLossOccurred === true,
            traceFormat: complete.traceFormat ?? 'json',
            traceEventCategoryCount: DEVTOOLS_TRACE_CATEGORIES.length,
          };
        } finally {
          cdp.off('Tracing.tracingComplete', onComplete);
        }
      }

      let streamHandle: string | undefined;
      let onCompleteNoop: ((payload: { stream?: string }) => void) | null = null;
      try {
        onCompleteNoop = (payload) => {
          streamHandle = payload.stream;
        };
        cdp.on('Tracing.tracingComplete', onCompleteNoop);
        await withTimeout(cdp.send('Tracing.end', {}, { timeout: 5_000 }), 5_000, () => new Error('Tracing.end abort timeout'));
        if (streamHandle) {
          await withTimeout(cdp.send('IO.close', { handle: streamHandle }, { timeout: 3_000 }), 3_500, () => new Error('IO.close timeout')).catch(() => undefined);
        }
      } catch {
        // 页面/浏览器已断开时忽略。
      } finally {
        if (onCompleteNoop) cdp.off('Tracing.tracingComplete', onCompleteNoop);
      }
      return null;
    } finally {
      this.#cdp = null;
      this.#recordingId = null;
      this.#releaseOwner();
      await withTimeout(cdp.detach(), 5_000, () => new Error('trace detach timeout')).catch(() => undefined);
    }
  }

  #releaseOwner(): void {
    if (this.#ownerKey && this.#ownerToken) {
      const slot = browserTraceSlots.get(this.#ownerKey);
      if (slot?.token === this.#ownerToken) browserTraceSlots.delete(this.#ownerKey);
    }
    this.#ownerKey = null;
    this.#ownerToken = null;
  }

  async abort(): Promise<void> {
    this.#recording = false;
    this.#clearSafetyTimer();
    this.#sealedCapture = null;
    this.#sealedError = null;
    try {
      if (this.#inFlightStop) {
        await withTimeout(this.#inFlightStop.catch(() => null), 5_000, () => new Error('trace stop cleanup timeout')).catch(() => undefined);
      } else if (this.#cdp) {
        await this.#performStop(false);
      }
    } catch {
      // 尽力清理。
    } finally {
      this.#sealedCapture = null;
      this.#sealedError = null;
      const cdp = this.#cdp;
      this.#cdp = null;
      this.#recordingId = null;
      this.#releaseOwner();
      if (cdp) await withTimeout(cdp.detach(), 5_000, () => new Error('trace detach timeout')).catch(() => undefined);
    }
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    await this.abort();
  }
}
