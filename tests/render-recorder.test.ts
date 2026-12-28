/** RenderRecorder 状态机、串行会话与历史一致性、快速/短时长自动冻结尾段、导航/dispose 立即停止截图、限额与清理。 */
import { EventEmitter } from 'node:events';
import { gunzipSync } from 'node:zlib';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BrowserContext, CDPSession, ElementHandle, JSHandle, Page } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultArtifactStore } from '../src/ArtifactStore.ts';
import { RenderRecorder } from '../src/page/rendering/RenderRecorder.ts';
import { RenderVisualFrames, MAX_VISUAL_BYTES } from '../src/page/rendering/RenderScreenshots.ts';
import type { ElementResolver } from '../src/page/ElementResolver.ts';
import type { RenderFrameRecord } from '../src/page-scripts/rendering.ts';
import { PathPolicy } from '../src/utils/path-policy.ts';

function makeBox(left: number, top: number, width: number, height: number) {
  return { x: left, y: top, width, height, top, left, right: left + width, bottom: top + height };
}

function sampleFrame(tMs: number, cutBottom: number, selector = 'div#clip'): RenderFrameRecord {
  return {
    tMs,
    source: 'raf',
    samples: [
      {
        state: 'present',
        targetIndex: 0,
        matchCount: 1,
        tMs,
        nodeId: 1,
        visible: true,
        boundingBox: makeBox(10, 10, 100, 60),
        intersectionRatio: cutBottom > 0 ? 0.5 : 1,
        clippedEdges: { top: 0, right: 0, bottom: cutBottom, left: 0 },
        visibilityReasons: [],
        clippingAncestors:
          cutBottom > 0
            ? [
                {
                  nodeId: 50,
                  selector,
                  depth: 0,
                  property: 'overflow',
                  value: 'hidden',
                  reasons: ['overflow-y:hidden'],
                  overflowX: 'visible',
                  overflowY: 'hidden',
                  contain: 'none',
                  clipBox: makeBox(0, 0, 100, 60),
                  clippedEdges: { top: 0, right: 0, bottom: cutBottom, left: 0 },
                  active: true,
                  borderRadius: '0px',
                  approxTransform: false,
                },
              ]
            : [],
      },
    ],
  };
}

function setupWorld(
  opts: {
    probeCounts?: number[];
    probeError?: string | null;
    initialFrames?: RenderFrameRecord[];
    pullDelayMs?: number;
    maxDurationMsForFake?: number;
    bufferedMarkers?: Array<{ type: string; tMs: number; target?: string }>;
    bufferedAnimEvents?: Array<{ type: string; tMs: number; targetIndex: number; animation: Record<string, unknown> }>;
    freezeError?: string;
    screencastTimestampOffsetMs?: number | null;
    startScreencastDelayMs?: number;
    initFrozenReason?: string;
    onCdpSend?: (method: string, pageEmitter: EventEmitter, mainFrameObj: object, cdpEmitter?: EventEmitter) => void;
  } = {}
) {
  const world = {
    pulls: 0,
    freezes: [] as string[],
    stops: [] as string[],
    sessionDisposed: 0,
    engineDisposed: 0,
    bufferedFrames: [...(opts.initialFrames ?? [])],
    bufferedMarkers: [...(opts.bufferedMarkers ?? [])],
    bufferedAnimEvents: [...(opts.bufferedAnimEvents ?? [])],
    lastCurrentTMs: opts.initialFrames?.length ? opts.initialFrames[opts.initialFrames.length - 1]!.tMs : 0,
    snapshotHandleDispose: vi.fn(),
    activeEvals: 0,
    maxActiveEvals: 0,
    evaluateCalls: 0,
  };
  const maxDur = opts.maxDurationMsForFake ?? 15_000;
  let frozen = Boolean(opts.initFrozenReason);
  let finished = false;
  let frozenTMs: number | null = frozen ? world.lastCurrentTMs : null;
  let lastReason: string | null = opts.initFrozenReason ?? null;

  const mainFrameObj = { id: 'main-frame' };
  const pageEmitter = new EventEmitter();
  const cdpSessions: Array<{ emitter: EventEmitter; sent: Array<{ method: string; params?: unknown }>; detach: ReturnType<typeof vi.fn> }> = [];

  const pullInner = () => {
    const frames = world.bufferedFrames.splice(0);
    const markers = world.bufferedMarkers.splice(0);
    const animationEvents = world.bufferedAnimEvents.splice(0);
    world.lastCurrentTMs = Math.max(
      world.lastCurrentTMs,
      ...frames.map((f) => f.tMs),
      ...markers.map((m) => m.tMs),
      ...animationEvents.map((e) => e.tMs),
      0
    );
    return {
      frames,
      markers,
      animationEvents,
      currentTMs: frozen && frozenTMs !== null ? frozenTMs : world.lastCurrentTMs,
      frozen,
      frozenTMs,
      timeOrigin: 1_700_000_000_000,
      startPerfNow: 1000,
      truncated: false,
      truncationReasons: [],
      finished,
      stopReason: lastReason,
      collectedFrames: world.pulls,
      collectedSamples: frames.length,
    };
  };
  const freezeInner = (reason: string) => {
    if (!frozen) {
      frozen = true;
      lastReason = reason;
      frozenTMs = reason === 'max_duration' ? Math.min(maxDur, Math.max(0, world.lastCurrentTMs)) : world.lastCurrentTMs;
    }
  };

  const sessionObj = {
    async pull() {
      world.pulls += 1;
      if (opts.pullDelayMs) await new Promise((r) => setTimeout(r, opts.pullDelayMs));
      return pullInner();
    },
    async freeze(reason: string) {
      world.freezes.push(reason);
      if (opts.freezeError) throw new Error(opts.freezeError);
      if (opts.pullDelayMs) await new Promise((r) => setTimeout(r, opts.pullDelayMs));
      freezeInner(reason);
      return pullInner();
    },
    async stop(reason: string) {
      world.stops.push(reason);
      freezeInner(reason);
      finished = true;
      return pullInner();
    },
  };

  const sessionHandle = {
    evaluate: async <Args extends unknown[]>(fn: (s: typeof sessionObj, ...rest: Args) => unknown, ...args: Args): Promise<unknown> => {
      world.evaluateCalls += 1;
      world.activeEvals += 1;
      world.maxActiveEvals = Math.max(world.maxActiveEvals, world.activeEvals);
      try {
        return await fn(sessionObj, ...args);
      } finally {
        world.activeEvals -= 1;
      }
    },
    dispose: async () => {
      world.sessionDisposed += 1;
    },
  } as unknown as JSHandle;

  const engineHandle = {
    evaluate: async () => {
      if (opts.probeError) return [{ index: 0, label: 'probe', count: 0, error: opts.probeError }];
      return (opts.probeCounts ?? [1]).map((count, index) => ({ index, label: `t${index}`, count, error: null }));
    },
    evaluateHandle: async () => sessionHandle,
    dispose: async () => {
      world.engineDisposed += 1;
    },
  } as unknown as JSHandle;

  const context = {
    browser: () => null,
    newCDPSession: async () => {
      const emitter = new EventEmitter();
      const sent: Array<{ method: string; params?: unknown }> = [];
      const detach = vi.fn(async () => undefined);
      const cdp = Object.assign(emitter, {
        send: async (method: string, params?: Record<string, unknown>) => {
          sent.push({ method, params });
          opts.onCdpSend?.(method, pageEmitter, mainFrameObj, emitter);
          if (method === 'Page.startScreencast') {
            if (opts.startScreencastDelayMs) await new Promise((r) => setTimeout(r, opts.startScreencastDelayMs));
            if (opts.screencastTimestampOffsetMs !== null) {
              const tsMs = 1_700_000_001_000 + (opts.screencastTimestampOffsetMs === undefined ? 10 : opts.screencastTimestampOffsetMs);
              queueMicrotask(() => {
                emitter.emit('Page.screencastFrame', {
                  sessionId: 11,
                  data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'),
                  metadata: { timestamp: tsMs / 1000 },
                });
              });
            }
            return {};
          }
          return {};
        },
        detach,
      });
      cdpSessions.push({ emitter, sent, detach });
      return cdp as unknown as CDPSession;
    },
  };

  const page = Object.assign(pageEmitter, {
    context: () => context as unknown as BrowserContext,
    mainFrame: () => mainFrameObj,
    url: () => 'http://127.0.0.1/page',
    isClosed: () => false,
    evaluate: vi.fn(async () => {
      throw new Error('不应调用 page.evaluate 还原历史');
    }),
    evaluateHandle: vi.fn(async () => engineHandle),
  });

  const snapshotHandle = { dispose: world.snapshotHandleDispose } as unknown as ElementHandle;
  const resolver = {
    getSnapshotEntry: vi.fn(async (uid: string) => {
      if (uid === 'stale-uid') throw Object.assign(new Error('uid 不存在或快照已过期'), { code: 'STALE_UID' });
      return { handle: snapshotHandle };
    }),
  } as unknown as ElementResolver;

  const policy = new PathPolicy({ cwd: os.tmpdir(), tmpdir: os.tmpdir() });
  const recorder = new RenderRecorder({
    page: page as unknown as Page,
    pageId: 3,
    resolver,
    pathPolicy: policy,
  });
  return { recorder, world, page, engineHandle, sessionHandle, mainFrameObj, cdpSessions };
}

const cleanFiles: string[] = [];
function trackFile(p: string): string {
  if (p && existsSync(p) && !cleanFiles.includes(p)) cleanFiles.push(p);
  return p;
}

function trackVisualFiles(screenshots: unknown): void {
  if (!screenshots || typeof screenshots !== 'object') return;
  const s = screenshots as { indexFilePath?: string | null; frames?: Array<{ filePath?: string }> };
  for (const f of s.frames ?? []) if (f.filePath) trackFile(f.filePath);
  if (s.indexFilePath) {
    trackFile(s.indexFilePath);
    try {
      const idx = JSON.parse(readFileSync(s.indexFilePath, 'utf8')) as { frames?: Array<{ filePath?: string }> };
      for (const f of idx.frames ?? []) if (f.filePath) trackFile(f.filePath);
    } catch {
      // 索引已不存在或不可读时忽略
    }
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const f of cleanFiles.splice(0)) {
    try {
      rmSync(f, { force: true });
    } catch {
      // ignore
    }
  }
});

describe('RenderRecorder 状态与错误码', () => {
  it('参数边界、选择器预校验、重复 start、无 active stop、未知/跨页 recordingId', async () => {
    const { recorder } = setupWorld({ probeCounts: [0] });
    await expect(recorder.start({ targets: [] })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(recorder.start({ targets: Array.from({ length: 9 }, (_, i) => ({ selector: `.t${i}` })) })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(recorder.start({ targets: [{ selector: '.a' }], maxDuration: 70_000 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    const started = await recorder.start({ targets: [{ selector: '.b3-menu' }] });
    expect(started.recording).toBe(true);
    await expect(recorder.start({ targets: [{ selector: '.other' }] })).rejects.toMatchObject({ code: 'RENDER_ALREADY_RECORDING' });
    const recId = String(started.recordingId);

    const otherWorld = setupWorld();
    try {
      await expect(otherWorld.recorder.getFrame({ recordingId: recId, timeMs: 0 })).rejects.toMatchObject({ code: 'RECORDING_NOT_FOUND' });
      await expect(otherWorld.recorder.stop({ recordingId: recId })).rejects.toMatchObject({ code: 'RECORDING_NOT_FOUND' });
      await expect(otherWorld.recorder.stop({})).rejects.toMatchObject({ code: 'RENDER_NOT_RECORDING' });
    } finally {
      await otherWorld.recorder.dispose();
    }

    const stopped = await recorder.stop({});
    trackFile(String(stopped.samplesFilePath));
    expect(stopped.recording).toBe(false);
    await expect(recorder.stop({})).rejects.toMatchObject({ code: 'RENDER_NOT_RECORDING' });
    const again = await recorder.stop({ recordingId: recId });
    expect(again.alreadyStopped).toBe(true);
    expect(again.samplesFilePath).toBe(stopped.samplesFilePath);
    await expect(recorder.getFrame({ recordingId: 'rec-unknown-123', timeMs: 0 })).rejects.toMatchObject({ code: 'RECORDING_NOT_FOUND' });
    await recorder.dispose();

    const badSelector = setupWorld({ probeError: 'bad css syntax' });
    await expect(badSelector.recorder.start({ targets: [{ selector: '!!!' }] })).rejects.toMatchObject({ code: 'INVALID_SELECTOR' });
    expect(badSelector.world.engineDisposed).toBe(1);
    await badSelector.recorder.dispose();

    const ambiguous = setupWorld({ probeCounts: [2] });
    await expect(ambiguous.recorder.start({ targets: [{ selector: '.x' }] })).rejects.toMatchObject({ code: 'SELECTION_AMBIGUOUS' });
    await ambiguous.recorder.dispose();

    const stale = setupWorld();
    await expect(stale.recorder.start({ targets: [{ uid: 'stale-uid' }] })).rejects.toMatchObject({ code: 'STALE_UID' });
    await stale.recorder.dispose();
  });

  it('历史帧在 DOM 改变后仍返回录制期证据，归档为全量事件而 MCP 为紧凑预览', async () => {
    const frames = [sampleFrame(0, 0), sampleFrame(50, 30), sampleFrame(100, 0)];
    const { recorder, world } = setupWorld({ initialFrames: frames });
    const started = await recorder.start({ targets: [{ selector: '.b3-menu' }] });
    const recId = String(started.recordingId);
    const stopped = await recorder.stop({});
    trackFile(String(stopped.samplesFilePath));
    const clip = (stopped.events as Array<Record<string, unknown>>).find((e) => e.type === 'clipping')!;
    expect(clip).toMatchObject({ edge: 'bottom', maxClippedPx: 30, peakMs: 50, startMs: 50, endMs: 50 });
    expect(clip.suspectedAncestor).toMatchObject({ selector: 'div#clip', property: 'overflow' });

    const gzBuf = readFileSync(String(stopped.samplesFilePath));
    expect(gzBuf[0]).toBe(0x1f);
    const unzipped = JSON.parse(gunzipSync(gzBuf).toString('utf8')) as { frames: unknown[]; summary: { events: unknown[]; eventsTruncated: boolean; eventsTotal: number } };
    expect(unzipped.frames).toHaveLength(3);
    expect(unzipped.summary.eventsTruncated).toBe(false);
    expect(unzipped.summary.events.length).toBe(unzipped.summary.eventsTotal);

    // 冻结时已释放句柄；stop 只归档不再碰会话；查询已结束录制只读 Node 内存
    expect(world.sessionDisposed).toBe(1);
    expect(world.engineDisposed).toBe(1);
    const callsAfterStop = world.evaluateCalls;
    const f = await recorder.getFrame({ recordingId: recId, timeMs: 50 });
    expect(world.evaluateCalls).toBe(callsAfterStop);
    const target = (f.targets as Array<Record<string, unknown>>)[0]!;
    expect(target.actualTimeMs).toBe(50);
    expect(((target.sample as { clippedEdges: { bottom: number } }).clippedEdges).bottom).toBe(30);

    await expect(recorder.getFrame({ recordingId: recId, timeMs: 999_999 })).rejects.toMatchObject({ code: 'RENDER_TIME_OUT_OF_RANGE' });
    await expect(recorder.getFrame({ recordingId: recId, timeMs: -5 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await recorder.dispose();
  });

  it('短于 350ms 的自动冻结也保留尾段样本，冻结即释放句柄且随后 stop 只归档', async () => {
    const w = setupWorld();
    // 模拟页面闭包持续采集（每 15ms 推一帧到未拉取缓冲，模拟页面内尚未被 Node pull 的样本）
    const producer = setInterval(() => {
      if (w.recorder.isRecording) {
        const t = Date.now() - startWall;
        w.world.bufferedFrames.push(sampleFrame(t, t > 40 ? 20 : 0));
        w.world.lastCurrentTMs = t;
      }
    }, 15);
    const startWall = Date.now();
    const started = await w.recorder.start({ targets: [{ selector: '#moving' }], maxDuration: 120 });
    const recId = String(started.recordingId);

    // 不做任何 stop/getFrame 调用，等 maxDuration 自动冻结
    await vi.waitFor(() => expect(w.recorder.isRecording).toBe(false), { timeout: 2000, interval: 20 });
    clearInterval(producer);

    expect(w.world.freezes).toContain('max_duration');
    // 冻结即释放句柄，而不是等 stop
    await vi.waitFor(() => expect(w.world.sessionDisposed).toBe(1), { timeout: 2000 });

    const f = await w.recorder.getFrame({ recordingId: recId, timeMs: 90 });
    expect(f.status).toBe('frozen');
    const t0 = (f.targets as Array<{ actualTimeMs: number }>)[0]!;
    expect(t0.actualTimeMs, '短录制自动冻结也应保留尾部样本而非只剩初始帧').toBeGreaterThan(30);
    expect(f.recordingDurationMs).toBeLessThanOrEqual(120);

    const evalsBeforeStop = w.world.evaluateCalls;
    const stopped = await w.recorder.stop({});
    trackFile(String(stopped.samplesFilePath));
    expect(stopped.stopReason).toBe('max_duration');
    expect(stopped.durationMs).toBeLessThanOrEqual(120);
    expect(w.world.evaluateCalls, 'stop 只归档已冻结历史，不再调会话 evaluate').toBe(evalsBeforeStop);
    expect(w.world.snapshotHandleDispose).not.toHaveBeenCalled();
    await w.recorder.dispose();
  }, 10_000);

  it('后台 pull/getFrame/freeze/stop 严格串行（最大并发为 1），无重复无乱序帧', async () => {
    const w = setupWorld({ initialFrames: [sampleFrame(0, 0)], pullDelayMs: 15, maxDurationMsForFake: 500 });
    const s = await w.recorder.start({ targets: [{ selector: '.x' }] });
    const recId = String(s.recordingId);
    w.world.bufferedFrames.push(sampleFrame(20, 5), sampleFrame(40, 10));

    await Promise.all([
      w.recorder.getFrame({ recordingId: recId, timeMs: 0 }),
      w.recorder.getFrame({ recordingId: recId, timeMs: 20 }),
      w.recorder.stop({ recordingId: recId }),
      w.recorder.stop({ recordingId: recId }),
    ]);
    expect(w.world.maxActiveEvals).toBe(1);
    trackFile(String((await w.recorder.stop({ recordingId: recId })).samplesFilePath));

    const f = await w.recorder.getFrame({ recordingId: recId, timeMs: 20 });
    expect((f.targets as Array<{ sample: { clippedEdges: { bottom: number } } }>)[0]!.sample.clippedEdges.bottom).toBe(5);
    await w.recorder.dispose();
  });

  it('主文档导航显式中断并立即停止截图与采样；archive 可在 history 中被再次 getFrame', async () => {
    const { recorder, mainFrameObj, page, cdpSessions, world } = setupWorld({ initialFrames: [sampleFrame(0, 0), sampleFrame(10, 15)] });
    const s1 = await recorder.start({ targets: [{ selector: '.a' }], include: ['geometry', 'screenshots'] });
    const recId1 = String(s1.recordingId);
    expect(cdpSessions).toHaveLength(1);
    page.emit('framenavigated', mainFrameObj);
    page.emit('framenavigated', mainFrameObj);
    // 立即（不等页面 JS 慢响应）已发出 Page.stopScreencast
    expect(cdpSessions[0]!.sent.some((x) => x.method === 'Page.stopScreencast')).toBe(true);

    await vi.waitFor(() => expect(world.sessionDisposed).toBe(1), { timeout: 2000 });
    const f = await recorder.getFrame({ recordingId: recId1, timeMs: 10 });
    expect(f.interrupted).toBe(true);
    expect(f.stopReason).toBe('navigation');
    expect(((f.targets as Array<{ sample: { clippedEdges: { bottom: number } } }>)[0]!).sample.clippedEdges.bottom).toBe(15);
    const st1 = await recorder.stop({});
    trackFile(String(st1.samplesFilePath));
    expect(st1.interrupted).toBe(true);
    expect(st1.truncated, '导航中断同时标记 truncated').toBe(true);
    expect(st1.truncatedReasons as string[]).toContain('navigation_interrupted');
    expect((st1.screenshots as { count: number }).count).toBeLessThanOrEqual(1);
    await recorder.dispose();
  });

  it('Node freeze 统一裁剪 frames/markers/animationEvents 到最终窗口：超窗项剔除、窗内项保留并写入全量归档', async () => {
    const w = setupWorld({
      initialFrames: [sampleFrame(0, 0), sampleFrame(20, 5)],
      maxDurationMsForFake: 100,
      bufferedAnimEvents: [{ type: 'animation_start', tMs: 5, targetIndex: 0, animation: { id: 'an-in' } }],
    });
    await w.recorder.start({ targets: [{ selector: '.w' }], maxDuration: 100 });
    // 模拟录制窗内尾段与超窗数据同时堆积在页面缓冲中，直到 stop/freeze 才送达
    w.world.bufferedFrames.push(sampleFrame(60, 8), sampleFrame(140, 15));
    w.world.bufferedMarkers.push(
      { type: 'click', tMs: 50, target: 'button#in' },
      { type: 'click', tMs: 155, target: 'button#late' }
    );
    w.world.bufferedAnimEvents.push(
      { type: 'animation_end', tMs: 45, targetIndex: 0, animation: { id: 'an-in' } },
      { type: 'animation_end', tMs: 180, targetIndex: 0, animation: { id: 'an-late' } }
    );
    const stopped = await w.recorder.stop({});
    trackFile(String(stopped.samplesFilePath));
    expect(stopped.durationMs).toBeLessThanOrEqual(100);
    const archive = JSON.parse(gunzipSync(readFileSync(String(stopped.samplesFilePath))).toString('utf8')) as {
      frames: Array<{ tMs: number }>;
      markers: Array<{ tMs: number }>;
      animationEvents: Array<{ tMs: number; animation: { id: string } }>;
      summary: { interactionMarkers: Array<{ tMs: number }> };
    };
    const dur = Number(stopped.durationMs);
    expect(archive.frames.every((f) => f.tMs >= 0 && f.tMs <= dur + 0.001)).toBe(true);
    expect(archive.markers.every((m) => m.tMs <= dur + 0.001)).toBe(true);
    expect(archive.animationEvents.every((a) => a.tMs <= dur + 0.001)).toBe(true);
    expect(archive.markers.some((m) => m.tMs === 50)).toBe(true);
    expect(archive.markers.some((m) => m.tMs === 155)).toBe(false);
    expect(archive.animationEvents.some((a) => a.tMs === 45)).toBe(true);
    expect(archive.animationEvents.some((a) => a.tMs === 180)).toBe(false);
    expect(archive.summary.interactionMarkers.every((m) => m.tMs <= 100)).toBe(true);
    await w.recorder.dispose();
  });

  it('页面 freeze 尾段拉取失败/页面卡死时不拖垮归档：标 truncated 与理由、释放句柄、保留已拉历史', async () => {
    const w = setupWorld({
      initialFrames: [sampleFrame(0, 0), sampleFrame(40, 10)],
      maxDurationMsForFake: 2000,
      freezeError: 'simulated page freeze failure',
    });
    const s = await w.recorder.start({ targets: [{ selector: '.hang' }], maxDuration: 2000 });
    const recId = String(s.recordingId);
    w.world.bufferedFrames.push(sampleFrame(80, 12));
    // 先 getFrame 拉取一批数据进入 Node 历史（pull 未失败），再触发 freeze 失败
    await w.recorder.getFrame({ recordingId: recId, timeMs: 40 });
    const stopped = await w.recorder.stop({});
    trackFile(String(stopped.samplesFilePath));
    expect(stopped.truncated).toBe(true);
    expect(stopped.truncatedReasons as string[]).toContain('page_unresponsive_at_freeze');
    expect(stopped.truncatedReasons as string[]).toContain('tail_drain_unavailable');
    expect(stopped.durationMs).toBeLessThanOrEqual(2000);
    expect(w.world.sessionDisposed).toBe(1);
    expect(w.world.engineDisposed).toBe(1);
    // 已冻结后 getFrame 只读 Node 历史，不再触发任何会话 evaluate
    const afterStopEvals = w.world.evaluateCalls;
    const archive = JSON.parse(gunzipSync(readFileSync(String(stopped.samplesFilePath))).toString('utf8')) as { frames: Array<{ tMs: number }> };
    expect(archive.frames.every((f) => f.tMs >= 0 && f.tMs <= Number(stopped.durationMs) + 0.001)).toBe(true);
    const f = await w.recorder.getFrame({ recordingId: recId, timeMs: 0 });
    expect(f.truncated).toBe(true);
    expect(w.world.evaluateCalls).toBe(afterStopEvals);
    await w.recorder.dispose();
  });

  it('后台慢 pull 与多 tick/getFrame 并发合并且最多一个在途；freezeRequested 后不再启动新 pull', async () => {
    const w = setupWorld({ initialFrames: [sampleFrame(0, 0)], pullDelayMs: 450, maxDurationMsForFake: 900 });
    const s = await w.recorder.start({ targets: [{ selector: '.slow' }], maxDuration: 900 });
    const recId = String(s.recordingId);
    // init pull 已占去 ~450ms，remainingMs ~450ms；200ms 周期的 pullTimer 会在第一次后台 pull 尚未完成时多次触发
    await new Promise((r) => setTimeout(r, 300));
    // 后台 pull #1 正在途（450ms 延迟未完成）：并发 getFrame 也必须共享/合并而非堆积 evaluate
    await Promise.all([
      w.recorder.getFrame({ recordingId: recId, timeMs: 0 }),
      w.recorder.getFrame({ recordingId: recId, timeMs: 0 }),
    ]).catch(() => undefined);
    await vi.waitFor(() => expect(w.world.sessionDisposed).toBe(1), { timeout: 5000, interval: 20 });
    const pullsAtFreeze = w.world.pulls;
    // init pull(1) + 在途后台 pull #1(1)：最多 2 次，绝不在每次 tick 堆积
    expect(pullsAtFreeze).toBeLessThanOrEqual(2);
    expect(w.world.maxActiveEvals).toBe(1);
    expect(w.world.freezes).toContain('max_duration');
    expect(w.recorder.isRecording).toBe(false);

    const stopped = await w.recorder.stop({});
    trackFile(String(stopped.samplesFilePath));
    expect(stopped.durationMs).toBeLessThanOrEqual(900);
    expect(w.world.pulls).toBe(pullsAtFreeze);
    await w.recorder.dispose();
  }, 12_000);

  it('启动期慢 startScreencast 不推迟独立 deadline；启动期发生主文档导航立即封存且不继续采集新文档', async () => {
    // A. startScreencast 延迟 220ms > maxDuration 150：start 返回时即已按会话起点 deadline 冻结，不开后台定时器
    const wA = setupWorld({
      initialFrames: [sampleFrame(0, 0), sampleFrame(30, 5)],
      startScreencastDelayMs: 220,
      screencastTimestampOffsetMs: 20,
    });
    const startA = await wA.recorder.start({ targets: [{ selector: '.a' }], include: ['geometry', 'screenshots'], maxDuration: 150 });
    expect(startA.recording).toBe(false);
    expect(startA.status).toBe('frozen');
    expect(wA.recorder.isRecording).toBe(false);
    expect(wA.cdpSessions[0]!.sent.filter((x) => x.method === 'Page.stopScreencast')).toHaveLength(1);
    expect(wA.world.sessionDisposed).toBe(1);
    const evalsA = wA.world.evaluateCalls;
    await new Promise((r) => setTimeout(r, 300));
    expect(wA.world.evaluateCalls).toBe(evalsA);
    const stA = await wA.recorder.stop({});
    trackFile(String(stA.samplesFilePath));
    trackVisualFiles(stA.screenshots);
    expect(stA.durationMs).toBeLessThanOrEqual(150);
    await wA.recorder.dispose();

    // B. startScreencast 比 maxDuration 稍短（延迟 200ms，maxDuration 350）：剩余时长 ~150ms，到期冻结不延后到 200+350ms
    const wB = setupWorld({ initialFrames: [sampleFrame(0, 0)], startScreencastDelayMs: 200, maxDurationMsForFake: 350 });
    const tB0 = Date.now();
    const startB = await wB.recorder.start({
      targets: [{ selector: '.a' }],
      include: ['geometry', 'screenshots'],
      maxDuration: 350,
    });
    expect(startB.recording).toBe(true);
    expect(wB.cdpSessions).toHaveLength(1);
    expect(wB.cdpSessions[0]!.sent.filter((x) => x.method === 'Page.startScreencast')).toHaveLength(1);
    await vi.waitFor(() => expect(wB.recorder.isRecording).toBe(false), { timeout: 2500, interval: 20 });
    const elapsedToFreeze = Date.now() - tB0;
    expect(elapsedToFreeze, `独立 deadline 应按会话起点计（总耗时含 200ms 启动应明显小于 550ms），实际 ${elapsedToFreeze}`).toBeLessThan(520);
    const stB = await wB.recorder.stop({});
    trackFile(String(stB.samplesFilePath));
    trackVisualFiles(stB.screenshots);
    expect(stB.durationMs).toBeLessThanOrEqual(350);
    expect(wB.cdpSessions[0]!.sent.filter((x) => x.method === 'Page.stopScreencast')).toHaveLength(1);
    await wB.recorder.dispose();

    // C. startScreencast 等待期间主文档导航且随后立即来一张新文档帧：start 返回 frozen/interrupted，
    // 新文档帧仍 ack 但不落盘/不入索引，视觉帧 stop 恰好一次、detach 恰好一次，getFrame 不返回新文档图像。
    const saveSpy = vi.spyOn(defaultArtifactStore, 'saveBuffer');
    const wC = setupWorld({
      initialFrames: [sampleFrame(0, 0), sampleFrame(10, 4)],
      startScreencastDelayMs: 60,
      screencastTimestampOffsetMs: null,
      onCdpSend: (method, pageEmitter, mainFrameObj, cdpEmitter) => {
        if (method === 'Page.startScreencast') {
          pageEmitter.emit('framenavigated', mainFrameObj);
          queueMicrotask(() => {
            cdpEmitter?.emit('Page.screencastFrame', {
              sessionId: 77,
              data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'),
              metadata: { timestamp: (1_700_000_001_000 + 10) / 1000 },
            });
          });
        }
      },
    });
    const startC = await wC.recorder.start({ targets: [{ selector: '.c' }], include: ['geometry', 'screenshots'], maxDuration: 5000 });
    const recIdC = String(startC.recordingId);
    expect(startC.recording).toBe(false);
    expect(startC.interrupted).toBe(true);
    expect(wC.recorder.isRecording).toBe(false);
    expect(wC.cdpSessions[0]!.sent.filter((x) => x.method === 'Page.stopScreencast')).toHaveLength(1);
    expect(wC.world.sessionDisposed).toBe(1);
    const pullsC = wC.world.pulls;
    await new Promise((r) => setTimeout(r, 300));
    expect(wC.world.pulls).toBe(pullsC);
    const stC = await wC.recorder.stop({});
    trackFile(String(stC.samplesFilePath));
    trackVisualFiles(stC.screenshots);
    expect(stC.interrupted).toBe(true);
    expect(stC.truncated).toBe(true);
    expect((stC.screenshots as { count: number }).count).toBe(0);
    expect((stC.screenshots as { indexFilePath: string | null }).indexFilePath).toBeNull();
    expect(wC.cdpSessions[0]!.sent.filter((x) => x.method === 'Page.screencastFrameAck')).toHaveLength(1);
    expect(wC.cdpSessions[0]!.sent.filter((x) => x.method === 'Page.stopScreencast')).toHaveLength(1);
    expect(wC.cdpSessions[0]!.detach).toHaveBeenCalledTimes(1);
    const fC = await wC.recorder.getFrame({ recordingId: recIdC, timeMs: 10 });
    expect(fC.screenshot).toBeNull();
    expect(saveSpy.mock.calls.some(([, opts]) => (opts as { extension?: string } | undefined)?.extension === '.jpg')).toBe(false);
    expect(saveSpy.mock.calls.some(([, opts]) => (opts as { extension?: string } | undefined)?.extension === '.json')).toBe(false);
    saveSpy.mockRestore();
    await wC.recorder.dispose();

    // D. 初始 pull 前已冻结 / 初始 pull 前已发生主文档导航：根本不发送 Page.startScreencast，也不创建视觉帧 CDP 会话
    const wFrozen = setupWorld({ initialFrames: [sampleFrame(0, 0)], initFrozenReason: 'max_duration' });
    const startFrozen = await wFrozen.recorder.start({
      targets: [{ selector: '.a' }],
      include: ['geometry', 'screenshots'],
      maxDuration: 5000,
    });
    expect(startFrozen.recording).toBe(false);
    expect(wFrozen.cdpSessions).toHaveLength(0);
    expect(startFrozen.status).toBe('frozen');
    const stFrozen = await wFrozen.recorder.stop({});
    trackFile(String(stFrozen.samplesFilePath));
    expect(stFrozen.durationMs).toBeLessThanOrEqual(5000);
    await wFrozen.recorder.dispose();

    const wNav = setupWorld({ initialFrames: [sampleFrame(0, 0)] });
    const origEvalHandle = (wNav.engineHandle as unknown as { evaluateHandle: (...a: unknown[]) => Promise<unknown> }).evaluateHandle;
    (wNav.engineHandle as unknown as { evaluateHandle: (...a: unknown[]) => Promise<unknown> }).evaluateHandle = async (...a: unknown[]) => {
      wNav.page.emit('framenavigated', wNav.mainFrameObj);
      return origEvalHandle(...a);
    };
    const startNav = await wNav.recorder.start({
      targets: [{ selector: '.a' }],
      include: ['geometry', 'screenshots'],
      maxDuration: 5000,
    });
    expect(startNav.recording).toBe(false);
    expect(startNav.interrupted).toBe(true);
    expect(wNav.cdpSessions).toHaveLength(0);
    const stNav = await wNav.recorder.stop({});
    trackFile(String(stNav.samplesFilePath));
    expect(stNav.interrupted).toBe(true);
    await wNav.recorder.dispose();
  }, 15_000);

  it('screenshots 已开启但超窗 JPEG 被过滤时，getFrame 返回“已开启但暂无窗口内帧”的说明而非“未开启”', async () => {
    const w = setupWorld({ initialFrames: [sampleFrame(0, 0), sampleFrame(20, 4)], screencastTimestampOffsetMs: 5000 });
    const s = await w.recorder.start({ targets: [{ selector: '.s' }], include: ['geometry', 'screenshots'], maxDuration: 1000 });
    const f = await w.recorder.getFrame({ recordingId: String(s.recordingId), timeMs: 10 });
    expect(f.screenshot).toBeNull();
    expect(String(f.screenshotNote)).toContain('已开启 screenshots');
    expect(String(f.screenshotNote)).not.toContain('未开启 screenshots 视觉帧（');
    const st = await w.recorder.stop({});
    trackFile(String(st.samplesFilePath));
    await w.recorder.dispose();
  });

  it('每页保留最近 2 份已结束录制，被挤出的 recordingId 报 RECORDING_EXPIRED', async () => {
    const ids: string[] = [];
    const paths: string[] = [];
    const { recorder, world } = setupWorld();
    for (let i = 0; i < 3; i++) {
      world.bufferedFrames.push(sampleFrame(0, 0), sampleFrame(10, 5));
      const s = await recorder.start({ targets: [{ selector: '.t' }] });
      ids.push(String(s.recordingId));
      const st = await recorder.stop({});
      paths.push(String(st.samplesFilePath));
    }
    paths.forEach(trackFile);
    await expect(recorder.getFrame({ recordingId: ids[0]!, timeMs: 0 })).rejects.toMatchObject({ code: 'RECORDING_EXPIRED' });
    await expect(recorder.stop({ recordingId: ids[0]! })).rejects.toMatchObject({ code: 'RECORDING_EXPIRED' });
    expect((await recorder.getFrame({ recordingId: ids[2]!, timeMs: 10 })).ok).toBe(true);
    await recorder.dispose();
  });

  it('start 等待页面会话创建时被取消：清理本次创建的会话与引擎句柄，不留下 active 录制', async () => {
    const w = setupWorld();
    let notifyCalled!: () => void;
    let resolveSession!: (s: unknown) => void;
    const called = new Promise<void>((r) => { notifyCalled = r; });
    const gate = new Promise<unknown>((r) => { resolveSession = r; });
    (w.engineHandle as unknown as { evaluateHandle: () => Promise<unknown> }).evaluateHandle = () => {
      notifyCalled();
      return gate;
    };
    const ac = new AbortController();
    const pending = w.recorder.start({ targets: [{ selector: '.a' }] }, { signal: ac.signal });
    await called;
    ac.abort(new Error('cancel during render start'));
    resolveSession(w.sessionHandle);
    await expect(pending).rejects.toBeTruthy();
    expect(w.recorder.isRecording).toBe(false);
    expect(w.recorder.activeRecordingId).toBeNull();
    expect(w.world.stops).toContain('start_failed');
    expect(w.world.sessionDisposed).toBe(1);
    expect(w.world.engineDisposed).toBe(1);
    await w.recorder.dispose();
  });

  it('未开启 screenshots 不开 CDP；dispose 立即同步发出 stopScreencast（不等页面 JS）并清理句柄/监听', async () => {
    const w1 = setupWorld({ initialFrames: [sampleFrame(0, 0)] });
    await w1.recorder.start({ targets: [{ selector: '.a' }] });
    expect(w1.cdpSessions).toHaveLength(0);
    await w1.recorder.dispose();

    const w2 = setupWorld({ initialFrames: [sampleFrame(0, 0)], pullDelayMs: 30 });
    expect(w2.page.listenerCount('framenavigated')).toBe(1);
    await w2.recorder.start({ targets: [{ selector: '.a' }], include: ['geometry', 'screenshots'] });
    await new Promise((r) => setTimeout(r, 30));

    // 在 dispose 的第一个 await 完成之前就检查：已同步置封并发出 stopScreencast
    const p = w2.recorder.dispose();
    expect(w2.cdpSessions[0]!.sent.some((s) => s.method === 'Page.stopScreencast')).toBe(true);
    await p;

    expect(w2.world.freezes).toContain('dispose');
    expect(w2.world.sessionDisposed).toBe(1);
    expect(w2.world.engineDisposed).toBe(1);
    expect(w2.cdpSessions[0]!.detach).toHaveBeenCalled();
    expect(w2.page.listenerCount('framenavigated')).toBe(0);
  });

  it('并发 stop 共享同一次归档；临时落盘失败原样抛出且保留已冻结 active，重试与查历史不重复 freeze/evaluate/落盘', async () => {
    const w = setupWorld({ initialFrames: [sampleFrame(0, 0), sampleFrame(20, 5)] });
    const saveSpy = vi.spyOn(defaultArtifactStore, 'saveBuffer');
    const archiveCalls = () =>
      saveSpy.mock.calls.filter(([, opts]) => (opts as { extension?: string } | undefined)?.extension === '.json.gz');
    try {
      const s = await w.recorder.start({ targets: [{ selector: '.a' }] });
      const recId = String(s.recordingId);
      const transient = new Error('temporary disk full');
      saveSpy.mockRejectedValueOnce(transient);

      const results = await Promise.all([
        w.recorder.stop({}).catch((err: unknown) => err),
        w.recorder.stop({ recordingId: recId }).catch((err: unknown) => err),
        w.recorder.stop({}).catch((err: unknown) => err),
      ]);
      for (const err of results) expect(err).toBe(transient);
      expect(archiveCalls()).toHaveLength(1);

      expect(w.recorder.activeRecordingId).toBe(recId);
      expect(w.recorder.isRecording).toBe(false);
      const evalsAtFreeze = w.world.evaluateCalls;
      const frameWhileUnarchived = await w.recorder.getFrame({ recordingId: recId, timeMs: 20 });
      expect(frameWhileUnarchived.ok).toBe(true);
      expect(w.world.evaluateCalls).toBe(evalsAtFreeze);

      // 重试 stop 并发去重：两个并发 stop 共享同一次新归档。
      const [stopped, stoppedPeer] = await Promise.all([w.recorder.stop({}), w.recorder.stop({})]);
      trackFile(String(stopped.samplesFilePath));
      expect(stopped.ok).toBe(true);
      expect(stoppedPeer.samplesFilePath).toBe(stopped.samplesFilePath);
      expect(stopped.stopReason).toBe('stopped');
      expect(archiveCalls()).toHaveLength(2);
      expect(w.world.freezes).toEqual(['stopped']);
      expect(w.world.sessionDisposed).toBe(1);
      expect(w.world.engineDisposed).toBe(1);
      expect(w.world.evaluateCalls).toBe(evalsAtFreeze);

      const again = await w.recorder.stop({ recordingId: recId });
      expect(again.alreadyStopped).toBe(true);
      expect(again.samplesFilePath).toBe(stopped.samplesFilePath);
      expect(archiveCalls()).toHaveLength(2);
      expect(w.recorder.activeRecordingId).toBeNull();
    } finally {
      saveSpy.mockRestore();
      await w.recorder.dispose();
    }
  });

  it('归档失败后直接 start 会重试归档旧录制并开启新录制，保留原 stopReason 且不再 evaluate 旧冻结会话', async () => {
    const w = setupWorld({ initialFrames: [sampleFrame(0, 0), sampleFrame(20, 5)] });
    const fresh = setupWorld({ initialFrames: [sampleFrame(3, 0)] });
    const saveSpy = vi.spyOn(defaultArtifactStore, 'saveBuffer');
    const archiveCalls = () =>
      saveSpy.mock.calls.filter(([, opts]) => (opts as { extension?: string } | undefined)?.extension === '.json.gz');
    try {
      const s1 = await w.recorder.start({ targets: [{ selector: '.old' }] });
      const recId1 = String(s1.recordingId);
      const transient = new Error('temporary write failure');
      saveSpy.mockRejectedValueOnce(transient);
      await expect(w.recorder.stop({})).rejects.toBe(transient);

      expect(w.recorder.activeRecordingId).toBe(recId1);
      expect(w.recorder.isRecording).toBe(false);
      const evalsAfterOldFreeze = w.world.evaluateCalls;

      // 复用第二份夹具的句柄给新录制，fresh 的 world 计数与旧录制完全隔离。
      w.page.evaluateHandle.mockResolvedValueOnce(fresh.engineHandle);

      const s2 = await w.recorder.start({ targets: [{ selector: '.new' }] });
      const recId2 = String(s2.recordingId);
      expect(s2.recording).toBe(true);
      expect(recId2).not.toBe(recId1);
      expect(w.recorder.activeRecordingId).toBe(recId2);
      expect(w.recorder.isRecording).toBe(true);

      expect(w.world.freezes).toEqual(['stopped']);
      expect(w.world.sessionDisposed).toBe(1);
      expect(w.world.evaluateCalls).toBe(evalsAfterOldFreeze);

      const oldAgain = await w.recorder.stop({ recordingId: recId1 });
      trackFile(String(oldAgain.samplesFilePath));
      expect(oldAgain.alreadyStopped).toBe(true);
      expect(oldAgain.stopReason).toBe('stopped');
      expect(archiveCalls()).toHaveLength(2);

      const stopped2 = await w.recorder.stop({ recordingId: recId2 });
      trackFile(String(stopped2.samplesFilePath));
      expect(stopped2.recording).toBe(false);
      expect(archiveCalls()).toHaveLength(3);
    } finally {
      saveSpy.mockRestore();
      await w.recorder.dispose();
      await fresh.recorder.dispose();
    }
  });
});

describe('RenderVisualFrames 限额（含排队字节/队列数）与幂等 stop', () => {
  function fakeVisualCdp() {
    const emitter = new EventEmitter();
    const sent: string[] = [];
    let seq = 0;
    const cdp = Object.assign(emitter, {
      send: async (method: string) => {
        sent.push(method);
        return {};
      },
      detach: vi.fn(async () => undefined),
    });
    const page = { context: () => ({ newCDPSession: async () => cdp }) } as unknown as Page;
    const emitJpeg = (bytes: number) => {
      seq += 1;
      emitter.emit('Page.screencastFrame', {
        sessionId: seq,
        data: Buffer.alloc(bytes, 1).toString('base64'),
        metadata: { timestamp: 1_700_000_000_000 + seq },
      });
    };
    return { page, sent, emitJpeg };
  }

  it('80MiB 预算计入排队待写字节，超限立即 truncated、拒收并 stopScreencast，重复 stop 不重复落盘/写索引', async () => {
    const savedOpts: Array<{ extension: string }> = [];
    vi.spyOn(defaultArtifactStore, 'saveBuffer').mockImplementation(async (buf: Buffer, opts: { extension: string }) => {
      savedOpts.push(opts);
      return { filePath: path.join(os.tmpdir(), `syd-fake-vis-${savedOpts.length}${opts.extension}`), bytes: buf.length };
    });
    const { page, sent, emitJpeg } = fakeVisualCdp();
    const vf = new RenderVisualFrames({ page, recordingId: 'rec-test-bytes', getStartEpochMs: () => 1_700_000_000_000 });
    await vf.start();

    // 同步连发每帧 3MiB 的 JPEG：在写链还没执行任何异步落盘前，预算检查也必须把排队字节算进去
    for (let i = 0; i < 50; i++) emitJpeg(3 * 1024 * 1024);
    expect(sent).toContain('Page.stopScreencast');

    // 封存后再发更多帧也绝不接收（只允许 ack）
    const sentBeforeExtra = sent.length;
    for (let i = 0; i < 10; i++) emitJpeg(3 * 1024 * 1024);
    expect(sent.filter((m) => m === 'Page.screencastFrameAck').length, '封存后只对在途帧 ack，不再收数据').toBe(60);

    const s1 = await vf.stop();
    const s2 = await vf.stop();
    expect(s1).toBe(s2);
    expect(s1.truncated).toBe(true);
    expect(s1.totalBytes).toBeLessThanOrEqual(MAX_VISUAL_BYTES);
    expect(s1.count).toBeLessThan(50);
    // 索引文件只写一次（extension .json 一次），图像文件数等于 count
    expect(savedOpts.filter((o) => o.extension === '.json')).toHaveLength(1);
    expect(savedOpts.filter((o) => o.extension === '.jpg')).toHaveLength(s1.count);
    expect(sentBeforeExtra).toBeGreaterThan(0);
  });

  it('排队写入数达到上限立即标 truncated 并拒收停止', async () => {
    vi.spyOn(defaultArtifactStore, 'saveBuffer').mockImplementation(async (buf: Buffer, opts: { extension: string }) => ({
      filePath: path.join(os.tmpdir(), `syd-fake-small-${opts.extension}`),
      bytes: buf.length,
    }));
    const { page, sent, emitJpeg } = fakeVisualCdp();
    const vf = new RenderVisualFrames({ page, recordingId: 'rec-test-queue', getStartEpochMs: () => 1_700_000_000_000 });
    await vf.start();
    for (let i = 0; i < 100; i++) emitJpeg(64);
    const s = await vf.stop();
    expect(s.truncated).toBe(true);
    expect(s.count).toBeLessThan(100);
    expect(sent).toContain('Page.stopScreencast');
  });

  function controllableCdp(behavior: {
    failStart?: boolean;
    onStartScreencast?: () => void;
  } = {}) {
    const emitter = new EventEmitter();
    const sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let detachCount = 0;
    const cdp = Object.assign(emitter, {
      send: async (method: string, params?: Record<string, unknown>) => {
        sent.push(params ? { method, params } : { method });
        if (method === 'Page.startScreencast') {
          behavior.onStartScreencast?.();
          if (behavior.failStart) throw new Error('Page.startScreencast is not supported in this browser');
        }
        return {};
      },
      detach: async () => {
        detachCount += 1;
      },
    });
    const page = { context: () => ({ newCDPSession: async () => cdp }) } as unknown as Page;
    return {
      page,
      sent,
      get detachCount() { return detachCount; },
      emitAtOffset(startEpoch: number, offsetMs: number, sessionId: number) {
        emitter.emit('Page.screencastFrame', {
          sessionId,
          data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'),
          metadata: { timestamp: (startEpoch + offsetMs) / 1000 },
        });
      },
    };
  }

  it('startScreencast 失败绝不发 stopScreencast 且 detach 一次；成功后取消/stop 路径只发一次 stopScreencast、detach 一次', async () => {
    vi.spyOn(defaultArtifactStore, 'saveBuffer').mockImplementation(async (buf: Buffer, opts: { extension: string }) => ({
      filePath: path.join(os.tmpdir(), `syd-fake-vis-cnt-${Date.now()}-${Math.random()}${opts.extension}`),
      bytes: buf.length,
    }));
    // A. startScreencast 直接失败：0 次 stopScreencast、1 次 detach，后续重复 stop 也不变
    const cA = controllableCdp({ failStart: true });
    const vfA = new RenderVisualFrames({ page: cA.page, recordingId: 'vf-fail', getStartEpochMs: () => 1_700_000_000_000 });
    await expect(vfA.start()).rejects.toMatchObject({ code: 'VISUAL_FRAMES_UNSUPPORTED' });
    await vfA.stop();
    await vfA.stop();
    expect(cA.sent.filter((s) => s.method === 'Page.startScreencast')).toHaveLength(1);
    expect(cA.sent.filter((s) => s.method === 'Page.stopScreencast')).toHaveLength(0);
    expect(cA.detachCount).toBe(1);

    // B. startScreencast 成功但期间 signal 取消：恰好 1 次 stopScreencast、1 次 detach，后续 stop 幂等
    const ac = new AbortController();
    const cB = controllableCdp({ onStartScreencast: () => ac.abort(new Error('abort inside startScreencast')) });
    const vfB = new RenderVisualFrames({ page: cB.page, recordingId: 'vf-abort', getStartEpochMs: () => 1_700_000_000_000 });
    await expect(vfB.start({ signal: ac.signal })).rejects.toThrow('abort inside startScreencast');
    await vfB.stop();
    expect(cB.sent.filter((s) => s.method === 'Page.stopScreencast')).toHaveLength(1);
    expect(cB.detachCount).toBe(1);

    // C. startScreencast 在途 gate 期间 signal abort，随后 resolve：只补发 1 次 stopScreencast、detach 1 次
    let releaseGate!: () => void;
    let notifyGateCalled!: () => void;
    const gateCalled = new Promise<void>((r) => { notifyGateCalled = r; });
    const gatePromise = new Promise<void>((r) => { releaseGate = r; });
    const acC = new AbortController();
    const sentC: string[] = [];
    let detachC = 0;
    const cdpC = Object.assign(new EventEmitter(), {
      send: async (method: string) => {
        sentC.push(method);
        if (method === 'Page.startScreencast') {
          notifyGateCalled();
          await gatePromise;
        }
        return {};
      },
      detach: async () => { detachC += 1; },
    });
    const pageC = { context: () => ({ newCDPSession: async () => cdpC }) } as unknown as Page;
    const vfC = new RenderVisualFrames({ page: pageC, recordingId: 'vf-gate-abort', getStartEpochMs: () => 1_700_000_000_000 });
    const startPC = vfC.start({ signal: acC.signal });
    await gateCalled;
    acC.abort(new Error('abort while startScreencast pending'));
    releaseGate();
    await expect(startPC).rejects.toThrow('abort while startScreencast pending');
    await vfC.stop();
    expect(sentC.filter((m) => m === 'Page.stopScreencast')).toHaveLength(1);
    expect(detachC).toBe(1);

    // D. 正常 start 后连续两次 stop：只发 1 次 stopScreencast、detach 1 次
    const cD = controllableCdp();
    const vfD = new RenderVisualFrames({ page: cD.page, recordingId: 'vf-normal', getStartEpochMs: () => 1_700_000_000_000 });
    await vfD.start();
    await Promise.all([vfD.stop(), vfD.stop()]);
    await vfD.stop();
    expect(cD.sent.filter((s) => s.method === 'Page.stopScreencast')).toHaveLength(1);
    expect(cD.detachCount).toBe(1);
  });

  it('视觉帧窗口 [0, maxDuration]：超窗帧仍 ack 但不入索引/nearest/count', async () => {
    const savedJson: Array<{ buf: Buffer; extension: string }> = [];
    vi.spyOn(defaultArtifactStore, 'saveBuffer').mockImplementation(async (buf: Buffer, opts: { extension: string }) => {
      if (opts.extension === '.json') savedJson.push({ buf, extension: opts.extension });
      return { filePath: path.join(os.tmpdir(), `syd-fake-win-${Math.random()}${opts.extension}`), bytes: buf.length };
    });
    const startEpoch = 1_700_000_000_000;
    const c = controllableCdp();
    const vf = new RenderVisualFrames({ page: c.page, recordingId: 'vf-window', getStartEpochMs: () => startEpoch, maxDurationMs: 100 });
    await vf.start();
    c.emitAtOffset(startEpoch, -50, 1); // 过期启动前帧
    c.emitAtOffset(startEpoch, 40, 2);  // 窗口内正常帧
    c.emitAtOffset(startEpoch, 160, 3); // 超过 maxDuration 迟到帧
    const s = await vf.stop();
    expect(c.sent.filter((m) => m.method === 'Page.screencastFrameAck')).toHaveLength(3);
    expect(s.count).toBe(1);
    expect(s.frames).toHaveLength(1);
    expect(s.frames[0]!.timeMs).toBeGreaterThanOrEqual(39);
    expect(s.frames[0]!.timeMs).toBeLessThanOrEqual(41);
    expect(savedJson).toHaveLength(1);
    const indexJson = JSON.parse(savedJson[0]!.buf.toString('utf8')) as { count: number; frames: Array<{ timeMs: number }> };
    expect(indexJson.count).toBe(1);
    expect(indexJson.frames).toHaveLength(1);
    expect(indexJson.frames[0]!.timeMs).toBeGreaterThanOrEqual(39);
    // nearest 只匹配窗口内帧，绝不返回 -50 或 160 的帧
    expect(vf.nearest(startEpoch + 160, 160)!.timeMs).toBeCloseTo(40, 0);
    expect(vf.nearest(startEpoch - 50, 0)!.timeMs).toBeCloseTo(40, 0);
  });

  it('canAcceptFrame gate 失效后只 ack 不解码/落盘且保留失效前已入队帧；等待创建 CDP session 期间失效不发 startScreencast 且只 detach 一次', async () => {
    const saved: Array<{ extension: string }> = [];
    vi.spyOn(defaultArtifactStore, 'saveBuffer').mockImplementation(async (buf: Buffer, opts: { extension: string }) => {
      saved.push({ extension: opts.extension });
      return { filePath: path.join(os.tmpdir(), `syd-fake-gate-${saved.length}-${Math.random()}${opts.extension}`), bytes: buf.length };
    });

    // A. gate 有效时入队 1 帧，gate 失效后再来 1 帧：两帧均 ack，但只落盘 1 张 jpg 与 1 份索引，nearest 不返回失效后帧
    let allowFrames = true;
    const cA = controllableCdp();
    const vfA = new RenderVisualFrames({
      page: cA.page,
      recordingId: 'vf-gate-frames',
      getStartEpochMs: () => 1_700_000_000_000,
      canAcceptFrame: () => allowFrames,
    });
    await vfA.start();
    cA.emitAtOffset(1_700_000_000_000, 5, 1);
    allowFrames = false;
    cA.emitAtOffset(1_700_000_000_000, 20, 2);
    cA.emitAtOffset(1_700_000_000_000, 30, 3);
    const sA = await vfA.stop();
    await vfA.stop();
    expect(cA.sent.filter((m) => m.method === 'Page.screencastFrameAck')).toHaveLength(3);
    expect(sA.count).toBe(1);
    expect(sA.frames[0]!.timeMs).toBeCloseTo(5, 0);
    expect(vfA.nearest(1_700_000_000_020, 20)!.timeMs).toBeCloseTo(5, 0);
    expect(saved.filter((x) => x.extension === '.jpg')).toHaveLength(1);
    expect(saved.filter((x) => x.extension === '.json')).toHaveLength(1);
    expect(cA.sent.filter((m) => m.method === 'Page.stopScreencast')).toHaveLength(1);
    expect(cA.detachCount).toBe(1);

    // B. 等待 newCDPSession 期间 gate 失效（如导航）：resolve 后不发 Page.startScreencast、不发 stopScreencast、不报错，只 detach 一次
    let allowB = true;
    let resolveCdpB!: (cdp: CDPSession) => void;
    const cdpGateB = new Promise<CDPSession>((r) => { resolveCdpB = r; });
    const pageB = { context: () => ({ newCDPSession: () => cdpGateB }) } as unknown as Page;
    const sentB: string[] = [];
    let detachB = 0;
    const rawEmitterB = new EventEmitter();
    const cdpB = Object.assign(rawEmitterB, {
      send: async (method: string) => { sentB.push(method); return {}; },
      detach: async () => { detachB += 1; },
    }) as unknown as CDPSession;
    const vfB = new RenderVisualFrames({
      page: pageB,
      recordingId: 'vf-gate-cdp-factory',
      getStartEpochMs: () => 1_700_000_000_000,
      canAcceptFrame: () => allowB,
    });
    const pB = vfB.start();
    allowB = false;
    resolveCdpB(cdpB);
    await pB;
    await vfB.stop();
    expect(sentB).toHaveLength(0);
    expect(detachB).toBe(1);
    expect(saved.filter((x) => x.extension === '.jpg')).toHaveLength(1);
  });
});
