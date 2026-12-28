/** CDP 协议层单元测试：Tracing 会话所有权/流读取/IO 清理与原生 MP4 录屏的状态与错误码。 */
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BrowserContext, CDPSession, Page } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeCdpStream, readCdpStreamBuffer } from '../src/page/cdpIo.ts';
import { MAX_TRACE_DURATION_MS, PerformanceTraceRecorder } from '../src/page/performance/PerformanceTraceRecorder.ts';
import { ScreencastRecorder } from '../src/page/recording/ScreencastRecorder.ts';
import { PathPolicy } from '../src/utils/path-policy.ts';

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'syd-cdp-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface CdpFake {
  session: CDPSession;
  emitter: EventEmitter;
  order: string[];
  sent: Array<{ method: string; params?: Record<string, unknown> }>;
  detached: number;
  closedHandles: string[];
}

function makeCdp(handlers: Record<string, (params?: Record<string, unknown>) => unknown> = {}): CdpFake {
  const emitter = new EventEmitter();
  const order: string[] = [];
  const sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const closedHandles: string[] = [];
  const state = { detached: 0 };
  const origOn = emitter.on.bind(emitter);
  const origOnce = emitter.once.bind(emitter);
  const cdp = {
    on(event: string, listener: (...args: unknown[]) => void) {
      order.push(`on:${event}`);
      origOn(event, listener);
      return cdp;
    },
    once(event: string, listener: (...args: unknown[]) => void) {
      order.push(`once:${event}`);
      origOnce(event, listener);
      return cdp;
    },
    off(event: string, listener: (...args: unknown[]) => void) {
      order.push(`off:${event}`);
      emitter.off(event, listener);
      return cdp;
    },
    emit(event: string, payload?: unknown) {
      return emitter.emit(event, payload);
    },
    async send(method: string, params?: Record<string, unknown>) {
      order.push(`send:${method}`);
      sent.push({ method, ...(params ? { params } : {}) });
      if (handlers[method]) return await handlers[method](params);
      return {};
    },
    async detach() {
      state.detached += 1;
      order.push('detach');
    },
  };
  for (const method of ['IO.close']) {
    if (!handlers[method]) {
      handlers[method] = (params) => {
        closedHandles.push(String(params?.handle));
        return {};
      };
    }
  }
  return {
    session: cdp as unknown as CDPSession,
    emitter,
    order,
    sent,
    get detached() {
      return state.detached;
    },
    closedHandles,
  };
}

function pageWithCdp(cdpFactory: () => CdpFake, browserObj: object = {}): { page: Page; all: CdpFake[] } {
  const all: CdpFake[] = [];
  const context = {
    browser: () => browserObj,
    newCDPSession: async () => {
      const f = cdpFactory();
      all.push(f);
      return f.session;
    },
  } as unknown as BrowserContext;
  const page = { context: () => context } as unknown as Page;
  return { page, all };
}

describe('PerformanceTraceRecorder', () => {
  it('Tracing.start 参数与 ReturnAsStream、先监听 tracingComplete 再 end、IO 流读取与关闭分离', async () => {
    const full = '{"traceEvents":[{"name":"x"}]}';
    let readOnce = false;
    const cdp = makeCdp({
      'Tracing.end': () => {
        queueMicrotask(() => cdp.emitter.emit('Tracing.tracingComplete', { stream: 'h-9', dataLossOccurred: false, traceFormat: 'json' }));
        return {};
      },
      'IO.read': (params) => {
        const p = params as { handle: string; size?: number };
        expect(p.handle).toBe('h-9');
        const half = Math.floor(full.length / 2);
        if (!readOnce) {
          readOnce = true;
          return { data: full.slice(0, half), base64Encoded: false, eof: false };
        }
        return { data: Buffer.from(full.slice(half)).toString('base64'), base64Encoded: true, eof: true };
      },
    });
    const { page } = pageWithCdp(() => cdp);
    const rec = new PerformanceTraceRecorder(page, 3);
    const started = await rec.start();
    expect(started.recordingId).toMatch(/^trace-/);
    expect(rec.isRecording).toBe(true);
    const startParams = cdp.sent.find((s) => s.method === 'Tracing.start')?.params as {
      transferMode: string;
      traceConfig: { excludedCategories: string[]; includedCategories: string[] };
    };
    expect(startParams.transferMode).toBe('ReturnAsStream');
    expect(startParams.traceConfig.excludedCategories).toEqual(['*']);
    expect(startParams.traceConfig.includedCategories).toEqual(expect.arrayContaining(['devtools.timeline', 'blink.user_timing', 'disabled-by-default-devtools.screenshot']));

    const stopped = await rec.stop();
    expect(stopped.rawBuffer.toString('utf8')).toBe(full);
    expect(stopped.dataLossOccurred).toBe(false);
    expect(cdp.closedHandles).toContain('h-9');
    expect(cdp.detached).toBe(1);
    const endIdx = cdp.order.indexOf('send:Tracing.end');
    const listenerIdx = cdp.order.indexOf('once:Tracing.tracingComplete');
    expect(listenerIdx).toBeGreaterThanOrEqual(0);
    expect(listenerIdx).toBeLessThan(endIdx);
    expect(rec.isRecording).toBe(false);
    await expect(rec.stop()).rejects.toMatchObject({ code: 'TRACE_NOT_RECORDING' });
    await rec.dispose();
  });

  it('重复 start、同浏览器第二页面冲突、外部占用均不误发 Tracing.end', async () => {
    const sharedBrowser = {};
    const ownerCdp = makeCdp({
      'Tracing.end': () => {
        queueMicrotask(() => ownerCdp.emitter.emit('Tracing.tracingComplete', { stream: 's1', dataLossOccurred: false }));
        return {};
      },
      'IO.read': () => ({ data: '{}', eof: true }),
    });
    const otherCdp = makeCdp({
      'Tracing.end': () => ({ ok: true }),
    });
    const { page: p1 } = pageWithCdp(() => ownerCdp, sharedBrowser);
    const { page: p2 } = pageWithCdp(() => otherCdp, sharedBrowser);

    const r1 = new PerformanceTraceRecorder(p1, 1);
    const r2 = new PerformanceTraceRecorder(p2, 2);
    await r1.start();
    await expect(r1.start()).rejects.toMatchObject({ code: 'TRACE_ALREADY_RECORDING' });
    await expect(r2.start()).rejects.toMatchObject({ code: 'TRACE_CONFLICT' });
    expect(otherCdp.sent.some((s) => s.method === 'Tracing.end')).toBe(false);
    expect(otherCdp.sent.some((s) => s.method === 'Tracing.start')).toBe(false);
    await r1.stop();
    expect(r1).toBeTruthy();

    // r1 正常停止后浏览器槽释放，外部 start 报错时仍绝不发 Tracing.end
    const externalFailCdp = makeCdp({
      'Tracing.start': () => {
        throw new Error('Protocol error: Tracing is already started');
      },
    });
    const { page: p3 } = pageWithCdp(() => externalFailCdp, sharedBrowser);
    const r3 = new PerformanceTraceRecorder(p3, 3);
    await expect(r3.start()).rejects.toMatchObject({ code: 'TRACE_CONFLICT' });
    expect(externalFailCdp.sent.some((s) => s.method === 'Tracing.end')).toBe(false);
    expect(externalFailCdp.detached).toBe(1);

    // 失败释放后本页可以再次成功启动；dispose 时作为 owner 发一次 end 清理
    const p3b = makeCdp({
      'Tracing.end': () => {
        queueMicrotask(() => p3b.emitter.emit('Tracing.tracingComplete', { stream: 's2', dataLossOccurred: false }));
        return {};
      },
    });
    const { page: p4 } = pageWithCdp(() => p3b, sharedBrowser);
    const r4 = new PerformanceTraceRecorder(p4, 4);
    await r4.start();
    await r4.abort();
    expect(p3b.sent.filter((s) => s.method === 'Tracing.end')).toHaveLength(1);
    expect(p3b.detached).toBe(1);
    expect(r4.isRecording).toBe(false);
  });

  it('Stream IO 读取超过 maxBytes 时抛 STREAM_LIMIT_EXCEEDED 并关闭流', async () => {
    const closed: string[] = [];
    const cdp = {
      send: async (method: string) => {
        if (method === 'IO.read') return { data: 'a'.repeat(100), eof: false };
        if (method === 'IO.close') closed.push('x');
        return {};
      },
    } as unknown as CDPSession;
    await expect(readCdpStreamBuffer(cdp, 'x', { maxBytes: 150 })).rejects.toMatchObject({
      code: 'STREAM_LIMIT_EXCEEDED',
    });
    expect(closed).toEqual(['x']);
  });
});

describe('ScreencastRecorder 原生 MP4 录屏', () => {
  function fakeScreencastCdp(opts: { unsupported?: boolean; streamChunks?: Array<{ data: string; base64: boolean }> } = {}) {
    const chunks = opts.streamChunks ?? [{ data: Buffer.from('....ftypisom').toString('base64'), base64: true }];
    let idx = 0;
    return makeCdp({
      'Page.startScreenRecording': () => {
        if (opts.unsupported) throw new Error("Protocol error: 'Page.startScreenRecording' wasn't found");
        return { stream: 'vid-stream-1' };
      },
      'Page.stopScreenRecording': () => ({ stream: 'vid-stream-1' }),
      'IO.read': () => {
        const part = chunks[Math.min(idx, chunks.length - 1)]!;
        idx += 1;
        return { data: part.data, base64Encoded: part.base64, eof: idx >= chunks.length };
      },
    });
  }

  it('start 参数（audio:false/fps/captureArea）与 stop 读取 IO 写真实 .mp4 路径并清理会话', async () => {
    const cdp = fakeScreencastCdp({
      streamChunks: [
        { data: Buffer.from('0000ftyp').toString('base64'), base64: true },
        { data: 'tail-data', base64: false },
      ],
    });
    const { page } = pageWithCdp(() => cdp);
    const policy = new PathPolicy({ cwd: os.tmpdir(), tmpdir: os.tmpdir() });
    const out = path.join(tempDir(), 'video.mp4');
    const rec = new ScreencastRecorder({ page, pageId: 5, pathPolicy: policy });
    const started = await rec.start({ filePath: out, fps: 24 });
    expect(started.recording).toBe(true);
    const startCall = cdp.sent.find((s) => s.method === 'Page.startScreenRecording')!;
    expect(startCall.params).toMatchObject({ audio: false, frameRate: 24, captureArea: 'target' });

    await expect(rec.start({})).rejects.toMatchObject({ code: 'SCREENCAST_ALREADY_RECORDING' });
    const stopped = await rec.stop();
    expect(stopped.filePath).toBe(out);
    expect(stopped.mimeType).toBe('video/mp4');
    expect(readFileSync(out).toString('utf8')).toBe('0000ftyptail-data');
    expect(cdp.sent.find((s) => s.method === 'IO.read')?.params).toMatchObject({ handle: 'vid-stream-1' });
    expect(cdp.closedHandles).toContain('vid-stream-1');
    expect(cdp.detached).toBe(1);
    await expect(rec.stop()).rejects.toMatchObject({ code: 'SCREENCAST_NOT_RECORDING' });
  });

  it('browserWindow 受 sandbox-only 限制；旧环境不支持返回 SCREENCAST_UNSUPPORTED 且不伪造 mp4', async () => {
    const out = path.join(tempDir(), 'never.mp4');
    const policy = new PathPolicy({ cwd: os.tmpdir(), tmpdir: os.tmpdir() });

    const cdp1 = fakeScreencastCdp();
    const { page: p1 } = pageWithCdp(() => cdp1);
    const rec1 = new ScreencastRecorder({ page: p1, pageId: 1, pathPolicy: policy, sandboxOnly: true });
    await expect(rec1.start({ browserWindow: true })).rejects.toMatchObject({ code: 'SANDBOX_ONLY' });
    expect(cdp1.sent.some((s) => s.method === 'Page.startScreenRecording')).toBe(false);

    // 正常 browserWindow:true 用 captureArea=browserWindow
    const cdp2 = fakeScreencastCdp();
    const { page: p2 } = pageWithCdp(() => cdp2);
    const rec2 = new ScreencastRecorder({ page: p2, pageId: 2, pathPolicy: policy });
    await rec2.start({ browserWindow: true });
    expect(cdp2.sent.find((s) => s.method === 'Page.startScreenRecording')?.params?.captureArea).toBe('browserWindow');
    await rec2.dispose();
    expect(cdp2.sent.some((s) => s.method === 'Page.stopScreenRecording')).toBe(true);
    expect(cdp2.detached).toBe(1);

    // 不支持原生录屏的旧 Chrome/Electron
    const cdp3 = fakeScreencastCdp({ unsupported: true });
    const { page: p3 } = pageWithCdp(() => cdp3);
    const rec3 = new ScreencastRecorder({ page: p3, pageId: 3, pathPolicy: policy });
    await expect(rec3.start({ filePath: out })).rejects.toMatchObject({ code: 'SCREENCAST_UNSUPPORTED' });
    expect(existsSync(out)).toBe(false);
    expect(rec3.isRecording).toBe(false);
  });

  it('非 .mp4 后缀与越界路径报参数/路径错误；dispose 中止活动录屏不卡死', async () => {
    const allowedDir = tempDir();
    const outsideDir = tempDir();
    const wrongExt = path.join(allowedDir, 'wrong.txt');
    const outside = path.join(outsideDir, 'syd-mp4-outside-probe.mp4');
    const policy = new PathPolicy({ cwd: allowedDir, tmpdir: allowedDir });
    const cdp = fakeScreencastCdp();
    const { page } = pageWithCdp(() => cdp);
    const rec = new ScreencastRecorder({ page, pageId: 9, pathPolicy: policy });
    await expect(rec.start({ filePath: wrongExt })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(rec.start({ filePath: outside })).rejects.toMatchObject({
      code: 'PATH_NOT_ALLOWED',
    });
    expect(existsSync(wrongExt)).toBe(false);
    expect(existsSync(outside)).toBe(false);
    await rec.start({});
    await rec.dispose();
    expect(cdp.detached).toBe(1);
    await expect(rec.stop()).rejects.toMatchObject({ code: 'SCREENCAST_NOT_RECORDING' });
    await expect(rec.start({})).rejects.toMatchObject({ code: 'PAGE_CLOSED' });
  });
});

describe('边界与取消/dispose 恢复测试', () => {
  it('IO.read 连续空块非 EOF 超过阈值中止并 IO.close；IO.close 带超时且不会永久挂起', async () => {
    const closed: unknown[] = [];
    const stalledCdp = {
      send: async (method: string, params?: unknown) => {
        if (method === 'IO.read') return { data: '', base64Encoded: false, eof: false };
        if (method === 'IO.close') {
          closed.push(params);
          return {};
        }
        return {};
      },
    } as unknown as CDPSession;
    await expect(readCdpStreamBuffer(stalledCdp, 's', { maxBytes: 1000 })).rejects.toMatchObject({ code: 'IO_READ_STALLED' });
    expect(closed).toHaveLength(1);

    const closeParams: unknown[] = [];
    const hangCloseCdp = {
      send: async (method: string, params?: unknown, opts?: { timeout?: number }) => {
        if (method === 'IO.close') {
          closeParams.push({ params, timeout: opts?.timeout });
          return new Promise(() => undefined);
        }
        return {};
      },
    } as unknown as CDPSession;
    vi.useFakeTimers();
    try {
      const p = closeCdpStream(hangCloseCdp, 'hang-handle');
      await vi.advanceTimersByTimeAsync(4_100);
      await expect(p).resolves.toBeUndefined();
      expect(closeParams).toEqual([{ params: { handle: 'hang-handle' }, timeout: 3_000 }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Trace 120s 安全时长上限到时后台 seal/stop，随后 stop 可取回且浏览器 owner 槽可复用', async () => {
    vi.useFakeTimers();
    const browserObj = {};
    try {
      const cdpFactory = (): CdpFake => {
        const f = makeCdp({
          'Tracing.end': () => {
            setTimeout(() => {
              f.emitter.emit('Tracing.tracingComplete', { stream: 'safe-stream', dataLossOccurred: false });
            }, 5);
            return {};
          },
          'IO.read': () => ({ data: '{"traceEvents":[]}', base64Encoded: false, eof: true }),
        });
        return f;
      };
      const { page } = pageWithCdp(cdpFactory, browserObj);
      const rec = new PerformanceTraceRecorder(page, 11);
      const st = await rec.start();
      expect(st.safetyLimitMs).toBe(MAX_TRACE_DURATION_MS);
      expect(rec.isRecording).toBe(true);

      await vi.advanceTimersByTimeAsync(MAX_TRACE_DURATION_MS + 100);
      expect(rec.isRecording).toBe(false);

      const stopped = await rec.stop();
      expect(stopped.sealedByTimeLimit).toBe(true);
      expect(stopped.rawBuffer.toString('utf8')).toBe('{"traceEvents":[]}');

      // owner 槽已释放，可立即再开新一轮录制
      const again = await rec.start();
      expect(again.recordingId).not.toBe(st.recordingId);
      await rec.dispose();
      expect(rec.isRecording).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Trace start 等待 CDP Tracing.start 时被取消或 dispose：清理本会话与占用槽，不把 active 留在后台', async () => {
    const sharedBrowser = {};
    for (const mode of ['abort', 'dispose'] as const) {
      let resolveStart!: () => void;
      let notifyCalled!: () => void;
      const startCalled = new Promise<void>((r) => { notifyCalled = r; });
      const startGate = new Promise<void>((r) => { resolveStart = r; });
      const f = makeCdp({
        'Tracing.start': async () => {
          notifyCalled();
          await startGate;
          return {};
        },
      });
      const { page } = pageWithCdp(() => f, sharedBrowser);
      const rec = new PerformanceTraceRecorder(page, 21);
      const ac = new AbortController();
      const pending = mode === 'abort' ? rec.start({ signal: ac.signal }) : rec.start();
      await startCalled;
      if (mode === 'abort') ac.abort(new Error('caller cancelled'));
      else await rec.dispose();
      resolveStart();
      await expect(pending).rejects.toBeTruthy();
      expect(rec.isRecording).toBe(false);
      expect(f.detached).toBe(1);
      expect(f.sent.filter((s) => s.method === 'Tracing.end')).toHaveLength(1);
      expect(f.sent.filter((s) => s.method === 'Tracing.start')).toHaveLength(1);

      // 同一浏览器占用槽已释放，新 recorder 能正常 start/stop
      const nextCdp = makeCdp({
        'Tracing.end': () => {
          queueMicrotask(() => nextCdp.emitter.emit('Tracing.tracingComplete', { stream: 'n1', dataLossOccurred: false }));
          return {};
        },
        'IO.read': () => ({ data: '{}', eof: true }),
      });
      const { page: p2 } = pageWithCdp(() => nextCdp, sharedBrowser);
      const recNext = new PerformanceTraceRecorder(p2, 22);
      await recNext.start();
      await recNext.stop();
      await recNext.dispose();
    }
  });

  it('Screencast 的 stoppedAtEpochMs 记发出 stop 的时刻而非 IO 读完之后；start 中途取消会停止本会话录屏', async () => {
    let clock = 1000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      let idx = 0;
      const cdp = makeCdp({
        'Page.startScreenRecording': () => ({ stream: 'vs-1' }),
        'Page.stopScreenRecording': () => ({ stream: 'vs-1' }),
        'IO.read': () => {
          idx += 1;
          clock = 999_999; // 模拟 IO 读取期间时钟前进很久
          return idx === 1
            ? { data: Buffer.from('ftyp').toString('base64'), base64Encoded: true, eof: false }
            : { data: 'tail', base64Encoded: false, eof: true };
        },
      });
      const { page } = pageWithCdp(() => cdp);
      const policy = new PathPolicy({ cwd: os.tmpdir(), tmpdir: os.tmpdir() });
      const rec = new ScreencastRecorder({ page, pageId: 3, pathPolicy: policy });
      await rec.start({});
      clock = 5000;
      const stopped = await rec.stop();
      expect(stopped.clock.stoppedAtEpochMs).toBe(5000);
      expect(stopped.clock.durationMs).toBe(4000);
      expect(stopped.clock.startedAtEpochMs).toBe(1000);
      void policy;
    } finally {
      nowSpy.mockRestore();
    }

    // start 等待 Page.startScreenRecording 时被取消：必须 stop 本会话录屏并 close stream、detach
    let resolveStart!: (v: { stream: string }) => void;
    let notifyStart!: () => void;
    const startedSignal = new Promise<void>((r) => { notifyStart = r; });
    const gate = new Promise<{ stream: string }>((r) => { resolveStart = r; });
    const cdp2 = makeCdp({
      'Page.startScreenRecording': async () => {
        notifyStart();
        return await gate;
      },
    });
    const { page: page2 } = pageWithCdp(() => cdp2);
    const rec2 = new ScreencastRecorder({
      page: page2,
      pageId: 4,
      pathPolicy: new PathPolicy({ cwd: os.tmpdir(), tmpdir: os.tmpdir() }),
    });
    const ac = new AbortController();
    const pending = rec2.start({}, { signal: ac.signal });
    await startedSignal;
    ac.abort(new Error('cancel during screencast start'));
    resolveStart({ stream: 'late-stream' });
    await expect(pending).rejects.toBeTruthy();
    expect(rec2.isRecording).toBe(false);
    expect(cdp2.sent.filter((s) => s.method === 'Page.stopScreenRecording')).toHaveLength(1);
    expect(cdp2.closedHandles).toContain('late-stream');
    expect(cdp2.detached).toBe(1);
    // 后续 dispose 不得重复发 stop 或重复 detach
    await rec2.dispose();
    expect(cdp2.sent.filter((s) => s.method === 'Page.stopScreenRecording')).toHaveLength(1);
    expect(cdp2.detached).toBe(1);
  });
});

describe('第三轮审查：CDP start 冲突/取消精确次数与 trace seal 收尾', () => {
  it('Tracing.start 内先 abort 再抛 already tracing / 直接抛冲突：绝不发 Tracing.end，序列只有 Tracing.start + detach，且释放 owner 槽', async () => {
    const sharedBrowser = {};
    // A. mock 在收到 Tracing.start 时先 ctrl.abort() 再 throw('already tracing')
    const ac = new AbortController();
    const fA = makeCdp({
      'Tracing.start': () => {
        ac.abort(new Error('abort inside Tracing.start'));
        throw new Error('already tracing');
      },
    });
    const { page: pA } = pageWithCdp(() => fA, sharedBrowser);
    const recA = new PerformanceTraceRecorder(pA, 31);
    await expect(recA.start({ signal: ac.signal })).rejects.toBeTruthy();
    expect(fA.sent.map((s) => s.method)).toEqual(['Tracing.start']);
    expect(fA.sent.filter((s) => s.method === 'Tracing.end')).toHaveLength(0);
    expect(fA.detached).toBe(1);
    expect(recA.isRecording).toBe(false);
    await recA.dispose();
    expect(fA.detached).toBe(1);

    // owner 槽未被污染：同浏览器新 recorder 可正常录制
    const fNext = makeCdp({
      'Tracing.end': () => {
        queueMicrotask(() => fNext.emitter.emit('Tracing.tracingComplete', { stream: 'ok-slot', dataLossOccurred: false }));
        return {};
      },
      'IO.read': () => ({ data: '{"traceEvents":[]}', eof: true }),
    });
    const { page: pNext } = pageWithCdp(() => fNext, sharedBrowser);
    const recNext = new PerformanceTraceRecorder(pNext, 32);
    await recNext.start();
    await recNext.stop();
    await recNext.dispose();

    // B. Tracing.start 直接拒绝冲突（非 abort）：映射 TRACE_CONFLICT，0 次 Tracing.end，1 次 detach
    const fB = makeCdp({
      'Tracing.start': () => {
        throw new Error('Tracing is already started');
      },
    });
    const { page: pB } = pageWithCdp(() => fB, {});
    const recB = new PerformanceTraceRecorder(pB, 33);
    await expect(recB.start()).rejects.toMatchObject({ code: 'TRACE_CONFLICT' });
    expect(fB.sent.map((s) => s.method)).toEqual(['Tracing.start']);
    expect(fB.detached).toBe(1);
    await recB.dispose();
  });

  it('MP4 startScreenRecording 冲突拒绝或 abort+throw：0 次 stopScreenRecording；start 后 dispose 取消：只发 1 次 stop 与 detach', async () => {
    const policy = new PathPolicy({ cwd: os.tmpdir(), tmpdir: os.tmpdir() });
    // A. startScreenRecording 先 abort 再抛 already recording：0 次 stop，0 次 IO.close，1 次 detach
    const acA = new AbortController();
    const cdpA = makeCdp({
      'Page.startScreenRecording': () => {
        acA.abort(new Error('abort in startScreenRecording'));
        throw new Error('already recording');
      },
    });
    const { page: pA } = pageWithCdp(() => cdpA);
    const recA = new ScreencastRecorder({ page: pA, pageId: 41, pathPolicy: policy });
    await expect(recA.start({}, { signal: acA.signal })).rejects.toBeTruthy();
    expect(cdpA.sent.map((s) => s.method)).toEqual(['Page.startScreenRecording']);
    expect(cdpA.detached).toBe(1);
    await recA.dispose();
    expect(cdpA.detached).toBe(1);

    // B. startScreenRecording 直接抛冲突（非 abort）：SCREENCAST_ALREADY_RECORDING，0 stop、1 detach
    const cdpB = makeCdp({
      'Page.startScreenRecording': () => {
        throw new Error('already recording');
      },
    });
    const { page: pB } = pageWithCdp(() => cdpB);
    const recB = new ScreencastRecorder({ page: pB, pageId: 42, pathPolicy: policy });
    await expect(recB.start({}, {})).rejects.toMatchObject({ code: 'SCREENCAST_ALREADY_RECORDING' });
    expect(cdpB.sent.map((s) => s.method)).toEqual(['Page.startScreenRecording']);
    expect(cdpB.detached).toBe(1);

    // C. startScreenRecording resolve 后 dispose：恰好 1 次 Page.stopScreenRecording、IO.close 与 detach
    let notifyStarted!: () => void;
    let releaseGate!: (v: { stream: string }) => void;
    const startedSignal = new Promise<void>((r) => { notifyStarted = r; });
    const gate = new Promise<{ stream: string }>((r) => { releaseGate = r; });
    const cdpC = makeCdp({
      'Page.startScreenRecording': async () => {
        notifyStarted();
        return await gate;
      },
      'Page.stopScreenRecording': () => ({ stream: 'gate-mp4-stream' }),
    });
    const { page: pC } = pageWithCdp(() => cdpC);
    const recC = new ScreencastRecorder({ page: pC, pageId: 43, pathPolicy: policy });
    const pending = recC.start({}, {});
    await startedSignal;
    const disposing = recC.dispose();
    releaseGate({ stream: 'gate-mp4-stream' });
    await Promise.allSettled([pending, disposing]);
    await expect(pending).rejects.toBeTruthy();
    expect(recC.isRecording).toBe(false);
    expect(cdpC.sent.filter((s) => s.method === 'Page.stopScreenRecording')).toHaveLength(1);
    expect(cdpC.closedHandles.filter((h) => h === 'gate-mp4-stream')).toHaveLength(1);
    expect(cdpC.detached).toBe(1);
  });

  it('安全时长 seal 仍在途时调用 stop()：await 后返回 sealedByTimeLimit:true 并清缓存，第二次 stop 报 TRACE_NOT_RECORDING', async () => {
    vi.useFakeTimers();
    try {
      const f = makeCdp({
        'Tracing.end': () => {
          setTimeout(() => {
            f.emitter.emit('Tracing.tracingComplete', { stream: 'seal-slow', dataLossOccurred: false });
          }, 80);
          return {};
        },
        'IO.read': () => ({ data: '{"traceEvents":[{"name":"seal"}]}', eof: true }),
      });
      const { page } = pageWithCdp(() => f, {});
      const rec = new PerformanceTraceRecorder(page, 51);
      await rec.start();
      // 触发 120s 安全 seal：Tracing.end 已发出但 tracingComplete 要 80ms 后才来
      await vi.advanceTimersByTimeAsync(MAX_TRACE_DURATION_MS);
      expect(rec.isRecording).toBe(false);
      expect(f.sent.filter((s) => s.method === 'Tracing.end')).toHaveLength(1);

      const duringSealStop = rec.stop();
      await vi.advanceTimersByTimeAsync(500);
      const res = await duringSealStop;
      expect(res.sealedByTimeLimit).toBe(true);
      expect(res.rawBuffer.toString('utf8')).toBe('{"traceEvents":[{"name":"seal"}]}');
      // 已取回并清除缓存：第二次 stop 不再重复返回上百 MiB 大对象，而是明确 TRACE_NOT_RECORDING
      await expect(rec.stop()).rejects.toMatchObject({ code: 'TRACE_NOT_RECORDING' });
      await rec.dispose();
      expect(f.detached).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('安全时长 seal 的自动 stop 失败：保留一次真实错误供 stop 取回（在途 attach 或事后 stop 均只给一次），其后报 TRACE_NOT_RECORDING', async () => {
    vi.useFakeTimers();
    try {
      const factory = () => {
        const f = makeCdp({
          'Tracing.end': () => {
            setTimeout(() => {
              f.emitter.emit('Tracing.tracingComplete', { stream: 'bad-stream', dataLossOccurred: false });
            }, 10);
            return {};
          },
          'IO.read': () => {
            throw new Error('disk stream read failure 42');
          },
        });
        return f;
      };

      const { page, all } = pageWithCdp(factory, {});
      const rec = new PerformanceTraceRecorder(page, 52);
      // 场景 1：seal 失败完成后再调 stop()
      await rec.start();
      await vi.advanceTimersByTimeAsync(MAX_TRACE_DURATION_MS + 300);
      await expect(rec.stop()).rejects.toThrow('disk stream read failure 42');
      await expect(rec.stop()).rejects.toMatchObject({ code: 'TRACE_NOT_RECORDING' });

      // 场景 2：seal 失败仍在途时调 stop() attach 等待
      await rec.start();
      await vi.advanceTimersByTimeAsync(MAX_TRACE_DURATION_MS);
      const attachedStop = rec.stop();
      const attachedAssertion = expect(attachedStop).rejects.toThrow('disk stream read failure 42');
      await vi.advanceTimersByTimeAsync(300);
      await attachedAssertion;
      await expect(rec.stop()).rejects.toMatchObject({ code: 'TRACE_NOT_RECORDING' });
      expect(all.length).toBe(2);
      await rec.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
