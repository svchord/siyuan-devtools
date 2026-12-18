/**
 * 单个页面的状态与操作封装。参考 Chrome DevTools MCP 的 McpPage：
 * 页面元数据、console 收集、设备/视口模拟、快照与输入操作都收敛在页面对象内，
 * McpContext 只负责目标解析、生命周期与任务调度。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { BrowserContext, CDPSession, ElementHandle, JSHandle, Locator, Page } from 'playwright-core';
import { ConsoleCollector } from './collectors/PageCollector.ts';
import type { DeviceProfile } from './config/device.ts';
import type { TargetKind } from './config/target.ts';
import { isSiyuanFrontendUrl, validateUrl, type Frontend } from './config/url.ts';
import { parseViewport, type Viewport } from './config/viewport.ts';
import {
  applyDensity,
  applyTheme,
  readAppearance,
  readElementStyles,
  ready,
  settle,
  takeSnapshot,
  textPresent,
  type Density,
  type Pseudo,
  type ThemeMode,
} from './PageScripts.ts';
import type {
  ClickArgs,
  ConsoleArgs,
  ConsoleMessage,
  CssStylesArgs,
  DragArgs,
  ElectronMode,
  EmulateArgs,
  EvaluateScriptArgs,
  FillArgs,
  HoverArgs,
  NavigateArgs,
  PageInfo,
  PressKeyArgs,
  ScreenshotArgs,
  ScreenshotResult,
  Target,
  WaitForArgs,
} from './types.ts';
import { UserError, describeError } from './utils/errors.ts';
import { boxFromQuads, type StyleBox } from './utils/geometry.ts';
import { isRecord } from './utils/util.ts';

const DEFAULT_STYLE_PROPERTIES = [
  'display',
  'position',
  'width',
  'height',
  'color',
  'background-color',
  'background-image',
  'opacity',
  'visibility',
  'z-index',
  'overflow',
  'border-radius',
  'font-size',
  'font-weight',
  'line-height',
  'padding',
  'margin',
  'box-shadow',
  'transform',
];

function parseAppearanceTheme(value: string | null): ThemeMode | null {
  return value === 'light' || value === 'dark' ? value : null;
}

function parseAppearanceDensity(value: string | null): Density | null {
  if (value === 'compact') return 'compact';
  if (value === 'default' || value === null) return 'default';
  return null;
}

function targetLabel(target: Target): string {
  if (target.uid) return `uid=${target.uid}`;
  if (target.selector) return `selector=${target.selector}`;
  return '(空目标)';
}

function boxesClose(left: StyleBox, right: StyleBox): boolean {
  const tolerance = 0.5;
  return (
    Math.abs(left.x - right.x) <= tolerance &&
    Math.abs(left.y - right.y) <= tolerance &&
    Math.abs(left.width - right.width) <= tolerance &&
    Math.abs(left.height - right.height) <= tolerance
  );
}

export interface McpPageOptions {
  id: number;
  page: Page;
  context: BrowserContext;
  contextKey: string;
  target: TargetKind;
  electronMode: ElectronMode | null;
  frontend: Frontend;
  viewport: Viewport;
  device: string | null;
  deviceProfile: DeviceProfile | null;
  theme: ThemeMode | null;
  density: Density | null;
  allowInsecure: boolean;
}

export class McpPage {
  readonly id: number;
  readonly page: Page;
  readonly context: BrowserContext;
  readonly contextKey: string;
  readonly target: TargetKind;
  readonly electronMode: ElectronMode | null;
  readonly frontend: Frontend;
  readonly device: string | null;
  viewport: Viewport;
  theme: ThemeMode | null;
  density: Density | null;
  readonly consoleCollector: ConsoleCollector;
  private readonly deviceProfile: DeviceProfile | null;
  private readonly allowInsecure: boolean;
  /** browser 页面用于 CDP 视口/设备模拟与截图的常驻会话。 */
  private deviceCdp: CDPSession | null = null;
  /** electron attach 模式下用于 CDP 视口模拟的会话（保持原 DPR）。 */
  private attachCdp: CDPSession | null = null;
  private attachDpr: number | null = null;
  /** 桌面端页面模拟聚焦的 CDP 会话。 */
  private focusCdp: CDPSession | null = null;
  /** 按需读取伪元素盒模型的 CDP 会话。 */
  private styleCdp: CDPSession | null = null;

  constructor(options: McpPageOptions) {
    this.id = options.id;
    this.page = options.page;
    this.context = options.context;
    this.contextKey = options.contextKey;
    this.target = options.target;
    this.electronMode = options.electronMode;
    this.frontend = options.frontend;
    this.viewport = options.viewport;
    this.device = options.device;
    this.deviceProfile = options.deviceProfile;
    this.theme = options.theme;
    this.density = options.density;
    this.allowInsecure = options.allowInsecure;
    this.consoleCollector = new ConsoleCollector(options.page);
  }

  /** 初始化 browser 页面的 CDP 设备模拟（并在会话中开启 focus emulation 以稳定动画/rAF）。 */
  async initializeBrowser(): Promise<void> {
    await this.applyDeviceMetrics(this.viewport);
  }

  /** 为桌面端页面开启 CDP 聚焦模拟，避免窗口失焦/被遮挡时节流 rAF 与动画。 */
  async initializeElectronFocus(): Promise<void> {
    if (this.focusCdp) return;
    try {
      const session = await this.page.context().newCDPSession(this.page);
      this.focusCdp = session;
      await session.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    } catch {
      // Electron/CDP 版本不支持时忽略，不影响页面打开。
      await this.focusCdp?.detach().catch(() => undefined);
      this.focusCdp = null;
    }
  }

  private async ensureDeviceCdp(): Promise<CDPSession> {
    if (!this.deviceCdp) {
      const session = await this.page.context().newCDPSession(this.page);
      this.deviceCdp = session;
      try {
        // 有头窗口被遮挡或在后台时，浏览器可能节流 rAF/动画；模拟聚焦让动画测量稳定。
        await session.send('Emulation.setFocusEmulationEnabled', { enabled: true });
      } catch {
        // 旧版 Chromium 不支持时忽略，不影响页面打开。
      }
    }
    return this.deviceCdp;
  }

  private async applyDeviceMetrics(viewport: Viewport): Promise<void> {
    const session = await this.ensureDeviceCdp();
    const profile = this.deviceProfile;
    if (profile) {
      await session.send('Emulation.setDeviceMetricsOverride', {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: profile.deviceScaleFactor,
        mobile: profile.mobile,
        screenWidth: profile.screenWidth,
        screenHeight: profile.screenHeight,
        screenOrientation: { type: 'portraitPrimary', angle: 0 },
      });
      await session.send('Emulation.setTouchEmulationEnabled', {
        enabled: profile.hasTouch,
        maxTouchPoints: profile.hasTouch ? 5 : 0,
      });
      await session.send('Emulation.setUserAgentOverride', { userAgent: profile.userAgent });
    } else {
      await session.send('Emulation.setDeviceMetricsOverride', {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: 1,
        mobile: false,
        screenWidth: viewport.width,
        screenHeight: viewport.height,
        screenOrientation: { type: 'landscapePrimary', angle: 90 },
      });
      await session.send('Emulation.setTouchEmulationEnabled', { enabled: false });
      await session.send('Emulation.setUserAgentOverride', { userAgent: '' });
    }
  }

  async applyBrowserViewport(viewport: Viewport): Promise<Viewport> {
    await this.applyDeviceMetrics(viewport);
    await this.settle();
    this.viewport = await this.readActualViewport();
    return this.viewport;
  }

  async applyAttachViewport(viewport: Viewport): Promise<void> {
    try {
      const dpr =
        this.attachDpr ??
        (await this.page.evaluate(() => {
          const value = window.devicePixelRatio;
          return Number.isFinite(value) && value > 0 ? value : 1;
        }));
      if (!this.attachCdp) this.attachCdp = await this.page.context().newCDPSession(this.page);
      this.attachDpr = dpr;
      await this.attachCdp.send('Emulation.setDeviceMetricsOverride', {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: dpr,
        mobile: false,
        screenWidth: viewport.width,
        screenHeight: viewport.height,
        screenOrientation: { type: 'landscapePrimary', angle: 90 },
      });
      await this.attachCdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    } catch {
      await this.page.setViewportSize(viewport);
    }
  }

  async setViewportSize(viewport: Viewport): Promise<void> {
    await this.page.setViewportSize(viewport);
  }

  async readActualViewport(): Promise<Viewport> {
    try {
      const appearance = await this.page.evaluate(readAppearance);
      const width = Math.round(appearance.viewport.width);
      const height = Math.round(appearance.viewport.height);
      if (width > 0 && height > 0) return { width, height };
    } catch {
      // 页面已不可用或读取失败时沿用当前记录的视口。
    }
    return { ...this.viewport };
  }

  async settle(): Promise<void> {
    await this.page.evaluate(settle);
  }

  private async waitForReady(timeout: number): Promise<void> {
    try {
      await this.page.waitForFunction(ready, undefined, { timeout, polling: 100 });
    } catch (cause) {
      throw new UserError(`思源前端在 ${timeout}ms 内没有就绪：${describeError(cause)}`, 'READY_TIMEOUT');
    }
    await this.page.evaluate(settle);
  }

  async maybeWaitForReady(timeout: number): Promise<void> {
    const current = this.page.url();
    try {
      if (current && isSiyuanFrontendUrl(current)) {
        await this.waitForReady(timeout);
      } else {
        await this.page.waitForLoadState('domcontentloaded', { timeout });
      }
    } catch (cause) {
      if (cause instanceof UserError) throw cause;
      throw new UserError(`页面加载超时：${describeError(cause)}`, 'NAVIGATION_ERROR');
    }
  }

  async applyInitialAppearance(theme: ThemeMode | null, density: Density | null): Promise<void> {
    if (theme) {
      await this.page.evaluate(applyTheme, theme);
      await this.page.evaluate(settle);
      this.theme = theme;
    }
    if (density) {
      await this.page.evaluate(applyDensity, density);
      await this.page.evaluate(settle);
      this.density = density;
    }
    if (!this.theme || !this.density) {
      const appearance = await this.page.evaluate(readAppearance);
      this.theme = this.theme ?? parseAppearanceTheme(appearance.themeMode);
      this.density = this.density ?? parseAppearanceDensity(appearance.uiDensity);
    }
  }

  async info(selected: boolean): Promise<PageInfo> {
    let title = '';
    try {
      title = await this.page.title();
    } catch {
      title = '';
    }
    return {
      pageId: this.id,
      url: this.page.url(),
      title,
      selected,
      target: this.target,
      electronMode: this.electronMode,
      frontend: this.frontend,
      viewport: { ...this.viewport },
      device: this.device,
      theme: this.theme,
      density: this.density,
      isolatedContext: this.target === 'electron' || this.contextKey === '__default__' ? null : this.contextKey,
    };
  }

  async navigate(args: Omit<NavigateArgs, 'pageId'>): Promise<string> {
    const type = args.type ?? (args.url ? 'url' : 'reload');
    const timeout = args.timeout ?? 30_000;
    if (type === 'url') {
      if (!args.url) throw new UserError('navigate_page 的 type=url 需要 url 参数', 'INVALID_ARGUMENT');
      const target = validateUrl(args.url, { allowInsecure: this.allowInsecure });
      try {
        await this.page.goto(target, { waitUntil: 'domcontentloaded', timeout });
      } catch (cause) {
        throw new UserError(`导航失败：${describeError(cause)}`, 'NAVIGATION_ERROR');
      }
    } else {
      if (args.url) throw new UserError(`navigate_page 的 type=${type} 不接受 url 参数`, 'INVALID_ARGUMENT');
      if (type === 'reload') {
        try {
          await this.page.reload({ waitUntil: 'domcontentloaded', timeout });
        } catch (cause) {
          throw new UserError(`刷新失败：${describeError(cause)}`, 'NAVIGATION_ERROR');
        }
      } else {
        const response =
          type === 'back'
            ? await this.page.goBack({ waitUntil: 'domcontentloaded', timeout })
            : await this.page.goForward({ waitUntil: 'domcontentloaded', timeout });
        if (response === null) {
          throw new UserError(`没有可用的${type === 'back' ? '后退' : '前进'}历史`, 'NO_HISTORY');
        }
      }
    }
    await this.maybeWaitForReady(timeout);
    if (this.theme) {
      await this.page.evaluate(applyTheme, this.theme);
      await this.page.evaluate(settle);
    }
    if (this.density) {
      await this.page.evaluate(applyDensity, this.density);
      await this.page.evaluate(settle);
    }
    return type;
  }

  private async targetSelector(target: Target): Promise<string> {
    const hasUid = Boolean(target.uid && target.uid.trim());
    const hasSelector = Boolean(target.selector && target.selector.trim());
    if (hasUid === hasSelector) {
      throw new UserError('必须且只能提供 uid 或 selector 之一（推荐 take_snapshot 返回的 uid）', 'INVALID_TARGET');
    }
    if (target.selector) return target.selector.trim();
    const uid = target.uid!.trim();
    const selector = await this.page.evaluate((id: string) => {
      const w = window as unknown as { __sydRefSelectors?: Map<string, string> };
      const map = w.__sydRefSelectors;
      return map instanceof Map ? (map.get(id) ?? null) : null;
    }, uid);
    if (!selector) {
      throw new UserError(`uid 不存在或页面已变化：${uid}；请重新调用 take_snapshot`, 'STALE_UID');
    }
    return selector;
  }

  private async resolveLocator(target: Target): Promise<Locator> {
    const selector = await this.targetSelector(target);
    return this.resolveSelectorLocator(selector, targetLabel(target));
  }

  private async resolveSelectorLocator(selector: string, label = selector): Promise<Locator> {
    const locator = this.page.locator(selector);
    let count = 0;
    try {
      count = await locator.count();
    } catch (cause) {
      throw new UserError(`选择器不合法：${selector}（${describeError(cause)}）`, 'INVALID_SELECTOR');
    }
    if (count === 0) {
      throw new UserError(`找不到元素：${label}（${selector}）`, 'ELEMENT_NOT_FOUND');
    }
    if (count > 1) {
      throw new UserError(`目标命中 ${count} 个元素：${selector}；请收窄 selector 或改用 take_snapshot 的 uid`, 'SELECTION_AMBIGUOUS');
    }
    return locator;
  }

  private async resolveElementHandle(uid: string): Promise<ElementHandle> {
    const locator = await this.resolveLocator({ uid });
    const handle = await locator.elementHandle({ timeout: 3_000 }).catch(() => null);
    if (!handle) {
      throw new UserError(`uid 对应元素已从页面移除：${uid}；请重新调用 take_snapshot`, 'STALE_UID');
    }
    return handle;
  }

  async buildSnapshot(args: { selector?: string | undefined; verbose?: boolean | undefined; maxElements?: number | undefined }): Promise<{
    text: string;
    count: number;
    truncated: boolean;
  }> {
    await this.page.evaluate(settle);
    const result = await this.page.evaluate(takeSnapshot, {
      ...(args.selector === undefined ? {} : { selector: args.selector }),
      ...(args.verbose === undefined ? {} : { verbose: args.verbose }),
      ...(args.maxElements === undefined ? {} : { maxElements: args.maxElements }),
    });
    if (result.error === 'SELECTOR_NOT_FOUND') {
      throw new UserError(`take_snapshot 的 selector 找不到元素：${args.selector ?? ''}`, 'ELEMENT_NOT_FOUND');
    }
    return { text: result.text, count: result.count, truncated: result.truncated };
  }

  private async snapshotAfterAction(includeSnapshot: boolean | undefined): Promise<Record<string, unknown>> {
    const base: Record<string, unknown> = { ok: true };
    if (!includeSnapshot) return base;
    const snapshot = await this.buildSnapshot({});
    return { ...base, snapshot: snapshot.text, snapshotCount: snapshot.count, snapshotTruncated: snapshot.truncated };
  }

  async click(args: Omit<ClickArgs, 'pageId'>): Promise<Record<string, unknown>> {
    const locator = await this.resolveLocator({ uid: args.uid, selector: args.selector });
    await locator.click({
      button: args.button ?? 'left',
      clickCount: args.dblClick ? 2 : 1,
      ...(args.timeout === undefined ? {} : { timeout: args.timeout }),
    });
    await this.page.evaluate(settle);
    return this.snapshotAfterAction(args.includeSnapshot);
  }

  async hover(args: Omit<HoverArgs, 'pageId'>): Promise<Record<string, unknown>> {
    const locator = await this.resolveLocator({ uid: args.uid, selector: args.selector });
    await locator.hover(args.timeout === undefined ? {} : { timeout: args.timeout });
    await this.page.evaluate(settle);
    return this.snapshotAfterAction(args.includeSnapshot);
  }

  async fill(args: Omit<FillArgs, 'pageId'>): Promise<Record<string, unknown>> {
    const locator = await this.resolveLocator({ uid: args.uid, selector: args.selector });
    const tag = await locator.evaluate((el: Element) => el.tagName.toLowerCase());
    if (tag === 'select') await locator.selectOption(args.value, args.timeout === undefined ? {} : { timeout: args.timeout });
    else await locator.fill(args.value, args.timeout === undefined ? {} : { timeout: args.timeout });
    await this.page.evaluate(settle);
    return this.snapshotAfterAction(args.includeSnapshot);
  }

  async pressKey(args: Omit<PressKeyArgs, 'pageId'>): Promise<{ ok: true }> {
    if (!args.key) throw new UserError('press_key 需要 key，如 Enter / Control+A', 'INVALID_ARGUMENT');
    await this.page.keyboard.press(args.key);
    await this.page.evaluate(settle);
    return { ok: true };
  }

  async drag(args: Omit<DragArgs, 'pageId'>): Promise<{ ok: true }> {
    const from = await this.resolveLocator(args.from);
    const to = await this.resolveLocator(args.to);
    await from.dragTo(to, args.timeout === undefined ? {} : { timeout: args.timeout });
    await this.page.evaluate(settle);
    return { ok: true };
  }

  private async ensureStyleCdp(): Promise<CDPSession> {
    if (!this.styleCdp) this.styleCdp = await this.page.context().newCDPSession(this.page);
    return this.styleCdp;
  }

  /**
   * 伪元素没有可查询的 DOM 节点和 getBoundingClientRect，优先通过 CDP 伪节点读取四边形。
   * 部分 Chromium 版本会把伪元素节点解析成宿主四边形；调用方会用 computed 推导的几何识别并替换这种情况。
   */
  private async readPseudoBox(selector: string, pseudo: Pseudo): Promise<{ found: boolean; box: StyleBox | null }> {
    try {
      const cdp = await this.ensureStyleCdp();
      const { root } = await cdp.send('DOM.getDocument', { depth: 0, pierce: true });
      const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
      if (!nodeId) return { found: false, box: null };
      const { node } = await cdp.send('DOM.describeNode', { nodeId, depth: 0 });
      const pseudoNode = node.pseudoElements?.find((candidate) => candidate.pseudoType === pseudo);
      if (!pseudoNode) return { found: false, box: null };
      const { quads } = await cdp.send('DOM.getContentQuads', { backendNodeId: pseudoNode.backendNodeId });
      return { found: true, box: boxFromQuads(quads) };
    } catch (cause) {
      throw new UserError(`读取伪元素 ::${pseudo} 盒模型失败：${describeError(cause)}`, 'PAGE_ACTION_FAILED');
    }
  }

  async getCssStyles(args: Omit<CssStylesArgs, 'pageId'>): Promise<Record<string, unknown>> {
    const target = { uid: args.uid, selector: args.selector };
    const selector = await this.targetSelector(target);
    const locator = await this.resolveSelectorLocator(selector, targetLabel(target));
    const requested = args.computedProperties ?? [];
    const props = [...new Set([...DEFAULT_STYLE_PROPERTIES, ...requested])];
    const pseudo: Pseudo | null = args.pseudo ?? null;
    const measured = await locator.evaluate(readElementStyles, {
      computedProperties: props,
      customProperties: args.customProperties ?? [],
      pseudo,
    });
    const { hostBox: measuredHostBox, hostOpacity, pseudoGenerated, ...result } = measured;
    const hostBox = measuredHostBox ?? null;
    let box = result.box;
    let visible = result.visible;
    if (pseudo) {
      if (pseudoGenerated === false) {
        box = null;
        visible = false;
      } else {
        const cdp = await this.readPseudoBox(selector, pseudo);
        if (!cdp.found) {
          box = null;
          visible = false;
        } else {
          const estimated = result.box;
          const cdpEchoesHost =
            cdp.box !== null &&
            hostBox !== null &&
            boxesClose(cdp.box, hostBox) &&
            estimated !== null &&
            !boxesClose(estimated, hostBox);
          box = cdpEchoesHost ? estimated : cdp.box;
          visible =
            box !== null &&
            box.width > 0 &&
            box.height > 0 &&
            result.computed.display !== 'none' &&
            result.computed.visibility !== 'hidden' &&
            result.computed.visibility !== 'collapse' &&
            result.computed.opacity !== '0' &&
            (hostOpacity ?? '1') !== '0';
        }
      }
    }
    return {
      ...result,
      box,
      visible,
      target: { ...(args.uid ? { uid: args.uid } : {}), ...(args.selector ? { selector: args.selector } : {}) },
    };
  }

  async evaluateScript(args: Omit<EvaluateScriptArgs, 'pageId'>): Promise<{ result: unknown }> {
    const format = args.format ?? 'function';
    const source = args.function.trim();
    if (!source) throw new UserError('evaluate_script 需要非空的 function 参数', 'INVALID_ARGUMENT');
    const waitStable = args.waitForStableDom !== false;
    if (waitStable) await this.page.evaluate(settle);
    const handles: ElementHandle[] = [];
    try {
      if (format === 'script') {
        if (args.args?.length) throw new UserError('format=script 不支持 args', 'INVALID_ARGUMENT');
        let runner: () => Promise<unknown>;
        try {
          runner = new Function(`return (async () => {${source}\n})();`) as () => Promise<unknown>;
        } catch (cause) {
          throw new UserError(`脚本语法错误：${describeError(cause)}`, 'INVALID_SCRIPT');
        }
        const value = await this.page.evaluate(runner);
        if (waitStable) await this.page.evaluate(settle);
        return { result: value ?? null };
      }

      let fn: (...values: unknown[]) => unknown;
      try {
        fn = new Function(`return (${source});`)() as (...values: unknown[]) => unknown;
      } catch (cause) {
        throw new UserError(`函数语法错误：${describeError(cause)}`, 'INVALID_SCRIPT');
      }
      if (typeof fn !== 'function') {
        throw new UserError('format=function 时 function 必须是函数表达式，如 (el) => el.textContent', 'INVALID_SCRIPT');
      }
      for (const uid of args.args ?? []) handles.push(await this.resolveElementHandle(uid));
      let value: unknown;
      if (handles.length === 0) {
        value = await this.page.evaluate(fn as (arg?: unknown) => unknown);
      } else if (handles.length === 1) {
        value = await this.page.evaluate(fn as (arg?: unknown) => unknown, handles[0]);
      } else {
        const spread = new Function('handles', `return (${source})(...handles);`) as (values: unknown[]) => unknown;
        value = await this.page.evaluate(spread as (arg?: unknown) => unknown, handles);
      }
      if (waitStable) await this.page.evaluate(settle);
      return { result: value ?? null };
    } catch (cause) {
      if (cause instanceof UserError) throw cause;
      throw new UserError(`脚本执行失败：${describeError(cause)}`, 'SCRIPT_ERROR');
    } finally {
      for (const handle of handles) await handle.dispose().catch(() => undefined);
    }
  }

  private async captureBrowserScreenshot(
    locator: Locator | null,
    args: { fullPage?: boolean | undefined; format: 'png' | 'jpeg'; quality?: number | undefined; omitBackground?: boolean | undefined }
  ): Promise<Buffer> {
    const cdp = await this.ensureDeviceCdp();
    const params: {
      format: 'png' | 'jpeg';
      quality?: number;
      clip?: { x: number; y: number; width: number; height: number; scale: number };
      captureBeyondViewport?: boolean;
    } = { format: args.format };
    if (args.format === 'jpeg' && args.quality !== undefined) params.quality = args.quality;
    if (locator) {
      await locator.scrollIntoViewIfNeeded().catch(() => undefined);
      const rect = await locator.evaluate((el: Element) => {
        const r = el.getBoundingClientRect();
        return { x: r.x + window.scrollX, y: r.y + window.scrollY, width: r.width, height: r.height };
      });
      if (!(rect.width > 0 && rect.height > 0)) {
        throw new UserError('目标元素当前不可见或尺寸为 0，无法截图', 'PAGE_ACTION_FAILED');
      }
      params.captureBeyondViewport = true;
      params.clip = { ...rect, scale: 1 };
    } else if (args.fullPage) {
      const metrics = await cdp.send('Page.getLayoutMetrics');
      const content = metrics.cssContentSize ?? metrics.contentSize;
      params.captureBeyondViewport = true;
      params.clip = {
        x: 0,
        y: 0,
        width: Math.max(1, Math.ceil(content.width)),
        height: Math.max(1, Math.ceil(content.height)),
        scale: 1,
      };
    }
    const transparent = args.omitBackground === true && args.format === 'png';
    if (transparent) {
      await cdp.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
    }
    try {
      // 直接走当前常驻 CDP 会话截图，避免 Playwright page.screenshot 重置设备/视口模拟。
      const { data } = await cdp.send('Page.captureScreenshot', params);
      return Buffer.from(data, 'base64');
    } finally {
      if (transparent) await cdp.send('Emulation.setDefaultBackgroundColorOverride', {}).catch(() => undefined);
    }
  }

  async takeScreenshot(args: Omit<ScreenshotArgs, 'pageId'>): Promise<ScreenshotResult> {
    const format = args.format ?? 'png';
    const hasTarget = Boolean(args.uid || args.selector);
    const locator = hasTarget ? await this.resolveLocator({ uid: args.uid, selector: args.selector }) : null;
    if (locator && args.fullPage) {
      throw new UserError('fullPage 只适用于整页截图，不能和 uid/selector 同时使用', 'INVALID_ARGUMENT');
    }
    const quality = args.quality;
    if (quality !== undefined && (!Number.isInteger(quality) || quality < 0 || quality > 100)) {
      throw new UserError(`quality 必须是 0–100 的整数：${quality}`, 'INVALID_ARGUMENT');
    }
    if (format === 'png' && quality !== undefined) {
      throw new UserError('quality 只适用于 jpeg 截图', 'INVALID_ARGUMENT');
    }
    const options: { type: 'png' | 'jpeg'; omitBackground: boolean; quality?: number } = {
      type: format,
      omitBackground: args.omitBackground === true,
    };
    if (format === 'jpeg' && quality !== undefined) options.quality = quality;
    let filePath: string | null = null;
    if (args.filePath) {
      filePath = resolve(process.cwd(), args.filePath);
      mkdirSync(dirname(filePath), { recursive: true });
    }
    await this.page.evaluate(settle);
    let buffer: Buffer;
    if (this.target === 'browser') {
      buffer = await this.captureBrowserScreenshot(locator, {
        ...(args.fullPage === undefined ? {} : { fullPage: args.fullPage }),
        format,
        ...(quality === undefined ? {} : { quality }),
        ...(args.omitBackground === undefined ? {} : { omitBackground: args.omitBackground }),
      });
    } else if (locator) {
      buffer = await locator.screenshot(options);
    } else {
      buffer = await this.page.screenshot({ ...options, fullPage: args.fullPage === true });
    }
    if (filePath) writeFileSync(filePath, buffer);
    const mimeType = format === 'jpeg' ? 'image/jpeg' : 'image/png';
    return { buffer, mimeType, filePath, bytes: buffer.length };
  }

  async emulate(
    args: Omit<EmulateArgs, 'pageId'>,
    applyViewport: (viewport: Viewport) => Promise<Viewport>
  ): Promise<Record<string, unknown>> {
    if (this.frontend === 'mobile' && args.density === 'compact') {
      throw new UserError('移动端没有紧凑模式，无法设置 density=compact', 'INVALID_ARGUMENT');
    }
    const changes: string[] = [];
    if (args.viewport !== undefined) {
      const viewport = parseViewport(args.viewport);
      await applyViewport(viewport);
      changes.push('viewport');
    }
    if (args.colorScheme !== undefined || args.reducedMotion !== undefined) {
      await this.page.emulateMedia({
        ...(args.colorScheme === undefined ? {} : { colorScheme: args.colorScheme }),
        ...(args.reducedMotion === undefined ? {} : { reducedMotion: args.reducedMotion }),
      });
      changes.push('media');
    }
    if (args.theme !== undefined) {
      const themeResult = await this.page.evaluate(applyTheme, args.theme);
      this.theme = args.theme;
      changes.push('theme');
      await this.page.evaluate(settle);
      if (!isRecord(themeResult)) throw new UserError('主题切换返回了意外结果', 'PAGE_ACTION_FAILED');
    }
    if (args.density !== undefined) {
      await this.page.evaluate(applyDensity, args.density);
      this.density = args.density;
      changes.push('density');
      await this.page.evaluate(settle);
    }
    await this.page.evaluate(settle);
    const appearance = await this.page.evaluate(readAppearance);
    return { ok: true, pageId: this.id, changes, appearance };
  }

  async waitFor(args: Omit<WaitForArgs, 'pageId'>): Promise<{ ok: true; matched: string | null; text: string[]; visible: boolean }> {
    if (!args.text.length || args.text.some((text) => text.trim() === '')) {
      throw new UserError('wait_for 需要至少一个非空 text', 'INVALID_ARGUMENT');
    }
    const visible = args.visible === true;
    const timeout = args.timeout ?? 10_000;
    let handle: JSHandle | null = null;
    try {
      handle = await this.page.waitForFunction(textPresent, { texts: args.text, visible }, { timeout, polling: 100 });
      const matched = (await handle.jsonValue()) as string | null;
      await this.page.evaluate(settle);
      if (typeof matched !== 'string' || matched === '') {
        throw new UserError(`等待文本超时（${timeout}ms）：${args.text.join(' / ')}`, 'WAIT_TIMEOUT');
      }
      return { ok: true, matched, text: args.text, visible };
    } catch (cause) {
      if (cause instanceof UserError) throw cause;
      throw new UserError(`等待文本超时（${timeout}ms）：${args.text.join(' / ')}`, 'WAIT_TIMEOUT');
    } finally {
      await handle?.dispose().catch(() => undefined);
    }
  }

  async listConsoleMessages(args: Omit<ConsoleArgs, 'pageId'>): Promise<Record<string, unknown>> {
    const pageIdx = args.pageIdx ?? 0;
    const pageSize = args.pageSize ?? 20;
    if (!Number.isInteger(pageIdx) || pageIdx < 0) throw new UserError(`pageIdx 必须是非负整数：${pageIdx}`, 'INVALID_ARGUMENT');
    if (!Number.isInteger(pageSize) || pageSize < 1) throw new UserError(`pageSize 必须是正整数：${pageSize}`, 'INVALID_ARGUMENT');
    const types = args.types;
    const messages: ConsoleMessage[] = this.consoleCollector.getData();
    const filtered = types?.length ? messages.filter((message) => types.includes(message.type)) : messages;
    const start = pageIdx * pageSize;
    return {
      messages: filtered.slice(start, start + pageSize),
      total: filtered.length,
      pageIdx,
      pageSize,
    };
  }

  async dispose(): Promise<void> {
    this.consoleCollector.dispose();
    const deviceCdp = this.deviceCdp;
    this.deviceCdp = null;
    if (deviceCdp) await deviceCdp.detach().catch(() => undefined);
    const attachCdp = this.attachCdp;
    this.attachCdp = null;
    if (attachCdp) await attachCdp.detach().catch(() => undefined);
    const focusCdp = this.focusCdp;
    this.focusCdp = null;
    if (focusCdp) await focusCdp.detach().catch(() => undefined);
    const styleCdp = this.styleCdp;
    this.styleCdp = null;
    if (styleCdp) await styleCdp.detach().catch(() => undefined);
  }
}