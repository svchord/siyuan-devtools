/**
 * Render 录制的 Node 侧纯摘要（不访问页面 DOM，只对录制期采集的历史样本做聚合）。
 * computeRenderSummary 返回完整计算（全量 events 与 interactionMarkers，写入压缩归档）；
 * compactRenderSummary 从中生成给 MCP 的紧凑预览（上限事件/markers，保留裁剪区间线索与总数/截断标记）。
 */
import type {
  ClippingAncestorInfo,
  RenderAnimationEvent,
  RenderFrameRecord,
  RenderInteractionMarker,
  TargetMeasurement,
  TargetSampleResult,
} from '../../page-scripts/rendering.ts';

export const RENDER_CLIP_EPSILON_PX = 0.5;

export interface StoredRenderData {
  recordingId: string;
  pageId: number;
  status: 'recording' | 'frozen' | 'stopped';
  include: string[];
  targets: Array<{ kind: 'selector' | 'uid'; selector?: string; uid?: string; label: string }>;
  frames: RenderFrameRecord[];
  markers: RenderInteractionMarker[];
  animationEvents: RenderAnimationEvent[];
  truncated: boolean;
  truncatedReasons: string[];
  stopReason: string | null;
  interrupted: boolean;
  timeOrigin: number;
  startPerfNow: number;
  startEpochMs: number;
  startedAtEpochMs: number;
  endedAtEpochMs: number | null;
  durationMs: number;
}

type IndexedTargetSample = TargetSampleResult & { targetIndex?: number };

export interface RenderSummaryEvent {
  type: string;
  target?: string;
  targetIndex?: number;
  tMs?: number;
  startMs?: number;
  endMs?: number;
  previousCleanMs?: number | null;
  peakMs?: number;
  edge?: 'top' | 'right' | 'bottom' | 'left';
  maxClippedPx?: number;
  minIntersectionRatio?: number;
  maxOccludedRatio?: number;
  occluders?: string[];
  occludedPoints?: number;
  decidedPoints?: number;
  heuristic?: boolean;
  suspectedAncestor?: { selector: string; property: string; value: string; nodeId?: number };
  viewport?: boolean;
  matchCount?: number;
  initial?: boolean;
  from?: boolean;
  to?: boolean;
  visibilityReasons?: string[];
  animation?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface RenderMotionTargetSummary {
  target: string;
  targetIndex: number;
  presentSamples: number;
  maxSpeedPxPerSec: number;
  maxSpeedAtMs: number | null;
  medianSpeedPxPerSec: number;
  maxSingleFrameDisplacementPx: number;
  topDisplacementJumps: Array<{
    fromMs: number;
    atMs: number;
    dtMs: number;
    dx: number;
    dy: number;
    distancePx: number;
    speedPxPerSec: number;
  }>;
}

export interface RenderSummary {
  recordingId: string;
  pageId: number;
  status: StoredRenderData['status'];
  durationMs: number;
  rangeMs: { min: number; max: number };
  timeBase: {
    timeOrigin: number;
    startPerfNow: number;
    startEpochMs: number;
    units: string;
  };
  frameStats: {
    frames: number;
    intervals: number;
    meanIntervalMs: number;
    medianIntervalMs: number;
    p95IntervalMs: number;
    maxIntervalMs: number;
    over32Ms: number;
    over50Ms: number;
    over100Ms: number;
    longIntervalsTop: Array<{ startMs: number; endMs: number; intervalMs: number }>;
    note: string;
  };
  motion: RenderMotionTargetSummary[];
  /** 完整计算：全量事件（上限受录制样本量约束）；compact 预览由 compactRenderSummary 生成 */
  events: RenderSummaryEvent[];
  eventsTotal: number;
  eventsTruncated: boolean;
  clippingEventsTotal?: number;
  clippingEventsTruncated?: boolean;
  occlusionEventsTotal?: number;
  occlusionEventsTruncated?: boolean;
  previewTruncated?: boolean;
  interactionMarkers: RenderInteractionMarker[];
  interactionMarkersTotal: number;
  interactionMarkersTruncated: boolean;
  animationEventsTotal: number;
  truncated: boolean;
  truncatedReasons: string[];
  stopReason: string | null;
  interrupted: boolean;
  limitations: string[];
}

function round(value: number, digits = 2): number {
  if (!Number.isFinite(value)) return 0;
  const f = 10 ** digits;
  const out = Math.round(value * f) / f;
  return Object.is(out, -0) ? 0 : out;
}

function percentile(sorted: number[], ratio: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(ratio * sorted.length) - 1));
  return round(sorted[idx]!);
}

function edgeOf(name: string): 'top' | 'right' | 'bottom' | 'left' {
  return name === 'top' || name === 'right' || name === 'bottom' || name === 'left' ? name : 'top';
}

type EdgeName = 'top' | 'right' | 'bottom' | 'left';

export function computeRenderSummary(recording: StoredRenderData): RenderSummary {
  const targetLabel = (index: number): string => recording.targets[index]?.label ?? `target[${index}]`;

  const byTarget = new Map<number, Array<{ sample: IndexedTargetSample; tMs: number }>>();
  const frames = recording.frames;
  for (const frame of frames) {
    for (const sample of frame.samples) {
      const idx = sample.targetIndex;
      let list = byTarget.get(idx);
      if (!list) {
        list = [];
        byTarget.set(idx, list);
      }
      list.push({ sample: sample as IndexedTargetSample, tMs: frame.tMs });
    }
  }

  const intervals: number[] = [];
  const intervalRecords: Array<{ startMs: number; endMs: number; intervalMs: number }> = [];
  for (let i = 1; i < frames.length; i++) {
    const dt = round(frames[i]!.tMs - frames[i - 1]!.tMs);
    if (dt >= 0) {
      intervals.push(dt);
      intervalRecords.push({ startMs: round(frames[i - 1]!.tMs), endMs: round(frames[i]!.tMs), intervalMs: dt });
    }
  }
  const sortedIntervals = [...intervals].sort((a, b) => a - b);
  const meanIntervalMs = intervals.length > 0 ? round(intervals.reduce((a, b) => a + b, 0) / intervals.length) : 0;
  const medianIntervalMs = percentile(sortedIntervals, 0.5);
  intervalRecords.sort((a, b) => b.intervalMs - a.intervalMs);
  const maxContinuityGapMs = Math.min(800, Math.max(300, (medianIntervalMs || 16.7) * 4));

  const eventsWithSort: Array<{ sortMs: number; order: number; event: RenderSummaryEvent }> = [];
  let orderCounter = 0;
  const pushEvent = (sortMs: number, event: RenderSummaryEvent): void => {
    eventsWithSort.push({ sortMs, order: orderCounter++, event });
  };

  const motion: RenderMotionTargetSummary[] = [];
  const includeClipping = recording.include.includes('clipping');
  const includeOcclusion = recording.include.includes('occlusion');

  for (const [index, list] of [...byTarget.entries()].sort((a, b) => a[0] - b[0])) {
    type OpenInterval = {
      kind: 'clipping' | 'viewport_clipping';
      edge: EdgeName;
      selector: string;
      nodeId: number | null;
      startMs: number;
      lastMs: number;
      previousCleanMs: number | null;
      peakMs: number;
      maxClippedPx: number;
      minIntersectionRatio: number;
      property: string;
      value: string;
    };
    type OpenOcclusion = {
      nodeId: number | null;
      startMs: number;
      lastMs: number;
      peakMs: number;
      maxOccludedRatio: number;
      occluders: string[];
      occludedPoints: number;
      unoccludedPoints: number;
    };
    const openByKey = new Map<string, OpenInterval>();
    // 只保留紧邻上一帧正在裁剪/活动的 key 集合，避免每帧遍历全历史 seenKeys
    let prevActiveKeys = new Set<string>();
    let openOcc: OpenOcclusion | null = null;

    const closeOcc = (): void => {
      if (!openOcc) return;
      const decided = openOcc.occludedPoints + openOcc.unoccludedPoints;
      pushEvent(openOcc.startMs, {
        type: 'occlusion',
        target: targetLabel(index),
        targetIndex: index,
        startMs: round(openOcc.startMs),
        endMs: round(openOcc.lastMs),
        peakMs: round(openOcc.peakMs),
        maxOccludedRatio: round(openOcc.maxOccludedRatio, 4),
        occludedPoints: openOcc.occludedPoints,
        decidedPoints: decided,
        occluders: openOcc.occluders.slice(0, 5),
        heuristic: true,
      });
      openOcc = null;
    };

    const closeOpen = (key: string, open: OpenInterval): void => {
      const base: RenderSummaryEvent = {
        type: open.kind,
        target: targetLabel(index),
        targetIndex: index,
        startMs: round(open.startMs),
        endMs: round(open.lastMs),
        previousCleanMs: open.previousCleanMs === null ? null : round(open.previousCleanMs),
        peakMs: round(open.peakMs),
        edge: edgeOf(open.edge),
        maxClippedPx: round(open.maxClippedPx),
        minIntersectionRatio: round(open.minIntersectionRatio, 4),
      };
      if (open.kind === 'clipping') {
        base.suspectedAncestor = {
          selector: open.selector,
          property: open.property,
          value: open.value,
          ...(open.nodeId !== null ? { nodeId: open.nodeId } : {}),
        };
      } else {
        // 视口裁剪独立标记，不归因于任何 DOM 祖先
        base.viewport = true;
      }
      pushEvent(open.startMs, base);
      openByKey.delete(key);
    };

    let prevSample: IndexedTargetSample | null = null;
    let prevSampleT = 0;
    let prevState: string | null = null;
    let prevNodeId: number | null = null;
    let prevVisible: boolean | undefined;

    const jumpCandidates: Array<{ fromMs: number; atMs: number; dtMs: number; dx: number; dy: number; distancePx: number; speedPxPerSec: number }> = [];
    const speeds: number[] = [];
    let presentSamples = 0;
    let maxSpeed = 0;
    let maxSpeedAt: number | null = null;
    let maxDisp = 0;

    for (const entry of list) {
      const s = entry.sample;
      const t = entry.tMs;
      const state = s.state;

      // 节点出现/替换/移除/多义
      if (state === 'present') {
        const nodeId = (s as { nodeId?: number }).nodeId ?? 0;
        if (prevState === 'present' && prevSample) {
          const prevId = (prevSample as { nodeId?: number }).nodeId ?? 0;
          if (nodeId !== prevId) {
            pushEvent(t, { type: 'node_replaced', target: targetLabel(index), targetIndex: index, tMs: round(t), matchCount: 1 });
          }
        } else if (prevState !== null) {
          pushEvent(t, { type: 'node_appeared', target: targetLabel(index), targetIndex: index, tMs: round(t), initial: false, matchCount: 1 });
        } else {
          pushEvent(t, { type: 'node_appeared', target: targetLabel(index), targetIndex: index, tMs: round(t), initial: true, matchCount: 1 });
        }
      } else if (state === 'missing') {
        if (prevState === 'present') {
          pushEvent(t, { type: 'node_removed', target: targetLabel(index), targetIndex: index, tMs: round(t) });
        }
      } else if (state === 'ambiguous') {
        if (prevState !== 'ambiguous') {
          pushEvent(t, {
            type: 'node_ambiguous',
            target: targetLabel(index),
            targetIndex: index,
            tMs: round(t),
            matchCount: (s as { matchCount?: number }).matchCount ?? 0,
          });
        }
      }

      // 可见性变化
      const curVisible = typeof s.visible === 'boolean' ? s.visible : undefined;
      if (prevVisible !== undefined && curVisible !== undefined && curVisible !== prevVisible) {
        pushEvent(t, {
          type: 'visibility_change',
          target: targetLabel(index),
          targetIndex: index,
          tMs: round(t),
          from: prevVisible,
          to: curVisible,
          visibilityReasons: (s as TargetMeasurement).visibilityReasons?.slice(0, 4) ?? [],
        });
      }
      if (curVisible !== undefined) prevVisible = curVisible;

      // 运动速度与位移跃变（只在同一节点身份上计算，替换节点不当作同一元素的速度）
      if (state === 'present') {
        const box = (s as TargetMeasurement).boundingBox;
        const curNodeId = (s as { nodeId?: number }).nodeId ?? null;
        if (box) {
          presentSamples += 1;
          if (
            prevSample &&
            prevSample.state === 'present' &&
            prevSample.boundingBox &&
            prevNodeId !== null &&
            curNodeId !== null &&
            prevNodeId === curNodeId
          ) {
            const dtMs = t - prevSampleT;
            if (dtMs > 0) {
              const dx = round(box.x - prevSample.boundingBox.x);
              const dy = round(box.y - prevSample.boundingBox.y);
              const dist = Math.hypot(dx, dy);
              const speed = dist / (dtMs / 1000);
              speeds.push(speed);
              if (speed > maxSpeed) {
                maxSpeed = speed;
                maxSpeedAt = t;
              }
              if (dist > maxDisp) maxDisp = dist;
              if (dist >= 1) {
                jumpCandidates.push({ fromMs: round(prevSampleT), atMs: round(t), dtMs: round(dtMs), dx, dy, distancePx: round(dist), speedPxPerSec: round(speed) });
              }
            }
          }
        }
      }

      const curNodeId = state === 'present' ? ((s as { nodeId?: number }).nodeId ?? null) : null;
      const sameTargetIdentity =
        prevSample !== null &&
        prevSample.state === 'present' &&
        state === 'present' &&
        prevNodeId !== null &&
        curNodeId !== null &&
        prevNodeId === curNodeId;
      const contiguousPrev = sameTargetIdentity && t >= prevSampleT && t - prevSampleT <= maxContinuityGapMs;

      // 连续裁剪区间：按目标 nodeId 连续性分段；祖先有稳定 nodeId 时只按 id+edge 为 key（class 变化不分裂）
      if (includeClipping || recording.include.includes('visibility')) {
        type ActiveInfo = {
          kind: 'clipping' | 'viewport_clipping';
          edge: EdgeName;
          selector: string;
          nodeId: number | null;
          cut: number;
          ratio: number;
          property: string;
          value: string;
        };
        const activeKeys = new Map<string, ActiveInfo>();
        if (state === 'present') {
          const ratio = typeof (s as TargetMeasurement).intersectionRatio === 'number' ? (s as TargetMeasurement).intersectionRatio! : 1;
          if (includeClipping) {
            const clippers = ((s as TargetMeasurement).clippingAncestors ?? []) as ClippingAncestorInfo[];
            for (const anc of clippers) {
              for (const edgeName of ['top', 'right', 'bottom', 'left'] as const) {
                const cut = anc.clippedEdges?.[edgeName] ?? 0;
                if (cut > RENDER_CLIP_EPSILON_PX) {
                  const key =
                    anc.nodeId !== undefined && anc.nodeId !== null
                      ? `A\u0000${edgeName}\u0000id:${anc.nodeId}`
                      : `A\u0000${edgeName}\u0000sel:${anc.selector}`;
                  const prev = activeKeys.get(key) as ActiveInfo | undefined;
                  if (!prev || cut > prev.cut) {
                    activeKeys.set(key, {
                      kind: 'clipping', edge: edgeName, selector: anc.selector, nodeId: anc.nodeId ?? null,
                      cut, ratio, property: anc.property, value: anc.value,
                    });
                  }
                }
              }
            }
          }
          const vpEdges = (s as TargetMeasurement).viewportClippedEdges;
          if (vpEdges) {
            for (const edgeName of ['top', 'right', 'bottom', 'left'] as const) {
              const cut = vpEdges[edgeName] ?? 0;
              if (cut > RENDER_CLIP_EPSILON_PX) {
                const key = `V\u0000${edgeName}`;
                activeKeys.set(key, {
                  kind: 'viewport_clipping', edge: edgeName, selector: ':viewport', nodeId: null,
                  cut, ratio, property: 'viewport', value: 'viewport',
                });
              }
            }
          }
        }

        for (const [key, open] of Array.from(openByKey.entries())) {
          if (!activeKeys.has(key) || !contiguousPrev || t - open.lastMs > maxContinuityGapMs) {
            closeOpen(key, open);
          }
        }

        for (const [key, info] of activeKeys) {
          const existing = openByKey.get(key);
          if (existing) {
            existing.lastMs = t;
            existing.minIntersectionRatio = Math.min(existing.minIntersectionRatio, info.ratio);
            if (info.cut > existing.maxClippedPx) {
              existing.maxClippedPx = info.cut;
              existing.peakMs = t;
              existing.selector = info.selector;
              existing.property = info.property;
              existing.value = info.value;
            }
          } else {
            const prevClean =
              contiguousPrev && !prevActiveKeys.has(key) && prevSample && prevSample.state === 'present'
                ? prevSampleT
                : null;
            openByKey.set(key, {
              kind: info.kind,
              edge: info.edge,
              selector: info.selector,
              nodeId: info.nodeId,
              startMs: t,
              lastMs: t,
              previousCleanMs: prevClean,
              peakMs: t,
              maxClippedPx: info.cut,
              minIntersectionRatio: info.ratio,
              property: info.property,
              value: info.value,
            });
          }
        }
        prevActiveKeys = new Set(activeKeys.keys());
      } else {
        prevActiveKeys = new Set();
      }

      // 短暂遮挡连续区间：只在显式开启 occlusion 且本帧已判定、比例>0、非完全裁剪/present 可见时累计
      let occSample: { ratio: number; occluders: string[]; occludedPoints: number; unoccludedPoints: number } | null = null;
      if (includeOcclusion && state === 'present' && s.visible !== false) {
        const occ = (s as TargetMeasurement).occlusion;
        const vb = (s as TargetMeasurement).visibleBox;
        const interRatio = (s as TargetMeasurement).intersectionRatio;
        const fullyClipped =
          (typeof interRatio === 'number' && interRatio <= 0) ||
          (vb ? vb.width <= 0 || vb.height <= 0 : false);
        if (occ && !fullyClipped && typeof occ.occludedRatio === 'number' && Number.isFinite(occ.occludedRatio)) {
          const occludedPoints = typeof occ.occludedPoints === 'number' ? occ.occludedPoints : 0;
          const unoccludedPoints = typeof occ.unoccludedPoints === 'number' ? occ.unoccludedPoints : 0;
          const decidedPoints = occludedPoints + unoccludedPoints;
          if (decidedPoints > 0 && occ.occludedRatio > 0) {
            occSample = {
              ratio: occ.occludedRatio,
              occluders: Array.isArray(occ.occluders) ? occ.occluders.slice(0, 5) : [],
              occludedPoints,
              unoccludedPoints,
            };
          }
        }
      }
      if (openOcc && (!occSample || !contiguousPrev || openOcc.nodeId !== curNodeId || t - openOcc.lastMs > maxContinuityGapMs)) {
        closeOcc();
      }
      if (occSample && curNodeId !== null) {
        if (openOcc) {
          openOcc.lastMs = t;
          if (occSample.ratio > openOcc.maxOccludedRatio) {
            openOcc.maxOccludedRatio = occSample.ratio;
            openOcc.peakMs = t;
            openOcc.occluders = occSample.occluders;
            openOcc.occludedPoints = occSample.occludedPoints;
            openOcc.unoccludedPoints = occSample.unoccludedPoints;
          }
        } else {
          openOcc = {
            nodeId: curNodeId,
            startMs: t,
            lastMs: t,
            peakMs: t,
            maxOccludedRatio: occSample.ratio,
            occluders: occSample.occluders,
            occludedPoints: occSample.occludedPoints,
            unoccludedPoints: occSample.unoccludedPoints,
          };
        }
      }

      prevSample = s;
      prevSampleT = t;
      prevState = state;
      prevNodeId = state === 'present' ? ((s as { nodeId?: number }).nodeId ?? null) : null;
    }

    for (const [key, open] of Array.from(openByKey.entries())) closeOpen(key, open);
    closeOcc();

    jumpCandidates.sort((a, b) => b.speedPxPerSec - a.speedPxPerSec);
    const sortedSpeeds = [...speeds].sort((a, b) => a - b);
    motion.push({
      target: targetLabel(index),
      targetIndex: index,
      presentSamples,
      maxSpeedPxPerSec: round(maxSpeed),
      maxSpeedAtMs: maxSpeedAt === null ? null : round(maxSpeedAt),
      medianSpeedPxPerSec: percentile(sortedSpeeds, 0.5),
      maxSingleFrameDisplacementPx: round(maxDisp),
      topDisplacementJumps: jumpCandidates.slice(0, 8),
    });
  }

  for (const ev of recording.animationEvents) {
    pushEvent(ev.tMs, {
      type: ev.type,
      target: targetLabel(ev.targetIndex),
      targetIndex: ev.targetIndex,
      tMs: round(ev.tMs),
      animation: { ...ev.animation },
    });
  }

  eventsWithSort.sort((a, b) => a.sortMs - b.sortMs || a.order - b.order);
  const allEvents = eventsWithSort.map((item) => item.event);
  const clippingCount = allEvents.filter((e) => e.type === 'clipping' || e.type === 'viewport_clipping').length;
  const occlusionCount = allEvents.filter((e) => e.type === 'occlusion').length;

  return {
    recordingId: recording.recordingId,
    pageId: recording.pageId,
    status: recording.status,
    durationMs: round(recording.durationMs),
    rangeMs: { min: 0, max: round(recording.durationMs) },
    timeBase: {
      timeOrigin: round(recording.timeOrigin, 4),
      startPerfNow: round(recording.startPerfNow, 4),
      startEpochMs: round(recording.startEpochMs, 2),
      units:
        'tMs/startMs/endMs/peakMs 均为相对录制起点的毫秒（performance.now() 差值）；对应 epoch 毫秒约为 timeOrigin + startPerfNow + tMs',
    },
    frameStats: {
      frames: frames.length,
      intervals: intervals.length,
      meanIntervalMs,
      medianIntervalMs,
      p95IntervalMs: percentile(sortedIntervals, 0.95),
      maxIntervalMs: intervalRecords[0]?.intervalMs ?? 0,
      over32Ms: intervals.filter((v) => v > 32).length,
      over50Ms: intervals.filter((v) => v > 50).length,
      over100Ms: intervals.filter((v) => v > 100).length,
      longIntervalsTop: intervalRecords.slice(0, 10),
      note: '帧间隔来自页面 rAF 与兜底计时器采样；后台标签页节流、无视觉更新或截图开销都可能拉长间隔，长间隔是卡顿线索而非单独因果证据',
    },
    motion,
    events: allEvents,
    eventsTotal: allEvents.length,
    eventsTruncated: false,
    clippingEventsTotal: clippingCount,
    clippingEventsTruncated: false,
    occlusionEventsTotal: occlusionCount,
    occlusionEventsTruncated: false,
    previewTruncated: false,
    interactionMarkers: recording.markers.slice(),
    interactionMarkersTotal: recording.markers.length,
    interactionMarkersTruncated: false,
    animationEventsTotal: recording.animationEvents.length,
    truncated: recording.truncated,
    truncatedReasons: recording.truncatedReasons.slice(),
    stopReason: recording.stopReason,
    interrupted: recording.interrupted,
    limitations: [
      '裁剪面积为轴对齐盒相交估算，各边裁剪量 clamp 到目标自身对应轴尺寸（0..目标宽/高）；clip-path/mask/圆角/3D 变换仅以 suspectedEffects/limitations 标注疑点',
      'DOM 祖先裁剪与 viewport_clipping 分开聚合；相同 class 但不同节点按祖先 nodeId 区分，同一祖先 class 变化不分裂；目标 nodeId 替换/missing/大断档时分段且 previousCleanMs 为 null',
      'occlusion 为 elementsFromPoint 抽样启发式且排除自身/后代（目标不在命中栈记 unknown），与裁剪相互独立；type:"occlusion" 区间仅在 include 显式含 occlusion 时按连续实测遮挡聚合（遇 unknown/missing/完全裁剪/节点替换/断档分段），均为启发式证据',
      'clipping 事件的 startMs/endMs 为实际观测到裁剪的采样时刻，真实起止介于 previousCleanMs 与相邻样本之间',
      '节点跃变、最大速度与长帧间隔是候选线索（非错误定论）；动画控制仅覆盖 WAAPI，不接管任意 JS rAF 动画',
    ],
  };
}

export interface CompactSummaryOptions {
  maxEvents?: number;
  maxClippingEvents?: number;
  maxOcclusionEvents?: number;
  maxMarkers?: number;
  maxPreviewJumps?: number;
}

/** 从全量纯摘要生成 MCP 紧凑预览：保证裁剪与遮挡区间线索可见，其余信息给总数与按实际入选计算的截断标记。 */
export function compactRenderSummary(full: RenderSummary, options: CompactSummaryOptions = {}): RenderSummary {
  const maxEvents = options.maxEvents ?? 50;
  const maxClippingEvents = options.maxClippingEvents ?? 20;
  const maxOcclusionEvents = options.maxOcclusionEvents ?? 10;
  const maxMarkers = options.maxMarkers ?? 20;
  const maxJumps = options.maxPreviewJumps ?? 4;

  const clipLike = full.events.filter((e) => e.type === 'clipping' || e.type === 'viewport_clipping');
  const occLike = full.events.filter((e) => e.type === 'occlusion');
  const chosen: RenderSummaryEvent[] = [];
  const chosenSet = new Set<RenderSummaryEvent>();
  const pushChoice = (ev: RenderSummaryEvent): void => {
    if (chosen.length >= maxEvents || chosenSet.has(ev)) return;
    chosenSet.add(ev);
    chosen.push(ev);
  };
  for (const ev of clipLike.slice(0, Math.min(maxClippingEvents, maxEvents))) pushChoice(ev);
  for (const ev of occLike.slice(0, Math.min(maxOcclusionEvents, Math.max(0, maxEvents - chosen.length)))) pushChoice(ev);
  for (const ev of full.events) {
    if (chosen.length >= maxEvents) break;
    pushChoice(ev);
  }
  chosen.sort((a, b) => (a.startMs ?? a.tMs ?? 0) - (b.startMs ?? b.tMs ?? 0));

  const chosenClips = chosen.filter((e) => e.type === 'clipping' || e.type === 'viewport_clipping').length;
  const chosenOcc = chosen.filter((e) => e.type === 'occlusion').length;
  const eventsTruncated = chosen.length < full.eventsTotal;
  const clippingEventsTruncated = chosenClips < clipLike.length;
  const occlusionEventsTruncated = chosenOcc < occLike.length;
  const markersTruncated = full.interactionMarkers.length > maxMarkers;

  return {
    ...full,
    motion: full.motion.map((m) => ({ ...m, topDisplacementJumps: m.topDisplacementJumps.slice(0, maxJumps) })),
    events: chosen,
    eventsTotal: full.eventsTotal,
    eventsTruncated,
    clippingEventsTotal: clipLike.length,
    clippingEventsTruncated,
    occlusionEventsTotal: occLike.length,
    occlusionEventsTruncated,
    previewTruncated: eventsTruncated || clippingEventsTruncated || occlusionEventsTruncated || markersTruncated,
    interactionMarkers: full.interactionMarkers.slice(0, maxMarkers),
    interactionMarkersTotal: full.interactionMarkersTotal,
    interactionMarkersTruncated: full.interactionMarkers.length > maxMarkers,
  };
}
