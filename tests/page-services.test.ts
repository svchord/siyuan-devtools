/** 页面子服务所有权/竞态回归：PageInteractions 句柄与按键释放、filechooser 失败接管、PageScreenshot 校验、TraceService 缓存清理。 */
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserContext, ElementHandle, Page } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultArtifactStore } from '../src/ArtifactStore.ts';
import { PageInteractions } from '../src/page/actions/PageInteractions.ts';
import { PageActionRunner } from '../src/page/actions/PageActionRunner.ts';
import { PageScreenshot } from '../src/page/recording/PageScreenshot.ts';
import { PerformanceTraceRecorder } from '../src/page/performance/PerformanceTraceRecorder.ts';
import { TraceService } from '../src/page/performance/TraceService.ts';
import { PerformanceInspector } from '../src/page/performance/PerformanceInspector.ts';
import { ElementResolver } from '../src/page/ElementResolver.ts';
import { SnapshotStore } from '../src/page/snapshot/SnapshotStore.ts';
import type { SnapshotBuildOptions } from '../src/page/snapshot/SnapshotBuilder.ts';
import type { TraceSummaryProjection } from '../src/page/performance/traceProjection.ts';
import { PathPolicy } from '../src/utils/path-policy.ts';

import { makeMcpPage } from './helpers/mcpPage.ts';
import { deferred } from './helpers/deferred.ts';

vi.mock('../src/page/performance/TraceAnalyzer.ts', () => ({
  analyzeTraceSummary: vi.fn(async () => ({ insightSets: [], insightSetsTruncated: false }) as unknown as TraceSummaryProjection),
  analyzeTraceInsight: vi.fn(async () => ({})),
  analyzeTraceCustomTrack: vi.fn(async () => ({ ok: true })),
}));

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'syd-page-svc-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeHandle(overrides: Record<string, unknown> = {}) {
  const dispose = vi.fn(async () => undefined);
  const handle = {
    boundingBox: vi.fn(async () => ({ x: 0, y: 0, width: 20, height: 20 })),
    dispose,
    ...overrides,
  };
  return { handle: handle as unknown as ElementHandle, dispose };
}

function selectorTarget(elementHandle: () => Promise<ElementHandle | null>) {
  return {
    kind: 'selector' as const,
    selector: '.t',
    label: '.t',
    locator: { elementHandle, dragTo: vi.fn(async () => undefined) },
  };
}

function snapshotTarget(handle: ElementHandle) {
  return { kind: 'snapshot' as const, uid: 'u-1', label: 'u1', handle };
}

function makeInteractions(overrides: {
  resolveTarget: (t: unknown) => Promise<unknown>;
  pageExtras?: Record<string, unknown>;
}, buildSnapshot?: (options: SnapshotBuildOptions) => Promise<{ text: string; count: number; truncated: boolean }>) {
  const emitter = new EventEmitter();
  const page = Object.assign(emitter, {
    mainFrame: () => ({}),
    keyboard: { press: vi.fn(async () => undefined), type: vi.fn(async () => undefined) },
    mouse: { move: vi.fn(async () => undefined), down: vi.fn(async () => undefined), up: vi.fn(async () => undefined) },
    ...overrides.pageExtras,
  });
  const resolver = { resolveTarget: vi.fn(overrides.resolveTarget) } as unknown as ElementResolver;
  const actionRunner = new PageActionRunner(page as unknown as Page, { waitForDomStable: async () => undefined });
  const dir = makeTempDir();
  const interactions = new PageInteractions({
    page: page as unknown as Page,
    resolver,
    actionRunner,
    pathPolicy: new PathPolicy({ cwd: dir, tmpdir: dir, allowUnrestrictedPaths: true }),
    buildSnapshot: buildSnapshot ?? (async () => ({ text: '', count: 0, truncated: false })),
  });
  return { interactions, page, dir };
}

describe('PageInteractions 句柄与事件所有权', () => {
  it('drag 混合目标句柄为 null 时释放已获取的临时 selector 句柄，不碰借用快照句柄', async () => {
    const borrowed = fakeHandle();
    // from 为快照（借用句柄），to 为 selector 但句柄为 null：借用句柄不 dispose。
    const { interactions: mixedInteractions } = makeInteractions({
      resolveTarget: async (t) =>
        (t as { uid?: string }).uid
          ? snapshotTarget(borrowed.handle)
          : { kind: 'selector', selector: '.t', label: '.t', locator: { elementHandle: async () => null } },
    });
    await expect(mixedInteractions.drag({ from: { uid: 'u-1' }, to: { selector: '.t' } })).rejects.toMatchObject({ code: 'STALE_UID' });
    expect(borrowed.dispose).not.toHaveBeenCalled();

    // from 为 selector（拿到临时句柄），to 为快照但快照句柄缺失返回 null：from 临时句柄必须释放。
    const from2 = fakeHandle();
    const { interactions } = makeInteractions({
      resolveTarget: async (t) =>
        (t as { uid?: string }).uid
          ? { kind: 'snapshot', uid: 'u-1', handle: null, label: 'u1' }
          : selectorTarget(async () => from2.handle),
    });
    const res = await interactions.drag({ from: { selector: '.a' }, to: { uid: 'u-1' } }).catch((e: unknown) => e);
    expect(res).toMatchObject({ code: 'STALE_UID' });
    expect(from2.dispose).toHaveBeenCalledTimes(1);
  });

  it('drag from 临时句柄缺失但借用快照句柄存在时抛 STALE_UID 且不释放快照句柄', async () => {
    const borrowed = fakeHandle();
    const { interactions } = makeInteractions({
      resolveTarget: async (t) =>
        (t as { selector?: string }).selector
          ? selectorTarget(async () => null)
          : snapshotTarget(borrowed.handle),
    });
    await expect(interactions.drag({ from: { selector: '.a' }, to: { uid: 'u-1' } })).rejects.toMatchObject({ code: 'STALE_UID' });
    expect(borrowed.dispose).not.toHaveBeenCalled();
  });

  it('drag mouse.down 后中途失败：尽力 mouse.up 且不覆盖原始错误，临时句柄释放、快照句柄保留', async () => {
    const from = fakeHandle();
    const borrowed = fakeHandle();
    const originalError = new Error('move interrupted');
    const mouseUp = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('mouse.up cleanup failed'));
    const move = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(originalError);
    const mouseDown = vi.fn(async () => undefined);
    const { interactions } = makeInteractions({
      resolveTarget: async (t) =>
        (t as { uid?: string }).uid ? snapshotTarget(borrowed.handle) : selectorTarget(async () => from.handle),
      pageExtras: { mouse: { move, down: mouseDown, up: mouseUp } },
    });

    await expect(
      interactions.drag({ from: { selector: '.a' }, to: { uid: 'u-1' } })
    ).rejects.toBe(originalError);
    expect(mouseDown).toHaveBeenCalledTimes(1);
    // 第一次业务 mouse.up 不执行（move 失败），失败后的清理 mouse.up 执行且其错误被吞掉不覆盖原始错误。
    expect(mouseUp).toHaveBeenCalledTimes(1);
    expect(from.dispose).toHaveBeenCalledTimes(1);
    expect(borrowed.dispose).not.toHaveBeenCalled();
  });

  it('upload_file filechooser 等待在 click 未返回前先 reject 也不产生 unhandledRejection', async () => {
    const dir = makeTempDir();
    const filePath = path.join(dir, 'upload.txt');
    writeFileSync(filePath, 'hello');
    const chooserFailure = new Error('filechooser timeout');
    const clickGate = deferred<void>();
    const clickStarted = deferred<void>();
    let clickEntered = false;
    const clickError = new Error('click failed later');
    const locator = {
      evaluate: vi.fn(async () => false), // 非 input[type=file] -> filechooser 分支
      click: vi.fn(() => {
        clickEntered = true;
        clickStarted.resolve();
        return clickGate.promise;
      }),
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown) => unhandled.push(r);
    process.on('unhandledRejection', onUnhandled);
    try {
      const { interactions } = makeInteractions({
        resolveTarget: async () => ({ kind: 'selector', selector: '.up', label: '.up', locator }),
        pageExtras: { waitForEvent: vi.fn(() => Promise.reject(chooserFailure)) },
      });
      // chooser 立即 reject，uploadFile 的成功/失败 Promise 立即接管。
      const pending = interactions.uploadFile({ selector: '.up', files: [filePath], timeout: 5000 });
      const observed = pending.then(
        () => null,
        (err: unknown) => err
      );
      // 明确等进入 click；若 uploadFile 提前结束则由已接管的 observed 分支立刻报错，不盲等固定轮数。
      await Promise.race([
        clickStarted.promise,
        observed.then((earlyErr) => {
          throw earlyErr ?? new Error('uploadFile 在进入 click 前意外提前成功结束');
        }),
      ]);
      // 跨一次 macrotask 让 Node 报告可能的未处理 chooser 拒绝；此时 click 仍挂在 gate 上。
      await new Promise((r) => setImmediate(r));
      expect(clickEntered).toBe(true);
      expect(unhandled).toEqual([]);

      clickGate.reject(clickError);
      const err = await observed;
      expect(err).toBe(clickError);
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('动作后附带快照把 signal 传给 buildSnapshot 且等待其完成后返回', async () => {
    const buildSpy = vi.fn(async () => ({ text: '[uid=1_1]', count: 1, truncated: false }));
    const { interactions } = makeInteractions(
      {
        resolveTarget: async () => ({
          kind: 'snapshot',
          uid: '1_1',
          label: '1_1',
          handle: { click: vi.fn(async () => undefined) } as unknown as ElementHandle,
        }),
      },
      buildSpy
    );
    const controller = new AbortController();
    const result = await interactions.click({ uid: '1_1', includeSnapshot: true }, { signal: controller.signal });
    expect(result).toMatchObject({ ok: true, snapshotCount: 1 });
    expect(buildSpy).toHaveBeenCalledTimes(1);
    expect(buildSpy).toHaveBeenCalledWith({ skipSettle: true, signal: controller.signal });
  });

  it('upload_file click 成功但 chooser 失败时原错误仍传播给调用方', async () => {
    const dir = makeTempDir();
    const filePath = path.join(dir, 'upload.txt');
    writeFileSync(filePath, 'hello');
    const chooserFailure = new Error('filechooser timeout');
    const locator = { evaluate: vi.fn(async () => false), click: vi.fn(async () => undefined) };
    const { interactions } = makeInteractions({
      resolveTarget: async () => ({ kind: 'selector', selector: '.up', label: '.up', locator }),
      pageExtras: { waitForEvent: vi.fn(() => Promise.reject(chooserFailure)) },
    });
    await expect(interactions.uploadFile({ selector: '.up', files: [filePath] })).rejects.toBe(chooserFailure);
  });
});

describe('PageScreenshot 目标校验', () => {
  it('显式纯空白 selector 报 INVALID_TARGET 而不是当作整页截图', async () => {
    const screenshot = vi.fn(async () => Buffer.from([1, 2, 3]));
    const emitter = new EventEmitter();
    const page = Object.assign(emitter, {
      mainFrame: () => ({}),
      evaluate: vi.fn(async () => undefined),
    });
    // 用真实 ElementResolver（内部走真实 normalizeTargetSpec）：空白 selector 必须报错而非落入整页分支。
    const resolver = new ElementResolver(page as unknown as Page, new SnapshotStore());
    const dir = makeTempDir();
    const service = new PageScreenshot({
      page: page as unknown as Page,
      driver: { screenshot },
      resolver,
      pathPolicy: new PathPolicy({ cwd: dir, tmpdir: dir, allowUnrestrictedPaths: true }),
      waitForDomStable: async () => undefined,
    });
    await expect(service.take({ selector: '   ' })).rejects.toMatchObject({ code: 'INVALID_TARGET' });
    expect(screenshot).not.toHaveBeenCalled();
  });
});

describe('TraceService 缓存与 dispose 竞态', () => {
  function fakeRecorder(overrides: Record<string, unknown> = {}): PerformanceTraceRecorder {
    return {
      start: vi.fn(async () => ({ recordingId: 'rec-1', startedAtEpochMs: Date.now(), safetyLimitMs: 120_000 })),
      stop: vi.fn(async () => ({
        recordingId: 'rec-1',
        rawBuffer: Buffer.from('{"traceEvents":[]}'),
        durationMs: 10,
        startedAtEpochMs: Date.now(),
        dataLossOccurred: false,
        traceFormat: 'json',
        traceEventCategoryCount: 1,
      })),
      abort: vi.fn(async () => undefined),
      dispose: vi.fn(async () => undefined),
      ...overrides,
    } as unknown as PerformanceTraceRecorder;
  }

  it('recorder.dispose 抛错时仍在 finally 删除 trace-cache 副本并清理状态', async () => {
    const dir = makeTempDir();
    const outPath = path.join(dir, 'export.json.gz');
    const cacheFile = path.join(dir, 'managed-cache.json.gz');
    const originalSave = defaultArtifactStore.saveBuffer.bind(defaultArtifactStore);
    let cacheCount = 0;
    vi.spyOn(defaultArtifactStore, 'saveBuffer').mockImplementation(async (buf, opts) => {
      if (opts.prefix !== 'trace-cache') return originalSave(buf, opts);
      cacheCount += 1;
      writeFileSync(cacheFile, buf);
      return { filePath: cacheFile, bytes: buf.length };
    });
    const disposeError = new Error('recorder dispose failed');
    const service = new TraceService({
      page: { isClosed: () => false } as unknown as Page,
      context: {} as BrowserContext,
      pageId: 5,
      pathPolicy: new PathPolicy({ cwd: dir, tmpdir: dir, allowUnrestrictedPaths: true }),
      reload: async () => undefined,
      recorder: fakeRecorder({ dispose: vi.fn(async () => { throw disposeError; }) }),
    });

    await service.start({ filePath: outPath }, {});
    // stop 后 summary 用假 worker 快速返回；直接 stop 成功写入 cache。
    const stopped = await service.stop({ filePath: outPath }, {});
    expect(stopped.filePath).toBe(outPath);
    expect(cacheCount).toBe(1);
    expect(existsSync(cacheFile)).toBe(true);

    await expect(service.dispose()).rejects.toBe(disposeError);
    expect(existsSync(cacheFile)).toBe(false);
    expect(existsSync(outPath), '用户自选导出文件不被删除').toBe(true);
    await expect(service.analyzeCustomTrack({ trackName: 'x' })).rejects.toMatchObject({ code: 'TRACE_NOT_FOUND' });
  });

  it('dispose 期间仍在在途保存的 trace-cache 不会在完成后重新挂回或泄漏文件', async () => {
    const dir = makeTempDir();
    const outPath = path.join(dir, 'export.json.gz');
    const lateCacheFile = path.join(dir, 'late-cache.json.gz');
    let notifySaveStarted!: () => void;
    const saveStarted = new Promise<void>((resolve) => {
      notifySaveStarted = resolve;
    });
    const saveGate = deferred<{ filePath: string; bytes: number }>();
    const originalSave = defaultArtifactStore.saveBuffer.bind(defaultArtifactStore);
    vi.spyOn(defaultArtifactStore, 'saveBuffer').mockImplementation(async (buf, opts) => {
      if (opts.prefix !== 'trace-cache') return originalSave(buf, opts);
      notifySaveStarted();
      return await saveGate.promise;
    });

    const recorder = fakeRecorder();
    const service = new TraceService({
      page: { isClosed: () => false } as unknown as Page,
      context: {} as BrowserContext,
      pageId: 6,
      pathPolicy: new PathPolicy({ cwd: dir, tmpdir: dir, allowUnrestrictedPaths: true }),
      reload: async () => undefined,
      recorder,
    });

    await service.start({ filePath: outPath }, {});
    const stopping = service.stop({}, {}).then(
      (v) => ({ ok: true as const, v }),
      (err: unknown) => ({ ok: false as const, err })
    );
    await saveStarted;
    // 在 saveBuffer 尚未返回时执行 dispose（recorder.dispose 正常完成）。
    await service.dispose();
    expect(recorder.dispose).toHaveBeenCalledTimes(1);

    // 此刻 saveBuffer 才真正写出文件并返回：TraceService 必须立即回收它且抛 PAGE_CLOSED。
    writeFileSync(lateCacheFile, 'late');
    saveGate.resolve({ filePath: lateCacheFile, bytes: 4 });
    const result = await stopping;
    expect(result.ok).toBe(false);
    if (!result.ok) expect((result.err as { code?: string }).code).toBe('PAGE_CLOSED');
    expect(existsSync(lateCacheFile)).toBe(false);
    await expect(service.analyzeCustomTrack({ trackName: 'x' })).rejects.toMatchObject({ code: 'TRACE_NOT_FOUND' });
  });

  it('McpPage.dispose 在某子服务 dispose 失败时仍清理其余资源并保留首个失败', async () => {
    const emitter = new EventEmitter();
    const cdp = { send: vi.fn(async () => ({})), detach: vi.fn(async () => undefined) };
    const page = Object.assign(emitter, {
      url: () => 'http://127.0.0.1/page',
      mainFrame: () => ({}),
      isClosed: () => false,
      evaluate: vi.fn(async () => ({})),
      context: () => ({ newCDPSession: async () => cdp }),
      off: emitter.off.bind(emitter),
      on: emitter.on.bind(emitter),
    });
    const firstError = new Error('perf inspector dispose failed');
    const perfSpy = vi.spyOn(PerformanceInspector.prototype, 'dispose');
    perfSpy.mockRejectedValueOnce(firstError);
    const mcpPage = makeMcpPage(page as unknown as Page, {
    id: 9,
    context: { newCDPSession: async () => cdp } as unknown as BrowserContext,
    contextKey: null,
    target: 'browser',
    electronMode: null,
    frontend: 'app',
    viewport: { width: 1280, height: 800 },
    device: null,
    deviceProfile: null,
    allowInsecure: false,
  });
    // 后续 off('load') 再抛一个次要错误，验证既不中断其余清理也不覆盖首个重要失败。
    const realOff = page.off.bind(page);
    const offSpy = vi.spyOn(page, 'off').mockImplementation(((event: string, listener: (...args: unknown[]) => void) => {
      if (event === 'load') throw new Error('secondary off failure');
      return realOff(event, listener);
    }) as typeof page.off);
    const outcome = await mcpPage.dispose().then(
      () => ({ rejected: false as const, err: null as unknown }),
      (err: unknown) => ({ rejected: true as const, err })
    );
    expect(outcome.rejected).toBe(true);
    expect(outcome.err).toBe(firstError);
    expect(offSpy).toHaveBeenCalledWith('close', expect.any(Function));
    expect(page.listenerCount('framenavigated')).toBe(0);
    expect(page.listenerCount('close')).toBe(0);
    await expect(mcpPage.dispose()).rejects.toBe(firstError);
  });

  it('McpPage.dispose 对 falsy 首个异常（throw 0）与各监听器/invalidate 独立隔离，继续清理 driver', async () => {
    const emitter = new EventEmitter();
    const cdp = { send: vi.fn(async () => ({})), detach: vi.fn(async () => undefined) };
    const page = Object.assign(emitter, {
      url: () => 'http://127.0.0.1/page',
      mainFrame: () => ({}),
      isClosed: () => false,
      evaluate: vi.fn(async () => ({})),
      context: () => ({ newCDPSession: async () => cdp }),
    });
    const mcpPage = makeMcpPage(page as unknown as Page, {
    id: 10,
    context: { newCDPSession: async () => cdp } as unknown as BrowserContext,
    contextKey: null,
    target: 'browser',
    electronMode: null,
    frontend: 'app',
    viewport: { width: 1280, height: 800 },
    device: null,
    deviceProfile: null,
    allowInsecure: false,
  });
    const realOff = emitter.off.bind(emitter);
    const offSpy = vi.fn((event: string, listener: (...args: never[]) => void) => {
      if (event === 'framenavigated') throw 0;
      return realOff(event, listener as (...a: unknown[]) => void);
    });
    page.off = offSpy as unknown as typeof page.off;
    const invalidateSpy = vi.spyOn(SnapshotStore.prototype, 'invalidate').mockImplementation(() => {
      throw new Error('invalidate failed later');
    });

    const outcome = await mcpPage.dispose().then(
      () => ({ rejected: false as const, err: undefined as unknown }),
      (err: unknown) => ({ rejected: true as const, err })
    );
    expect(outcome.rejected).toBe(true);
    expect(outcome.err).toBe(0);
    expect(offSpy.mock.calls.map((c) => c[0])).toEqual(expect.arrayContaining(['framenavigated', 'load', 'close']));
    expect(page.listenerCount('load')).toBe(0);
    expect(page.listenerCount('close')).toBe(0);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    await expect(mcpPage.dispose()).rejects.toBe(0);
  });
});
