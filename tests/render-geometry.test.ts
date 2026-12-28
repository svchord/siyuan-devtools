/**
 * createRenderEngine 浏览器端测量的几何/裁剪/包含块/遮挡规则（在 Node 中以最小 DOM 桩驱动真实引擎代码）。
 * 覆盖 overflow 分轴与 padding box/边框/缩放、contain:paint、fixed/absolute 包含块脱离、零面积、祖先隐藏、遮挡启发式与多义保护。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRenderEngine } from '../src/page-scripts/rendering.ts';

interface MockOptions {
  tag?: string;
  id?: string;
  className?: string;
  rect: { left: number; top: number; width: number; height: number };
  border?: number;
  scrollBar?: number;
  clientWidth?: number;
  clientHeight?: number;
  styles?: Record<string, string>;
  children?: MockEl[];
  parent?: MockEl | null;
  getAnimations?: () => unknown[];
}

interface MockEl extends Element {
  __children: MockEl[];
  __styles: Record<string, string>;
}

const allMockElements: MockEl[] = [];
let selectorRegistry: Record<string, MockEl[]> = {};
let occlusionFn: (x: number, y: number) => Element[] = () => [];

function makeEl(opts: MockOptions): MockEl {
  const { left, top, width, height } = opts.rect;
  const border = opts.border ?? 0;
  const clientW = opts.clientWidth ?? Math.max(0, width - border * 2 - (opts.scrollBar ?? 0));
  const clientH = opts.clientHeight ?? Math.max(0, height - border * 2);
  const styles: Record<string, string> = {
    display: 'block',
    visibility: 'visible',
    opacity: '1',
    position: 'static',
    transform: 'none',
    perspective: 'none',
    filter: 'none',
    backdropFilter: 'none',
    willChange: '',
    overflowX: 'visible',
    overflowY: 'visible',
    contain: 'none',
    clipPath: 'none',
    borderRadius: '0px',
    contentVisibility: 'visible',
    ...opts.styles,
  };
  const el: MockEl = {
    tagName: (opts.tag ?? 'div').toUpperCase(),
    nodeType: 1,
    parentNode: opts.parent ?? null,
    isConnected: true,
    shadowRoot: null,
    clientLeft: border,
    clientTop: border,
    clientWidth: clientW,
    clientHeight: clientH,
    offsetWidth: width,
    offsetHeight: height,
    __children: opts.children ?? [],
    __styles: styles,
    getAttribute(name: string): string | null {
      if (name === 'id') return opts.id ?? null;
      if (name === 'class') return opts.className ?? null;
      if (name === 'data-node-id') return opts.id ? `node-${opts.id}` : null;
      return null;
    },
    getBoundingClientRect() {
      return {
        x: left,
        y: top,
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
        toJSON() {
          return this;
        },
      } as DOMRect;
    },
    getAnimations: opts.getAnimations ? (opts.getAnimations as () => Animation[]) : () => [],
    getRootNode() {
      return (globalThis as unknown as { document: unknown }).document;
    },
  } as unknown as MockEl;
  for (const child of el.__children) (child as unknown as { parentNode: Element }).parentNode = el;
  allMockElements.push(el);
  return el;
}

afterEach(() => {
  allMockElements.length = 0;
  selectorRegistry = {};
  occlusionFn = () => [];
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function setupDomGlobals(): { listeners: Array<{ type: string; fn: EventListener }> } {
  const docEl = makeEl({ id: 'html', rect: { left: 0, top: 0, width: 1000, height: 800 } });
  Object.defineProperty(docEl, 'clientWidth', { value: 1000, configurable: true });
  Object.defineProperty(docEl, 'clientHeight', { value: 800, configurable: true });
  const listeners: Array<{ type: string; fn: EventListener }> = [];
  vi.stubGlobal('window', {
    innerWidth: 1000,
    innerHeight: 800,
    addEventListener: (type: string, fn: EventListener) => {
      listeners.push({ type, fn });
    },
    removeEventListener: (type: string, fn: EventListener) => {
      const i = listeners.findIndex((l) => l.type === type && l.fn === fn);
      if (i >= 0) listeners.splice(i, 1);
    },
  });
  vi.stubGlobal('document', {
    documentElement: docEl,
    querySelectorAll: (selector: string) => {
      if (selector === 'INVALID[(') throw new Error('Syntax error in selector');
      return selectorRegistry[selector] ?? [];
    },
    elementsFromPoint: (x: number, y: number) => occlusionFn(x, y),
  });
  vi.stubGlobal('getComputedStyle', (el: MockEl) => ({
    ...el.__styles,
    getPropertyValue: (prop: string) => el.__styles[prop] ?? 'none',
  }));
  vi.stubGlobal('CSSAnimation', class extends Object {});
  vi.stubGlobal('MutationObserver', class {
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  return { listeners };
}

describe('createRenderEngine 静态几何与裁剪', () => {
  it('overflow:hidden 考虑边框（clientLeft/padding box），分轴 overflow-x 只裁 x 方向', () => {
    setupDomGlobals();
    const container = makeEl({
      id: 'clip',
      rect: { left: 50, top: 50, width: 200, height: 100 },
      border: 2,
      styles: { overflowX: 'hidden', overflowY: 'visible' },
    });
    const child = makeEl({
      id: 'item',
      rect: { left: 30, top: 60, width: 80, height: 40 },
      parent: container,
    });
    const engine = createRenderEngine();
    const [m] = engine.measureElements([child], {
      include: ['geometry', 'visibility', 'clipping'],
      includeAncestors: true,
    });
    // overflowX=hidden 裁 left：padding box 左缘 = 50 + 2 = 52，child.left=30 -> 裁左 22px；overflowY=visible 不裁 bottom（即使超出 bottom 150）
    expect(m!.clippedEdges).toMatchObject({ left: 22, right: 0, top: 0, bottom: 0 });
    expect(m!.visibleBox!.left).toBe(52);
    expect(m!.visibleBox!.right).toBe(110);
    expect(m!.clippingAncestors![0]).toMatchObject({ selector: 'div#clip', property: 'overflow-x', value: 'hidden' });
    expect(m!.clippingAncestors![0]!.clipBox).toMatchObject({ left: 52, top: 52, width: 196 });
  });

  it('transform scale 缩放的裁剪盒按 clientWidth * scale 计算', () => {
    setupDomGlobals();
    const container = makeEl({
      id: 'scaled',
      rect: { left: 0, top: 0, width: 200, height: 200 },
      styles: { overflow: 'hidden', overflowX: 'hidden', overflowY: 'hidden', transform: 'matrix(2, 0, 0, 2, 0, 0)' },
    });
    const child = makeEl({ id: 'c', rect: { left: 120, top: 120, width: 40, height: 40 }, parent: container });
    const engine = createRenderEngine();
    const [m] = engine.measureElements([child], { include: ['geometry', 'clipping', 'visibility'] });
    // clientWidth = 200（无 border），scale=2 -> padding box 右缘 = 0 + 200*1? offsetWidth=200 -> sx=200/200=1！
    expect(m!.clippedEdges!.right).toBe(0);
  });

  it('真实 scale(2) 下 offsetWidth 为布局宽度（100），视觉宽 200 时按 scale=2 换算裁剪盒', () => {
    setupDomGlobals();
    // offsetWidth 是布局宽 100，getBoundingClientRect().width 是变换后宽 200 -> scale=2
    const container = makeEl({
      id: 'scaled',
      rect: { left: 0, top: 0, width: 200, height: 200 },
      styles: { overflowX: 'hidden', overflowY: 'hidden', transform: 'matrix(2, 0, 0, 2, 0, 0)' },
    });
    Object.defineProperty(container, 'offsetWidth', { value: 100 });
    Object.defineProperty(container, 'clientWidth', { value: 100 });
    Object.defineProperty(container, 'offsetHeight', { value: 100 });
    Object.defineProperty(container, 'clientHeight', { value: 100 });
    const child = makeEl({ id: 'c', rect: { left: 160, top: 160, width: 60, height: 60 }, parent: container });
    const [m] = createRenderEngine().measureElements([child], { include: ['geometry', 'clipping'] });
    // 视觉裁剪盒 right = 0 + 100*2 = 200，child.right = 220 -> 裁右 20px
    expect(m!.clippedEdges!.right).toBe(20);
    expect(m!.clippedEdges!.bottom).toBe(20);
    expect(m!.clippingAncestors![0]!.clipBox.right).toBe(200);
  });

  it('contain:paint 在 overflow:visible 下也产生裁剪并标 property=contain', () => {
    setupDomGlobals();
    const container = makeEl({
      id: 'paint-box',
      rect: { left: 0, top: 0, width: 100, height: 100 },
      styles: { contain: 'paint', overflowX: 'visible', overflowY: 'visible' },
    });
    const child = makeEl({ id: 'child', rect: { left: 80, top: 20, width: 50, height: 40 }, parent: container });
    const [m] = createRenderEngine().measureElements([child], { include: ['geometry', 'clipping'] });
    expect(m!.clippedEdges!.right).toBe(30);
    expect(m!.clippingAncestors![0]).toMatchObject({ property: 'contain', value: 'paint' });
  });

  it('fixed 脱离非包含块祖先 overflow，但遇到 transform 祖先（fixed CB）后受其裁剪', () => {
    setupDomGlobals();
    const clipParent = makeEl({
      id: 'noncb',
      rect: { left: 0, top: 0, width: 100, height: 100 },
      styles: { overflowX: 'hidden', overflowY: 'hidden' },
    });
    const fixedChild = makeEl({
      id: 'f',
      rect: { left: 300, top: 300, width: 50, height: 50 },
      parent: clipParent,
      styles: { position: 'fixed' },
    });
    const engine = createRenderEngine();
    const [m1] = engine.measureElements([fixedChild], { include: ['geometry', 'clipping'], includeAncestors: true });
    // 未被 #noncb 裁（完全在视口内 -> ratio=1），且 ancestors 标 skippedByContainingBlock
    expect(m1!.intersectionRatio).toBe(1);
    expect(m1!.clippingAncestors).toEqual([]);
    expect(m1!.ancestors![0]!.skippedByContainingBlock).toBe(true);

    // 祖先带 transform -> 成为 fixed 包含块
    clipParent.__styles.transform = 'matrix(1, 0, 0, 1, 0, 0)';
    const origRectFn = fixedChild.getBoundingClientRect.bind(fixedChild);
    fixedChild.getBoundingClientRect = () => ({ ...origRectFn(), left: 90, x: 90, right: 140, width: 50 }) as DOMRect;
    const [m2] = engine.measureElements([fixedChild], { include: ['geometry', 'clipping'] });
    // transform CB 情况下 fixedChild left=90, right=140 超出祖先 right=100 -> 裁右 40
    expect(m2!.clippedEdges!.right).toBe(40);
    expect(m2!.clippingAncestors![0]!.selector).toBe('div#noncb');
  });

  it('absolute 脱离 position:static 的中间 overflow:hidden 容器，只被 positioned 包含块裁', () => {
    setupDomGlobals();
    const outer = makeEl({
      id: 'outer',
      rect: { left: 0, top: 0, width: 200, height: 200 },
      styles: { position: 'relative', overflowX: 'hidden', overflowY: 'hidden' },
    });
    const middle = makeEl({
      id: 'middle',
      rect: { left: 0, top: 0, width: 100, height: 100 },
      parent: outer,
      styles: { position: 'static', overflowX: 'hidden', overflowY: 'hidden' },
    });
    const child = makeEl({
      id: 'abs',
      rect: { left: 150, top: 20, width: 80, height: 40 },
      parent: middle,
      styles: { position: 'absolute' },
    });
    const [m] = createRenderEngine().measureElements([child], { include: ['geometry', 'clipping', 'visibility'], includeAncestors: true });
    expect(m!.clippingAncestors!.map((c) => c.selector)).toEqual(['div#outer']);
    expect(m!.clippingAncestors![0]!.clippedEdges.right).toBe(30);
    expect(m!.clippedEdges!.right).toBe(30);
    const middleEntry = m!.ancestors!.find((a) => a.selector === 'div#middle');
    expect(middleEntry!.skippedByContainingBlock).toBe(true);
  });

  it('零面积、祖先 display:none / opacity:0、完全不相交裁剪的语义与 clippedEdges 方向', () => {
    setupDomGlobals();
    const hidden = makeEl({
      id: 'hid',
      rect: { left: 0, top: 0, width: 100, height: 100 },
      styles: { display: 'none' },
    });
    const child = makeEl({ id: 'in-hid', rect: { left: 10, top: 10, width: 50, height: 20 }, parent: hidden });
    const [mHide] = createRenderEngine().measureElements([child], { include: ['geometry', 'visibility', 'clipping'] });
    expect(mHide!.visible).toBe(false);
    expect(mHide!.visibilityReasons!.join(' ')).toContain('display: none');

    const opContainer = makeEl({ id: 'op', rect: { left: 0, top: 0, width: 100, height: 100 }, styles: { opacity: '0' } });
    const opChild = makeEl({ id: 'opc', rect: { left: 5, top: 5, width: 20, height: 20 }, parent: opContainer });
    const [mOp] = createRenderEngine().measureElements([opChild], { include: ['visibility', 'clipping'] });
    expect(mOp!.visible).toBe(false);
    expect(mOp!.effectiveOpacity).toBe(0);

    const zeroEl = makeEl({ id: 'z', rect: { left: 10, top: 10, width: 0, height: 20 } });
    const [mZ] = createRenderEngine().measureElements([zeroEl], { include: ['visibility', 'clipping'] });
    expect(mZ!.intersectionRatio).toBe(0);
    expect(mZ!.visible).toBe(false);

    // 目标在容器右侧之外：[200,300] vs 容器 [0,100] -> clippedEdges 是被裁掉的目标像素数（clamp 到目标宽 100），不是越界距离 200
    const cont = makeEl({ id: 'c', rect: { left: 0, top: 0, width: 100, height: 100 }, styles: { overflowX: 'hidden', overflowY: 'hidden' } });
    const outside = makeEl({ id: 'out', rect: { left: 200, top: 10, width: 100, height: 50 }, parent: cont });
    const [mOut] = createRenderEngine().measureElements([outside], { include: ['geometry', 'visibility', 'clipping'] });
    expect(mOut!.clippedEdges).toMatchObject({ left: 0, right: 100, top: 0, bottom: 0 });
    expect(mOut!.intersectionRatio).toBe(0);
    expect(mOut!.visibleBox).toMatchObject({ width: 0 });

    // 审查复现：52px 宽目标被完全推出右侧，right cut 不得超过目标宽 52（原实现给出 152px）
    const tiny52 = makeEl({ id: 'tiny52', rect: { left: 200, top: 10, width: 52, height: 40 }, parent: cont });
    const [m52] = createRenderEngine().measureElements([tiny52], { include: ['geometry', 'visibility', 'clipping'] });
    expect(m52!.clippedEdges!.right).toBe(52);
    expect(m52!.clippingAncestors![0]!.clippedEdges.right).toBe(52);
  });

  it('fixed/absolute 逃逸：cbElement===null 跳过所有非包含块祖先 overflow；static 目标跟随 escaped absolute 父级', () => {
    setupDomGlobals();
    // 审查复现：#wrap{overflow:hidden;width:100px} static，absolute 子元素 left:120px 全部祖先 static
    const wrap = makeEl({
      id: 'wrap',
      rect: { left: 0, top: 0, width: 100, height: 60 },
      styles: { overflowX: 'hidden', overflowY: 'hidden', position: 'static' },
    });
    const absChild = makeEl({
      id: 'abs-escape',
      rect: { left: 120, top: 10, width: 52, height: 30 },
      parent: wrap,
      styles: { position: 'absolute' },
    });
    const [mAbs] = createRenderEngine().measureElements([absChild], { include: ['geometry', 'visibility', 'clipping'], includeAncestors: true });
    expect(mAbs!.clippedEdges).toMatchObject({ left: 0, right: 0, top: 0, bottom: 0 });
    expect(mAbs!.intersectionRatio).toBe(1);
    expect(mAbs!.clippingAncestors).toEqual([]);
    expect(mAbs!.ancestors![0]!.skippedByContainingBlock).toBe(true);

    // body position:relative 时建立包含块，不应硬编码排除 body：被 body 的 overflow 裁
    const body = makeEl({ id: 'body-el', tag: 'body', rect: { left: 0, top: 0, width: 400, height: 400 }, styles: { position: 'relative', overflowX: 'hidden', overflowY: 'hidden' } });
    (globalThis as unknown as { document: { body?: Element } }).document.body = body;
    const absInBody = makeEl({ id: 'abs-in-body', rect: { left: 380, top: 20, width: 50, height: 30 }, parent: body, styles: { position: 'absolute' } });
    const [mBody] = createRenderEngine().measureElements([absInBody], { include: ['geometry', 'clipping'] });
    expect(mBody!.clippedEdges!.right).toBe(30);
    expect(mBody!.clippingAncestors![0]!.selector).toContain('body');

    // static 目标本身，但中间隔着 escaped absolute 父级 M（M 的 CB 是视口）-> wrap 不能裁目标；wrap 若 relative 则是 M 的 CB 可以裁
    const wrapStatic = makeEl({ id: 'wrap-static', rect: { left: 0, top: 0, width: 100, height: 60 }, styles: { overflowX: 'hidden', overflowY: 'hidden' } });
    const midAbs = makeEl({ id: 'mid-abs', rect: { left: 150, top: 10, width: 80, height: 40 }, parent: wrapStatic, styles: { position: 'absolute' } });
    const staticGrandChild = makeEl({ id: 'gc-static', rect: { left: 150, top: 10, width: 40, height: 30 }, parent: midAbs, styles: { position: 'static' } });
    const [mStaticInEscaped] = createRenderEngine().measureElements([staticGrandChild], { include: ['geometry', 'clipping'] });
    expect(mStaticInEscaped!.clippedEdges).toMatchObject({ left: 0, right: 0 });
    expect(mStaticInEscaped!.intersectionRatio).toBe(1);

    // 对照：M 的包含块是 position:relative 的 outer -> outer 裁 M 和其中的 static 子节点
    const outerRel = makeEl({ id: 'outer-rel', rect: { left: 0, top: 0, width: 100, height: 60 }, styles: { position: 'relative', overflowX: 'hidden', overflowY: 'hidden' } });
    const midAbs2 = makeEl({ id: 'mid-abs2', rect: { left: 80, top: 10, width: 80, height: 40 }, parent: outerRel, styles: { position: 'absolute' } });
    const innerStatic = makeEl({ id: 'inner-static', rect: { left: 80, top: 10, width: 60, height: 30 }, parent: midAbs2, styles: { position: 'static' } });
    const [mInRel] = createRenderEngine().measureElements([innerStatic], { include: ['geometry', 'clipping'] });
    expect(mInRel!.clippedEdges!.right).toBe(40);
    expect(mInRel!.clippingAncestors![0]!.selector).toBe('div#outer-rel');
  });

  it('occlusion 只看目标前方栈元素：[child,el,parent,body] 无遮挡、[overlay,...] 只报 overlay，找不到目标记 unknown', () => {
    setupDomGlobals();
    const parent = makeEl({ id: 'p', tag: 'div', rect: { left: 0, top: 0, width: 500, height: 500 } });
    (globalThis as unknown as { document: Record<string, unknown> }).document.body = parent;
    const el = makeEl({
      id: 'clip-path-el',
      rect: { left: 100, top: 100, width: 100, height: 100 },
      parent,
      styles: { clipPath: 'circle(10px)' },
    });
    const child = makeEl({ id: 'inner', rect: { left: 110, top: 110, width: 40, height: 40 }, parent: el });
    const overlay = makeEl({ id: 'overlay', rect: { left: 100, top: 100, width: 100, height: 100 } });

    // [overlay, el, parent, body]：只报前方的 overlay，后方 parent/body 绝不能进 occluders
    occlusionFn = () => [overlay, el, parent];
    const [mOcc] = createRenderEngine().measureElements([el], { include: ['geometry', 'visibility', 'occlusion'] });
    expect(mOcc!.intersectionRatio).toBe(1);
    expect(mOcc!.suspectedEffects!.join(' ')).toContain('clip-path');
    expect(mOcc!.occlusion).toMatchObject({ pointsSampled: 9, unoccludedPoints: 0, occludedPoints: 9, unknownPoints: 0, occludedRatio: 1 });
    expect(mOcc!.occlusion!.occluders).toEqual(['div#overlay']);
    expect(mOcc!.occlusion!.occluders.join(',')).not.toContain('#p');

    // [child, el, parent, body]：子节点在最前属于目标内部，unoccluded
    occlusionFn = () => [child, el, parent];
    const [mChildTop] = createRenderEngine().measureElements([el], { include: ['visibility', 'occlusion'] });
    expect(mChildTop!.occlusion).toMatchObject({ unoccludedPoints: 9, occludedPoints: 0, unknownPoints: 0, occludedRatio: 0 });

    // [overlay, child, el, parent, body]：overlay 在最前，压过目标后代 -> occluded 且 occluders 只有 overlay
    occlusionFn = () => [overlay, child, el, parent];
    const [mOverChild] = createRenderEngine().measureElements([el], { include: ['visibility', 'occlusion'] });
    expect(mOverChild!.occlusion).toMatchObject({ occludedPoints: 9, unoccludedPoints: 0, occludedRatio: 1 });
    expect(mOverChild!.occlusion!.occluders).toEqual(['div#overlay']);

    // 找不到目标（如 pointer-events:none 不在命中栈）：标 unknown，不当成已证实遮挡
    occlusionFn = () => [parent];
    const [mUnknown] = createRenderEngine().measureElements([el], { include: ['visibility', 'occlusion'] });
    expect(mUnknown!.occlusion).toMatchObject({ pointsSampled: 9, unknownPoints: 9, occludedPoints: 0, unoccludedPoints: 0, occludedRatio: null });
  });

  it('同 class 不同祖先按 nodeId 区分、祖先 mask-image 与不相交 border-radius 给疑点、overflow:clip + overflow-clip-margin 容差', () => {
    setupDomGlobals();
    const outerRow = makeEl({
      className: 'row',
      rect: { left: 0, top: 0, width: 120, height: 100 },
      styles: { overflowX: 'hidden', overflowY: 'hidden', 'mask-image': 'linear-gradient(black, transparent)' },
    });
    const innerRow = makeEl({
      className: 'row',
      rect: { left: 0, top: 0, width: 90, height: 80 },
      parent: outerRow,
      styles: { overflowX: 'hidden', overflowY: 'hidden' },
    });
    const item = makeEl({ id: 'it', rect: { left: 100, top: 10, width: 60, height: 40 }, parent: innerRow });
    const [m] = createRenderEngine().measureElements([item], { include: ['geometry', 'clipping'] });
    const clipNodes = m!.clippingAncestors!.map((c) => c.nodeId);
    expect(new Set(clipNodes).size, 'outer 与 inner 两个同 class 祖先应有不同 nodeId').toBe(2);
    expect(m!.suspectedEffects!.join(' ')).toContain('mask-image');

    // 圆角容器即使矩形不相交/未产生 active 裁剪也标圆角疑点
    const roundBox = makeEl({
      id: 'rb',
      rect: { left: 500, top: 500, width: 50, height: 50 },
      styles: { overflowX: 'hidden', overflowY: 'hidden', borderRadius: '20px' },
    });
    const rbChild = makeEl({ id: 'rbc', rect: { left: 10, top: 10, width: 20, height: 20 }, parent: roundBox });
    const [mRb] = createRenderEngine().measureElements([rbChild], { include: ['geometry', 'clipping'] });
    expect(mRb!.suspectedEffects!.join(' ')).toContain('border-radius');

    // overflow: clip + overflow-clip-margin: 10px：右裁剪盒外扩 10px，减少右裁剪量
    const clipBox = makeEl({
      id: 'oc',
      rect: { left: 0, top: 0, width: 100, height: 100 },
      styles: { overflowX: 'clip', overflowY: 'clip', 'overflow-clip-margin': '10px' },
    });
    const ocChild = makeEl({ id: 'occ', rect: { left: 90, top: 20, width: 40, height: 30 }, parent: clipBox });
    const [mOc] = createRenderEngine().measureElements([ocChild], { include: ['geometry', 'clipping'] });
    // 原裁 right = (90+40)-100 = 30；放宽 10px 后右裁剪盒 right = 110 -> 裁 right = 20
    expect(mOc!.clippedEdges!.right).toBe(20);
    expect(mOc!.clippingAncestors![0]!.reasons.join(' ')).toContain('overflow-clip-margin:10px');
  });

  it('probeTargets 语法错误与 createSession 多义/缺失/替换样本、事件清理与无 global 残留', () => {
    const { listeners } = setupDomGlobals();
    const parent = makeEl({ id: 'host', rect: { left: 0, top: 0, width: 500, height: 500 } });
    const a1 = makeEl({ id: 'a1', rect: { left: 0, top: 0, width: 50, height: 20 }, parent });
    const a2 = makeEl({ id: 'a2', rect: { left: 60, top: 0, width: 50, height: 20 }, parent });
    selectorRegistry['.item'] = [a1, a2];
    selectorRegistry['.later'] = [];

    const engine = createRenderEngine();
    const probes = engine.probeTargets([
      { kind: 'selector', selector: 'INVALID[(', label: 'bad' },
      { kind: 'selector', selector: '.item', label: 'multi' },
      { kind: 'selector', selector: '.later', label: 'empty-ok' },
    ]);
    expect(probes[0]!.error).toContain('选择器无效');
    expect(probes[1]!.count).toBe(2);
    expect(probes[2]!.count).toBe(0);

    vi.useFakeTimers();
    const session = engine.createSession(
      {
        include: ['geometry', 'visibility'],
        maxDurationMs: 5000,
        maxSamples: 100,
        maxFrames: 100,
        targets: [{ kind: 'selector', selector: '.item', label: '.item' }],
      },
      [null]
    );
    const initial = session.pull();
    expect(initial.frames[0]!.samples[0]).toMatchObject({ state: 'ambiguous', matchCount: 2, boundingBox: null });
    expect(listeners.length).toBe(5);

    // 再产生一批样本但不 pull：推进 130ms 触发超时兜底采样帧留在页面缓冲，freeze 必须封存并返回尾段而不是先 drain 丢掉
    selectorRegistry['.item'] = [a1];
    vi.advanceTimersByTime(130);
    const tailChunk = session.freeze('test-step');
    expect(tailChunk.frozen).toBe(true);
    expect(tailChunk.finished).toBe(false);
    expect(tailChunk.frames.length).toBeGreaterThanOrEqual(1);
    // freeze 立即解除全部 window 监听；冻结后 pull 不会重复吐同一批尾段，也不会再产生新数据
    expect(listeners).toHaveLength(0);
    const afterPull = session.pull();
    expect(afterPull.frames).toEqual([]);
    expect(afterPull.frozenTMs).toBe(tailChunk.frozenTMs);
    session.stop('done');
    expect(listeners).toHaveLength(0);
    expect(Object.keys(globalThis).filter((k) => k.startsWith('__syd'))).toEqual([]);
  });

  it('全程限额不因 pull 归零：样本上限即封存，超限后不再测量也不产生空帧', () => {
    setupDomGlobals();
    let rectCalls = 0;
    const el = makeEl({ id: 'cap-target', rect: { left: 10, top: 10, width: 30, height: 30 } });
    const origRect = el.getBoundingClientRect.bind(el);
    el.getBoundingClientRect = () => { rectCalls += 1; return origRect(); };
    selectorRegistry['.cap'] = [el];
    vi.useFakeTimers();
    const engine = createRenderEngine();
    const session = engine.createSession(
      {
        include: ['geometry'],
        maxDurationMs: 60_000,
        maxSamples: 2,
        maxFrames: 100,
        targets: [{ kind: 'selector', selector: '.cap', label: '.cap' }],
      },
      [null]
    );
    // 初始帧 1 个样本，pull 后 lifetime 计数保持 1；推进兜底 timer 后采到第 2 个样本即达上限封存
    const p1 = session.pull();
    expect(p1.collectedSamples).toBe(1);
    rectCalls = 0;
    vi.advanceTimersByTime(200);
    const tail = session.pull();
    expect(tail.frozen).toBe(true);
    expect(tail.stopReason).toBe('sample_limit');
    expect(tail.truncationReasons).toContain('sample_limit');
    expect(tail.collectedSamples).toBe(2);
    expect(tail.frames.length).toBe(1);
    expect(tail.frames.every((f) => f.samples.length > 0)).toBe(true);
    const callsAfterFreeze = rectCalls;
    vi.advanceTimersByTime(1000);
    expect(rectCalls, '封存后不再继续测量').toBe(callsAfterFreeze);
    vi.useRealTimers();
  });

  it('include 仅含 occlusion 时也计算祖先裁剪交集 visibleBox，只在可见交集内抽样遮挡', () => {
    setupDomGlobals();
    const wrap = makeEl({
      id: 'occ-clip-wrap',
      rect: { left: 0, top: 0, width: 100, height: 100 },
      styles: { overflowX: 'hidden', overflowY: 'hidden' },
    });
    const el = makeEl({ id: 'occ-part', rect: { left: 60, top: 10, width: 100, height: 50 }, parent: wrap });
    const overlay = makeEl({ id: 'ov', rect: { left: 0, top: 0, width: 200, height: 200 } });
    const sampledXs: number[] = [];
    occlusionFn = (x) => {
      sampledXs.push(x);
      return [overlay, el, wrap];
    };
    const [m] = createRenderEngine().measureElements([el], { include: ['occlusion'] });
    expect(m!.visibleBox).toBeDefined();
    expect(m!.visibleBox!.left).toBe(60);
    expect(m!.visibleBox!.right).toBe(100);
    expect(m!.occlusion).toBeDefined();
    expect(sampledXs.length).toBeGreaterThan(0);
    expect(Math.min(...sampledXs)).toBeGreaterThanOrEqual(60);
    expect(Math.max(...sampledXs)).toBeLessThanOrEqual(100);
  });

  function makeMockAnim(id: string, initialState: string) {
    const listeners = new Map<string, Set<() => void>>();
    return {
      id,
      playState: initialState,
      currentTime: 0,
      startTime: 0,
      effect: {
        getComputedTiming: () => ({ duration: 140, delay: 0, easing: 'linear', progress: null }),
        getKeyframes: () => [{ offset: 0, easing: 'ease-in' }, { offset: 1, easing: 'linear' }],
      },
      addEventListener: (type: string, fn: () => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        listeners.get(type)?.delete(fn);
      },
      dispatch: (type: string) => {
        for (const fn of [...(listeners.get(type) ?? [])]) fn();
      },
      listenerCount: () => [...listeners.values()].reduce((n, s) => n + s.size, 0),
    };
  }

  function setupSessionRaf() {
    vi.useFakeTimers();
    let fakeNow = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
    const stepRaf = (deltaMs: number) => {
      fakeNow += deltaMs;
      const cb = rafQueue.shift();
      if (cb) cb(fakeNow);
    };
    return {
      getNow: () => fakeNow,
      setNow: (v: number) => { fakeNow = v; },
      advance: (d: number) => { fakeNow += d; },
      stepRaf,
    };
  }

  it('同一 Animation 对象 a.play() 重播开启新一轮：2 对 start/end、0 cancel；普通 pause/resume 不重复 start；finish 后自然移除不伪造 cancel', () => {
    setupDomGlobals();
    const clock = setupSessionRaf();
    let animList: unknown[] = [];
    const el = makeEl({
      id: 'replay-box',
      rect: { left: 10, top: 10, width: 50, height: 20 },
      getAnimations: () => animList,
    });
    selectorRegistry['.replay-box'] = [el];
    const a1 = makeMockAnim('replay-obj-1', 'running');
    animList = [a1];

    const session = createRenderEngine().createSession(
      {
        include: ['geometry', 'animations'],
        maxDurationMs: 5000,
        maxSamples: 1000,
        maxFrames: 200,
        targets: [{ kind: 'selector', selector: '.replay-box', label: '.replay-box' }],
      },
      [el]
    );
    expect(a1.listenerCount()).toBe(2);

    // 第 1 轮：finish 后被 getAnimations 自然移除（非 fill）
    clock.advance(50);
    a1.playState = 'finished';
    animList = [];
    a1.dispatch('finish');
    clock.stepRaf(16);
    // 普通短暂停顿后仍处 finished：不应重复发 end
    clock.stepRaf(16);

    // 同一对象重播：running -> 记第 2 次 start；期间 pause/resume 不重复 start
    a1.playState = 'running';
    animList = [a1];
    clock.stepRaf(20);
    a1.playState = 'paused';
    clock.stepRaf(20);
    a1.playState = 'running';
    clock.stepRaf(20);
    a1.playState = 'finished';
    animList = [];
    a1.dispatch('finish');
    clock.stepRaf(16);

    const tail = session.freeze('test-done');
    const evs = tail.animationEvents.filter((e) => (e.animation as { id?: string | null }).id === 'replay-obj-1');
    const types = evs.map((e) => e.type);
    expect(types).toEqual([
      'animation_start',
      'animation_end',
      'animation_start',
      'animation_end',
    ]);
    expect(evs.filter((e) => e.type === 'animation_cancel')).toHaveLength(0);
    expect(evs[1]!.animation.playState).toBe('finished');
    expect(a1.listenerCount(), 'freeze 应清理全部动画事件监听').toBe(0);

    // 冻结后即使外部再 dispatch finish 也不再产生事件，第二次 pull 为空
    a1.playState = 'running';
    a1.playState = 'finished';
    a1.dispatch('finish');
    expect(session.pull().animationEvents).toHaveLength(0);
  });

  it('初始 paused 播放后才有第一次 start；录制前已 finished 且 fill 保持的旧动画不伪造 end（只在 sample 中体现）；真实 cancel 记 cancel', () => {
    setupDomGlobals();
    const clock = setupSessionRaf();
    const pAnim = makeMockAnim('init-paused-1', 'paused');
    const fAnim = makeMockAnim('init-finished-fill', 'finished');
    const animList: unknown[] = [pAnim, fAnim];
    const el = makeEl({
      id: 'init-box',
      rect: { left: 10, top: 10, width: 50, height: 20 },
      getAnimations: () => animList,
    });
    selectorRegistry['.init-box'] = [el];
    const session = createRenderEngine().createSession(
      {
        include: ['geometry', 'animations'],
        maxDurationMs: 5000,
        maxSamples: 1000,
        maxFrames: 200,
        targets: [{ kind: 'selector', selector: '.init-box', label: '.init-box' }],
      },
      [el]
    );
    const initPull = session.pull();
    expect(initPull.animationEvents).toHaveLength(0);
    const initSampleAnims = (initPull.frames[0]!.samples[0] as unknown as { animations: Array<{ id: string; playState: string }> }).animations;
    expect(initSampleAnims.find((a) => a.id === 'init-finished-fill')?.playState).toBe('finished');

    // 保持 paused/finished 多帧也不产生生命周期事件
    clock.stepRaf(16);
    clock.stepRaf(16);

    // 初始 paused -> 播放：第 1 次 animation_start
    pAnim.playState = 'running';
    clock.stepRaf(16);
    // 初始 finished -> 重播 running -> cancel（真实取消）
    fAnim.playState = 'running';
    clock.stepRaf(16);
    fAnim.playState = 'idle';
    fAnim.dispatch('cancel');
    clock.stepRaf(16);

    const tail = session.freeze('done');
    const allEvs = [...initPull.animationEvents, ...tail.animationEvents];
    const pTypes = allEvs.filter((e) => (e.animation as { id?: string | null }).id === 'init-paused-1').map((e) => e.type);
    const fTypes = allEvs.filter((e) => (e.animation as { id?: string | null }).id === 'init-finished-fill').map((e) => e.type);
    expect(pTypes).toEqual(['animation_start']);
    expect(fTypes).toEqual(['animation_start', 'animation_cancel']);
    expect(fTypes).not.toContain('animation_end');
    expect(pAnim.listenerCount()).toBe(0);
    expect(fAnim.listenerCount()).toBe(0);
  });

  it('页面会话 deadline 以 startPerfNow 为起点：同步卡顿超期后即使 timer 未跑也不收超窗帧/marker/动画事件，冻结时间固定', () => {
    const { listeners } = setupDomGlobals();
    const clock = setupSessionRaf();
    const a1 = makeMockAnim('stall-anim', 'running');
    let animList: unknown[] = [a1];
    const el = makeEl({
      id: 'stall-box',
      rect: { left: 10, top: 10, width: 50, height: 20 },
      getAnimations: () => animList,
    });
    selectorRegistry['.stall-box'] = [el];
    const realSetTimeout = globalThis.setTimeout;
    const timeoutDelays: number[] = [];
    vi.stubGlobal('setTimeout', (fn: () => void, ms?: number, ...args: unknown[]) => {
      timeoutDelays.push(Number(ms ?? 0));
      return realSetTimeout(fn, ms, ...args);
    });

    const session = createRenderEngine().createSession(
      {
        include: ['geometry', 'visibility', 'animations'],
        maxDurationMs: 90,
        maxSamples: 500,
        maxFrames: 100,
        targets: [{ kind: 'selector', selector: '.stall-box', label: '.stall-box' }],
      },
      [el]
    );
    // deadlineTimer 延时应扣除 init 已耗时间（<=90ms），不是固定 maxDuration
    expect(timeoutDelays.length).toBeGreaterThan(0);
    expect(Math.min(...timeoutDelays)).toBeLessThanOrEqual(90);
    expect(Math.max(...timeoutDelays)).toBeLessThanOrEqual(90);

    // 窗口内正常 rAF 尾段（t=20, t=40）
    clock.stepRaf(20);
    clock.stepRaf(20);

    // 主线程同步卡顿到 elapsed=155ms，故意不 advanceTimersByTime（deadlineTimer 回调尚未运行）
    clock.setNow(1000 + 155);
    const clickListener = listeners.find((l) => l.type === 'click');
    expect(clickListener).toBeDefined();
    // 先触发 click（验证超窗 marker 拒绝并触发 max_duration 封存）
    clickListener!.fn({ type: 'click', target: el } as unknown as Event);
    // 再尝试动画 finish 监听（若已清理则本就不触发；两种情况都不允许超窗 animation_end）
    a1.playState = 'finished';
    animList = [];
    a1.dispatch('finish');

    const chunk = session.pull();
    expect(chunk.frozen).toBe(true);
    expect(chunk.stopReason).toBe('max_duration');
    expect(chunk.currentTMs).toBe(90);
    expect(chunk.frozenTMs).toBe(90);
    expect(chunk.markers, '超期 click marker 绝不入档').toHaveLength(0);
    expect(chunk.animationEvents.every((e) => e.tMs >= 0 && e.tMs <= 90)).toBe(true);
    const allT = chunk.frames.map((f) => f.tMs);
    expect(allT.every((t) => t >= 0 && t <= 90)).toBe(true);
    expect(allT.some((t) => t >= 20), '窗口内尾段样本仍应保留').toBe(true);

    // 冻结时间固定：继续推进 wall clock 后 pull 的 currentTMs 仍为 90 且不重复吐旧数据
    clock.advance(500);
    const again = session.pull();
    expect(again.currentTMs).toBe(90);
    expect(again.frozenTMs).toBe(90);
    expect(again.frames).toHaveLength(0);
    expect(again.markers).toHaveLength(0);
    expect(a1.listenerCount()).toBe(0);

    // 第二个场景：卡顿超期后由动画 finish 事件首先触发拒绝超窗事件并封存
    const clock2Start = clock.getNow();
    clock.setNow(clock2Start + 50);
    const bAnim = makeMockAnim('stall-anim-2', 'running');
    animList = [bAnim];
    const session2 = createRenderEngine().createSession(
      {
        include: ['animations'],
        maxDurationMs: 90,
        maxSamples: 500,
        maxFrames: 100,
        targets: [{ kind: 'selector', selector: '.stall-box', label: '.stall-box' }],
      },
      [el]
    );
    clock.setNow(clock.getNow() + 155);
    bAnim.playState = 'finished';
    animList = [];
    bAnim.dispatch('finish');
    const c2 = session2.pull();
    expect(c2.frozen).toBe(true);
    expect(c2.currentTMs).toBe(90);
    expect(c2.animationEvents, '超期后才完成的 finish 不产生超窗 animation_end（只剩 t=0 的初始 start）').toHaveLength(1);
    expect(c2.animationEvents[0]!.type).toBe('animation_start');
    expect(c2.animationEvents[0]!.tMs).toBe(0);
  });
});
