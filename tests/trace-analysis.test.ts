/**
 * Trace 录制 -> CDP 流读取 -> .json/.json.gz 落盘 -> 独立 worker 离线解析 -> insight / custom track 查询。
 * 使用真实 Chrome 159 录制后去除截图 image 的 trace fixture，Trace Engine 在真实 worker 中解析（无假数据）。
 */
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { BrowserContext, CDPSession, Page } from 'playwright-core';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultArtifactStore } from '../src/ArtifactStore.ts';
import { McpPage } from '../src/McpPage.ts';
import { PathPolicy } from '../src/utils/path-policy.ts';
import { projectTraceSummary } from '../src/page/traceProjection.ts';

const fixtureGzPath = path.join(import.meta.dirname, 'fixtures', 'trace-sample.json.gz');
const fixtureRawJson = (): string => zlib.gunzipSync(readFileSync(fixtureGzPath)).toString('utf8');

interface FakeCdpOptions {
  streamText: string;
  failStart?: Error;
}

function createFakeCdp(options: FakeCdpOptions) {
  const emitter = new EventEmitter();
  const calls: Array<{ method: string; params?: unknown }> = [];
  let endCount = 0;
  const cdp = Object.assign(emitter, {
    send: async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === 'Tracing.start') {
        if (options.failStart) throw options.failStart;
        return {};
      }
      if (method === 'Tracing.end') {
        endCount += 1;
        // 先注册监听再 end 也必须收到事件；IO.read 两段不同编码覆盖 base64Encoded
        queueMicrotask(() => {
          (cdp as unknown as EventEmitter).emit('Tracing.tracingComplete', {
            stream: 'stream-1',
            dataLossOccurred: false,
            traceFormat: 'json',
          });
        });
        return {};
      }
      if (method === 'IO.read') {
        return ioRead(params as { handle: string; size: number });
      }
      if (method === 'IO.close') return {};
      if (method === 'Network.enable' || method === 'Network.setCacheDisabled') return {};
      return {};
    },
    detach: async () => {
      detachedCount += 1;
    },
  });
  let detachedCount = 0;
  let offset = 0;
  const ioRead = ({ size }: { size: number }) => {
    const full = options.streamText;
    if (offset >= full.length) return { data: '', eof: true, base64Encoded: false };
    // 按字节分块：第一次 utf8、第二次 base64、后续 utf8 小块
    const slice = full.slice(offset, offset + Math.min(size, 300_000));
    offset += slice.length;
    const asBase64 = offset > full.length / 2;
    return {
      data: asBase64 ? Buffer.from(slice, 'utf8').toString('base64') : slice,
      base64Encoded: asBase64,
      eof: offset >= full.length,
    };
  };
  return {
    session: cdp as unknown as CDPSession,
    calls,
    emitter,
    getEndCount: () => endCount,
    getDetachedCount: () => detachedCount,
  };
}

function makePage(
  cdpFactory: () => ReturnType<typeof createFakeCdp>,
  options: { sharedBrowser?: object; allowedDir?: string } = {}
) {
  const emitter = new EventEmitter();
  const sessions: Array<ReturnType<typeof createFakeCdp>> = [];
  const page = Object.assign(emitter, {
    url: () => 'http://127.0.0.1:9999/page.html',
    mainFrame: () => ({ id: 'main' }),
    isClosed: () => false,
  });
  const context: Record<string, unknown> = {
    newCDPSession: async (_p: Page) => {
      const s = cdpFactory();
      sessions.push(s);
      return s.session;
    },
    browser: () => options.sharedBrowser ?? null,
  };
  (page as unknown as Record<string, unknown>).context = () => context as unknown as BrowserContext;
  const contextAsBrowserContext = context as unknown as BrowserContext;
  const policy = new PathPolicy({ cwd: options.allowedDir ?? tmpdir(), tmpdir: defaultArtifactStore.directory });
  const mcpPage = new McpPage({
    id: 7,
    page: page as unknown as Page,
    context: contextAsBrowserContext,
    contextKey: '__default__',
    target: 'browser',
    electronMode: null,
    frontend: 'desktop',
    viewport: { width: 1280, height: 720 },
    device: null,
    deviceProfile: null,
    allowInsecure: false,
    pathPolicy: policy,
  });
  return { mcpPage, sessions, page };
}

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(path.join(tmpdir(), 'syd-trace-test-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('trace 离线解析与工具契约（真实 Trace Engine worker）', () => {
  it('录制写出真 gzip .json.gz 与纯 .json，摘要/insight/customTrack 均可查且路径优先正确', async () => {
    const raw = fixtureRawJson();
    const dir = tempDir();
    const startPath = path.join(dir, 'from-start.json.gz');
    const overridePath = path.join(dir, 'override.json');
    const { mcpPage, sessions } = makePage(() => createFakeCdp({ streamText: raw }));

    try {
      const started = await mcpPage.startPerformanceTrace({ filePath: startPath });
      expect(started.ok).toBe(true);
      expect(started.recording).toBe(true);
      expect(typeof started.recordingId).toBe('string');
      expect(sessions[0]!.calls.find((c) => c.method === 'Tracing.start')?.params).toMatchObject({
        transferMode: 'ReturnAsStream',
        traceConfig: { excludedCategories: ['*'] },
      });

      const stopped = await mcpPage.stopPerformanceTrace({ filePath: overridePath });
      expect(stopped.compressed).toBe(false);
      expect(stopped.filePath).toBe(overridePath);
      expect(existsSync(overridePath)).toBe(true);
      expect(existsSync(startPath)).toBe(false);
      expect(readFileSync(overridePath, 'utf8')).toBe(raw);

      const summary = stopped.summary as Record<string, unknown> | null;
      expect(summary, String(stopped.parseError)).not.toBeNull();
      const s = summary!;
      expect(s.traceEventCount).toBeGreaterThan(100);
      const bounds = s.bounds as { min: number; max: number; range: number };
      expect(bounds.range).toBeGreaterThan(0);
      expect(bounds.max).toBeGreaterThan(bounds.min);
      expect((s.longTasks as { count: number }).count).toBeGreaterThanOrEqual(1);
      const lt = s.longTasks as { count: number; top: Array<{ pid: number | null; tid: number | null }> };
      const scope = s.rendererThreadScope as { scope: string; threads: Array<{ pid: number; tid: number }> };
      expect(scope.threads.length).toBeGreaterThanOrEqual(1);
      // 每条长任务都在 renderer 主线程集合中（pid/tid 对应），不混入 GPU/其它线程
      expect(lt.top.every((t) => scope.threads.some((th) => th.pid === t.pid && th.tid === t.tid))).toBe(true);
      expect(s.insightSetsTotal).toBeGreaterThanOrEqual((s.insightSets as unknown[]).length);
      expect(s.insightSetsTruncated).toBe(false);
      expect((s.rendering as Array<{ name: string }>).some((r) => r.name === 'Layout')).toBe(true);
      expect((s.customTracks as Array<{ trackName: string }>).map((t) => t.trackName)).toContain('shared-name');

      const insightSets = s.insightSets as Array<{ id: string; name: string; insights: Array<{ id: string; name: string; state: string }> }>;
      expect(insightSets.length).toBeGreaterThanOrEqual(1);
      const firstSet = insightSets.find((set) => set.insights.length > 0)!;
      expect(firstSet.id).toBeTruthy();
      expect(firstSet.name).toBeTruthy();
      for (const item of firstSet.insights.slice(0, 3)) {
        expect(item.state).toBeTruthy();
      }
      const targetInsight = firstSet.insights[0]!.name;

      const detail = await mcpPage.analyzePerformanceInsight({ insightSetId: firstSet.id, insightName: targetInsight });
      expect(detail.ok).toBe(true);
      expect(detail.insightName).toBe(targetInsight);
      expect(typeof detail.title).toBe('string');
      expect(detail.description).toBeTruthy();

      await expect(
        mcpPage.analyzePerformanceInsight({ insightSetId: firstSet.id, insightName: 'NotAnInsight' })
      ).rejects.toMatchObject({ code: 'INSIGHT_NOT_FOUND' });
      await expect(
        mcpPage.analyzePerformanceInsight({ insightSetId: 'NAV_MISSING_99', insightName: targetInsight })
      ).rejects.toMatchObject({ code: 'INSIGHT_SET_NOT_FOUND' });

      // custom track：歧义提示、分组消歧、µs 过滤、分页、按名称汇总
      const ambiguous = await mcpPage.analyzePerformanceCustomTrack({ trackName: 'shared-name' });
      expect(ambiguous.total).toBe(3);
      expect(ambiguous.ambiguous).toBe(true);
      expect(String(ambiguous.ambiguityHint)).toContain('trackGroup');
      expect((ambiguous.byName as Array<{ name: string }>).map((b) => b.name).sort()).toEqual(
        ['other', 'stage-a', 'stage-b']
      );

      const alpha = await mcpPage.analyzePerformanceCustomTrack({ trackName: 'shared-name', trackGroup: 'group-alpha' });
      expect(alpha.ambiguous).toBe(false);
      expect(alpha.total).toBe(2);
      expect(alpha.byName).toHaveLength(2);

      const entries = alpha.entries as Array<{ ts: number; name: string; trackGroup: string }>;
      expect(entries.every((e) => e.trackGroup === 'group-alpha')).toBe(true);
      const firstTs = entries[0]!.ts;
      const secondTs = entries[1]!.ts;
      const filtered = await mcpPage.analyzePerformanceCustomTrack({
        trackName: 'shared-name',
        trackGroup: 'group-alpha',
        min: secondTs,
      });
      expect(filtered.total).toBe(1);
      expect((filtered.entries as Array<{ name: string }>)[0]!.name).toBe('stage-b');

      const page2 = await mcpPage.analyzePerformanceCustomTrack({
        trackName: 'shared-name',
        trackGroup: 'group-alpha',
        pageIdx: 1,
        pageSize: 1,
      });
      expect(page2.total).toBe(2);
      expect(page2.pageIdx).toBe(1);
      expect((page2.entries as Array<{ ts: number }>)[0]!.ts).toBe(secondTs);
      expect((page2.entries as Array<{ ts: number }>)[0]!.ts).not.toBe(firstTs);

      // Main/Frames 不是 custom track
      const mainAsCustom = await mcpPage.analyzePerformanceCustomTrack({ trackName: 'Main' });
      expect(mainAsCustom.total).toBe(0);
      expect(mainAsCustom.entries).toEqual([]);
      expect((mainAsCustom.availableTracks as unknown[]).length).toBeGreaterThan(0);

      await expect(mcpPage.analyzePerformanceCustomTrack({ trackName: 'shared-name', min: 100, max: 50 })).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
      });
      await expect(mcpPage.analyzePerformanceCustomTrack({ trackName: 'shared-name', pageSize: 501 })).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
      });
    } finally {
      await mcpPage.dispose();
    }

    // 第二次录制：默认省略路径写受管 .json.gz，且不带 filePath 的 stop 沿用 start 路径
    const { mcpPage: mcpPage2 } = makePage(() => createFakeCdp({ streamText: raw }));
    try {
      const d2 = tempDir();
      const p2 = path.join(d2, 'start-only.json.gz');
      await mcpPage2.startPerformanceTrace({ filePath: p2 });
      const stopped2 = await mcpPage2.stopPerformanceTrace({});
      expect(stopped2.filePath).toBe(p2);
      expect(stopped2.compressed).toBe(true);
      const buf = readFileSync(p2);
      expect(buf[0]).toBe(0x1f);
      expect(buf[1]).toBe(0x8b);
      expect(zlib.gunzipSync(buf).toString('utf8')).toBe(raw);
      expect(stopped2.summary).not.toBeNull();

      await mcpPage2.startPerformanceTrace({});
      const managed = await mcpPage2.stopPerformanceTrace({});
      expect(managed.compressed).toBe(true);
      expect(String(managed.filePath)).toMatch(/\.json\.gz$/);
      expect(managed.autoSaved).toBe(true);
      expect(existsSync(String(managed.filePath))).toBe(true);
      // 只保留可追溯的原始 trace 文件；清理本测试生成的临时受管 trace，避免堆积
      rmSync(String(managed.filePath), { force: true });
    } finally {
      await mcpPage2.dispose();
    }
  }, 120_000);

  it('纯历史分析无需 trace 时报 TRACE_NOT_FOUND；解析失败保留原始文件并明确报 parseError', async () => {
    const { mcpPage } = makePage(() => createFakeCdp({ streamText: '{"traceEvents": [' }));
    try {
      await expect(mcpPage.analyzePerformanceInsight({ insightSetId: 'NAVIGATION_0', insightName: 'DOMSize' })).rejects.toMatchObject({
        code: 'TRACE_NOT_FOUND',
      });
      await expect(mcpPage.analyzePerformanceCustomTrack({ trackName: 'x' })).rejects.toMatchObject({
        code: 'TRACE_NOT_FOUND',
      });

      const dir = tempDir();
      const badPath = path.join(dir, 'broken.json.gz');
      await mcpPage.startPerformanceTrace({ filePath: badPath });
      const stopped = await mcpPage.stopPerformanceTrace({});
      expect(stopped.summary).toBeNull();
      expect(typeof stopped.parseError).toBe('string');
      expect(existsSync(badPath)).toBe(true);
      expect((readFileSync(badPath) as Buffer)[0]).toBe(0x1f);
      // 原始文件可读（是合法 gzip，只是 trace 内容不完整）
      expect(() => zlib.gunzipSync(readFileSync(badPath))).not.toThrow();

      await expect(mcpPage.analyzePerformanceInsight({ insightSetId: 'NAVIGATION_0', insightName: 'DOMSize' })).rejects.toMatchObject({
        code: 'TRACE_PARSE_FAILED',
      });
      expect(existsSync(badPath)).toBe(true);
    } finally {
      await mcpPage.dispose();
    }
  }, 60_000);

  it('文件路径越界时拒绝且不留 active trace / 占用槽泄漏', async () => {
    const allowedDir = tempDir();
    const outsideDir = tempDir();
    const outside = path.join(outsideDir, 'outside-trace-probe.json.gz');
    const { mcpPage, sessions } = makePage(() => createFakeCdp({ streamText: fixtureRawJson() }), { allowedDir });
    try {
      await expect(mcpPage.startPerformanceTrace({ filePath: outside })).rejects.toMatchObject({
        code: 'PATH_NOT_ALLOWED',
      });
      expect(sessions).toHaveLength(0);
      await expect(mcpPage.stopPerformanceTrace({})).rejects.toMatchObject({ code: 'TRACE_NOT_RECORDING' });
      expect(sessions).toHaveLength(0);
      expect(existsSync(outside)).toBe(false);
      // 立即重新 start 正常（未泄漏录制状态）
      await mcpPage.startPerformanceTrace({ reload: false });
      const stopped = await mcpPage.stopPerformanceTrace({});
      expect(stopped.summary).not.toBeNull();
      expect((stopped.summary as { traceEventCount: number }).traceEventCount).toBeGreaterThan(100);
      rmSync(String(stopped.filePath), { force: true });
    } finally {
      await mcpPage.dispose();
    }
  }, 120_000);

  it('reload + ignoreCache 在失败与成功时都在 finally 恢复缓存设置并回放', async () => {
    const raw = fixtureRawJson();
    const { mcpPage, sessions } = makePage(() => createFakeCdp({ streamText: raw }));
    // 复用 McpPage.navigate：mock 为立即 resolve，验证 ignoreCache 生命周期
    const navigated: unknown[] = [];
    mcpPage.navigate = async (args) => {
      navigated.push(args);
      return { navigationType: 'reload', feedback: {} } as never;
    };
    try {
      await expect(mcpPage.startPerformanceTrace({ ignoreCache: true, reload: false })).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
      });
      const res = await mcpPage.startPerformanceTrace({ reload: true, ignoreCache: true });
      expect(res.ok).toBe(true);
      expect(navigated).toEqual([{ type: 'reload' }]);
      const netCdp = sessions.find((s) => s.calls.some((c) => c.method === 'Network.setCacheDisabled'))!;
      const cacheCalls = netCdp.calls.filter((c) => c.method === 'Network.setCacheDisabled').map((c) => c.params);
      expect(cacheCalls).toEqual([{ cacheDisabled: true }, { cacheDisabled: false }]);
      const stopped = await mcpPage.stopPerformanceTrace({});
      rmSync(String(stopped.filePath), { force: true });
    } finally {
      await mcpPage.dispose();
    }
  }, 120_000);

  it('stop 非法/越界 filePath 在结束录制前拒绝，active trace 不丢失可随后用合法路径正常取回', async () => {
    const raw = fixtureRawJson();
    const allowedDir = tempDir();
    const outsideDir = tempDir();
    const outside = path.join(outsideDir, 'syd-stop-outside-trace.json.gz');
    const wrongExt = path.join(allowedDir, 'wrong-ext.txt');
    const { mcpPage } = makePage(() => createFakeCdp({ streamText: raw }), { allowedDir });
    try {
      await mcpPage.startPerformanceTrace({});
      await expect(mcpPage.stopPerformanceTrace({ filePath: outside })).rejects.toMatchObject({
        code: 'PATH_NOT_ALLOWED',
      });
      await expect(mcpPage.stopPerformanceTrace({ filePath: wrongExt })).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
      });
      expect(existsSync(outside)).toBe(false);
      expect(existsSync(wrongExt)).toBe(false);
      // 上面两次失败都没有结束录制，合法 stop 仍拿到完整 trace 与解析摘要
      const good = path.join(allowedDir, 'good.json.gz');
      const stopped = await mcpPage.stopPerformanceTrace({ filePath: good });
      expect(stopped.summary).not.toBeNull();
      expect(zlib.gunzipSync(readFileSync(good)).toString('utf8')).toBe(raw);
    } finally {
      await mcpPage.dispose();
    }
  }, 120_000);

  it('分析基于受管独立副本（外部 filePath 被覆盖也不影响），replace/dispose 明确清理托管缓存副本', async () => {
    const raw = fixtureRawJson();
    const { mcpPage } = makePage(() => createFakeCdp({ streamText: raw }));
    const getCachePath = () => (mcpPage as unknown as { lastTraceState: { cachePath: string | null; analysisPath: string } }).lastTraceState.cachePath;
    try {
      const dir = tempDir();
      const sharedPath = path.join(dir, 'shared-external.json.gz');
      await mcpPage.startPerformanceTrace({ filePath: sharedPath });
      await mcpPage.stopPerformanceTrace({});
      const cache1 = getCachePath();
      expect(cache1).toBeTruthy();
      expect(existsSync(cache1!)).toBe(true);

      // 外部路径被同名覆盖（模拟另一页或用户写入别的 trace/垃圾）后，分析仍读受管副本而不受影响
      writeFileSync(sharedPath, zlib.gzipSync(Buffer.from('{"traceEvents":[]}')));
      const stillThere = await mcpPage.analyzePerformanceCustomTrack({ trackName: 'shared-name' });
      expect(stillThere.total).toBe(3);

      // autoSaved（省略 filePath）直接复用受管导出文件，不额外创建 cachePath 副本；旧 cache1 被清理
      await mcpPage.startPerformanceTrace({});
      await mcpPage.stopPerformanceTrace({});
      expect(getCachePath()).toBeNull();
      expect(existsSync(cache1!)).toBe(false);

      // 再次自选路径 -> 产生 cache 副本；dispose 时明确删除副本而保留用户导出文件
      await mcpPage.startPerformanceTrace({ filePath: sharedPath });
      await mcpPage.stopPerformanceTrace({});
      const cache3 = getCachePath();
      expect(cache3 && existsSync(cache3)).toBe(true);
      await mcpPage.dispose();
      expect(existsSync(cache3!)).toBe(false);
      expect(existsSync(sharedPath)).toBe(true);
      await expect(mcpPage.analyzePerformanceCustomTrack({ trackName: 'shared-name' })).rejects.toMatchObject({ code: 'TRACE_NOT_FOUND' });
    } finally {
      await mcpPage.dispose();
    }
  }, 120_000);
});

describe('projectTraceSummary 主线程 scope 与 insightSets 内联上限（纯函数）', () => {
  function fakeParsed(withThreadNames: boolean) {
    const b = 1_000_000;
    const events: Array<Record<string, unknown>> = [];
    if (withThreadNames) {
      events.push({ name: 'thread_name', ph: 'M', pid: 100, tid: 10, cat: '__metadata', ts: b, args: { name: 'CrRendererMain' } });
      events.push({ name: 'thread_name', ph: 'M', pid: 100, tid: 11, cat: '__metadata', ts: b, args: { name: 'Compositor' } });
      events.push({ name: 'thread_name', ph: 'M', pid: 200, tid: 20, cat: '__metadata', ts: b, args: { name: 'CrGpuMain' } });
    }
    events.push(
      { name: 'RunTask', ph: 'X', pid: 100, tid: 10, cat: 'devtools.timeline', ts: b + 1000, dur: 80_000 },
      { name: 'RunTask', ph: 'X', pid: 100, tid: 11, cat: 'devtools.timeline', ts: b + 2000, dur: 95_000 },
      { name: 'RunTask', ph: 'X', pid: 200, tid: 20, cat: 'devtools.timeline', ts: b + 3000, dur: 150_000 },
      { name: 'Layout', ph: 'X', pid: 100, tid: 10, cat: 'devtools.timeline', ts: b + 1000, dur: 5_000 },
      { name: 'Layout', ph: 'X', pid: 200, tid: 20, cat: 'devtools.timeline', ts: b + 1000, dur: 500_000 }
    );
    const insights = new Map<string, Record<string, unknown>>();
    for (let i = 0; i < 25; i++) {
      insights.set(`NAV_${i}`, {
        id: `NAV_${i}`,
        url: new URL(`http://127.0.0.1/page${i}`),
        bounds: { min: b, max: b + 300_000, range: 300_000 },
        model: { DOMSize: { title: 'DOM size', state: 'pass', description: 'd', metricSavings: {} } },
        modelErrors: {},
      });
    }
    return {
      traceEvents: events,
      data: {
        Meta: {
          traceBounds: { min: b, max: b + 300_000, range: 300_000 },
          mainFrameId: 'MAIN-F',
          mainFrameURL: 'http://127.0.0.1/page0',
          threadsInProcess: withThreadNames ? new Map([[100, new Map([[10, 'CrRendererMain'], [11, 'Compositor']])]]) : new Map(),
          rendererProcessesByFrame: new Map([['MAIN-F', new Map([[100, new Map()]])]]),
        },
        Renderer: withThreadNames
          ? { processes: new Map([[100, { isOnMainFrame: true, url: 'http://127.0.0.1/page0', threads: new Map([[10, { name: 'CrRendererMain' }], [11, { name: 'Compositor' }]]) }]]) }
          : { processes: new Map() },
        PageLoadMetrics: {},
        ExtensionTraceData: { extensionTrackData: [] },
      },
      insights,
    };
  }

  it('只统计主框架 renderer 主线程的 RunTask/Layout，排除 Compositor/GPU，并给出 scope/pid/tid；insightSets 限内联 20 给 total/truncated', () => {
    const s = projectTraceSummary(fakeParsed(true) as unknown as Record<string, unknown>, { lcpInpClsBySet: new Map() });
    expect(s.rendererThreadScope.scope).toBe('main_frame_renderer_main');
    expect(s.rendererThreadScope.threads).toEqual([{ pid: 100, tid: 10, name: 'CrRendererMain', url: 'http://127.0.0.1/page0' }]);
    expect(s.longTasks.count).toBe(1);
    expect(s.longTasks.scope).toBe('main_frame_renderer_main');
    expect(s.longTasks.top[0]).toMatchObject({ pid: 100, tid: 10, durationMs: 80 });
    const layout = s.rendering.find((r) => r.name === 'Layout')!;
    expect(layout).toMatchObject({ count: 1, totalDurationMs: 5, maxDurationMs: 5 });
    expect(s.insightSets.length).toBe(20);
    expect(s.insightSetsTotal).toBe(25);
    expect(s.insightSetsTruncated).toBe(true);
  });

  it('线程元数据缺失时不伪称仅主线程：标 unresolved_unfiltered 且长任务带 pid/tid', () => {
    const s = projectTraceSummary(fakeParsed(false) as unknown as Record<string, unknown>, { lcpInpClsBySet: new Map() });
    expect(s.rendererThreadScope.scope).toBe('unresolved_unfiltered');
    expect(s.longTasks.scope).toBe('unresolved_unfiltered');
    expect(s.longTasks.scopeNote).toContain('未按主线程过滤');
    expect(s.longTasks.top.every((t) => typeof t.pid === 'number' && typeof t.tid === 'number')).toBe(true);
  });
});
