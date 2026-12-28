/**
 * 渲染与裁剪测量的浏览器端引擎（单一自包含工厂函数）。
 *
 * 使用方式：Node 侧 `page.evaluateHandle(createRenderEngine)` 拿到引擎 JSHandle，
 * 后续 probeTargets / measureElements / createSession 都通过该句柄的 evaluate/evaluateHandle 调用。
 * 所有状态（uid 映射、样本缓冲、rAF/timer/事件句柄）全部留在闭包里，绝不写入 window / globalThis。
 * 注意：本函数会被 Playwright 序列化后单独在页面执行，内部不能引用模块顶层变量或 helper。
 */

export type RenderIncludeKind = 'geometry' | 'visibility' | 'clipping' | 'animations' | 'occlusion' | 'screenshots';

export interface RenderTargetSpecInput {
  kind: 'selector' | 'uid';
  selector?: string;
  label: string;
}

export interface RenderSessionConfig {
  include: RenderIncludeKind[];
  maxDurationMs: number;
  maxSamples: number;
  maxFrames: number;
  targets: RenderTargetSpecInput[];
}

export interface BoxRect {
  x: number;
  y: number;
  width: number;
  height: number;
  top: number;
  left: number;
  right: number;
  bottom: number;
}

export interface ClippingAncestorInfo {
  /** 录制会话内按元素 WeakMap 分配的稳定身份（区分同 class 不同祖先、识别祖先替换） */
  nodeId: number;
  selector: string;
  depth: number;
  property: string;
  value: string;
  reasons: string[];
  overflowX: string;
  overflowY: string;
  contain: string;
  clipBox: BoxRect;
  clippedEdges: { top: number; right: number; bottom: number; left: number };
  active: boolean;
  borderRadius: string;
  approxTransform: boolean;
}

export interface AncestorChainItem {
  selector: string;
  depth: number;
  position: string;
  display: string;
  visibility: string;
  opacity: number;
  overflowX: string;
  overflowY: string;
  contain: string;
  transform: string;
  establishesContainingBlock: boolean;
  skippedByContainingBlock: boolean;
  clipBox: BoxRect | null;
}

export interface OcclusionSummary {
  heuristic: true;
  pointsSampled: number;
  unoccludedPoints: number;
  occludedPoints: number;
  unknownPoints: number;
  /** 已判定采样点（unoccluded+occluded）中被外部元素遮挡的比例；无已判定点时为 null */
  occludedRatio: number | null;
  occluders: string[];
  note: string;
}

export interface TargetMeasurement {
  state: 'present';
  nodeId: number;
  label?: string;
  tag?: string;
  boundingBox: BoxRect | null;
  computed?: Record<string, string>;
  visible?: boolean;
  partiallyClipped?: boolean;
  effectiveOpacity?: number;
  intersectionRatio?: number;
  ancestorClippedRatio?: number;
  visibleBox?: BoxRect;
  ancestorClippedBox?: BoxRect;
  viewportIntersection?: BoxRect;
  viewportIntersectionRatio?: number;
  clippedEdges?: { top: number; right: number; bottom: number; left: number };
  viewportClippedEdges?: { top: number; right: number; bottom: number; left: number };
  clippingAncestors?: ClippingAncestorInfo[];
  ancestors?: AncestorChainItem[];
  ancestorCount?: number;
  occlusion?: OcclusionSummary;
  animations?: Array<Record<string, unknown>>;
  visibilityReasons?: string[];
  suspectedEffects?: string[];
  limitations?: string[];
}

export type TargetSampleResult =
  | ({ state: 'present'; targetIndex: number; matchCount: number; tMs: number } & TargetMeasurement)
  | {
      state: 'missing' | 'ambiguous';
      targetIndex: number;
      matchCount: number;
      nodeId: null;
      tMs: number;
      boundingBox: null;
      visible?: false;
    };

export interface RenderFrameRecord {
  tMs: number;
  source: 'init' | 'raf' | 'timer' | 'freeze';
  samples: TargetSampleResult[];
}

export interface RenderAnimationLite {
  name: string;
  id?: string | null;
  type: string;
  transitionProperty: string | null;
  playState: string;
  durationMs: number | null;
  currentTimeMs: number | null;
  keyframes: Array<{ offset: number | null; easing: string | null }>;
}

export interface RenderAnimationEvent {
  type: 'animation_start' | 'animation_end' | 'animation_cancel';
  tMs: number;
  targetIndex: number;
  animation: RenderAnimationLite;
}

export interface RenderInteractionMarker {
  type: 'pointerdown' | 'pointerup' | 'click' | 'hover' | 'keydown';
  tMs: number;
  target: string;
}

export interface RenderPullChunk {
  frames: RenderFrameRecord[];
  markers: RenderInteractionMarker[];
  animationEvents: RenderAnimationEvent[];
  currentTMs: number;
  frozen: boolean;
  frozenTMs: number | null;
  timeOrigin: number;
  startPerfNow: number;
  truncated: boolean;
  truncationReasons: string[];
  finished: boolean;
  stopReason: string | null;
  collectedFrames: number;
  collectedSamples: number;
}

export interface RenderEngineSession {
  pull(): RenderPullChunk;
  freeze(reason: string): RenderPullChunk;
  stop(reason: string): RenderPullChunk;
}

export interface RenderEngine {
  probeTargets(specs: RenderTargetSpecInput[]): Array<{ index: number; label: string; count: number; error: string | null }>;
  measureElements(
    elements: Element[],
    options: { include: RenderIncludeKind[]; includeAncestors?: boolean }
  ): TargetMeasurement[];
  createSession(config: RenderSessionConfig, fixedElements: Array<Element | null>): RenderEngineSession;
}

export function createRenderEngine(): RenderEngine {
  const CLIP_THRESHOLD_PX = 0.5;
  const OVERFLOW_CLIP = new Set(['hidden', 'auto', 'scroll', 'clip', 'overlay']);
  const MAX_ANCESTORS = 30;
  const MAX_MARKERS_LIFETIME = 200;
  const MAX_ANIM_EVENTS_LIFETIME = 4000;
  const MAX_TRACKED_ANIMS = 200;

  function round(value: number, digits = 2): number {
    if (!Number.isFinite(value)) return 0;
    const factor = 10 ** digits;
    const out = Math.round(value * factor) / factor;
    return Object.is(out, -0) ? 0 : out;
  }

  function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
  }

  function toBox(left: number, top: number, right: number, bottom: number): BoxRect {
    const x = round(left);
    const y = round(top);
    const w = Math.max(0, round(right - left));
    const h = Math.max(0, round(bottom - top));
    return { x, y, width: w, height: h, top: y, left: x, right: round(x + w), bottom: round(y + h) };
  }

  function rawRect(el: Element): BoxRect {
    const r = el.getBoundingClientRect();
    return toBox(r.left, r.top, r.right, r.bottom);
  }

  function composedParent(node: Node | null): Element | null {
    if (!node) return null;
    const parent = node.parentNode;
    if (parent && parent.nodeType === 1) return parent as Element;
    if (parent && (parent as ShadowRoot).host) return (parent as ShadowRoot).host;
    if (node.nodeType === 11 && (node as ShadowRoot).host) return (node as ShadowRoot).host;
    return null;
  }

  function briefSelector(el: Element | null): string {
    if (!el) return '(null)';
    try {
      const tag = el.tagName.toLowerCase();
      const id = el.getAttribute('id');
      const rootNode = typeof el.getRootNode === 'function' ? el.getRootNode() : document;
      if (id && rootNode === document) return `${tag}#${id}`.slice(0, 120);
      const nodeId = el.getAttribute('data-node-id');
      const cls = (el.getAttribute('class') || '')
        .trim()
        .split(/\s+/)
        .filter((c) => c && !/[()[\]<>"']/g.test(c))
        .slice(0, 2)
        .map((c) => `.${c}`)
        .join('');
      let base = `${tag}${cls}`;
      if (nodeId) base += `[data-node-id="${nodeId.replace(/"/g, '\\"')}"]`;
      else if (id) base += `#${id}`;
      return base.slice(0, 120);
    } catch {
      return el.tagName ? el.tagName.toLowerCase() : '(element)';
    }
  }

  /** container 是否为 node 本身或其 composed 祖先。 */
  function composedContains(container: Element, node: Node | null): boolean {
    let cur: Node | null = node;
    for (let depth = 0; depth < 64 && cur; depth++) {
      if (cur === container) return true;
      if (cur.parentNode) {
        cur = cur.parentNode;
      } else if (cur.nodeType === 11 && (cur as ShadowRoot).host) {
        cur = (cur as ShadowRoot).host;
      } else {
        cur = null;
      }
    }
    return false;
  }

  function safeNumber(value: string, fallback = 1): number {
    const n = Number.parseFloat(value);
    return Number.isFinite(n) ? n : fallback;
  }

  function containsAny(text: string, needles: string[]): boolean {
    for (const n of needles) {
      if (text.includes(n)) return true;
    }
    return false;
  }

  function clipStr(value: string, max = 120): string {
    return value.length > max ? `${value.slice(0, max)}…` : value;
  }

  function isFixedContainingBlock(acs: CSSStyleDeclaration): boolean {
    const transform = acs.transform || 'none';
    const perspective = acs.perspective || 'none';
    const filter = acs.filter || 'none';
    const backdrop = acs.backdropFilter || 'none';
    const contain = acs.contain || 'none';
    const willChange = acs.willChange || '';
    if (transform !== 'none' && transform !== '') return true;
    if (perspective !== 'none') return true;
    if (filter !== 'none') return true;
    if (backdrop !== 'none' && backdrop !== '') return true;
    if (containsAny(contain, ['paint', 'layout', 'strict', 'content'])) return true;
    if (containsAny(willChange, ['transform', 'filter', 'perspective'])) return true;
    return false;
  }

  function isAbsoluteContainingBlock(acs: CSSStyleDeclaration): boolean {
    return (acs.position || 'static') !== 'static' || isFixedContainingBlock(acs);
  }

  /** 在祖先中查找指定定位方式的最近包含块（不含自身）。 */
  function findContainingBlock(
    node: Element,
    pos: 'fixed' | 'absolute',
    getStyle: (el: Element) => CSSStyleDeclaration
  ): Element | null {
    let anc = composedParent(node);
    while (anc) {
      const acs = getStyle(anc);
      if (pos === 'fixed' ? isFixedContainingBlock(acs) : isAbsoluteContainingBlock(acs)) return anc;
      anc = composedParent(anc);
    }
    return null;
  }

  /**
   * 逐层跟随包含块计算不参与 overflow 裁剪的祖先集合（CSS 2.1 §11.1.1）：
   * - 不仅看目标自身 position：目标为 static 但中间隔了 escaped absolute/fixed 父级时，同样跳过该父级的非包含块祖先；
   * - cbElement===null（包含块是视口/初始包含块）时跳过其上方所有 DOM 祖先 overflow，不硬编码排除 body/html（由视口裁剪接管）。
   */
  function computeSkippedOverflowAncestors(
    el: Element,
    cs: CSSStyleDeclaration,
    getStyle: (el: Element) => CSSStyleDeclaration
  ): Set<Element> {
    const skipped = new Set<Element>();
    let curEl: Element | null = el;
    let curCs: CSSStyleDeclaration | null = cs;
    for (let step = 0; step < 64 && curEl && curCs; step++) {
      const pos = curCs.position || 'static';
      if (pos === 'fixed' || pos === 'absolute') {
        const cb = findContainingBlock(curEl, pos, getStyle);
        let anc = composedParent(curEl);
        while (anc && anc !== cb) {
          skipped.add(anc);
          anc = composedParent(anc);
        }
        curEl = cb;
        curCs = cb ? getStyle(cb) : null;
      } else {
        curEl = composedParent(curEl);
        curCs = curEl ? getStyle(curEl) : null;
      }
    }
    return skipped;
  }

  function getKeyframesSegments(anim: Animation, cache: WeakMap<Animation, Array<{ offset: number | null; easing: string | null }>>): Array<{ offset: number | null; easing: string | null }> {
    const cached = cache.get(anim);
    if (cached) return cached;
    const out: Array<{ offset: number | null; easing: string | null }> = [];
    try {
      if (anim.effect && typeof (anim.effect as KeyframeEffect).getKeyframes === 'function') {
        const raw = (anim.effect as KeyframeEffect).getKeyframes();
        for (let i = 0; i < Math.min(raw.length, 12); i++) {
          const kf = raw[i] as unknown as { offset?: number | null; computedOffset?: number | null; easing?: string };
          const off = typeof kf.offset === 'number' && Number.isFinite(kf.offset)
            ? round(kf.offset, 4)
            : typeof kf.computedOffset === 'number' && Number.isFinite(kf.computedOffset)
              ? round(kf.computedOffset, 4)
              : null;
          out.push({ offset: off, easing: typeof kf.easing === 'string' ? kf.easing.slice(0, 60) : null });
        }
      }
    } catch {
      // ignore
    }
    cache.set(anim, out);
    return out;
  }

  function animationSummary(anim: Animation, kfCache: WeakMap<Animation, Array<{ offset: number | null; easing: string | null }>>): Record<string, unknown> {
    let type = 'waapi';
    if ('transitionProperty' in anim) type = 'css-transition';
    else if (typeof CSSAnimation !== 'undefined' && anim instanceof CSSAnimation) type = 'css-animation';
    const transitionProperty = 'transitionProperty' in anim ? String((anim as CSSTransition).transitionProperty || '') : null;
    const animName = 'animationName' in anim ? String((anim as CSSAnimation).animationName || '') : '';
    const animId = typeof anim.id === 'string' && anim.id ? anim.id.slice(0, 60) : null;
    let durationMs: number | null = null;
    let infinite = false;
    let delayMs: number | null = null;
    let easing: string | null = null;
    let progress: number | null = null;
    try {
      const timing = anim.effect ? anim.effect.getComputedTiming() : null;
      if (timing) {
        if (timing.duration === Infinity) infinite = true;
        else if (typeof timing.duration === 'number' && Number.isFinite(timing.duration)) durationMs = round(timing.duration);
        if (typeof timing.delay === 'number' && Number.isFinite(timing.delay)) delayMs = round(timing.delay);
        if (typeof timing.easing === 'string') easing = timing.easing.slice(0, 120);
        if (typeof timing.progress === 'number' && Number.isFinite(timing.progress)) progress = round(timing.progress, 4);
      }
    } catch {
      // 某些销毁中的动画 effect 读取失败。
    }
    let currentTime: number | null = null;
    if (typeof anim.currentTime === 'number' && Number.isFinite(anim.currentTime)) currentTime = round(anim.currentTime);
    else if (anim.currentTime !== null && anim.currentTime !== undefined) {
      const n = Number(anim.currentTime);
      if (Number.isFinite(n)) currentTime = round(n);
    }
    let startTime: number | null = null;
    if (typeof anim.startTime === 'number' && Number.isFinite(anim.startTime)) startTime = round(anim.startTime);
    return {
      name: (animName || transitionProperty || '(unnamed)').slice(0, 120),
      id: animId,
      type,
      transitionProperty,
      playState: anim.playState,
      currentTime: currentTime,
      playbackRate: Number.isFinite(anim.playbackRate) ? anim.playbackRate : null,
      startTime,
      durationMs,
      infiniteDuration: infinite,
      delayMs,
      progress,
      easing,
      keyframes: getKeyframesSegments(anim, kfCache),
    };
  }

  // 影子根缓存：避免每帧遍历整棵 DOM；childList 变更节流刷新。
  let shadowRootsCache: ShadowRoot[] = [];
  let lastShadowRefresh = 0;
  let shadowDirty = true;
  function collectShadowRootsNow(): ShadowRoot[] {
    const roots: ShadowRoot[] = [];
    try {
      const all = document.querySelectorAll('*');
      for (let i = 0; i < all.length; i++) {
        const sr = all[i]!.shadowRoot;
        if (sr) roots.push(sr);
      }
    } catch {
      // ignore
    }
    return roots;
  }
  function refreshShadowRootsIfNeeded(force = false): void {
    const now = performance.now();
    if (!force && !shadowDirty && now - lastShadowRefresh < 1000) return;
    shadowRootsCache = collectShadowRootsNow();
    shadowDirty = false;
    lastShadowRefresh = now;
  }

  function queryComposed(selector: string): Element[] {
    const out = new Set<Element>();
    let list: NodeListOf<Element>;
    try {
      list = document.querySelectorAll(selector);
    } catch (cause) {
      throw new Error(`CSS 选择器无效：${selector}（${cause instanceof Error ? cause.message : String(cause)}）`);
    }
    for (let i = 0; i < list.length; i++) out.add(list[i]!);
    refreshShadowRootsIfNeeded(false);
    for (const sr of shadowRootsCache) {
      try {
        const inner = sr.querySelectorAll(selector);
        for (let i = 0; i < inner.length; i++) out.add(inner[i]!);
      } catch {
        // 同上。
      }
    }
    return Array.from(out);
  }

  function probeTargets(specs: RenderTargetSpecInput[]): Array<{ index: number; label: string; count: number; error: string | null }> {
    refreshShadowRootsIfNeeded(true);
    return specs.map((spec, index) => {
      if (spec.kind === 'uid') return { index, label: spec.label, count: 1, error: null };
      try {
        const found = queryComposed(spec.selector || '');
        return { index, label: spec.label, count: found.length, error: null };
      } catch (cause) {
        return { index, label: spec.label, count: 0, error: cause instanceof Error ? cause.message : String(cause) };
      }
    });
  }

  /**
   * 遮挡启发式：只在命中栈中“目标本身或其 composed 后代”首次出现的位置之前寻找外部遮挡物。
   * 自身/子节点在最前就是 unoccluded，背景/父元素绝不算遮挡；找不到目标（如 pointer-events:none）记 unknown。
   */
  function elementOcclusion(el: Element, visibleBox: BoxRect | undefined): OcclusionSummary {
    const base: OcclusionSummary = {
      heuristic: true,
      note: 'elementsFromPoint 抽样启发式：仅检查命中栈中目标/后代位置前方的外部元素；自身或后代在最前即未遮挡，后方祖先/背景不算遮挡；目标不在命中栈（如 pointer-events:none）计 unknown，occludedRatio 只在已判定点上计算。与裁剪独立。',
      pointsSampled: 0,
      unoccludedPoints: 0,
      occludedPoints: 0,
      unknownPoints: 0,
      occludedRatio: null,
      occluders: [],
    };
    if (!visibleBox || visibleBox.width <= 2 || visibleBox.height <= 2) return base;
    const vw = document.documentElement ? document.documentElement.clientWidth || window.innerWidth : window.innerWidth;
    const vh = document.documentElement ? document.documentElement.clientHeight || window.innerHeight : window.innerHeight;
    const fx = [0.2, 0.5, 0.8];
    const points: Array<[number, number]> = [];
    for (const py of [0.25, 0.5, 0.75]) {
      for (const px of fx) {
        const x = visibleBox.left + visibleBox.width * px;
        const y = visibleBox.top + visibleBox.height * py;
        if (x > 1 && y > 1 && x < vw - 1 && y < vh - 1) points.push([round(x), round(y)]);
      }
    }
    if (points.length === 0) return base;
    base.pointsSampled = points.length;
    const occluders = new Set<string>();
    for (const [x, y] of points) {
      const stack = document.elementsFromPoint(x, y);
      let targetIdx = -1;
      for (let i = 0; i < stack.length; i++) {
        const candidate = stack[i]!;
        if (candidate === el || composedContains(el, candidate)) {
          targetIdx = i;
          break;
        }
      }
      // open shadow 目标在 document.elementsFromPoint 中可能被 retarget 到 shadow host
      if (targetIdx === -1 && typeof el.getRootNode === 'function') {
        let root: Node | null = el.getRootNode();
        for (let hop = 0; hop < 8 && root && root.nodeType === 11; hop++) {
          const host: Element = (root as ShadowRoot).host;
          if (!host) break;
          const idx = stack.indexOf(host);
          if (idx >= 0) {
            targetIdx = idx;
            break;
          }
          root = host.getRootNode();
        }
      }

      if (targetIdx === -1) {
        base.unknownPoints += 1;
        continue;
      }
      const front = stack.slice(0, targetIdx).filter((item) => item !== el && !composedContains(el, item));
      if (front.length === 0) {
        base.unoccludedPoints += 1;
      } else {
        base.occludedPoints += 1;
        for (const f of front) {
          if (occluders.size >= 5) break;
          occluders.add(briefSelector(f));
        }
      }
    }
    const decided = base.unoccludedPoints + base.occludedPoints;
    base.occludedRatio = decided > 0 ? round(base.occludedPoints / decided, 4) : null;
    base.occluders = Array.from(occluders);
    return base;
  }

  function measurePresent(
    el: Element,
    options: { include: RenderIncludeKind[]; includeAncestors?: boolean },
    styleCache: Map<Element, CSSStyleDeclaration>,
    nodeId: number,
    nodeIdOf: (el: Element) => number,
    kfCache: WeakMap<Animation, Array<{ offset: number | null; easing: string | null }>>
  ): TargetMeasurement {
    const include = options.include;
    const wantGeometry = include.includes('geometry') || include.includes('clipping');
    const wantVisibility = include.includes('visibility') || include.includes('clipping');
    const wantAnimations = include.includes('animations');
    const wantOcclusion = include.includes('occlusion');

    const getStyle = (target: Element): CSSStyleDeclaration => {
      let cs = styleCache.get(target);
      if (!cs) {
        cs = getComputedStyle(target);
        styleCache.set(target, cs);
      }
      return cs;
    };

    const out: TargetMeasurement = {
      state: 'present',
      nodeId,
      tag: el.tagName.toLowerCase(),
      label: briefSelector(el),
      boundingBox: null,
    };
    const cs = getStyle(el);
    const bbox = rawRect(el);
    out.boundingBox = bbox;

    if (include.includes('geometry') || wantVisibility || include.includes('clipping')) {
      out.computed = {
        display: cs.display.slice(0, 40),
        visibility: cs.visibility.slice(0, 40),
        opacity: cs.opacity.slice(0, 40),
        transform: (cs.transform || 'none').slice(0, 160),
        position: cs.position.slice(0, 40),
        overflowX: cs.overflowX.slice(0, 40),
        overflowY: cs.overflowY.slice(0, 40),
        contain: (cs.contain || 'none').slice(0, 60),
        clipPath: (cs.clipPath || 'none').slice(0, 120),
        borderRadius: (cs.borderRadius || '0px').slice(0, 80),
        contentVisibility: (cs.contentVisibility || 'visible').slice(0, 40),
      };
    }

    const reasons: string[] = [];
    const suspectedEffects: string[] = [];
    const limitations: string[] = [];
    let effOpacity = safeNumber(cs.opacity, 1);
    if (!el.isConnected) reasons.push('元素未连接在 document 上（isConnected=false）');
    if (cs.display === 'none') reasons.push('自身 display: none');
    if (cs.visibility === 'hidden' || cs.visibility === 'collapse') reasons.push(`自身 visibility: ${cs.visibility}`);
    if ((cs.contentVisibility || 'visible') === 'hidden') reasons.push('自身 content-visibility: hidden');
    if (bbox.width <= 0 || bbox.height <= 0) reasons.push('bounding box 面积为零（width/height 为 0）');
    if ((cs.clipPath || 'none') !== 'none') {
      suspectedEffects.push(`自身 clip-path=${clipStr(cs.clipPath)}（非矩形裁剪未计入精确面积）`);
    }
    const selfMask = cs.getPropertyValue('mask-image') || cs.getPropertyValue('-webkit-mask-image') || 'none';
    if (selfMask && selfMask !== 'none') {
      suspectedEffects.push(`自身 mask-image=${clipStr(selfMask)}（未计入精确面积）`);
    }

    const elPos = cs.position || 'static';
    const needChain = wantVisibility || wantClippingFlag(include) || wantOcclusion || Boolean(options.includeAncestors);
    let chain: AncestorChainItem[] = [];
    const clippingAncestors: ClippingAncestorInfo[] = [];
    let visibleBox = toBox(bbox.left, bbox.top, bbox.right, bbox.bottom);
    const vw = document.documentElement ? document.documentElement.clientWidth || window.innerWidth : window.innerWidth;
    const vh = document.documentElement ? document.documentElement.clientHeight || window.innerHeight : window.innerHeight;

    let accLeft = bbox.left;
    let accTop = bbox.top;
    let accRight = bbox.right;
    let accBottom = bbox.bottom;

    if (needChain) {
      const rawAncestors: Array<{ el: Element; cs: CSSStyleDeclaration }> = [];
      let cur: Element | null = composedParent(el);
      while (cur && rawAncestors.length < MAX_ANCESTORS) {
        rawAncestors.push({ el: cur, cs: getStyle(cur) });
        if (cur.tagName === 'HTML') break;
        cur = composedParent(cur);
      }
      const skippedOverflow = computeSkippedOverflowAncestors(el, cs, getStyle);
      let borderRadiusSuspectCount = 0;

      for (let depth = 0; depth < rawAncestors.length; depth++) {
        const { el: anc, cs: acs } = rawAncestors[depth]!;
        effOpacity *= safeNumber(acs.opacity, 1);
        if (acs.display === 'none') reasons.push(`祖先 ${briefSelector(anc)} display: none`);
        if ((acs.contentVisibility || 'visible') === 'hidden') reasons.push(`祖先 ${briefSelector(anc)} content-visibility: hidden`);
        if (acs.clipPath && acs.clipPath !== 'none' && suspectedEffects.length < 5) {
          suspectedEffects.push(`祖先 ${briefSelector(anc)} clip-path=${clipStr(acs.clipPath)}（未计入精确面积）`);
        }
        const ancMask = acs.getPropertyValue('mask-image') || acs.getPropertyValue('-webkit-mask-image') || 'none';
        if (ancMask && ancMask !== 'none' && suspectedEffects.length < 5) {
          suspectedEffects.push(`祖先 ${briefSelector(anc)} mask-image=${clipStr(ancMask)}（未计入精确面积）`);
        }

        const skippedByContainingBlock = skippedOverflow.has(anc);
        const overflowX = acs.overflowX || 'visible';
        const overflowY = acs.overflowY || 'visible';
        const contain = acs.contain || 'none';
        const clipsX = OVERFLOW_CLIP.has(overflowX);
        const clipsY = OVERFLOW_CLIP.has(overflowY);
        const paintContain = containsAny(contain, ['paint', 'strict', 'content']);
        const hasClipStyle = clipsX || clipsY || paintContain;

        if (hasClipStyle && !skippedByContainingBlock && acs.borderRadius && acs.borderRadius !== '0px') {
          if (borderRadiusSuspectCount < 4 && suspectedEffects.length < 6) {
            borderRadiusSuspectCount += 1;
            suspectedEffects.push(`祖先 ${briefSelector(anc)} border-radius=${clipStr(acs.borderRadius)}：圆角裁剪可能与矩形盒不同（矩形不相交时角部也可能裁切）`);
          }
        }

        const needRect = hasClipStyle || Boolean(options.includeAncestors);
        let clipBox: BoxRect | null = null;
        if (needRect) {
          const r = anc.getBoundingClientRect();
          const htmlAnc = anc as HTMLElement;
          const offsetW = typeof htmlAnc.offsetWidth === 'number' ? htmlAnc.offsetWidth : 0;
          const offsetH = typeof htmlAnc.offsetHeight === 'number' ? htmlAnc.offsetHeight : 0;
          const sx = offsetW > 0 ? r.width / offsetW : 1;
          const sy = offsetH > 0 ? r.height / offsetH : 1;
          const tm = acs.transform || 'none';
          let approxTransform = false;
          if (tm.startsWith('matrix3d')) approxTransform = true;
          else if (tm.startsWith('matrix(')) {
            const nums = tm.slice(7, -1).split(',').map((part) => Number.parseFloat(part));
            if (nums.length >= 4 && (Math.abs(nums[1]!) > 0.01 || Math.abs(nums[2]!) > 0.01)) approxTransform = true;
          }
          const safeSx = Number.isFinite(sx) && sx > 0 ? sx : 1;
          const safeSy = Number.isFinite(sy) && sy > 0 ? sy : 1;

          // overflow-clip-margin 仅对 overflow:clip 生效：简单 px 值按缩放展开像素容差，复杂值标近似
          const rawClipMargin = acs.getPropertyValue('overflow-clip-margin') || '';
          let marginPx: number | null = null;
          if (rawClipMargin && rawClipMargin !== '0px') {
            const m = /^(-?\d+(?:\.\d+)?)px$/.exec(rawClipMargin.trim());
            if (m) marginPx = Number.parseFloat(m[1]!);
            else if ((overflowX === 'clip' || overflowY === 'clip') && !limitations.some((l) => l.startsWith('overflow-clip-margin'))) {
              limitations.push(`overflow-clip-margin=${rawClipMargin} 非简单 px 值，未展开容差（近似）`);
            }
          }
          const expandX = overflowX === 'clip' && marginPx !== null && marginPx > 0 ? marginPx * safeSx : 0;
          const expandY = overflowY === 'clip' && marginPx !== null && marginPx > 0 ? marginPx * safeSy : 0;
          if ((expandX > 0 || expandY > 0) && !limitations.some((l) => l.startsWith('overflow: clip 已按 overflow-clip-margin'))) {
            limitations.push('overflow: clip 已按 overflow-clip-margin 像素容差放宽对应轴裁剪盒（缩放已考虑）');
          }

          const baseLeft = r.left + anc.clientLeft * safeSx;
          const baseTop = r.top + anc.clientTop * safeSy;
          const baseRight = baseLeft + anc.clientWidth * safeSx;
          const baseBottom = baseTop + anc.clientHeight * safeSy;
          const pLeft = baseLeft - expandX;
          const pTop = baseTop - expandY;
          const pRight = baseRight + expandX;
          const pBottom = baseBottom + expandY;
          clipBox = toBox(pLeft, pTop, pRight, pBottom);

          if (hasClipStyle && !skippedByContainingBlock && bbox.width > 0 && bbox.height > 0) {
            const activeX = clipsX || paintContain;
            const activeY = clipsY || paintContain;
            const wAxis = bbox.width;
            const hAxis = bbox.height;
            const cutLeft = activeX ? round(clamp(pLeft - bbox.left, 0, wAxis)) : 0;
            const cutRight = activeX ? round(clamp(bbox.right - pRight, 0, wAxis)) : 0;
            const cutTop = activeY ? round(clamp(pTop - bbox.top, 0, hAxis)) : 0;
            const cutBottom = activeY ? round(clamp(bbox.bottom - pBottom, 0, hAxis)) : 0;
            itemPushIfActive(anc, depth, acs, overflowX, overflowY, contain, clipsX, clipsY, paintContain, {
              top: cutTop, right: cutRight, bottom: cutBottom, left: cutLeft,
            }, clipBox, (cutLeft > CLIP_THRESHOLD_PX || cutRight > CLIP_THRESHOLD_PX || cutTop > CLIP_THRESHOLD_PX || cutBottom > CLIP_THRESHOLD_PX), acs.borderRadius || '0px', approxTransform, expandX > 0 || expandY > 0 ? rawClipMargin : '');

            accLeft = activeX ? Math.max(accLeft, pLeft) : accLeft;
            accRight = activeX ? Math.min(accRight, pRight) : accRight;
            accTop = activeY ? Math.max(accTop, pTop) : accTop;
            accBottom = activeY ? Math.min(accBottom, pBottom) : accBottom;
          }
        }

        if (options.includeAncestors) {
          chain.push({
            selector: briefSelector(anc),
            depth,
            position: acs.position || 'static',
            display: acs.display || '',
            visibility: acs.visibility || '',
            opacity: round(safeNumber(acs.opacity, 1), 4),
            overflowX,
            overflowY,
            contain,
            transform: (acs.transform || 'none').slice(0, 120),
            establishesContainingBlock: elPos === 'fixed' ? isFixedContainingBlock(acs) : elPos === 'absolute' ? isAbsoluteContainingBlock(acs) : false,
            skippedByContainingBlock,
            clipBox,
          });
        }
      }

      out.clippingAncestors = clippingAncestors;
      out.ancestorClippedBox = toBox(accLeft, accTop, accRight, accBottom);
      const clampLeft = round(clamp(accLeft - bbox.left, 0, bbox.width));
      const clampRight = round(clamp(bbox.right - accRight, 0, bbox.width));
      const clampTop = round(clamp(accTop - bbox.top, 0, bbox.height));
      const clampBottom = round(clamp(bbox.bottom - accBottom, 0, bbox.height));
      out.clippedEdges = { top: clampTop, right: clampRight, bottom: clampBottom, left: clampLeft };
      const bboxArea = bbox.width * bbox.height;
      const ancArea = out.ancestorClippedBox.width * out.ancestorClippedBox.height;
      out.ancestorClippedRatio = bboxArea > 0 ? round(ancArea / bboxArea, 4) : 0;
      if (clippingAncestors.some((c) => c.approxTransform)) {
        limitations.push('存在旋转/斜切/3D 变换裁剪祖先，裁剪盒用轴对齐包络近似');
      }
    }

    function itemPushIfActive(
      anc: Element,
      depth: number,
      acs: CSSStyleDeclaration,
      overflowX: string,
      overflowY: string,
      contain: string,
      clipsX: boolean,
      clipsY: boolean,
      paintContain: boolean,
      itemClippedEdges: { top: number; right: number; bottom: number; left: number },
      clipBox: BoxRect,
      active: boolean,
      borderRadius: string,
      approxTransform: boolean,
      clipMarginUsed: string
    ): void {
      if (!active) return;
      const reasonsForAnc: string[] = [];
      if (paintContain) reasonsForAnc.push(`contain:${contain}`);
      if (clipsX) reasonsForAnc.push(`overflow-x:${overflowX}`);
      if (clipsY) reasonsForAnc.push(`overflow-y:${overflowY}`);
      if (clipMarginUsed) reasonsForAnc.push(`overflow-clip-margin:${clipMarginUsed}`);
      let property = 'overflow';
      let value = acs.overflow || `${overflowX} ${overflowY}`;
      if (!clipsX && !clipsY && paintContain) {
        property = 'contain';
        value = contain;
      } else if (paintContain && (clipsX || clipsY)) {
        property = 'overflow+contain';
        value = `${acs.overflow || overflowX + ' ' + overflowY}; contain:${contain}`;
      } else if (clipsX && clipsY && overflowX !== overflowY) {
        property = 'overflow-x / overflow-y';
        value = `${overflowX} / ${overflowY}`;
      } else if (clipsX && !clipsY) {
        property = 'overflow-x';
        value = overflowX;
      } else if (clipsY && !clipsX) {
        property = 'overflow-y';
        value = overflowY;
      }
      if (clippingAncestors.length < 20) {
        clippingAncestors.push({
          nodeId: nodeIdOf(anc),
          selector: briefSelector(anc),
          depth,
          property: property.slice(0, 60),
          value: clipStr(value, 100),
          reasons: reasonsForAnc,
          overflowX,
          overflowY,
          contain,
          clipBox,
          clippedEdges: itemClippedEdges,
          active: true,
          borderRadius: borderRadius.slice(0, 60),
          approxTransform,
        });
      }
    }

    // 视口相交与最终 visibleBox（越界裁剪独立用 viewportClippedEdges 表示，不归因于 DOM 祖先）
    const vpLeft = 0;
    const vpTop = 0;
    const vpRight = vw;
    const vpBottom = vh;
    const vpL = Math.max(bbox.left, vpLeft);
    const vpT = Math.max(bbox.top, vpTop);
    const vpR = Math.min(bbox.right, vpRight);
    const vpB = Math.min(bbox.bottom, vpBottom);
    out.viewportIntersection = toBox(vpL, vpT, vpR, vpB);
    const bboxArea = bbox.width * bbox.height;
    out.viewportIntersectionRatio = bboxArea > 0 ? round((out.viewportIntersection.width * out.viewportIntersection.height) / bboxArea, 4) : 0;

    if (needChain) {
      const vLeft = Math.max(accLeft, vpLeft);
      const vTop = Math.max(accTop, vpTop);
      const vRight = Math.min(accRight, vpRight);
      const vBottom = Math.min(accBottom, vpBottom);
      visibleBox = toBox(vLeft, vTop, vRight, vBottom);
      out.visibleBox = visibleBox;
      out.intersectionRatio = bboxArea > 0 ? round((visibleBox.width * visibleBox.height) / bboxArea, 4) : 0;
      out.viewportClippedEdges = {
        top: round(clamp(vTop - accTop, 0, bbox.height)),
        right: round(clamp(accRight - vRight, 0, bbox.width)),
        bottom: round(clamp(accBottom - vBottom, 0, bbox.height)),
        left: round(clamp(vLeft - accLeft, 0, bbox.width)),
      };
      if (bboxArea > 0 && (visibleBox.width <= 0 || visibleBox.height <= 0)) {
        reasons.push('完全裁剪（在祖先裁剪盒与视口交集内没有剩余面积）');
      }
    }

    if (effOpacity < 0.01) reasons.push(`有效 opacity 接近 0（含祖先乘积，约 ${round(effOpacity, 4)}）`);
    out.effectiveOpacity = round(effOpacity, 4);
    out.visible = reasons.length === 0;
    out.visibilityReasons = reasons.slice(0, 12);
    out.partiallyClipped = Boolean(bboxArea > 0 && out.intersectionRatio !== undefined && out.intersectionRatio > 0 && out.intersectionRatio < 0.999);
    if (options.includeAncestors) out.ancestors = chain;
    else if (chain.length > 0) out.ancestorCount = chain.length;
    out.suspectedEffects = suspectedEffects.slice(0, 6);
    out.limitations = limitations;

    if (wantOcclusion) out.occlusion = elementOcclusion(el, visibleBox);
    if (wantAnimations) {
      let anims: Animation[] = [];
      try {
        anims = typeof el.getAnimations === 'function' ? el.getAnimations() : [];
      } catch {
        anims = [];
      }
      out.animations = anims.slice(0, 12).map((a) => animationSummary(a, kfCache));
    }
    if (!wantGeometry) out.boundingBox = null;
    return out;
  }

  function wantClippingFlag(include: RenderIncludeKind[]): boolean {
    return include.includes('clipping');
  }

  function measureElements(
    elements: Element[],
    options: { include: RenderIncludeKind[]; includeAncestors?: boolean }
  ): TargetMeasurement[] {
    const styleCache = new Map<Element, CSSStyleDeclaration>();
    const ids = new WeakMap<Element, number>();
    let seq = 0;
    const nodeIdOf = (el: Element): number => {
      let id = ids.get(el);
      if (!id) {
        id = ++seq;
        ids.set(el, id);
      }
      return id;
    };
    const kfCache = new WeakMap<Animation, Array<{ offset: number | null; easing: string | null }>>();
    return elements.map((el) => measurePresent(el, options, styleCache, nodeIdOf(el), nodeIdOf, kfCache));
  }

  function createSession(config: RenderSessionConfig, fixedElements: Array<Element | null>): RenderEngineSession {
    refreshShadowRootsIfNeeded(true);
    const startPerfNow = performance.now();
    const timeOrigin = performance.timeOrigin;
    let frames: RenderFrameRecord[] = [];
    let markers: RenderInteractionMarker[] = [];
    let animationEvents: RenderAnimationEvent[] = [];
    let collectedFrames = 0;
    let collectedSamples = 0;
    let totalMarkers = 0;
    let totalAnimEvents = 0;
    let truncated = false;
    const truncReasons: string[] = [];
    let finished = false;
    let frozen = false;
    let frozenTMs: number | null = null;
    let stopReason: string | null = null;
    let lastFramePerf = startPerfNow;
    let rafId: number | null = null;
    let fallbackTimer: ReturnType<typeof setInterval> | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    const ids = new WeakMap<Element, number>();
    let nextNodeId = 0;
    let kfCache = new WeakMap<Animation, Array<{ offset: number | null; easing: string | null }>>();
    const lastHoverRef: { target: Node | null } = { target: null };

    interface AnimTrackEntry {
      targetIndex: number;
      playState: string;
      /** 当前这一轮生命周期是否已经发出过 animation_start（运行期间 pause/resume 不重置） */
      runStarted: boolean;
      /** 当前这一轮生命周期是否已发出终态事件（animation_end 或 animation_cancel） */
      terminalEmitted: boolean;
      onFinish: (() => void) | null;
      onCancel: (() => void) | null;
    }
    const animTrack = new Map<Animation, AnimTrackEntry>();

    function nodeIdOf(el: Element): number {
      let id = ids.get(el);
      if (!id) {
        id = ++nextNodeId;
        ids.set(el, id);
      }
      return id;
    }

    function markTruncated(reason: string): void {
      truncated = true;
      if (!truncReasons.includes(reason)) truncReasons.push(reason);
    }

    function animLite(anim: Animation): RenderAnimationLite {
      const s = animationSummary(anim, kfCache);
      return {
        name: String(s.name),
        id: s.id as string | null,
        type: String(s.type),
        transitionProperty: s.transitionProperty as string | null,
        playState: String(anim.playState),
        durationMs: s.durationMs as number | null,
        currentTimeMs: s.currentTime as number | null,
        keyframes: getKeyframesSegments(anim, kfCache),
      };
    }

    function emitAnimEvent(type: RenderAnimationEvent['type'], targetIndex: number, anim: Animation): void {
      if (frozen || finished) return;
      const nowPerf = performance.now();
      // 截止窗口以 startPerfNow 为准：即使 deadlineTimer 尚未被调度，超期动画事件也一律不收录。
      if (nowPerf - startPerfNow > config.maxDurationMs) {
        freezeSession('max_duration');
        return;
      }
      if (totalAnimEvents >= MAX_ANIM_EVENTS_LIFETIME) {
        markTruncated('animation_event_limit');
        return;
      }
      totalAnimEvents += 1;
      animationEvents.push({ type, tMs: round(nowPerf - startPerfNow), targetIndex, animation: animLite(anim) });
    }

    function detachAnimListeners(anim: Animation, entry: AnimTrackEntry): void {
      if (typeof anim.removeEventListener === 'function') {
        if (entry.onFinish) {
          try { anim.removeEventListener('finish', entry.onFinish); } catch { /* ignore */ }
        }
        if (entry.onCancel) {
          try { anim.removeEventListener('cancel', entry.onCancel); } catch { /* ignore */ }
        }
      }
      entry.onFinish = null;
      entry.onCancel = null;
    }

    function beginAnimRun(anim: Animation, entry: AnimTrackEntry, targetIndex?: number): void {
      if (frozen || finished) return;
      if (targetIndex !== undefined) entry.targetIndex = targetIndex;
      // 新一轮重新读取关键帧分段 easing（关键帧可能被修改或同对象重播）。
      kfCache.delete(anim);
      entry.runStarted = true;
      entry.terminalEmitted = false;
      entry.playState = String(anim.playState);
      emitAnimEvent('animation_start', entry.targetIndex, anim);
    }

    /** 终态收口：完成后保留跟踪引用与监听以便同一对象 a.play() 重播开启下一轮；freeze 时统一清理监听。 */
    function completeAnimRun(anim: Animation, entry: AnimTrackEntry, type: 'animation_end' | 'animation_cancel'): void {
      if (frozen || finished) return;
      entry.terminalEmitted = true;
      entry.runStarted = false;
      entry.playState = String(anim.playState);
      emitAnimEvent(type, entry.targetIndex, anim);
    }

    function syncAnimEntry(anim: Animation, entry: AnimTrackEntry, isInitial: boolean): void {
      if (frozen || finished) return;
      const state = String(anim.playState);
      if (state === 'running') {
        // 仅当当前不在一轮运行生命周期内才开启新一轮；普通 pause -> resume 因 runStarted 仍为 true 不会重复记 start。
        if (!entry.runStarted) beginAnimRun(anim, entry);
        else {
          entry.playState = state;
          entry.terminalEmitted = false;
        }
        return;
      }
      entry.playState = state;
      if (isInitial) return;
      if (state === 'finished') {
        // 初始即为 finished 且 fill 保持的旧动画只在 sample 中体现，不伪造刚结束；重播后 runStarted 会重新置位。
        if (entry.runStarted && !entry.terminalEmitted) completeAnimRun(anim, entry, 'animation_end');
      } else if (state === 'idle') {
        // 真正 cancel / 被新 transition 打断回到 idle；新建未运行或初始 idle 不伪造 cancel。
        if (entry.runStarted && !entry.terminalEmitted) completeAnimRun(anim, entry, 'animation_cancel');
      }
    }

    function startTrackingAnim(anim: Animation, targetIndex: number): void {
      if (animTrack.has(anim)) return;
      if (animTrack.size >= MAX_TRACKED_ANIMS) return;
      const entry: AnimTrackEntry = {
        targetIndex,
        playState: String(anim.playState),
        runStarted: false,
        terminalEmitted: false,
        onFinish: null,
        onCancel: null,
      };
      if (typeof anim.addEventListener === 'function') {
        // 真实 finish 事件代表一次新的完成转换：若极短重播在两次采样间完成，也先补齐本轮 start 再记 end。
        entry.onFinish = () => {
          if (frozen || finished) return;
          if (!entry.runStarted) beginAnimRun(anim, entry);
          completeAnimRun(anim, entry, 'animation_end');
        };
        entry.onCancel = () => {
          if (frozen || finished) return;
          if (!entry.runStarted && entry.playState !== 'running' && entry.playState !== 'paused') {
            entry.playState = String(anim.playState);
            return;
          }
          completeAnimRun(anim, entry, 'animation_cancel');
        };
        try {
          anim.addEventListener('finish', entry.onFinish);
          anim.addEventListener('cancel', entry.onCancel);
        } catch {
          entry.onFinish = null;
          entry.onCancel = null;
        }
      }
      animTrack.set(anim, entry);
      syncAnimEntry(anim, entry, true);
    }

    function cleanupAnimTracking(): void {
      for (const [anim, entry] of Array.from(animTrack.entries())) {
        detachAnimListeners(anim, entry);
      }
      animTrack.clear();
      kfCache = new WeakMap();
    }

    function sampleFrame(source: RenderFrameRecord['source']): void {
      if (frozen || finished) return;
      // 截止窗口以会话 startPerfNow 为起点：超期即封存，即使 deadlineTimer 尚未运行也不产生超窗帧。
      if (performance.now() - startPerfNow > config.maxDurationMs) {
        freezeSession('max_duration');
        return;
      }
      // 全程帧/样本上限：达到上限即停止昂贵测量并冻结封存，绝不追加空帧。
      if (collectedFrames >= config.maxFrames) {
        markTruncated('frame_limit');
        freezeSession('frame_limit');
        return;
      }
      if (collectedSamples >= config.maxSamples) {
        markTruncated('sample_limit');
        freezeSession('sample_limit');
        return;
      }

      const now = performance.now();
      const tMs = round(now - startPerfNow);
      lastFramePerf = now;
      const styleCache = new Map<Element, CSSStyleDeclaration>();
      let localSamples = 0;
      const samples: TargetSampleResult[] = [];
      const currentAnims = new Set<Animation>();
      const animOwners = new Map<Animation, number>();

      for (let index = 0; index < config.targets.length; index++) {
        if (collectedSamples + localSamples >= config.maxSamples) {
          markTruncated('sample_limit');
          break;
        }
        const spec = config.targets[index]!;
        let matches: Element[] = [];
        if (spec.kind === 'uid') {
          const fixed = fixedElements[index] ?? null;
          matches = fixed && fixed.isConnected ? [fixed] : [];
        } else {
          try {
            matches = queryComposed(spec.selector || '');
          } catch {
            matches = [];
          }
        }

        if (matches.length === 0) {
          localSamples += 1;
          samples.push({ state: 'missing', targetIndex: index, matchCount: 0, nodeId: null, tMs, boundingBox: null, visible: false });
        } else if (matches.length > 1) {
          localSamples += 1;
          // 多义时不拿首个命中冒充唯一目标。
          samples.push({ state: 'ambiguous', targetIndex: index, matchCount: matches.length, nodeId: null, tMs, boundingBox: null, visible: false });
        } else {
          const el = matches[0]!;
          const measured = measurePresent(el, { include: config.include, includeAncestors: false }, styleCache, nodeIdOf(el), nodeIdOf, kfCache);
          localSamples += 1;
          samples.push({ ...measured, targetIndex: index, matchCount: 1, tMs });
          if (config.include.includes('animations')) {
            try {
              const anims = typeof el.getAnimations === 'function' ? el.getAnimations() : [];
              for (const a of anims) {
                currentAnims.add(a);
                if (!animOwners.has(a)) animOwners.set(a, index);
              }
            } catch {
              // ignore
            }
          }
        }
      }

      // 若本次测量本身跨过了截止时间，丢弃这张跨窗帧并立即按 max_duration 封存（保留此前窗内全部样本）。
      if (performance.now() - startPerfNow > config.maxDurationMs || tMs > config.maxDurationMs) {
        freezeSession('max_duration');
        return;
      }

      if (samples.length === 0 && config.targets.length > 0) {
        markTruncated('sample_limit');
        freezeSession('sample_limit');
        return;
      }

      if (config.include.includes('animations') && totalAnimEvents < MAX_ANIM_EVENTS_LIFETIME) {
        for (const a of currentAnims) {
          const ownerIndex = animOwners.get(a) ?? 0;
          const entry = animTrack.get(a);
          if (!entry) {
            startTrackingAnim(a, ownerIndex);
          } else {
            if (!animOwners.get(a)) entry.targetIndex = ownerIndex;
            syncAnimEntry(a, entry, false);
          }
        }
        // 不在本次 getAnimations 返回里的动画（例如无 fill 动画 finish 后被浏览器自然移除，或重播前的 finished 对象）：
        // 持有引用读取真实 playState 与监听 finish/cancel；绝不因移除而伪造 cancel，也不永久屏蔽同一对象重播。
        for (const [a, entry] of Array.from(animTrack.entries())) {
          if (currentAnims.has(a)) continue;
          syncAnimEntry(a, entry, false);
        }
      }

      collectedSamples += localSamples;
      collectedFrames += 1;
      frames.push({ tMs, source, samples });

      // 命中上限立即冻结封存（保留已采集样本供 pull），不再继续测量。
      if (collectedFrames >= config.maxFrames) {
        markTruncated('frame_limit');
        freezeSession('frame_limit');
      } else if (collectedSamples >= config.maxSamples) {
        markTruncated('sample_limit');
        freezeSession('sample_limit');
      }
    }

    function scheduleRaf(): void {
      if (frozen || finished) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (frozen || finished) return;
        sampleFrame('raf');
        scheduleRaf();
      });
    }

    function cleanupLoopsAndListeners(): void {
      if (rafId !== null) {
        try { cancelAnimationFrame(rafId); } catch { /* ignore */ }
        rafId = null;
      }
      if (fallbackTimer !== null) {
        clearInterval(fallbackTimer);
        fallbackTimer = null;
      }
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      window.removeEventListener('pointerdown', onPointerDown, { capture: true } as EventListenerOptions);
      window.removeEventListener('pointerup', onPointerUp, { capture: true } as EventListenerOptions);
      window.removeEventListener('click', onClick, { capture: true } as EventListenerOptions);
      window.removeEventListener('pointerover', onPointerOver, { capture: true } as EventListenerOptions);
      window.removeEventListener('keydown', onKeyDown, { capture: true } as EventListenerOptions);
      if (observer) {
        try { observer.disconnect(); } catch { /* ignore */ }
        observer = null;
      }
      cleanupAnimTracking();
    }

    const onPointerDown = (ev: Event): void => recordMarker('pointerdown', ev);
    const onPointerUp = (ev: Event): void => recordMarker('pointerup', ev);
    const onClick = (ev: Event): void => recordMarker('click', ev);
    const onPointerOver = (ev: Event): void => {
      const target = ((ev as PointerEvent).target ?? null) as unknown as Node | null;
      if (target === lastHoverRef.target) return;
      lastHoverRef.target = target;
      recordMarker('hover', ev);
    };
    // keydown 只记录时间与类型，绝不读取/保存 key 值。
    const onKeyDown = (ev: Event): void => recordMarker('keydown', ev);

    function recordMarker(type: RenderInteractionMarker['type'], ev: Event): void {
      if (finished || frozen) return;
      const nowPerf = performance.now();
      // 超期 marker 一律丢弃并立即按 max_duration 封存（不依赖 timer 是否已调度）。
      if (nowPerf - startPerfNow > config.maxDurationMs) {
        freezeSession('max_duration');
        return;
      }
      if (totalMarkers >= MAX_MARKERS_LIFETIME) {
        markTruncated('marker_limit');
        return;
      }
      totalMarkers += 1;
      const tMs = Math.min(config.maxDurationMs, round(nowPerf - startPerfNow));
      const rawTarget = ev.target as unknown as Node | null;
      const targetEl = rawTarget && rawTarget.nodeType === 1 ? (rawTarget as Element) : null;
      markers.push({ type, tMs, target: briefSelector(targetEl) });
    }

    let observer: MutationObserver | null = null;
    try {
      observer = new MutationObserver(() => {
        shadowDirty = true;
      });
      if (document.documentElement) {
        observer.observe(document.documentElement, { childList: true, subtree: true });
      }
    } catch {
      observer = null;
    }

    window.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
    window.addEventListener('pointerup', onPointerUp, { capture: true, passive: true });
    window.addEventListener('click', onClick, { capture: true, passive: true });
    window.addEventListener('pointerover', onPointerOver, { capture: true, passive: true });
    window.addEventListener('keydown', onKeyDown, { capture: true, passive: true });

    // 初始帧（同步建立基线，避免前两次动作之间没有任何样本）；deadline 以 createSession 入口的 startPerfNow 为准。
    sampleFrame('init');
    if (!frozen) {
      scheduleRaf();
      fallbackTimer = setInterval(() => {
        if (frozen || finished) return;
        if (performance.now() - startPerfNow > config.maxDurationMs) {
          freezeSession('max_duration');
          return;
        }
        if (performance.now() - lastFramePerf >= 120) sampleFrame('timer');
      }, 60);
      // 页面侧超时兜底：剩余时间从 startPerfNow 起算（扣除 init 已耗时），只封存不 drain，尾段留给 Node freeze/pull 取回。
      const remainingToDeadline = Math.max(0, config.maxDurationMs - (performance.now() - startPerfNow));
      deadlineTimer = setTimeout(() => {
        freezeSession('max_duration');
      }, remainingToDeadline);
    }

    function pull(): RenderPullChunk {
      // 非活跃超期 pull 也立即封存；封存后 currentTMs 固定为 frozenTMs，不随 wall clock 漂移。
      if (!frozen && !finished && performance.now() - startPerfNow > config.maxDurationMs) {
        freezeSession('max_duration');
      }
      const limit = frozen && frozenTMs !== null ? Math.min(config.maxDurationMs, frozenTMs) : config.maxDurationMs;
      const outFrames = frames.filter((f) => f.tMs >= 0 && f.tMs <= limit + 0.001);
      const outMarkers = markers.filter((m) => m.tMs >= 0 && m.tMs <= limit + 0.001);
      const outAnim = animationEvents.filter((a) => a.tMs >= 0 && a.tMs <= limit + 0.001);
      frames = [];
      markers = [];
      animationEvents = [];
      const nowTMs = Math.min(config.maxDurationMs, round(performance.now() - startPerfNow));
      return {
        frames: outFrames,
        markers: outMarkers,
        animationEvents: outAnim,
        currentTMs: frozen && frozenTMs !== null ? frozenTMs : nowTMs,
        frozen,
        frozenTMs: frozenTMs !== null ? Math.min(config.maxDurationMs, frozenTMs) : frozenTMs,
        timeOrigin,
        startPerfNow,
        truncated,
        truncationReasons: truncReasons.slice(),
        finished,
        stopReason,
        collectedFrames,
        collectedSamples,
      };
    }

    /** 幂等封存：停止采样并清理全部监听/观察器/计时器/动画监听，但绝不 drain 数据；冻结时间固定且不超过 maxDuration。 */
    function freezeSession(reason: string): void {
      if (frozen) return;
      frozen = true;
      const nowTMs = Math.max(0, round(performance.now() - startPerfNow));
      frozenTMs = Math.min(config.maxDurationMs, nowTMs);
      if (stopReason === null) stopReason = reason;
      cleanupLoopsAndListeners();
    }

    return {
      pull,
      freeze(reason: string): RenderPullChunk {
        freezeSession(reason);
        return pull();
      },
      stop(reason: string): RenderPullChunk {
        freezeSession(reason);
        finished = true;
        return pull();
      },
    };
  }

  return { probeTargets, measureElements, createSession };
}
