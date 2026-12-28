/**
 * Chrome 原生 MP4 录屏（CDP Page.startScreenRecording / stopScreenRecording + IO.read）。
 * - 不录音（audio:false）、不依赖 ffmpeg；浏览器输出真实 MP4 字节流（ftyp 容器），不重封装伪造；
 * - 独立 CDP 会话与录屏状态，页面 dispose/关闭时尽力 stop、关闭 IO 流并 detach；
 * - 路径在 start 解析校验并在 stop 延迟写盘前再次经 PathPolicy 校验；未指定路径写 ArtifactStore 受管临时目录；
 * - browserWindow 只在用户显式开启时使用，--sandbox-only 会话禁止（防跨沙盒目标采集）。
 */
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { CDPSession, Page } from 'playwright-core';
import { defaultArtifactStore } from '../../ArtifactStore.ts';
import { UserError, describeError } from '../../utils/errors.ts';
import type { ScreencastStartArgs } from '../../tools/schemas/rendering.ts';
import type { PathPolicy } from '../../utils/path-policy.ts';
import { withTimeout } from '../../utils/async.ts';
import { readCdpStreamBuffer } from '../cdpIo.ts';

export const MAX_SCREENCAST_BYTES = 256 * 1024 * 1024;
export const MAX_SCREENCAST_DURATION_MS = 120_000;

export type ScreencastStartOptions = ScreencastStartArgs;

export interface ScreencastStartResult {
  ok: true;
  pageId: number;
  recordingId: string;
  recording: true;
  filePath: string | null;
  mimeType: 'video/mp4';
  fps: number;
  captureArea: 'target' | 'browserWindow';
  browserWindow: boolean;
  audio: false;
  startedAtEpochMs: number;
  maxDurationMs: number;
  notice: string;
}

export interface ScreencastStopResult {
  ok: true;
  pageId: number;
  recordingId: string;
  recording: false;
  filePath: string;
  mimeType: 'video/mp4';
  bytes: number;
  autoSaved: boolean;
  autoStopped: boolean;
  fps: number;
  captureArea: 'target' | 'browserWindow';
  audio: false;
  clock: { startedAtEpochMs: number; stoppedAtEpochMs: number; durationMs: number };
}

export interface ScreencastRecorderOptions {
  page: Page;
  pageId: number;
  pathPolicy: PathPolicy;
  sandboxOnly?: boolean;
}

export class ScreencastRecorder {
  readonly #page: Page;
  readonly #pageId: number;
  readonly #pathPolicy: PathPolicy;
  readonly #sandboxOnly: boolean;
  #cdp: CDPSession | null = null;
  #streamHandle: string | null = null;
  #recordingId: string | null = null;
  #filePath: string | null = null;
  #fps = 15;
  #captureArea: 'target' | 'browserWindow' = 'target';
  #startedAtEpochMs = 0;
  #recording = false;
  #disposed = false;
  #timer: NodeJS.Timeout | null = null;
  #autoStoppedResult: ScreencastStopResult | null = null;
  #autoStopError: Error | null = null;
  #autoStopping: Promise<void> | null = null;
  #stoppingPromise: Promise<ScreencastStopResult> | null = null;
  #stopCommandSent = false;
  #onSessionClose: (() => void) | null = null;

  constructor(options: ScreencastRecorderOptions) {
    this.#page = options.page;
    this.#pageId = options.pageId;
    this.#pathPolicy = options.pathPolicy;
    this.#sandboxOnly = options.sandboxOnly ?? false;
  }

  get isRecording(): boolean {
    return this.#recording;
  }

  async start(options: ScreencastStartOptions, callOptions: { signal?: AbortSignal } = {}): Promise<ScreencastStartResult> {
    callOptions.signal?.throwIfAborted();
    if (this.#disposed) throw new UserError('页面已关闭，无法启动录屏', 'PAGE_CLOSED');
    if (this.#recording || this.#stoppingPromise || this.#autoStopping) {
      throw new UserError(
        `本页已有进行中的视频录制（recordingId=${this.#recordingId ?? 'unknown'}），请先 screencast_stop`,
        'SCREENCAST_ALREADY_RECORDING'
      );
    }
    this.#autoStoppedResult = null;
    this.#autoStopError = null;
    const fps = options.fps ?? 15;
    if (!Number.isInteger(fps) || fps < 1 || fps > 60) {
      throw new UserError(`fps 必须是 1–60 的整数：${String(options.fps)}`, 'INVALID_ARGUMENT');
    }
    const browserWindow = options.browserWindow === true;
    if (browserWindow && this.#sandboxOnly) {
      throw new UserError('sandbox-only 模式禁止 browserWindow 录屏（可能采集到沙盒之外的窗口内容）', 'SANDBOX_ONLY');
    }
    let resolvedFilePath: string | null = null;
    if (options.filePath !== undefined) {
      if (!options.filePath.trim()) throw new UserError('filePath 不能为空字符串', 'INVALID_ARGUMENT');
      if (!/\.mp4$/i.test(options.filePath.trim())) {
        throw new UserError(`screencast_start 的 filePath 必须以 .mp4 结尾：${options.filePath}`, 'INVALID_ARGUMENT');
      }
      resolvedFilePath = this.#pathPolicy.resolve(options.filePath);
    }

    const captureArea = browserWindow ? 'browserWindow' : 'target';
    let cdp: CDPSession | null = null;
    let startResolved = false;
    let startedStream: string | undefined;
    try {
      cdp = await withTimeout(
        this.#page.context().newCDPSession(this.#page),
        15_000,
        () => new UserError('创建录屏 CDP 会话超时', 'SCREENCAST_START_FAILED')
      );
      callOptions.signal?.throwIfAborted();
      if (this.#disposed) throw new UserError('页面已关闭，无法启动录屏', 'PAGE_CLOSED');
      const started = await withTimeout(
        cdp.send('Page.startScreenRecording', {
          audio: false,
          maxWidth: 1920,
          maxHeight: 1080,
          frameRate: fps,
          captureArea,
        }, { timeout: 20_000 }),
        20_000,
        () => new UserError('Page.startScreenRecording 超时', 'SCREENCAST_START_FAILED')
      );
      // 只有 startScreenRecording 明确 resolve 成功才置 true；取消/dispose 抛到唯一 catch 统一收尾，杜绝 2 次 stop。
      startResolved = true;
      startedStream = started.stream;
      if (callOptions.signal?.aborted || this.#disposed) {
        throw callOptions.signal?.reason ?? new UserError('页面在录屏启动时已关闭', 'PAGE_CLOSED');
      }
      this.#stopCommandSent = false;
      this.#cdp = cdp;
      this.#streamHandle = started.stream ?? null;
      this.#recordingId = `vid-${randomUUID()}`;
      this.#filePath = resolvedFilePath;
      this.#fps = fps;
      this.#captureArea = captureArea;
      this.#startedAtEpochMs = Date.now();
      this.#recording = true;
      const session = cdp as unknown as { on(event: 'close', listener: () => void): void; off(event: 'close', listener: () => void): void };
      this.#onSessionClose = () => {
        this.#handleUnexpectedDisconnect();
      };
      session.on('close', this.#onSessionClose);
      this.#timer = setTimeout(() => {
        this.#autoStopping = this.#runAutoStop().finally(() => {
          this.#autoStopping = null;
        });
      }, MAX_SCREENCAST_DURATION_MS);
      this.#timer.unref?.();

      return {
        ok: true,
        pageId: this.#pageId,
        recordingId: this.#recordingId,
        recording: true,
        filePath: resolvedFilePath,
        mimeType: 'video/mp4',
        fps,
        captureArea,
        browserWindow,
        audio: false,
        startedAtEpochMs: this.#startedAtEpochMs,
        maxDurationMs: MAX_SCREENCAST_DURATION_MS,
        notice:
          '原生 MP4 录屏已在后台进行（无声音），调用期间不占工具队列锁；请在需要时调用 screencast_stop 读取流并写盘。录制可跨文档导航。',
      };
    } catch (cause) {
      if (cdp) {
        // 只有 Page.startScreenRecording 明确 resolve 成功才发 stopScreenRecording（且只在此处统一发一次）；
        // start 拒绝/超时只关闭本会话并 detach，绝不误停其他录屏。
        if (startResolved) {
          const stopped = await withTimeout(
            cdp.send('Page.stopScreenRecording', {}, { timeout: 5_000 }),
            6_000,
            () => new Error('cleanup stop timeout')
          ).catch(() => ({}) as { stream?: string });
          const handle = startedStream ?? (stopped as { stream?: string } | undefined)?.stream;
          if (handle) {
            await withTimeout(cdp.send('IO.close', { handle }, { timeout: 3_000 }), 3_500, () => new Error('IO.close timeout')).catch(() => undefined);
          }
        }
        await withTimeout(cdp.detach(), 5_000, () => new Error('screencast detach timeout')).catch(() => undefined);
      }
      if (this.#cdp === cdp) this.#cdp = null;
      callOptions.signal?.throwIfAborted();
      if (cause instanceof UserError && cause.code === 'PAGE_CLOSED') throw cause;
      const message = describeError(cause);
      if (cause instanceof UserError && cause.code === 'SCREENCAST_START_FAILED' && !/method|not found|unsupported/i.test(message)) {
        throw cause;
      }
      if (/already/i.test(message)) {
        throw new UserError(
          `启动原生录屏失败：浏览器中已有进行中的原生录屏会话（${message}），请先停止后再试`,
          'SCREENCAST_ALREADY_RECORDING'
        );
      }
      const hint = browserWindow
        ? '（当前目标不支持 captureArea=browserWindow 或原生 MP4 录屏；可去掉 browserWindow 重试，或改用 render_start_recording 并在 include 加 "screenshots" 采集视觉帧序列）'
        : '（当前 Chrome/Electron 不支持 Page.startScreenRecording 原生 MP4 录制；请改用 render_start_recording 并在 include 加 "screenshots" 采集视觉帧序列，本工具不会伪造 mp4）';
      throw new UserError(`原生 MP4 录屏不可用：${message}${hint}`, 'SCREENCAST_UNSUPPORTED');
    }
  }

  #handleUnexpectedDisconnect(): void {
    if (this.#disposed) return;
    this.#recording = false;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#streamHandle = null;
    const cdp = this.#cdp;
    this.#cdp = null;
    if (cdp && this.#onSessionClose) {
      (cdp as unknown as { off(event: 'close', listener: () => void): void }).off('close', this.#onSessionClose);
    }
    this.#onSessionClose = null;
  }

  async #runAutoStop(): Promise<void> {
    if (!this.#recording) return;
    try {
      const result = await this.stop({ internalAutoStop: true });
      this.#autoStoppedResult = result;
      this.#autoStopError = null;
    } catch (cause) {
      // 到时自动停止失败：保留一次真实错误供下次 stop 取回（取回后清除），仍确保后续 dispose 可继续清理。
      this.#autoStopError = cause instanceof Error ? cause : new Error(String(cause));
    }
  }

  async stop(callOptions: { signal?: AbortSignal; internalAutoStop?: boolean } = {}): Promise<ScreencastStopResult> {
    if (!callOptions.internalAutoStop) callOptions.signal?.throwIfAborted();
    if (this.#autoStoppedResult && !callOptions.internalAutoStop) {
      const cached = this.#autoStoppedResult;
      this.#autoStoppedResult = null;
      return { ...cached, autoStopped: true };
    }
    if (this.#autoStopping && !callOptions.internalAutoStop) {
      await this.#autoStopping.catch(() => undefined);
      if (this.#autoStoppedResult) {
        const cached = this.#autoStoppedResult;
        this.#autoStoppedResult = null;
        return { ...cached, autoStopped: true };
      }
    }
    if (this.#autoStopError && !callOptions.internalAutoStop) {
      const err = this.#autoStopError;
      this.#autoStopError = null;
      throw err;
    }
    if (!this.#recording || !this.#cdp || !this.#recordingId) {
      throw new UserError(
        '本页当前没有进行中的视频录制（尚未开始、已停止或页面连接已断开）',
        'SCREENCAST_NOT_RECORDING'
      );
    }
    if (!this.#stoppingPromise) {
      this.#stoppingPromise = this.#performStop(callOptions.signal, callOptions.internalAutoStop === true).finally(() => {
        this.#stoppingPromise = null;
      });
    }
    return await this.#stoppingPromise;
  }

  async #performStop(signal: AbortSignal | undefined, autoStopped: boolean): Promise<ScreencastStopResult> {
    const cdp = this.#cdp!;
    const recordingId = this.#recordingId!;
    const streamHandle = this.#streamHandle;
    const filePath = this.#filePath;
    const fps = this.#fps;
    const captureArea = this.#captureArea;
    const startedAtEpochMs = this.#startedAtEpochMs;
    this.#recording = false;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;

    try {
      // stoppedAtEpochMs 记录发出 stop 命令的时刻，而非 IO 流读完之后；同一录制只发一次 stop 命令。
      const stopSentEpochMs = Date.now();
      this.#stopCommandSent = true;
      await withTimeout(
        cdp.send('Page.stopScreenRecording', {}, { timeout: 20_000 }),
        20_000,
        () => new UserError('Page.stopScreenRecording 超时（页面或浏览器可能已断开）', 'SCREENCAST_STOP_FAILED')
      );
      if (!streamHandle) {
        throw new UserError('录屏开始时未返回 IO 流句柄，无法读取 MP4 数据', 'SCREENCAST_STREAM_MISSING');
      }
      const { buffer } = await readCdpStreamBuffer(cdp, streamHandle, {
        maxBytes: MAX_SCREENCAST_BYTES,
        ...(signal ? { signal } : {}),
      });
      if (buffer.length === 0) {
        throw new UserError('原生录屏流为空（未采集到任何帧）；请改用视觉帧序列录制', 'SCREENCAST_EMPTY');
      }
      // 延迟写盘前再次走 PathPolicy，防止 start 之后路径/symlink 状态变化。
      let finalPath: string;
      let autoSaved = false;
      if (filePath) {
        finalPath = this.#pathPolicy.resolve(filePath);
        await mkdir(dirname(finalPath), { recursive: true });
        await writeFile(finalPath, buffer);
      } else {
        const saved = await defaultArtifactStore.saveBuffer(buffer, { extension: '.mp4', prefix: 'screencast' });
        finalPath = saved.filePath;
        autoSaved = true;
      }
      this.#streamHandle = null;
      return {
        ok: true,
        pageId: this.#pageId,
        recordingId,
        recording: false,
        filePath: finalPath,
        mimeType: 'video/mp4',
        bytes: buffer.length,
        autoSaved,
        autoStopped,
        fps,
        captureArea,
        audio: false,
        clock: { startedAtEpochMs, stoppedAtEpochMs: stopSentEpochMs, durationMs: stopSentEpochMs - startedAtEpochMs },
      };
    } finally {
      this.#streamHandle = null;
      this.#cdp = null;
      this.#recordingId = null;
      if (this.#onSessionClose) {
        (cdp as unknown as { off(event: 'close', listener: () => void): void }).off('close', this.#onSessionClose);
        this.#onSessionClose = null;
      }
      await cdp.detach().catch(() => undefined);
    }
  }

  async dispose(): Promise<void> {
    if (this.#disposed) {
      if (this.#stoppingPromise) await this.#stoppingPromise.catch(() => undefined);
      return;
    }
    this.#disposed = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    // 若 stop 已在进行中，等待其单一 stop/close/detach 收尾完成，不重复发 stop 或 detach。
    if (this.#stoppingPromise) {
      await withTimeout(this.#stoppingPromise.catch(() => undefined), 8_000, () => new Error('inflight stop timeout')).catch(() => undefined);
      return;
    }
    if (this.#autoStopping) {
      await withTimeout(this.#autoStopping.catch(() => undefined), 8_000, () => new Error('inflight autostop timeout')).catch(() => undefined);
    }
    const cdp = this.#cdp;
    const streamHandle = this.#streamHandle;
    this.#recording = false;
    this.#cdp = null;
    this.#streamHandle = null;
    this.#recordingId = null;
    if (!cdp) return;
    if (this.#onSessionClose) {
      (cdp as unknown as { off(event: 'close', listener: () => void): void }).off('close', this.#onSessionClose);
      this.#onSessionClose = null;
    }
    if (!this.#stopCommandSent) {
      this.#stopCommandSent = true;
      try {
        await withTimeout(cdp.send('Page.stopScreenRecording'), 3_000, () => new Error('stopScreenRecording timeout'));
      } catch {
        // 尽力停止。
      }
    }
    if (streamHandle) {
      await withTimeout(cdp.send('IO.close', { handle: streamHandle }), 3_000, () => new Error('IO.close timeout')).catch(() => undefined);
    }
    await cdp.detach().catch(() => undefined);
  }
}
