/**
 * 单个页面的状态与操作封装。参考 Chrome DevTools MCP 的 McpPage：
 * 页面元数据、console 收集、设备/视口模拟、快照与输入操作都收敛在页面对象内，
 * McpContext 只负责目标解析、生命周期与任务调度。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { BrowserContext, CDPSession, ElectronApplication, ElementHandle, Frame, JSHandle, Locator, Page } from 'playwright-core';
import { Script } from 'node:vm';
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
import { SnapshotStore, type SnapshotEntry } from './SnapshotStore.ts';
import { PathPolicy } from './utils/path-policy.ts';
import { createPageDriver, type DriverScreenshotTarget, type PageDriver } from './drivers/PageDriver.ts';
import type {
  ClickArgs,
  ConsoleArgs,
  ConsoleMessage,
  CssStylesArgs,
  DragArgs,
  ElectronMode,
  EmulateArgs,
  EmulationOverrides,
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

function boxesClose(left: StyleBox, right: StyleBox): boolean {
  const tolerance = 0.5;
  return (
    Math.abs(left.x - right.x) <= tolerance &&
    Math.abs(left.y - right.y) <= tolerance &&
    Math.abs(left.width - right.width) <= tolerance &&
    Math.abs(left.height - right.height) <= tolerance
  );
}

/** 解析后的元素目标：uid 走 Node 侧快照句柄，selector 走 Playwright Locator。 */
type ResolvedTarget =
  | { kind: 'snapshot'; uid: string; handle: ElementHandle; selector: string | null; label: string }
  | { kind: 'selector'; selector: string; locator: Locator; label: string };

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
  /** 初始的显式外观 override（只来自调用方请求，不是从页面读到的现状）。 */
  theme: ThemeMode | null;
  density: Density | null;
  allowInsecure: boolean;
  /** 写盘路径策略；缺省为 cwd + 系统临时目录。 */
  pathPolicy?: PathPolicy | undefined;
  /** Electron launch 模式传入 ElectronApplication；driver 用它改窗口尺寸 / 带到前台。 */
  electronApp?: ElectronApplication | null | undefined;
  /** 同一 MCP 上下文共享快照代次，避免不同页面复用相同 uid。 */
  allocateSnapshotId?: (() => number) | undefined;
  /** 页面被用户关闭或目标断开时通知上下文移除注册。 */
  onClose?: (() => void) | undefined;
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
  /** 只存调用方显式请求的整组 emulation override；页面现状由 info()/emulate() 现读，不缓存成真相。 */
  overrides: EmulationOverrides;
  /** 首次 override 前的页面现状，用于整组替换时回退。 */
  private baseline: { viewport: Viewport; theme: ThemeMode | null; density: Density | null } | null = null;
  readonly consoleCollector: ConsoleCollector;
  private readonly allowInsecure: boolean;
  private readonly pathPolicy: PathPolicy;
  /** 页面级 target 差异全部收在 driver 里（Chrome / Electron）。 */
  private readonly driver: PageDriver;
  /** Node 侧 uid → 元素句柄表；页面里不存任何引用状态。 */
  private readonly snapshots: SnapshotStore;
  private readonly onClose: (() => void) | undefined;
  private disposePromise: Promise<void> | null = null;
  /** 主 frame 导航后旧 uid 一律失效。 */
  private readonly onFrameNavigated = (frame: Frame): void => {
    if (frame === this.page.mainFrame()) this.snapshots.invalidate();
  };
  private readonly onPageClosed = (): void => {
    this.onClose?.();
  };
  /** 按需读取伪元素盒模型的 CDP 会话（与 target 无关）。 */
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
    this.overrides = {
      viewport: null,
      theme: options.theme,
      density: options.density,
      colorScheme: null,
      reducedMotion: null,
    };
    this.allowInsecure = options.allowInsecure;
    this.pathPolicy = options.pathPolicy ?? new PathPolicy();
    this.snapshots = new SnapshotStore(options.allocateSnapshotId);
    this.onClose = options.onClose;
    this.driver = createPageDriver({
      page: options.page,
      target: options.target,
      electronMode: options.electronMode,
      electronApp: options.electronApp ?? null,
      viewport: options.viewport,
      deviceProfile: options.deviceProfile,
    });
    this.consoleCollector = new ConsoleCollector(options.page);
    options.page.on('framenavigated', this.onFrameNavigated);
    options.page.on('close', this.onPageClosed);
  }

  /** target 级初始化：browser 设备模拟 / electron focus emulation。 */
  async initialize(): Promise<void> {
    await this.driver.initialize();
  }

  /** 应用视口（driver 负责 chrome CDP / electron 窗口或 CDP），再落定并回读实际视口。 */
  async applyViewport(viewport: Viewport): Promise<Viewport> {
    await this.driver.applyViewport(viewport);
    await this.settle();
    this.viewport = await this.readActualViewport();
    return this.viewport;
  }

  async bringToFront(): Promise<void> {
    await this.driver.bringToFront();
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

  /** 首次 override 前记录页面现状（viewport / theme / density），整组替换清除时回退到它。 */
  private async ensureBaseline(): Promise<void> {
    if (this.baseline) return;
    let theme: ThemeMode | null = null;
    let density: Density | null = null;
    try {
      const appearance = await this.page.evaluate(readAppearance);
      theme = parseAppearanceTheme(appearance.themeMode);
      density = parseAppearanceDensity(appearance.uiDensity);
    } catch {
      // 读不到现状时留空，回退时使用默认值。
    }
    this.baseline = { viewport: { ...this.viewport }, theme, density };
  }

  async applyInitialAppearance(theme: ThemeMode | null, density: Density | null): Promise<void> {
    await this.ensureBaseline();
    // 只记录调用方显式给出的 override；null 表示“不覆盖”，不再把读到的现状写回状态。
    if (theme !== null) this.overrides.theme = theme;
    if (density !== null) this.overrides.density = density;
    await this.applyAppearanceOverrides();
  }

  /** 重新应用已请求的外观 override（导航后调用；没有 override 就什么都不做）。 */
  private async applyAppearanceOverrides(): Promise<void> {
    if (this.overrides.theme) {
      await this.page.evaluate(applyTheme, this.overrides.theme);
      await this.page.evaluate(settle);
    }
    if (this.overrides.density) {
      await this.page.evaluate(applyDensity, this.overrides.density);
      await this.page.evaluate(settle);
    }
  }

  async info(selected: boolean): Promise<PageInfo> {
    let title = '';
    let observedTheme: ThemeMode | null = null;
    let observedDensity: Density | null = null;
    try {
      title = await this.page.title();
    } catch {
      title = '';
    }
    try {
      const appearance = await this.page.evaluate(readAppearance);
      observedTheme = parseAppearanceTheme(appearance.themeMode);
      observedDensity = parseAppearanceDensity(appearance.uiDensity);
    } catch {
      // 页面正在关闭 / 不可用时观察值留空，不影响元数据返回。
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
      theme: observedTheme,
      density: observedDensity,
      overrides: { ...this.overrides },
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
    // 只回放调用方请求过的 override，不把打开页面时读到的现状强加回去。
    await this.applyAppearanceOverrides();
    return type;
  }

  private async resolveTarget(target: Target): Promise<ResolvedTarget> {
    const hasUid = Boolean(target.uid && target.uid.trim());
    const hasSelector = Boolean(target.selector && target.selector.trim());
    if (hasUid === hasSelector) {
      throw new UserError('必须且只能提供 uid 或 selector 之一（推荐 take_snapshot 返回的 uid）', 'INVALID_TARGET');
    }
    if (hasUid) {
      const uid = target.uid!.trim();
      const entry = await this.getSnapshotEntry(uid);
      return { kind: 'snapshot', uid, handle: entry.handle, selector: entry.selector, label: `uid=${uid}` };
    }
    const selector = target.selector!.trim();
    const locator = await this.resolveSelectorLocator(selector);
    return { kind: 'selector', selector, locator, label: selector };
  }

  private async getSnapshotEntry(uid: string): Promise<SnapshotEntry> {
    const entry = this.snapshots.get(uid);
    if (!entry) {
      throw new UserError(`uid 不存在或快照已过期：${uid}；请重新调用 take_snapshot`, 'STALE_UID');
    }
    let connected = false;
    try {
      connected = await entry.handle.evaluate((el: Element) => el.isConnected);
    } catch {
      connected = false;
    }
    if (!connected) {
      throw new UserError(`uid 对应元素已从页面移除：${uid}；请重新调用 take_snapshot`, 'STALE_UID');
    }
    return entry;
  }

  private async resolveElementHandle(uid: string): Promise<ElementHandle> {
    return (await this.getSnapshotEntry(uid)).handle;
  }

  private async resolveSelectorLocator(selector: string): Promise<Locator> {
    const locator = this.page.locator(selector);
    let count = 0;
    try {
      count = await locator.count();
    } catch (cause) {
      throw new UserError(`选择器不合法：${selector}（${describeError(cause)}）`, 'INVALID_SELECTOR');
    }
    if (count === 0) {
      throw new UserError(`找不到元素：${selector}`, 'ELEMENT_NOT_FOUND');
    }
    if (count > 1) {
      throw new UserError(`目标命中 ${count} 个元素：${selector}；请收窄 selector 或改用 take_snapshot 的 uid`, 'SELECTION_AMBIGUOUS');
    }
    return locator;
  }

  /**
   * uid 目标要用于必须走 CSS 选择器的路径（拖拽、伪元素 CDP）时，先确认选择器仍指向同一元素；
   * 不一致说明 DOM 已变化，报 STALE_UID 而不是操作到别的元素。
   */
  private async verifiedSelector(target: ResolvedTarget): Promise<string> {
    if (target.kind === 'selector') return target.selector;
    if (!target.selector) {
      throw new UserError(`uid ${target.uid} 缺少快照选择器；请重新调用 take_snapshot`, 'STALE_UID');
    }
    const same = await target.handle
      .evaluate((el: Element, selector: string) => document.querySelector(selector) === el, target.selector)
      .catch(() => false);
    if (!same) {
      throw new UserError(`页面已变化，uid ${target.uid} 已失效；请重新调用 take_snapshot`, 'STALE_UID');
    }
    return target.selector;
  }

  private async locatorForTarget(target: ResolvedTarget): Promise<Locator> {
    if (target.kind === 'selector') return target.locator;
    return this.page.locator(await this.verifiedSelector(target));
  }

  async buildSnapshot(args: { selector?: string | undefined; verbose?: boolean | undefined; maxElements?: number | undefined }): Promise<{
    text: string;
    count: number;
    truncated: boolean;
  }> {
    await this.page.evaluate(settle);
    const snapshotId = this.snapshots.allocate();
    const resultHandle = await this.page.evaluateHandle(takeSnapshot, {
      snapshotId,
      ...(args.selector === undefined ? {} : { selector: args.selector }),
      ...(args.verbose === undefined ? {} : { verbose: args.verbose }),
      ...(args.maxElements === undefined ? {} : { maxElements: args.maxElements }),
    });
    const entries: SnapshotEntry[] = [];
    let committed = false;
    try {
      const meta = await resultHandle.evaluate(
        (result: { text: string; count: number; truncated: boolean; error: string | null }) => ({
          text: result.text,
          count: result.count,
          truncated: result.truncated,
          error: result.error,
        })
      );
      if (meta.error === 'SELECTOR_NOT_FOUND') {
        throw new UserError(`take_snapshot 的 selector 找不到元素：${args.selector ?? ''}`, 'ELEMENT_NOT_FOUND');
      }
      const selectors = await resultHandle.evaluate((result: { selectors: string[] }) => result.selectors);
      const elementsHandle = await resultHandle.getProperty('elements');
      try {
        const properties = await elementsHandle.getProperties();
        try {
          for (let index = 0; index < meta.count; index += 1) {
            const property = properties.get(String(index));
            const element = property?.asElement() ?? null;
            if (!element) {
              throw new Error(`take_snapshot 的第 ${index + 1} 个元素无法解析为 ElementHandle`);
            }
            entries.push({ handle: element, selector: selectors[index] ?? null });
          }
        } finally {
          // 释放数组的 length / 越界属性句柄；元素句柄本身由 SnapshotStore 持有。
          for (const [key, property] of properties) {
            if (!/^\d+$/.test(key) || Number(key) >= meta.count) {
              await property.dispose().catch(() => undefined);
            }
          }
        }
      } finally {
        await elementsHandle.dispose().catch(() => undefined);
      }
      this.snapshots.commit(snapshotId, entries);
      committed = true;
      return { text: meta.text, count: meta.count, truncated: meta.truncated };
    } finally {
      if (!committed) {
        for (const entry of entries) await entry.handle.dispose().catch(() => undefined);
      }
      await resultHandle.dispose().catch(() => undefined);
    }
  }

  private async snapshotAfterAction(includeSnapshot: boolean | undefined): Promise<Record<string, unknown>> {
    const base: Record<string, unknown> = { ok: true };
    if (!includeSnapshot) return base;
    const snapshot = await this.buildSnapshot({});
    return { ...base, snapshot: snapshot.text, snapshotCount: snapshot.count, snapshotTruncated: snapshot.truncated };
  }

  async click(args: Omit<ClickArgs, 'pageId'>): Promise<Record<string, unknown>> {
    const target = await this.resolveTarget({ uid: args.uid, selector: args.selector });
    const options = {
      button: args.button ?? 'left',
      clickCount: args.dblClick ? 2 : 1,
      ...(args.timeout === undefined ? {} : { timeout: args.timeout }),
    };
    if (target.kind === 'snapshot') await target.handle.click(options);
    else await target.locator.click(options);
    await this.page.evaluate(settle);
    return this.snapshotAfterAction(args.includeSnapshot);
  }

  async hover(args: Omit<HoverArgs, 'pageId'>): Promise<Record<string, unknown>> {
    const target = await this.resolveTarget({ uid: args.uid, selector: args.selector });
    const options = args.timeout === undefined ? {} : { timeout: args.timeout };
    if (target.kind === 'snapshot') await target.handle.hover(options);
    else await target.locator.hover(options);
    await this.page.evaluate(settle);
    return this.snapshotAfterAction(args.includeSnapshot);
  }

  async fill(args: Omit<FillArgs, 'pageId'>): Promise<Record<string, unknown>> {
    const target = await this.resolveTarget({ uid: args.uid, selector: args.selector });
    const options = args.timeout === undefined ? {} : { timeout: args.timeout };
    const tag =
      target.kind === 'snapshot'
        ? await target.handle.evaluate((el: Element) => el.tagName.toLowerCase())
        : await target.locator.evaluate((el: Element) => el.tagName.toLowerCase());
    if (tag === 'select') {
      if (target.kind === 'snapshot') await target.handle.selectOption(args.value, options);
      else await target.locator.selectOption(args.value, options);
    } else if (target.kind === 'snapshot') {
      await target.handle.fill(args.value, options);
    } else {
      await target.locator.fill(args.value, options);
    }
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
    const from = await this.locatorForTarget(await this.resolveTarget(args.from));
    const to = await this.locatorForTarget(await this.resolveTarget(args.to));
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
    const target = await this.resolveTarget({ uid: args.uid, selector: args.selector });
    const requested = args.computedProperties ?? [];
    const props = [...new Set([...DEFAULT_STYLE_PROPERTIES, ...requested])];
    const pseudo: Pseudo | null = args.pseudo ?? null;
    const payload = {
      computedProperties: props,
      customProperties: args.customProperties ?? [],
      pseudo,
    };
    const measured =
      target.kind === 'snapshot'
        ? await target.handle.evaluate(readElementStyles, payload)
        : await target.locator.evaluate(readElementStyles, payload);
    const { hostBox: measuredHostBox, hostOpacity, pseudoGenerated, ...result } = measured;
    const hostBox = measuredHostBox ?? null;
    let box = result.box;
    let visible = result.visible;
    if (pseudo) {
      if (pseudoGenerated === false) {
        box = null;
        visible = false;
      } else {
        const cdp = await this.readPseudoBox(await this.verifiedSelector(target), pseudo);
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
    try {
      if (format === 'script') {
        if (args.args?.length) throw new UserError('format=script 不支持 args', 'INVALID_ARGUMENT');
        const expression = `(async () => {${source}\n})()`;
        try {
          // 只编译不执行：语法检查在 Node，脚本本身在页面里求值。
          new Script(expression);
        } catch (cause) {
          throw new UserError(`脚本语法错误：${describeError(cause)}`, 'INVALID_SCRIPT');
        }
        const value = await this.page.evaluate(expression);
        if (waitStable) await this.page.evaluate(settle);
        return { result: value ?? null };
      }

      try {
        new Script(`(\n${source}\n)`);
      } catch (cause) {
        throw new UserError(`函数语法错误：${describeError(cause)}`, 'INVALID_SCRIPT');
      }
      // 在页面里把源码求值成函数（Node 侧不执行用户表达式），再用真实元素句柄调用。
      const fnHandle = await this.page.evaluateHandle(`(\n${source}\n)`);
      try {
        const kind = await fnHandle.evaluate((fn: unknown) => typeof fn);
        if (kind !== 'function') {
          throw new UserError('format=function 时 function 必须是函数表达式，如 (el) => el.textContent', 'INVALID_SCRIPT');
        }
        const handles: ElementHandle[] = [];
        for (const uid of args.args ?? []) handles.push(await this.resolveElementHandle(uid));
        let value: unknown;
        if (handles.length === 0) {
          value = await this.page.evaluate((fn: () => unknown) => fn(), fnHandle as unknown as () => unknown);
        } else if (handles.length === 1) {
          value = await this.page.evaluate(
            ([fn, arg]: [(value: unknown) => unknown, unknown]) => fn(arg),
            [fnHandle, handles[0]] as unknown as [(value: unknown) => unknown, unknown]
          );
        } else {
          value = await this.page.evaluate(
            ([fn, values]: [(...params: unknown[]) => unknown, unknown[]]) => fn(...values),
            [fnHandle, handles] as unknown as [(...params: unknown[]) => unknown, unknown[]]
          );
        }
        if (waitStable) await this.page.evaluate(settle);
        return { result: value ?? null };
      } finally {
        await fnHandle.dispose().catch(() => undefined);
      }
    } catch (cause) {
      if (cause instanceof UserError) throw cause;
      throw new UserError(`脚本执行失败：${describeError(cause)}`, 'SCRIPT_ERROR');
    }
  }

  async takeScreenshot(args: Omit<ScreenshotArgs, 'pageId'>): Promise<ScreenshotResult> {
    const format = args.format ?? 'png';
    const hasTarget = Boolean(args.uid || args.selector);
    const target = hasTarget ? await this.resolveTarget({ uid: args.uid, selector: args.selector }) : null;
    if (target && args.fullPage) {
      throw new UserError('fullPage 只适用于整页截图，不能和 uid/selector 同时使用', 'INVALID_ARGUMENT');
    }
    const quality = args.quality;
    if (quality !== undefined && (!Number.isInteger(quality) || quality < 0 || quality > 100)) {
      throw new UserError(`quality 必须是 0–100 的整数：${quality}`, 'INVALID_ARGUMENT');
    }
    if (format === 'png' && quality !== undefined) {
      throw new UserError('quality 只适用于 jpeg 截图', 'INVALID_ARGUMENT');
    }
    let filePath: string | null = null;
    if (args.filePath) {
      filePath = this.pathPolicy.resolve(args.filePath);
      mkdirSync(dirname(filePath), { recursive: true });
    }
    await this.page.evaluate(settle);
    const shotTarget: DriverScreenshotTarget | null =
      target === null
        ? null
        : target.kind === 'snapshot'
          ? { kind: 'snapshot', handle: target.handle }
          : { kind: 'selector', locator: target.locator };
    const buffer = await this.driver.screenshot(shotTarget, {
      ...(args.fullPage === undefined ? {} : { fullPage: args.fullPage }),
      format,
      ...(quality === undefined ? {} : { quality }),
      ...(args.omitBackground === undefined ? {} : { omitBackground: args.omitBackground }),
    });
    if (filePath) writeFileSync(filePath, buffer);
    const mimeType = format === 'jpeg' ? 'image/jpeg' : 'image/png';
    return { buffer, mimeType, filePath, bytes: buffer.length };
  }

  async emulate(args: Omit<EmulateArgs, 'pageId'>): Promise<Record<string, unknown>> {
    if (this.frontend === 'mobile' && args.density === 'compact') {
      throw new UserError('移动端没有紧凑模式，无法设置 density=compact', 'INVALID_ARGUMENT');
    }
    await this.ensureBaseline();
    const baseline = this.baseline!;
    const previous = this.overrides;
    // 整组替换：没传的字段 = 清除该 override，回退到首次 override 前的页面现状。
    const next: EmulationOverrides = {
      viewport: args.viewport === undefined ? null : parseViewport(args.viewport),
      theme: args.theme ?? null,
      density: args.density ?? null,
      colorScheme: args.colorScheme ?? null,
      reducedMotion: args.reducedMotion ?? null,
    };
    const changes: string[] = [];

    if (next.viewport !== null) {
      await this.applyViewport(next.viewport);
      changes.push('viewport');
    } else if (previous.viewport !== null) {
      await this.applyViewport(baseline.viewport);
      changes.push('viewport');
    }

    if (
      next.colorScheme !== null ||
      next.reducedMotion !== null ||
      previous.colorScheme !== null ||
      previous.reducedMotion !== null
    ) {
      await this.page.emulateMedia({
        colorScheme: next.colorScheme,
        reducedMotion: next.reducedMotion,
      });
      changes.push('media');
    }

    if (next.theme !== null) {
      const themeResult = await this.page.evaluate(applyTheme, next.theme);
      if (!isRecord(themeResult)) throw new UserError('主题切换返回了意外结果', 'PAGE_ACTION_FAILED');
      changes.push('theme');
      await this.page.evaluate(settle);
    } else if (previous.theme !== null) {
      await this.page.evaluate(applyTheme, baseline.theme ?? 'light');
      changes.push('theme');
      await this.page.evaluate(settle);
    }

    if (next.density !== null) {
      await this.page.evaluate(applyDensity, next.density);
      changes.push('density');
      await this.page.evaluate(settle);
    } else if (previous.density !== null) {
      await this.page.evaluate(applyDensity, baseline.density ?? 'default');
      changes.push('density');
      await this.page.evaluate(settle);
    }

    this.overrides = next;
    await this.page.evaluate(settle);
    const appearance = await this.page.evaluate(readAppearance);
    return { ok: true, pageId: this.id, changes, appearance, overrides: { ...next } };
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

  dispose(): Promise<void> {
    if (!this.disposePromise) {
      this.disposePromise = this.#dispose();
    }
    return this.disposePromise;
  }

  async #dispose(): Promise<void> {
    let failure: unknown;
    try {
      this.consoleCollector.dispose();
    } catch (error) {
      failure = error;
    }
    try {
      this.page.off('framenavigated', this.onFrameNavigated);
    } catch (error) {
      failure ??= error;
    }
    try {
      this.page.off('close', this.onPageClosed);
    } catch (error) {
      failure ??= error;
    }
    this.snapshots.invalidate();
    try {
      await this.driver.dispose();
    } catch (error) {
      failure ??= error;
    }
    const styleCdp = this.styleCdp;
    this.styleCdp = null;
    if (styleCdp) await styleCdp.detach().catch(() => undefined);
    if (failure) throw failure;
  }
}
