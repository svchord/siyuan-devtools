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
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultArtifactStore } from '../src/ArtifactStore.ts';
import { PathPolicy } from '../src/utils/path-policy.ts';
import {
  projectInsightDetail,
  projectTraceSummary,
  queryCustomTrack,
  type CustomTrackQuery,
} from '../src/page/performance/traceProjection.ts';
import { analyzeTraceInsight, analyzeTraceSummary } from '../src/page/performance/TraceAnalyzer.ts';

import { makeMcpPage } from './helpers/mcpPage.ts';
const fixtureGzPath = path.join(import.meta.dirname, 'fixtures', 'trace-sample.json.gz');
// 整个文件只解压一次，避免每次构造 fake CDP 重复 gunzip
const fixtureRawJson: string = zlib.gunzipSync(readFileSync(fixtureGzPath)).toString('utf8');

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
  const mcpPage = makeMcpPage(page as unknown as Page, {
    id: 7,
    context: contextAsBrowserContext,
    contextKey: null,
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
  it('start 路径被 stop 外部 .json 覆盖优先级正确，真 .json 落盘、真实摘要、insight 与参数校验可用', async () => {
    const raw = fixtureRawJson;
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

      // stop 显式传 overridePath（.json），优先于 start 的 startPath（.json.gz）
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

      // 参数校验在进入 worker 前拒绝
      await expect(mcpPage.analyzePerformanceCustomTrack({ trackName: 'shared-name', min: 100, max: 50 })).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
      });
      await expect(mcpPage.analyzePerformanceCustomTrack({ trackName: 'shared-name', pageSize: 501 })).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
      });
    } finally {
      await mcpPage.dispose();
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

  it('start/stop 越界与非法后缀在创建会话或结束录制前拒绝且不泄漏状态，同页随后合法录制取回完整 trace', async () => {
    const raw = fixtureRawJson;
    const allowedDir = tempDir();
    const outsideDir = tempDir();
    const startOutside = path.join(outsideDir, 'outside-start-probe.json.gz');
    const stopOutside = path.join(outsideDir, 'outside-stop-probe.json.gz');
    const wrongExt = path.join(allowedDir, 'wrong-ext.txt');
    const good = path.join(allowedDir, 'good.json.gz');
    const { mcpPage, sessions } = makePage(() => createFakeCdp({ streamText: raw }), { allowedDir });
    try {
      // start 越界：不创建 CDP 会话、不写出文件、不进入录制状态
      await expect(mcpPage.startPerformanceTrace({ filePath: startOutside })).rejects.toMatchObject({
        code: 'PATH_NOT_ALLOWED',
      });
      expect(sessions).toHaveLength(0);
      await expect(mcpPage.stopPerformanceTrace({})).rejects.toMatchObject({ code: 'TRACE_NOT_RECORDING' });
      expect(sessions).toHaveLength(0);
      expect(existsSync(startOutside)).toBe(false);

      // 同一页随后合法开始
      await mcpPage.startPerformanceTrace({ reload: false });

      // stop 越界与扩展名非法：均不结束 active trace、不写出文件
      await expect(mcpPage.stopPerformanceTrace({ filePath: stopOutside })).rejects.toMatchObject({
        code: 'PATH_NOT_ALLOWED',
      });
      await expect(mcpPage.stopPerformanceTrace({ filePath: wrongExt })).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
      });
      expect(existsSync(stopOutside)).toBe(false);
      expect(existsSync(wrongExt)).toBe(false);
      expect(existsSync(good)).toBe(false);

      // 一次合法 gzip stop 拿到非空真实摘要与完整原始 trace
      const stopped = await mcpPage.stopPerformanceTrace({ filePath: good });
      expect(stopped.filePath).toBe(good);
      expect(stopped.compressed).toBe(true);
      expect(stopped.summary).not.toBeNull();
      expect((stopped.summary as { traceEventCount: number }).traceEventCount).toBeGreaterThan(100);
      const buf = readFileSync(good);
      expect(buf[0]).toBe(0x1f);
      expect(buf[1]).toBe(0x8b);
      expect(zlib.gunzipSync(buf).toString('utf8')).toBe(raw);
    } finally {
      await mcpPage.dispose();
    }
  }, 120_000);

  it('reload + ignoreCache 在导航失败与成功时都在 finally 恢复缓存并释放会话，失败原样抛出后可立即重试', async () => {
    const { mcpPage, sessions } = makePage(() => createFakeCdp({ streamText: fixtureRawJson }));
    // 仅本用例内的 navigate mock：第一次导航确认缓存已禁用后抛出可识别错误，第二次成功
    const navError = new Error('simulated reload navigation failure');
    const navigated: unknown[] = [];
    mcpPage.navigate = async (args) => {
      navigated.push(args);
      if (navigated.length === 1) {
        const netSoFar = sessions.filter((s) => s.calls.some((c) => c.method === 'Network.setCacheDisabled'));
        expect(netSoFar).toHaveLength(1);
        expect(netSoFar[0]!.calls.filter((c) => c.method === 'Network.setCacheDisabled').map((c) => c.params)).toEqual([
          { cacheDisabled: true },
        ]);
        throw navError;
      }
      return { navigationType: 'reload', feedback: {} };
    };
    const netSessions = () => sessions.filter((s) => s.calls.some((c) => c.method === 'Network.setCacheDisabled'));
    const traceSessions = () => sessions.filter((s) => s.calls.some((c) => c.method === 'Tracing.start'));
    const cacheParams = (s: (typeof sessions)[number]) =>
      s.calls.filter((c) => c.method === 'Network.setCacheDisabled').map((c) => c.params);

    try {
      // reload=false 时 ignoreCache 参数无效：在进入录制/创建任何 CDP 会话前拒绝
      await expect(mcpPage.startPerformanceTrace({ ignoreCache: true, reload: false })).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
      });
      expect(sessions).toHaveLength(0);
      expect(navigated).toEqual([]);

      // 第一次 reload 中途失败：原错误原样传播，缓存恢复 false、网络/trace 会话各 detach 一次，无残留 active
      await expect(mcpPage.startPerformanceTrace({ reload: true, ignoreCache: true })).rejects.toBe(navError);
      expect(traceSessions()).toHaveLength(1);
      expect(traceSessions()[0]!.getEndCount()).toBe(1);
      expect(traceSessions()[0]!.getDetachedCount()).toBe(1);
      expect(netSessions()).toHaveLength(1);
      expect(cacheParams(netSessions()[0]!)).toEqual([{ cacheDisabled: true }, { cacheDisabled: false }]);
      expect(netSessions()[0]!.getDetachedCount()).toBe(1);
      await expect(mcpPage.stopPerformanceTrace({})).rejects.toMatchObject({ code: 'TRACE_NOT_RECORDING' });

      // 同页马上再次正常 start + 成功刷新
      const res = await mcpPage.startPerformanceTrace({ reload: true, ignoreCache: true });
      expect(res.ok).toBe(true);
      expect(res.reload).toBe(true);
      expect(navigated).toEqual([{ type: 'reload' }, { type: 'reload' }]);
      expect(netSessions()).toHaveLength(2);
      expect(cacheParams(netSessions()[1]!)).toEqual([{ cacheDisabled: true }, { cacheDisabled: false }]);
      expect(netSessions()[1]!.getDetachedCount()).toBe(1);

      // 直接用 dispose 终止第二轮活动录制（无需再启动 worker 做 summary 解析）
      await mcpPage.dispose();
      expect(traceSessions()).toHaveLength(2);
      for (const ts of traceSessions()) {
        expect(ts.getEndCount()).toBe(1);
        expect(ts.getDetachedCount()).toBe(1);
      }
    } finally {
      await mcpPage.dispose();
    }
  });

  it('分析基于受管独立副本（外部 filePath 被覆盖也不影响），replace/dispose 明确清理托管缓存副本', async () => {
    const raw = fixtureRawJson;
    const { mcpPage } = makePage(() => createFakeCdp({ streamText: raw }));
    const cachePaths: string[] = [];
    const originalSave = defaultArtifactStore.saveBuffer.bind(defaultArtifactStore);
    const saveSpy = vi.spyOn(defaultArtifactStore, 'saveBuffer').mockImplementation(async (buf, opts) => {
      const saved = await originalSave(buf, opts);
      if (opts.prefix === 'trace-cache') cachePaths.push(saved.filePath);
      return saved;
    });
    const autoSavedPaths: string[] = [];
    try {
      const dir = tempDir();
      const sharedPath = path.join(dir, 'shared-external.json.gz');

      // 第一轮：自选 .json.gz 路径，start 路径被沿用，写真实 gzip 且 summary 非空
      await mcpPage.startPerformanceTrace({ filePath: sharedPath });
      const stopped1 = await mcpPage.stopPerformanceTrace({});
      expect(stopped1.filePath).toBe(sharedPath);
      expect(stopped1.compressed).toBe(true);
      const firstBuf = readFileSync(sharedPath);
      expect(firstBuf[0]).toBe(0x1f);
      expect(firstBuf[1]).toBe(0x8b);
      expect(zlib.gunzipSync(firstBuf).toString('utf8')).toBe(raw);
      expect(stopped1.summary).not.toBeNull();
      expect((stopped1.summary as { traceEventCount: number }).traceEventCount).toBeGreaterThan(100);

      expect(cachePaths).toHaveLength(1);
      const cache1 = cachePaths[0]!;
      expect(cache1).toBeTruthy();
      expect(existsSync(cache1)).toBe(true);

      // 外部路径被同名覆盖（模拟另一页或用户写入别的 trace/垃圾）后，分析仍读受管副本而不受影响
      writeFileSync(sharedPath, zlib.gzipSync(Buffer.from('{"traceEvents":[]}')));
      const stillThere = await mcpPage.analyzePerformanceCustomTrack({ trackName: 'shared-name' });
      expect(stillThere.total).toBe(3);
      expect(stillThere.ambiguous).toBe(true);
      expect(String(stillThere.ambiguityHint)).toContain('trackGroup');
      expect((stillThere.byName as Array<{ name: string }>).map((b) => b.name).sort()).toEqual(['other', 'stage-a', 'stage-b']);

      // 第二轮：autoSaved（省略 filePath）直接复用受管导出文件，不额外创建 cachePath 副本；旧 cache1 被清理
      await mcpPage.startPerformanceTrace({});
      const managed = await mcpPage.stopPerformanceTrace({});
      autoSavedPaths.push(String(managed.filePath));
      expect(managed.compressed).toBe(true);
      expect(String(managed.filePath)).toMatch(/\.json\.gz$/);
      expect(managed.autoSaved).toBe(true);
      expect(existsSync(String(managed.filePath))).toBe(true);
      expect(cachePaths, 'autoSaved 不应额外生成 trace-cache 副本').toHaveLength(1);
      expect(existsSync(cache1)).toBe(false);

      // 第三轮：再次自选路径 -> 产生 cache 副本；dispose 时明确删除副本而保留用户导出文件
      await mcpPage.startPerformanceTrace({ filePath: sharedPath });
      await mcpPage.stopPerformanceTrace({});
      expect(cachePaths).toHaveLength(2);
      const cache3 = cachePaths[1]!;
      expect(existsSync(cache3)).toBe(true);
      await mcpPage.dispose();
      expect(existsSync(cache3)).toBe(false);
      expect(existsSync(sharedPath)).toBe(true);
      expect(zlib.gunzipSync(readFileSync(sharedPath)).toString('utf8')).toBe(raw);
      await expect(mcpPage.analyzePerformanceCustomTrack({ trackName: 'shared-name' })).rejects.toMatchObject({ code: 'TRACE_NOT_FOUND' });
    } finally {
      saveSpy.mockRestore();
      await mcpPage.dispose();
      // autoSaved 与 trace-cache 受管文件不在用户导出文件上，测试兜底清理避免向系统临时目录遗留
      for (const p of [...autoSavedPaths, ...cachePaths]) rmSync(p, { force: true });
    }
  }, 120_000);
});

describe('traceWorker 直接 insight 严格校验（绕过 McpPage 摘要预检）', () => {
  it('真实 source worker：合法 detail 成功，虚构名与继承键报 INSIGHT_NOT_FOUND，未知 set 报 INSIGHT_SET_NOT_FOUND', async () => {
    const summary = await analyzeTraceSummary(fixtureGzPath);
    const targetSet = summary.insightSets.find((item) => item.insights.length > 0)!;
    expect(targetSet).toBeTruthy();
    const insightName = targetSet.insights[0]!.name;

    const detail = await analyzeTraceInsight(fixtureGzPath, targetSet.id, insightName);
    expect(detail.insightSetId).toBe(targetSet.id);
    expect(detail.insightName).toBe(insightName);
    expect(detail.state).not.toBe('error');
    expect(detail.state).not.toBe('unknown');

    for (const badName of ['NotAnInsight', 'toString', 'constructor', '__proto__']) {
      await expect(analyzeTraceInsight(fixtureGzPath, targetSet.id, badName)).rejects.toMatchObject({
        code: 'INSIGHT_NOT_FOUND',
      });
    }
    await expect(
      analyzeTraceInsight(fixtureGzPath, 'NAV_MISSING_DIRECT_99', insightName)
    ).rejects.toMatchObject({ code: 'INSIGHT_SET_NOT_FOUND' });
  }, 120_000);

  it('projectInsightDetail 只认 model/modelErrors 自有属性，不把继承模型或继承错误当详情', () => {
    const detail = projectInsightDetail({
      set: {
        model: Object.create({ toString: { title: 'inherited', state: 'pass' } }),
        modelErrors: Object.create({ toString: new Error('inherited error') }),
        url: 'http://127.0.0.1/',
        bounds: { min: 0, max: 10, range: 10 },
      },
      insightSetId: 'SET_1',
      insightName: 'toString',
      bounds: { min: 0, max: 10, range: 10 },
      traceMin: 0,
    });
    expect(detail.state).toBe('error');
    expect(detail.description).toBe('insight 模型不存在');
  });
});

describe('queryCustomTrack 自定义轨查询投影（纯函数，分组消歧/过滤/分页/汇总）', () => {
  const traceMin = 1_000_000;
  // group-alpha 两个乱序且部分重叠的条目（stage-b [1010ms,1018ms)，stage-a [1004ms,1014ms)），group-beta 一个 other
  const extensionTrackData = [
    {
      isTrackGroup: true,
      name: 'group-alpha',
      entriesByTrack: {
        'shared-name': [
          { name: 'stage-b', ts: 1_010_000, dur: 8_000 },
          { name: 'stage-a', ts: 1_004_000, dur: 10_000 },
        ],
      },
    },
    {
      isTrackGroup: true,
      name: 'group-beta',
      entriesByTrack: {
        'shared-name': [{ name: 'other', ts: 1_020_000, dur: 5_000 }],
      },
    },
  ];

  function queryTrack(overrides: Partial<CustomTrackQuery> & { trackName: string }) {
    return queryCustomTrack(extensionTrackData, { pageIdx: 0, pageSize: 50, traceMin, ...overrides });
  }

  it('分组消歧、歧义时列出 availableTracks，group-beta 独立可查，内建 Main 非自定义轨', () => {
    const ambiguous = queryTrack({ trackName: 'shared-name' });
    expect(ambiguous.total).toBe(3);
    expect(ambiguous.ambiguous).toBe(true);
    expect(String(ambiguous.ambiguityHint)).toContain('trackGroup');
    expect(ambiguous.matchedGroups).toEqual(['group-alpha', 'group-beta']);
    expect(ambiguous.byName.map((b) => b.name).sort()).toEqual(['other', 'stage-a', 'stage-b']);
    expect(ambiguous.availableTracks).toHaveLength(2);
    expect(ambiguous.availableTracks.map((t) => t.trackGroup).sort()).toEqual(['group-alpha', 'group-beta']);

    const alpha = queryTrack({ trackName: 'shared-name', trackGroup: 'group-alpha' });
    expect(alpha.ambiguous).toBe(false);
    expect(alpha.total).toBe(2);
    expect(alpha.byName).toHaveLength(2);
    expect(alpha.entries.every((e) => e.trackGroup === 'group-alpha')).toBe(true);

    const beta = queryTrack({ trackName: 'shared-name', trackGroup: 'group-beta' });
    expect(beta.ambiguous).toBe(false);
    expect(beta.total).toBe(1);
    expect(beta.entries.map((e) => e.name)).toEqual(['other']);

    const main = queryTrack({ trackName: 'Main' });
    expect(main.total).toBe(0);
    expect(main.entries).toEqual([]);
    expect(main.availableTracks.length).toBeGreaterThan(0);
  });

  it('min/max 按 µs 含端点过滤、按 ts 排序、startMs 相对换算、分页不截断 total/byName', () => {
    // 两端精确等于某条 ts 时均命中（含边界）
    const atStart = queryTrack({ trackName: 'shared-name', trackGroup: 'group-alpha', min: 1_004_000, max: 1_004_000 });
    expect(atStart.total).toBe(1);
    expect(atStart.entries.map((e) => e.name)).toEqual(['stage-a']);
    expect(atStart.filter).toEqual({ minUs: 1_004_000, maxUs: 1_004_000 });

    const atEnd = queryTrack({ trackName: 'shared-name', trackGroup: 'group-alpha', min: 1_010_000, max: 1_010_000 });
    expect(atEnd.total).toBe(1);
    expect(atEnd.entries.map((e) => e.name)).toEqual(['stage-b']);

    const bothEnds = queryTrack({ trackName: 'shared-name', trackGroup: 'group-alpha', min: 1_004_000, max: 1_010_000 });
    expect(bothEnds.total).toBe(2);
    const fromSecond = queryTrack({ trackName: 'shared-name', trackGroup: 'group-alpha', min: 1_010_000 });
    expect(fromSecond.total).toBe(1);
    expect(fromSecond.entries[0]!.name).toBe('stage-b');

    const alpha = queryTrack({ trackName: 'shared-name', trackGroup: 'group-alpha' });
    const firstTs = alpha.entries[0]!.ts;
    const secondTs = alpha.entries[1]!.ts;
    expect(alpha.entries.map((e) => e.name)).toEqual(['stage-a', 'stage-b']);
    expect(firstTs).toBe(1_004_000);
    expect(secondTs).toBe(1_010_000);
    expect(alpha.entries[0]!.startMs).toBe(4);
    expect(alpha.entries[0]!.durationMs).toBe(10);
    expect(alpha.entries[1]!.startMs).toBe(10);

    const page2 = queryTrack({ trackName: 'shared-name', trackGroup: 'group-alpha', pageIdx: 1, pageSize: 1 });
    expect(page2.total).toBe(2);
    expect(page2.pageIdx).toBe(1);
    expect(page2.pageSize).toBe(1);
    expect(page2.entries).toHaveLength(1);
    expect(page2.entries[0]!.ts).toBe(secondTs);
    expect(page2.entries[0]!.ts).not.toBe(firstTs);
    expect(page2.entries[0]!.name).toBe('stage-b');
    expect(page2.byName).toEqual(alpha.byName);
  });

  it('byName 汇总全部匹配条目的 inclusive 时长，matchedWallTimeMs 对重叠区间去重', () => {
    const alpha = queryTrack({ trackName: 'shared-name', trackGroup: 'group-alpha' });
    const stageA = alpha.byName.find((b) => b.name === 'stage-a')!;
    const stageB = alpha.byName.find((b) => b.name === 'stage-b')!;
    expect(stageA).toMatchObject({ count: 1, inclusiveDurationUs: 10_000, inclusiveDurationMs: 10 });
    expect(stageB).toMatchObject({ count: 1, inclusiveDurationUs: 8_000, inclusiveDurationMs: 8 });

    // stage-a [1004ms,1014ms) 与 stage-b [1010ms,1018ms) 重叠 4ms：
    // byName inclusive 总和为 18ms（重叠重复计入），墙钟并集为 14ms
    const sumByNameMs = alpha.byName.reduce((sum, b) => sum + b.inclusiveDurationMs, 0);
    expect(sumByNameMs).toBe(18);
    expect(alpha.matchedWallTimeMs).toBe(14);
    expect(alpha.matchedWallTimeMs).toBeLessThan(sumByNameMs);
  });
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
    const s = projectTraceSummary(fakeParsed(true), { lcpInpClsBySet: new Map() });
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
    const s = projectTraceSummary(fakeParsed(false), { lcpInpClsBySet: new Map() });
    expect(s.rendererThreadScope.scope).toBe('unresolved_unfiltered');
    expect(s.longTasks.scope).toBe('unresolved_unfiltered');
    expect(s.longTasks.scopeNote).toContain('未按主线程过滤');
    expect(s.longTasks.top.every((t) => typeof t.pid === 'number' && typeof t.tid === 'number')).toBe(true);
  });
});
