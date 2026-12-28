/** render 纯摘要边界：离散裁剪峰不混并、按边与源聚合、节点/可见性/动画事件、帧间隔与考虑 dt 的运动统计。 */
import { describe, expect, it } from 'vitest';
import type { RenderFrameRecord, TargetSampleResult } from '../src/page-scripts/rendering.ts';
import { compactRenderSummary, computeRenderSummary, type StoredRenderData } from '../src/page/rendering/renderSummary.ts';

function box(left: number, top: number, width: number, height: number) {
  return { x: left, y: top, width, height, top, left, right: left + width, bottom: top + height };
}

function present(
  t: number,
  index: number,
  opts: {
    cutBottom?: number;
    cutTop?: number;
    cutRight?: number;
    interRatio?: number;
    viewportClippedEdges?: { top: number; right: number; bottom: number; left: number };
    clippingAncestors?: Array<Record<string, unknown>>;
    nodeId?: number;
    visible?: boolean;
    x?: number;
    extra?: Record<string, unknown>;
  } = {}
): TargetSampleResult {
  const cutB = opts.cutBottom ?? 0;
  const cutT = opts.cutTop ?? 0;
  const cutR = opts.cutRight ?? 0;
  return {
    state: 'present',
    targetIndex: index,
    matchCount: 1,
    tMs: t,
    nodeId: opts.nodeId ?? 1,
    visible: opts.visible ?? true,
    boundingBox: box(opts.x ?? 0, 0, 100, 60),
    intersectionRatio: opts.interRatio ?? (cutB > 0 || cutT > 0 ? 0.5 : 1),
    clippedEdges: { top: cutT, right: cutR, bottom: cutB, left: 0 },
    visibilityReasons: opts.visible === false ? ['测试隐藏'] : [],
    clippingAncestors:
      opts.clippingAncestors ??
      (cutB > 0 || cutT > 0 || cutR > 0
        ? [
            {
              nodeId: 100,
              selector: 'div#container',
              depth: 0,
              property: 'overflow',
              value: 'hidden',
              reasons: ['overflow-y:hidden'],
              overflowX: 'visible',
              overflowY: 'hidden',
              contain: 'none',
              clipBox: box(0, 0, 100, 60),
              clippedEdges: { top: cutT, right: cutR, bottom: cutB, left: 0 },
              active: true,
              borderRadius: '0px',
              approxTransform: false,
            },
          ]
        : []),
    ...opts.extra,
  } as unknown as TargetSampleResult;
}

function missing(t: number, index: number): TargetSampleResult {
  return { state: 'missing', targetIndex: index, matchCount: 0, nodeId: null, tMs: t, boundingBox: null, visible: false };
}

function baseRecording(frames: RenderFrameRecord[]): StoredRenderData {
  return {
    recordingId: 'rec-test',
    pageId: 1,
    status: 'stopped',
    include: ['geometry', 'visibility', 'clipping', 'animations'],
    targets: [{ kind: 'selector', selector: '.b3-menu', label: '.b3-menu' }],
    frames,
    markers: [
      { type: 'pointerdown', tMs: 8, target: 'button#open' },
      { type: 'keydown', tMs: 10, target: 'body' },
    ],
    animationEvents: [
      { type: 'animation_end', tMs: 120, targetIndex: 0, animation: { name: 'menu-in', type: 'css-animation', transitionProperty: null, playState: 'finished', durationMs: 120, currentTimeMs: 120, keyframes: [] } },
      { type: 'animation_start', tMs: 10, targetIndex: 0, animation: { name: 'menu-in', type: 'css-animation', transitionProperty: null, playState: 'running', durationMs: 120, currentTimeMs: 0, keyframes: [] } },
      { type: 'animation_cancel', tMs: 60, targetIndex: 0, animation: { name: 'menu-in', type: 'css-animation', transitionProperty: null, playState: 'idle', durationMs: 120, currentTimeMs: null, keyframes: [] } },
    ],
    truncated: false,
    truncatedReasons: [],
    stopReason: 'stopped',
    interrupted: false,
    timeOrigin: 1700000000000,
    startPerfNow: 500,
    startEpochMs: 1700000000500,
    startedAtEpochMs: 1700000000500,
    endedAtEpochMs: 1700000000680,
    durationMs: 180,
  };
}

describe('computeRenderSummary', () => {
  it('两个离散裁剪峰（中间有未裁剪帧）必须分成两个事件，峰值/起止/祖先分别准确', () => {
    const frames: RenderFrameRecord[] = [
      { tMs: 0, source: 'init', samples: [present(0, 0, { cutBottom: 0 })] },
      { tMs: 16, source: 'raf', samples: [present(16, 0, { cutBottom: 12 })] },
      { tMs: 32, source: 'raf', samples: [present(32, 0, { cutBottom: 28 })] },
      { tMs: 48, source: 'raf', samples: [present(48, 0, { cutBottom: 10 })] },
      { tMs: 64, source: 'raf', samples: [present(64, 0, { cutBottom: 0 })] },
      { tMs: 80, source: 'raf', samples: [present(80, 0, { cutBottom: 0 })] },
      { tMs: 96, source: 'raf', samples: [present(96, 0, { cutBottom: 35 })] },
      { tMs: 112, source: 'raf', samples: [present(112, 0, { cutBottom: 15 })] },
      { tMs: 128, source: 'raf', samples: [present(128, 0, { cutBottom: 0 })] },
    ];
    const s = computeRenderSummary(baseRecording(frames));
    const clips = s.events.filter((e) => e.type === 'clipping');
    expect(clips).toHaveLength(2);

    expect(clips[0]).toMatchObject({
      type: 'clipping',
      target: '.b3-menu',
      startMs: 16,
      endMs: 48,
      peakMs: 32,
      edge: 'bottom',
      maxClippedPx: 28,
      previousCleanMs: 0,
    });
    expect(clips[0]!.suspectedAncestor).toEqual({ selector: 'div#container', property: 'overflow', value: 'hidden', nodeId: 100 });

    expect(clips[1]).toMatchObject({
      startMs: 96,
      endMs: 112,
      peakMs: 96,
      edge: 'bottom',
      maxClippedPx: 35,
      previousCleanMs: 80,
    });
  });

  it('不同边的裁剪分事件不混成一条；大时间断档即使仍处裁剪也断开', () => {
    const frames: RenderFrameRecord[] = [
      { tMs: 0, source: 'init', samples: [present(0, 0, { cutBottom: 15 })] },
      { tMs: 16, source: 'raf', samples: [present(16, 0, { cutBottom: 15 })] },
      { tMs: 32, source: 'raf', samples: [present(32, 0, { cutTop: 10 })] },
      { tMs: 48, source: 'raf', samples: [present(48, 0, { cutTop: 12 })] },
      // 1000ms 后才再有样本，仍 cutTop 但断档过大应拆段
      { tMs: 1200, source: 'timer', samples: [present(1200, 0, { cutTop: 9 })] },
    ];
    const s = computeRenderSummary(baseRecording(frames));
    const clips = s.events.filter((e) => e.type === 'clipping');
    expect(clips.map((c) => [c.edge, c.startMs, c.endMs])).toEqual([
      ['bottom', 0, 16],
      ['top', 32, 48],
      ['top', 1200, 1200],
    ]);
  });

  it('节点出现/替换/移除/多义与可见性变化事件完整', () => {
    const frames: RenderFrameRecord[] = [
      { tMs: 0, source: 'init', samples: [present(0, 0, { nodeId: 1, visible: true })] },
      { tMs: 20, source: 'raf', samples: [{ state: 'ambiguous', targetIndex: 0, matchCount: 3, nodeId: null, tMs: 20, boundingBox: null, visible: false }] },
      { tMs: 40, source: 'raf', samples: [present(40, 0, { nodeId: 2, visible: true })] },
      { tMs: 60, source: 'raf', samples: [present(60, 0, { nodeId: 2, visible: false })] },
      { tMs: 80, source: 'raf', samples: [missing(80, 0)] },
      { tMs: 100, source: 'raf', samples: [present(100, 0, { nodeId: 2, visible: true })] },
    ];
    const s = computeRenderSummary(baseRecording(frames));
    const types = s.events.map((e) => e.type);
    expect(types).toContain('node_appeared');
    expect(types).toContain('node_ambiguous');
    expect(types).toContain('node_removed');
    expect(types).toContain('visibility_change');
    // 替换：present -> ambiguous -> present（nodeId 不同但中间隔了 ambiguous 不判 node_replaced），单独相邻 present 判 replaced
    const replaceFrames: RenderFrameRecord[] = [
      { tMs: 0, source: 'init', samples: [present(0, 0, { nodeId: 1 })] },
      { tMs: 10, source: 'raf', samples: [present(10, 0, { nodeId: 2 })] },
    ];
    expect(computeRenderSummary(baseRecording(replaceFrames)).events.some((e) => e.type === 'node_replaced')).toBe(true);
  });

  it('动画事件按时间排序、帧间隔统计、考虑 dt 的速度与位移跃变、截断标记', () => {
    const frames: RenderFrameRecord[] = [
      { tMs: 0, source: 'init', samples: [present(0, 0, { x: 0 })] },
      { tMs: 20, source: 'raf', samples: [present(20, 0, { x: 10 })] },
      // 第二个间隔只有 5ms，但位移 50px -> 速度远高于上一段
      { tMs: 25, source: 'raf', samples: [present(25, 0, { x: 60 })] },
      { tMs: 80, source: 'raf', samples: [present(80, 0, { x: 65 })] },
    ];
    const rec = baseRecording(frames);
    rec.markers.push({ type: 'keydown', tMs: 50, target: 'input' });
    const s = computeRenderSummary(rec);

    const animOrder = s.events.filter((e) => e.type.startsWith('animation_')).map((e) => e.type);
    expect(animOrder).toEqual(['animation_start', 'animation_cancel', 'animation_end']);
    expect(s.animationEventsTotal).toBe(3);

    expect(s.frameStats.frames).toBe(4);
    expect(s.frameStats.intervals).toBe(3);
    expect(s.frameStats.maxIntervalMs).toBe(55);
    expect(s.frameStats.longIntervalsTop[0]).toMatchObject({ startMs: 25, endMs: 80, intervalMs: 55 });

    expect(s.motion[0]).toBeTruthy();
    // x:10 -> 60 用 5ms：50px / 0.005s = 10000 px/s
    expect(s.motion[0]!.maxSpeedPxPerSec).toBe(10000);
    expect(s.motion[0]!.maxSpeedAtMs).toBe(25);
    expect(s.motion[0]!.topDisplacementJumps[0]).toMatchObject({ dtMs: 5, distancePx: 50, speedPxPerSec: 10000 });

    expect(s.interactionMarkersTotal).toBe(3);
    expect(s.interactionMarkers.every((m) => !('key' in m))).toBe(true);
    expect(s.timeBase).toMatchObject({ timeOrigin: 1700000000000, startPerfNow: 500 });
    expect(s.truncated).toBe(false);
  });

  it('相同 class 不同祖先（不同 nodeId）不合并；峰值属性取 peakMs 那一帧；替换节点不算速度', () => {
    const withAnc = (t: number, nodeIdAnc: number, cut: number, value: string, itemNodeId = 1, x = 0): RenderFrameRecord => ({
      tMs: t,
      source: 'raf',
      samples: [{
        state: 'present',
        targetIndex: 0,
        matchCount: 1,
        nodeId: itemNodeId,
        tMs: t,
        visible: true,
        intersectionRatio: 0.6,
        boundingBox: box(x, 0, 100, 60),
        clippingAncestors: [{
          nodeId: nodeIdAnc,
          selector: 'div.row',
          depth: 0,
          property: 'overflow-x',
          value,
          reasons: ['overflow-x:' + value],
          overflowX: value,
          overflowY: 'visible',
          contain: 'none',
          clipBox: box(0, 0, 50, 100),
          clippedEdges: { top: 0, right: cut, bottom: 0, left: 0 },
          active: true,
          borderRadius: '0px',
          approxTransform: false,
        }],
      } as unknown as TargetSampleResult],
    });
    const frames: RenderFrameRecord[] = [
      withAnc(0, 10, 10, 'hidden', 1, 0),
      withAnc(10, 10, 30, 'clip', 1, 0),
      { tMs: 20, source: 'raf', samples: [present(20, 0, { x: 0 })] },
      // 第二个同 class 'div.row' 但 nodeId=11 的不同祖先
      withAnc(30, 11, 18, 'hidden', 1, 0),
      withAnc(40, 11, 22, 'hidden', 1, 0),
      withAnc(50, 11, 0, 'visible', 1, 0),
    ];
    const s = computeRenderSummary(baseRecording(frames));
    const clips = s.events.filter((e) => e.type === 'clipping');
    expect(clips).toHaveLength(2);
    expect(clips[0]).toMatchObject({ startMs: 0, endMs: 10, peakMs: 10, maxClippedPx: 30, suspectedAncestor: { selector: 'div.row', property: 'overflow-x', value: 'clip', nodeId: 10 } });
    expect(clips[1]).toMatchObject({ startMs: 30, endMs: 40, suspectedAncestor: { nodeId: 11 } });
  });

  it('目标节点替换时不把跨节点位移算成同一元素速度', () => {
    const frames: RenderFrameRecord[] = [
      { tMs: 0, source: 'init', samples: [present(0, 0, { nodeId: 1, x: 0 })] },
      { tMs: 10, source: 'raf', samples: [present(10, 0, { nodeId: 1, x: 10 })] },
      // 节点被替换为 nodeId=2，x 突跳到 900：不是 nodeId=1 的运动速度
      { tMs: 20, source: 'raf', samples: [present(20, 0, { nodeId: 2, x: 900 })] },
      { tMs: 30, source: 'raf', samples: [present(30, 0, { nodeId: 2, x: 910 })] },
    ];
    const s = computeRenderSummary(baseRecording(frames));
    expect(s.events.some((e) => e.type === 'node_replaced')).toBe(true);
    const m = s.motion[0]!;
    expect(m.maxSpeedPxPerSec).toBe(1000);
    expect(m.topDisplacementJumps.every((j) => j.distancePx === 10)).toBe(true);
  });

  it('viewport_clipping 独立标识视口、不归因 DOM 祖先；全量摘要与 compact MCP 预览分离', () => {
    const frames: RenderFrameRecord[] = [];
    for (let i = 0; i < 20; i++) {
      const vpCut = i >= 2 && i <= 5 ? 40 : 0;
      const s = present(i * 10, 0, { x: 10 }) as Extract<TargetSampleResult, { state: 'present' }>;
      s.viewportClippedEdges = { top: 0, right: vpCut, bottom: 0, left: 0 };
      frames.push({ tMs: i * 10, source: 'raf', samples: [s] });
    }
    const s = computeRenderSummary(baseRecording(frames));
    const vpEvents = s.events.filter((e) => e.type === 'viewport_clipping');
    expect(vpEvents).toHaveLength(1);
    expect(vpEvents[0]).toMatchObject({ type: 'viewport_clipping', viewport: true, edge: 'right', startMs: 20, endMs: 50, maxClippedPx: 40 });
    expect(vpEvents[0]!.suspectedAncestor).toBeUndefined();

    // 构造 >100 条节点/可见性事件，验证纯计算全量、compact 裁剪到 <=50 且保留裁剪线索
    const manyFrames: RenderFrameRecord[] = [];
    for (let i = 0; i < 80; i++) {
      manyFrames.push(i % 2 === 0
        ? { tMs: i * 10, source: 'raf', samples: [present(i * 10, 0, { cutBottom: 15, x: i })] }
        : { tMs: i * 10, source: 'raf', samples: [missing(i * 10, 0)] });
    }
    const full = computeRenderSummary(baseRecording(manyFrames));
    expect(full.events.length).toBeGreaterThan(100);
    expect(full.eventsTruncated).toBe(false);

    const compact = compactRenderSummary(full);
    expect(compact.events.length).toBeLessThanOrEqual(50);
    expect(compact.eventsTotal).toBe(full.eventsTotal);
    expect(compact.eventsTruncated).toBe(true);
    expect(compact.previewTruncated).toBe(true);
    expect(compact.interactionMarkers.length).toBeLessThanOrEqual(20);
    // compact 里仍能看到 clipping 事件
    expect(compact.events.some((e) => e.type === 'clipping')).toBe(true);
  });

  function occSample(
    t: number,
    opts: {
      ratio: number | null;
      occ?: number;
      unocc?: number;
      unk?: number;
      occluders?: string[];
      nodeId?: number;
      visible?: boolean;
      interRatio?: number;
      vbWidth?: number;
      state?: string;
    }
  ): TargetSampleResult {
    const occ = opts.occ ?? (opts.ratio ? 8 : 0);
    const unocc = opts.unocc ?? (opts.ratio ? 1 : 9);
    const unk = opts.unk ?? 0;
    const sample = opts.state === 'missing'
      ? missing(t, 0)
      : present(t, 0, {
          nodeId: opts.nodeId ?? 1,
          visible: opts.visible ?? true,
          interRatio: opts.interRatio ?? 1,
          extra: {
            visibleBox: { x: 10, y: 10, width: opts.vbWidth ?? 100, height: 20, left: 10, top: 10, right: 10 + (opts.vbWidth ?? 100), bottom: 30 },
            occlusion: {
              pointsSampled: 9,
              occludedPoints: occ,
              unoccludedPoints: unocc,
              unknownPoints: unk,
              occludedRatio: opts.ratio,
              occluders: opts.occluders ?? (opts.ratio ? ['div#syd-cover-overlay'] : []),
            },
          },
        });
    return sample;
  }

  it('occlusion 短暂遮挡区间：仅在 include 含 occlusion 时开启，遇恢复/unknown/missing/完全裁剪/不可见/节点替换/断档分段', () => {
    const frames: RenderFrameRecord[] = [
      { tMs: 0, source: 'raf', samples: [occSample(0, { ratio: 0, occ: 0, unocc: 9 })] },
      { tMs: 10, source: 'raf', samples: [occSample(10, { ratio: 0.5, occ: 4, unocc: 4, unk: 1 })] },
      { tMs: 30, source: 'raf', samples: [occSample(30, { ratio: 1, occ: 8, unocc: 1, unk: 0 })] },
      { tMs: 50, source: 'raf', samples: [occSample(50, { ratio: 0.5, occ: 5, unocc: 4, unk: 0 })] },
      { tMs: 60, source: 'raf', samples: [occSample(60, { ratio: 0, occ: 0, unocc: 9 })] },
      { tMs: 70, source: 'raf', samples: [occSample(70, { ratio: 0.4, occ: 3, unocc: 6, unk: 0 })] },
      // 无法判定（occludedRatio null、decidedPoints=0）：关闭已有区间且不新开
      { tMs: 80, source: 'raf', samples: [occSample(80, { ratio: null, occ: 0, unocc: 0, unk: 9 })] },
      { tMs: 90, source: 'raf', samples: [occSample(90, { ratio: 0.3, occ: 3, unocc: 6 })] },
      { tMs: 100, source: 'raf', samples: [missing(100, 0)] },
      { tMs: 110, source: 'raf', samples: [occSample(110, { ratio: 0.5, occ: 5, unocc: 4 })] },
      // 目标节点替换：按目标 nodeId 分段
      { tMs: 120, source: 'raf', samples: [occSample(120, { ratio: 0.6, occ: 5, unocc: 4, nodeId: 2 })] },
      { tMs: 130, source: 'raf', samples: [occSample(130, { ratio: 0, occ: 0, unocc: 9, nodeId: 2 })] },
      { tMs: 140, source: 'raf', samples: [occSample(140, { ratio: 0.7, occ: 6, unocc: 3, nodeId: 2 })] },
      // 超过 maxContinuityGapMs 的大断档
      { tMs: 1500, source: 'raf', samples: [occSample(1500, { ratio: 0.7, occ: 6, unocc: 3, nodeId: 2 })] },
      { tMs: 1510, source: 'raf', samples: [occSample(1510, { ratio: 0, occ: 0, unocc: 9, nodeId: 2 })] },
      // 完全裁剪（intersectionRatio=0 / visibleBox 宽 0）与 visible:false 不算遮挡
      { tMs: 1520, source: 'raf', samples: [occSample(1520, { ratio: 1, occ: 9, unocc: 0, interRatio: 0 })] },
      { tMs: 1530, source: 'raf', samples: [occSample(1530, { ratio: 1, occ: 9, unocc: 0, interRatio: 0.5, vbWidth: 0 })] },
      { tMs: 1540, source: 'raf', samples: [occSample(1540, { ratio: 1, occ: 9, unocc: 0, visible: false })] },
    ];
    const rec = {
      ...baseRecording(frames),
      durationMs: 1600,
      include: ['geometry', 'visibility', 'clipping', 'animations', 'occlusion'],
    };
    const full = computeRenderSummary(rec);
    const occEvents = full.events.filter((e) => e.type === 'occlusion');
    expect(occEvents).toHaveLength(7);
    expect(full.occlusionEventsTotal).toBe(7);
    expect(full.occlusionEventsTruncated).toBe(false);
    expect(full.eventsTruncated).toBe(false);

    expect(occEvents[0]).toMatchObject({
      type: 'occlusion',
      target: '.b3-menu',
      targetIndex: 0,
      startMs: 10,
      endMs: 50,
      peakMs: 30,
      maxOccludedRatio: 1,
      occludedPoints: 8,
      decidedPoints: 9,
      occluders: ['div#syd-cover-overlay'],
      heuristic: true,
    });
    expect(occEvents.map((e) => [e.startMs, e.endMs, e.peakMs])).toEqual([
      [10, 50, 30],
      [70, 70, 70],
      [90, 90, 90],
      [110, 110, 110],
      [120, 120, 120],
      [140, 140, 140],
      [1500, 1500, 1500],
    ]);

    // include 不含 occlusion（即使外部塞了 occlusion 数据）也不生成遮挡区间
    const noOcc = computeRenderSummary(baseRecording(frames));
    expect(noOcc.events.filter((e) => e.type === 'occlusion')).toHaveLength(0);
    expect(noOcc.occlusionEventsTotal).toBe(0);
  });

  it('clipping/viewport_clipping 按目标 nodeId 连续性分段，祖先 nodeId 稳定时 class 变化不分裂、峰值取当刻 selector/value、previousCleanMs 规则', () => {
    const mkSample = (t: number, nodeId: number, cutB: number, vpR: number, sel = 'div.clip-a', val = 'hidden') =>
      present(t, 0, {
        nodeId,
        clippingAncestors: cutB > 0
          ? [{
              nodeId: 10, selector: sel, depth: 0, property: 'overflow-y', value: val, reasons: [],
              overflowX: 'visible', overflowY: val, contain: 'none',
              clipBox: box(0, 0, 100, 60),
              clippedEdges: { top: 0, right: 0, bottom: cutB, left: 0 },
              active: true, borderRadius: '0px', approxTransform: false,
            }]
          : [],
        extra: { viewportClippedEdges: { top: 0, right: vpR, bottom: 0, left: 0 } },
      });
    const frames: RenderFrameRecord[] = [
      { tMs: 0, source: 'raf', samples: [mkSample(0, 1, 0, 0)] },
      { tMs: 10, source: 'raf', samples: [mkSample(10, 1, 10, 10, 'div.clip-a', 'hidden')] },
      { tMs: 20, source: 'raf', samples: [mkSample(20, 1, 30, 12, 'div.clip-a phase-2', 'clip')] },
      { tMs: 30, source: 'raf', samples: [mkSample(30, 1, 0, 0)] },
      // 正常相邻连续：前一个本边未裁的 present 样本是 t=30
      { tMs: 40, source: 'raf', samples: [mkSample(40, 1, 15, 0)] },
      // 目标 nodeId 从 1 换成 2：分段，且新段 previousCleanMs 为 null（尽管祖先 nodeId=10 未变且前帧在裁）
      { tMs: 50, source: 'raf', samples: [mkSample(50, 2, 22, 20)] },
      { tMs: 60, source: 'raf', samples: [mkSample(60, 2, 0, 0)] },
      // missing 之后再裁：previousCleanMs 为 null
      { tMs: 70, source: 'raf', samples: [missing(70, 0)] },
      { tMs: 80, source: 'raf', samples: [mkSample(80, 2, 14, 0)] },
      { tMs: 90, source: 'raf', samples: [mkSample(90, 2, 0, 0)] },
      // 大断档之后再裁：previousCleanMs 为 null
      { tMs: 2000, source: 'raf', samples: [mkSample(2000, 2, 16, 0)] },
      { tMs: 2010, source: 'raf', samples: [mkSample(2010, 2, 0, 0)] },
    ];
    const s = computeRenderSummary(baseRecording(frames));
    const bottomClips = s.events.filter((e) => e.type === 'clipping' && e.edge === 'bottom');
    expect(bottomClips.map((e) => [e.startMs, e.endMs, e.peakMs, e.previousCleanMs])).toEqual([
      [10, 20, 20, 0],
      [40, 40, 40, 30],
      [50, 50, 50, null],
      [80, 80, 80, null],
      [2000, 2000, 2000, null],
    ]);
    // 同一祖先 nodeId=10 仅 class/value 改变未分裂，峰值 selector/value 为 peakMs（t=20）那一帧
    expect(bottomClips[0]!.suspectedAncestor).toMatchObject({ nodeId: 10, selector: 'div.clip-a phase-2', value: 'clip' });
    expect(bottomClips[0]!.maxClippedPx).toBe(30);

    const vpClips = s.events.filter((e) => e.type === 'viewport_clipping');
    expect(vpClips.map((e) => [e.startMs, e.endMs, e.maxClippedPx, e.previousCleanMs])).toEqual([
      [10, 20, 12, 0],
      [50, 50, 20, null],
    ]);
    expect(vpClips.every((e) => e.viewport === true && !e.suspectedAncestor)).toBe(true);
  });

  it('compactRenderSummary 截断标志按实际入选计算：25 条 clipping 全显示时不报 truncated，20/10/50 优先级与实际入选一致', () => {
    // 25 条离散 clipping（与少量其他事件合计 <50）全部入选：clippingEventsTruncated/eventsTruncated/previewTruncated 均 false
    const frames25: RenderFrameRecord[] = [{ tMs: 0, source: 'raf', samples: [present(0, 0)] }];
    for (let i = 0; i < 25; i++) {
      frames25.push({ tMs: 100 + i * 100, source: 'raf', samples: [present(100 + i * 100, 0, { cutBottom: 20 })] });
      frames25.push({ tMs: 120 + i * 100, source: 'raf', samples: [present(120 + i * 100, 0)] });
    }
    const full25 = computeRenderSummary(baseRecording(frames25));
    expect(full25.events.filter((e) => e.type === 'clipping')).toHaveLength(25);
    const compact25 = compactRenderSummary(full25);
    expect(compact25.events.filter((e) => e.type === 'clipping')).toHaveLength(25);
    expect(compact25.clippingEventsTotal).toBe(25);
    expect(compact25.clippingEventsTruncated).toBe(false);
    expect(compact25.occlusionEventsTruncated).toBe(false);
    expect(compact25.eventsTruncated).toBe(false);
    expect(compact25.previewTruncated).toBe(false);

    // 混合：30 条裁剪（穿插在 early）+ 20 条遮挡（穿插在 late）+ 40 个其它状态事件
    const framesMix: RenderFrameRecord[] = [];
    for (let i = 0; i < 30; i++) {
      const t = 10 + i * 30;
      framesMix.push({ tMs: t, source: 'raf', samples: [present(t, 0, { cutBottom: 10 + (i % 3) })] });
      framesMix.push({ tMs: t + 12, source: 'raf', samples: [present(t + 12, 0)] });
    }
    for (let j = 0; j < 20; j++) {
      const t = 2000 + j * 40;
      framesMix.push({ tMs: t, source: 'raf', samples: [occSample(t, { ratio: 1, occ: 9, unocc: 0, occluders: [`div#ov-${j}`] })] });
      framesMix.push({ tMs: t + 15, source: 'raf', samples: [occSample(t + 15, { ratio: 0, occ: 0, unocc: 9 })] });
    }
    for (let k = 0; k < 40; k++) {
      const t = 4000 + k * 20;
      framesMix.push(k % 2 === 0
        ? { tMs: t, source: 'raf', samples: [missing(t, 0)] }
        : { tMs: t, source: 'raf', samples: [present(t, 0)] });
    }
    const fullMix = computeRenderSummary({ ...baseRecording(framesMix), include: ['geometry', 'clipping', 'occlusion'], durationMs: 5000 });
    expect(fullMix.clippingEventsTotal).toBe(30);
    expect(fullMix.occlusionEventsTotal).toBe(20);
    expect(fullMix.eventsTotal).toBeGreaterThan(80);
    const fullEventRefsBefore = fullMix.events.slice();
    const compactMix = compactRenderSummary(fullMix);

    expect(compactMix.events.length).toBe(50);
    expect(compactMix.eventsTotal).toBe(fullMix.eventsTotal);
    expect(compactMix.eventsTruncated).toBe(true);
    expect(compactMix.previewTruncated).toBe(true);
    // 前 20 条裁剪与全部前 10 条遮挡必被保留（即使后续补齐名额给其它事件）
    const chosenClips = compactMix.events.filter((e) => e.type === 'clipping' || e.type === 'viewport_clipping');
    const chosenOcc = compactMix.events.filter((e) => e.type === 'occlusion');
    expect(chosenClips.length).toBeGreaterThanOrEqual(20);
    expect(chosenOcc.length).toBeGreaterThanOrEqual(10);
    const allClipStarts = fullMix.events.filter((e) => e.type === 'clipping' || e.type === 'viewport_clipping').map((e) => e.startMs);
    for (const s of allClipStarts.slice(0, 20)) expect(chosenClips.some((e) => e.startMs === s)).toBe(true);
    const allOccStarts = fullMix.events.filter((e) => e.type === 'occlusion').map((e) => e.startMs);
    for (const s of allOccStarts.slice(0, 10)) expect(chosenOcc.some((e) => e.startMs === s)).toBe(true);
    // 截断标志与实际入选数量严格一致
    expect(compactMix.clippingEventsTruncated).toBe(chosenClips.length < 30);
    expect(compactMix.occlusionEventsTruncated).toBe(chosenOcc.length < 20);
    // 输出按 startMs 升序、无重复对象引用，且不改动全量数组
    const sortedMs = compactMix.events.map((e) => e.startMs ?? e.tMs ?? 0);
    expect(sortedMs).toEqual([...sortedMs].sort((a, b) => a - b));
    expect(new Set(compactMix.events).size).toBe(compactMix.events.length);
    expect(fullMix.events).toEqual(fullEventRefsBefore);
    expect(fullMix.events.length).toBe(fullMix.eventsTotal);

    // 裁剪事件不足 20 时，预留名额外的遮挡可由 50 剩余配额按时间序补齐，且按实际入选计算截断标记
    const fewClipsManyOcc = {
      ...fullMix,
      events: [
        ...fullMix.events.filter((e) => e.type === 'clipping').slice(0, 3),
        ...fullMix.events.filter((e) => e.type === 'occlusion'),
      ],
      clippingEventsTotal: 3,
      eventsTotal: 23,
      eventsTruncated: false as const,
    };
    const compactFill = compactRenderSummary(fewClipsManyOcc);
    expect(compactFill.events).toHaveLength(23);
    expect(compactFill.events.filter((e) => e.type === 'occlusion')).toHaveLength(20);
    expect(compactFill.clippingEventsTruncated).toBe(false);
    expect(compactFill.occlusionEventsTruncated).toBe(false);
    expect(compactFill.eventsTruncated).toBe(false);
    expect(compactFill.previewTruncated).toBe(false);
  });
});
