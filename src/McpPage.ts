/**
 * 单个页面的状态与操作封装。参考 Chrome DevTools MCP 的 McpPage：
 * 页面元数据、console/network/dialog 收集、设备/视口模拟、快照与输入操作都收敛在页面对象内，
 * McpContext 只负责目标解析、生命周期与任务调度。
 */
import { mkdir, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { BrowserContext, ElectronApplication, ElementHandle, Frame, Page } from 'playwright-core';
import { defaultArtifactStore } from './ArtifactStore.ts';
import { DialogCollector } from './collectors/DialogCollector.ts';
import { NetworkCollector } from './collectors/NetworkCollector.ts';
import { ConsoleCollector } from './collectors/PageCollector.ts';
import type { DeviceProfile } from './config/device.ts';
import type { TargetKind } from './config/target.ts';
import { isSiyuanFrontendUrl, validateUrl, type Frontend } from './config/url.ts';
import { validateViewport, type Viewport } from './config/viewport.ts';
import {
  ready,
  settle,
  readPerformanceSnapshot as readPerformanceSnapshotScript,
  waitForDomStable as waitForDomStableScript,
  type Density,
  type PerformanceSnapshot,
  type ThemeMode,
} from './page-scripts/index.ts';
import { AccessibilitySnapshotBuilder } from './page/AccessibilitySnapshotBuilder.ts';
import { AppearanceController, observedDensityOf, observedThemeOf } from './page/AppearanceController.ts';
import {
  AnimationInspector,
  type ControlAnimationsArgs as AnimationControlInput,
  type ListAnimationsArgs as AnimationListInput,
} from './page/AnimationInspector.ts';
import { CssInspector } from './page/CssInspector.ts';
import { ElementResolver, hasTargetFields, type ResolvedTarget } from './page/ElementResolver.ts';
import { PageActionRunner, type ActionFeedback, type WaitStrategy } from './page/PageActionRunner.ts';
import { PerformanceInspector } from './page/PerformanceInspector.ts';
import { MAX_TRACE_DURATION_MS, PerformanceTraceRecorder } from './page/PerformanceTraceRecorder.ts';
import { RenderRecorder } from './page/RenderRecorder.ts';
import { ScreencastRecorder } from './page/ScreencastRecorder.ts';
import { SnapshotBuilder } from './page/SnapshotBuilder.ts';
import {
  analyzeTraceCustomTrack,
  analyzeTraceInsight,
  analyzeTraceSummary,
} from './page/TraceAnalyzer.ts';
import type { TraceSummaryProjection } from './page/traceProjection.ts';
import { VisibilityInspector } from './page/VisibilityInspector.ts';
import { SnapshotStore } from './SnapshotStore.ts';
import { PathPolicy } from './utils/path-policy.ts';
import { createPageDriver, type DriverScreenshotTarget, type PageDriver } from './drivers/PageDriver.ts';
import type {
  ClickArgs,
  ConsoleArgs,
  ConsoleMessage,
  CssStylesArgs,
  DialogPolicy,
  DragArgs,
  ElectronMode,
  EmulateArgs,
  EmulationOverrides,
  EvaluateScriptArgs,
  FillArgs,
  GetConsoleMessageArgs,
  GetNetworkRequestArgs,
  HandleDialogArgs,
  HoverArgs,
  ListDialogsArgs,
  NavigateArgs,
  NetworkRequestsArgs,
  PageInfo,
  OperationOptions,
  PerformanceAnalyzeCustomTrackArgs,
  PerformanceAnalyzeInsightArgs,
  PerformanceStartTraceArgs,
  PerformanceStopTraceArgs,
  PressKeyArgs,
  RenderStartRecordingArgs,
  RenderStopRecordingArgs,
  GetRenderFrameArgs,
  GetVisibilityDiagnosticsArgs,
  ScreenshotArgs,
  ScreenshotResult,
  ScreencastStartArgs,
  Target,
  TypeTextArgs,
  UploadFileArgs,
  WaitForArgs,
} from './types.ts';
import { UserError, describeError } from './utils/errors.ts';
import { sleepWithSignal } from './utils/util.ts';
import { gzipBuffer } from './utils/compression.ts';
import type { CDPSession } from 'playwright-core';

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function assertTracePath(filePath: string): void {
  if (!filePath.trim() || !/\.json(?:\.gz)?$/i.test(filePath.trim())) {
    throw new UserError(`trace filePath 必须以 .json 或 .json.gz 结尾：${filePath}`, 'INVALID_ARGUMENT');
  }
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
  /** 在受限会话中检查显式导航的目标。 */
  checkNavigation?: (url: string) => void;
  allowInsecure: boolean;
  /** 写盘路径策略；缺省为 cwd + 系统临时目录。 */
  pathPolicy?: PathPolicy | undefined;
  /** Electron launch 模式传入 ElectronApplication；driver 用它改窗口尺寸 / 带到前台。 */
  electronApp?: ElectronApplication | null | undefined;
  /** 同一 MCP 上下文共享快照代次，避免不同页面复用相同 uid。 */
  allocateSnapshotId?: (() => number) | undefined;
  /** 页面被用户关闭或目标断开时通知上下文移除注册。 */
  onClose?: (() => void) | undefined;
  /** 页面动作期间发现 popup 时，交给上下文注册并返回 {pageId,url}。 */
  onPopup?: ((page: Page) => Promise<{ pageId: number; url: string } | null>) | undefined;
  /** 当前已跟踪页面快照，用于动作反馈对比新增页面。 */
  listKnownPages?: (() => Array<{ pageId: number; url: string }>) | undefined;
  /** --sandbox-only 会话：禁止 browserWindow 等跨目标录制能力。 */
  sandboxOnly?: boolean | undefined;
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
  /** 是否当前选中页；由 McpContext / PageRegistry 统一维护，供页面工具读取 page.info()。 */
  selected = false;
  /** 外观控制：requested override 与 observed 现读状态分离，含 baseline/校验/回滚。 */
  private readonly appearance: AppearanceController;
  /** 调用方显式请求的整组 emulation override（只读副本）。 */
  get overrides(): EmulationOverrides {
    return this.appearance.overrides;
  }
  readonly consoleCollector: ConsoleCollector;
  readonly networkCollector: NetworkCollector;
  readonly dialogCollector: DialogCollector;
  private readonly checkNavigation: McpPageOptions['checkNavigation'];
  private readonly allowInsecure: boolean;
  private readonly pathPolicy: PathPolicy;
  /** 页面级 target 差异全部收在 driver 里（Chrome / Electron）。 */
  private readonly driver: PageDriver;
  /** Node 侧 uid → 元素句柄表；页面里不存任何引用状态。 */
  private readonly snapshots: SnapshotStore;
  private readonly resolver: ElementResolver;
  private readonly snapshotBuilder: SnapshotBuilder;
  private readonly accessibilitySnapshotBuilder: AccessibilitySnapshotBuilder;
  private readonly performanceInspector: PerformanceInspector;
  private readonly cssInspector: CssInspector;
  private readonly traceRecorder: PerformanceTraceRecorder;
  private readonly screencastRecorder: ScreencastRecorder;
  private readonly renderRecorder: RenderRecorder;
  private readonly visibilityInspector: VisibilityInspector;
  private readonly animationInspector: AnimationInspector;
  private readonly sandboxOnly: boolean;
  private lastTraceState: {
    recordingId: string;
    filePath: string;
    /** 分析读取的受管路径（用户自选路径导出时为独立 trace-cache 副本，防外部覆盖） */
    analysisPath: string;
    /** 额外创建的受管缓存副本路径（replace/dispose 时明确删除；autoSaved 自身即受管文件时为 null） */
    cachePath: string | null;
    summary: TraceSummaryProjection | null;
    parseError: string | null;
  } | null = null;
  private pendingTraceFilePath: string | null = null;
  private readonly onClose: (() => void) | undefined;
  private disposePromise: Promise<void> | null = null;
  /** 主 frame 导航后旧 uid 一律失效。 */
  private readonly onFrameNavigated = (frame: Frame): void => {
    if (frame === this.page.mainFrame()) {
      this.snapshots.invalidate();
      this.documentAppearance = null;
    }
  };
  /** 初始外观、显式导航与 load 共享当前主文档的一次回放。 */
  private documentAppearance: Promise<void> | null = null;
  /** 内核广播 reloadui 等外部刷新触发 load 时，等思源就绪后回放本页外观 override。 */
  private readonly onPageLoad = (): void => {
    if (!this.overrides.theme && !this.overrides.density && this.overrides.cpuThrottlingRate === null) return;
    void this.applyAppearanceOverrides(true).catch(() => undefined);
  };
  private readonly onPageClosed = (): void => {
    try {
      this.onClose?.();
    } finally {
      // 即使脱离 McpContext 构造也确保录制/定时器/句柄/CDP 被清理。
      void this.dispose().catch(() => undefined);
    }
  };
  /** 统一的动作执行器：事件反馈 + DOM/视觉稳定等待。 */
  private readonly actionRunner: PageActionRunner;
  /** 自动发现页面的后台初始化；工具调用前会先等它完成。 */
  private setupPromise: Promise<void>;
  private setupSettled = false;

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
    this.allowInsecure = options.allowInsecure;
    this.checkNavigation = options.checkNavigation;
    this.pathPolicy = options.pathPolicy ?? new PathPolicy();
    this.snapshots = new SnapshotStore(options.allocateSnapshotId);
    this.resolver = new ElementResolver(options.page, this.snapshots);
    this.snapshotBuilder = new SnapshotBuilder(options.page, this.snapshots);
    this.accessibilitySnapshotBuilder = new AccessibilitySnapshotBuilder(options.page, this.snapshots);
    this.performanceInspector = new PerformanceInspector(options.page);
    this.cssInspector = new CssInspector(options.page, this.resolver);
    this.sandboxOnly = options.sandboxOnly ?? false;
    this.traceRecorder = new PerformanceTraceRecorder(options.page, this.id);
    this.screencastRecorder = new ScreencastRecorder({
      page: options.page,
      pageId: this.id,
      pathPolicy: this.pathPolicy,
      sandboxOnly: this.sandboxOnly,
    });
    this.renderRecorder = new RenderRecorder({
      page: options.page,
      pageId: this.id,
      resolver: this.resolver,
      pathPolicy: this.pathPolicy,
    });
    this.visibilityInspector = new VisibilityInspector({
      page: options.page,
      pageId: this.id,
      resolver: this.resolver,
    });
    this.animationInspector = new AnimationInspector({
      page: options.page,
      pageId: this.id,
      resolver: this.resolver,
    });
    this.onClose = options.onClose;
    this.driver = createPageDriver({
      page: options.page,
      target: options.target,
      electronMode: options.electronMode,
      electronApp: options.electronApp ?? null,
      viewport: options.viewport,
      deviceProfile: options.deviceProfile,
    });
    this.appearance = new AppearanceController({
      page: options.page,
      frontend: options.frontend,
      initialViewport: options.viewport,
      applyViewport: (viewport) => this.applyViewport(viewport),
      settle: () => this.settle(),
      onViewportObserved: (viewport) => {
        this.viewport = { ...viewport };
      },
      setCpuThrottlingRate: (rate) => this.driver.setCpuThrottlingRate(rate),
    });
    this.consoleCollector = new ConsoleCollector(options.page);
    this.networkCollector = new NetworkCollector(options.page);
    this.dialogCollector = new DialogCollector(options.page);
    this.setupPromise = Promise.resolve();
    this.setupSettled = true;
    this.actionRunner = new PageActionRunner(options.page, {
      ...(options.onPopup ? { adoptPopup: options.onPopup } : {}),
      ...(options.listKnownPages ? { listKnownPages: options.listKnownPages } : {}),
      subscribeConsole: (listener) => this.consoleCollector.onMessage(listener),
      setDialogPolicy: (policy) => this.dialogCollector.setPolicy(policy),
      subscribeDialog: (listener) => this.dialogCollector.subscribe(listener),
      flushDialogs: () => this.dialogCollector.flush(),
      waitForDomStable: (waitOptions) => this.waitForDomStable(waitOptions),
      waitForVisualStable: () => this.settle(),
    });
    options.page.on('framenavigated', this.onFrameNavigated);
    options.page.on('load', this.onPageLoad);
    options.page.on('close', this.onPageClosed);
  }

  /** 自动发现页面由上下文在后台初始化；注册 setup 以便首次工具调用等待其完成。 */
  setSetupPromise(promise: Promise<void>): void {
    this.setupSettled = false;
    this.setupPromise = promise.finally(() => {
      this.setupSettled = true;
    });
    // 避免后台初始化失败时产生未处理拒绝；调用方通过 waitSetup() 拿到错误。
    this.setupPromise.catch(() => undefined);
  }

  async waitSetup(): Promise<void> {
    if (this.setupSettled && !this.documentAppearance) return;
    await this.untilDialog(async () => {
      if (!this.setupSettled) await this.setupPromise;
      await this.documentAppearance?.catch(() => undefined);
    });
  }

  /** 只中断对后台任务和只读元数据的等待，让后续 handle_dialog 能获得队列。 */
  private async untilDialog<T>(read: () => Promise<T>): Promise<T | null> {
    if (this.hasOpenDialog()) return null;
    let unsubscribe: () => void;
    const pending = new Promise<null>((resolve) => {
      unsubscribe = this.dialogCollector.subscribe((record) => {
        if (record.action === 'pending') resolve(null);
      });
    });
    try {
      return await Promise.race([read(), pending]);
    } finally {
      unsubscribe!();
    }
  }

  /** target 级初始化：browser 设备模拟 / electron focus emulation。 */
  async initialize(): Promise<void> {
    await this.driver.initialize();
  }

  /** 当前页面 URL（同步读取，页面关闭后可能返回空字符串）。 */
  get url(): string {
    try {
      return this.page.url();
    } catch {
      return '';
    }
  }

  async waitForDomStable(options: { signal?: AbortSignal } = {}): Promise<void> {
    options.signal?.throwIfAborted();
    await this.page.evaluate(waitForDomStableScript, {});
    options.signal?.throwIfAborted();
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
    await this.appearance.observe();
    return { ...this.viewport };
  }

  async settle(): Promise<void> {
    await this.page.evaluate(settle);
  }

  private async waitForReady(timeout: number, options: OperationOptions = {}): Promise<void> {
    try {
      await this.page.waitForFunction(ready, undefined, {
        timeout,
        polling: 100,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (cause) {
      if (options.signal?.aborted) throw cause;
      throw new UserError(`思源前端在 ${timeout}ms 内没有就绪：${describeError(cause)}`, 'READY_TIMEOUT');
    }
    await this.page.evaluate(settle);
  }

  async maybeWaitForReady(timeout: number, options: OperationOptions = {}): Promise<void> {
    const current = this.page.url();
    try {
      if (current && isSiyuanFrontendUrl(current)) {
        await this.waitForReady(timeout, options);
      } else {
        await this.page.waitForLoadState('domcontentloaded', { timeout });
      }
    } catch (cause) {
      if (cause instanceof UserError || options.signal?.aborted) throw cause;
      throw new UserError(`页面加载超时：${describeError(cause)}`, 'NAVIGATION_ERROR');
    }
  }

  /** 应用调用方显式请求的外观 override（懒捕获 baseline；只记录传入的字段）。 */
  async applyInitialAppearance(theme: ThemeMode | null, density: Density | null): Promise<void> {
    if (theme === null && density === null) return;
    await this.trackAppearance(this.appearance.applyInitial(theme, density));
  }

  private async trackAppearance(task: Promise<void>): Promise<void> {
    this.documentAppearance = task;
    try {
      await task;
    } catch (cause) {
      // load 超时后显式导航仍可重试。旧文档的失败不能清掉新文档的回放。
      if (this.documentAppearance === task) this.documentAppearance = null;
      throw cause;
    }
  }

  private applyAppearanceOverrides(external = false): Promise<void> {
    if (this.documentAppearance) return this.documentAppearance;
    const run = async () => {
      if (external) {
        if (this.page.isClosed() || !isSiyuanFrontendUrl(this.page.url())) return;
        await this.maybeWaitForReady(10_000);
        if (this.documentAppearance !== task || this.page.isClosed()) return;
      }
      await this.appearance.reapplyOverrides();
    };
    const task = run();
    return this.trackAppearance(task);
  }

  /** 关闭该页时是否需要真实关闭底层页面（browser 关闭标签页；electron 只解除 MCP 跟踪）。 */
  get closesUnderlyingPage(): boolean {
    return this.driver.kind === 'browser';
  }

  private lastTitle = '';

  async info(selected: boolean = this.selected): Promise<PageInfo> {
    const result = await this.untilDialog(() => Promise.all([
      this.page.title().catch(() => this.lastTitle), this.appearance.observe(),
    ]));
    if (result) this.lastTitle = result[0];
    const appearance = result?.[1];
    const pendingDialogId = this.dialogCollector.firstPendingId();
    return {
      pageId: this.id,
      url: this.page.url(),
      title: this.lastTitle,
      ...(pendingDialogId === null ? {} : { pendingDialogId }),
      selected,
      target: this.target,
      electronMode: this.electronMode,
      frontend: this.frontend,
      viewport: { ...this.viewport },
      device: this.device,
      theme: appearance ? observedThemeOf(appearance) : null,
      density: appearance ? observedDensityOf(appearance) : null,
      overrides: { ...this.overrides },
      isolatedContext: this.contextKey === '__electron__' || this.contextKey === '__default__' ? null : this.contextKey,
    };
  }

  /** 将调用方的 dialogPolicy/promptText 转成 DialogCollector 策略；默认取消。 */
  private dialogPolicy(args: { dialogPolicy?: 'dismiss' | 'accept' | undefined; promptText?: string | undefined }): DialogPolicy {
    if (args.dialogPolicy === 'accept') {
      return { accept: true, ...(args.promptText !== undefined ? { promptText: args.promptText } : {}) };
    }
    return { accept: false };
  }

  async navigate(
    args: Omit<NavigateArgs, 'pageId'>,
    options: OperationOptions = {}
  ): Promise<{ navigationType: string; feedback: ActionFeedback }> {
    const type = args.type ?? (args.url ? 'url' : 'reload');
    const timeout = args.timeout ?? 30_000;
    options.signal?.throwIfAborted();
    const { value, feedback } = await this.actionRunner.run(
      async () => {
        if (type === 'url') {
          if (!args.url) throw new UserError('navigate_page 的 type=url 需要 url 参数', 'INVALID_ARGUMENT');
          const target = validateUrl(args.url, { allowInsecure: this.allowInsecure });
          this.checkNavigation?.(target);
          try {
            await this.page.goto(target, { waitUntil: 'domcontentloaded', timeout });
          } catch (cause) {
            throw new UserError(`导航失败：${describeError(cause)}`, 'NAVIGATION_ERROR');
          }
        } else {
          if (args.url) throw new UserError(`navigate_page 的 type=${type} 不接受 url 参数`, 'INVALID_ARGUMENT');
          this.checkNavigation?.(this.page.url());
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
        this.checkNavigation?.(this.page.url());
        options.signal?.throwIfAborted();
        await this.maybeWaitForReady(timeout, options);
        // 只回放调用方请求过的 override，不把打开页面时读到的现状强加回去。
        await this.applyAppearanceOverrides();
        return type;
      },
      { waitFor: 'navigation', dialog: this.dialogPolicy(args), ...(options.signal ? { signal: options.signal } : {}) }
    );
    return { navigationType: value, feedback };
  }

  private resolveTarget(target: Target): Promise<ResolvedTarget> {
    return this.resolver.resolveTarget(target);
  }

  private resolveElementHandle(uid: string): Promise<ElementHandle> {
    return this.resolver.resolveElementHandle(uid);
  }

  private targetHandle(target: ResolvedTarget): Promise<ElementHandle | null> {
    return target.kind === 'snapshot' ? Promise.resolve(target.handle) : target.locator.elementHandle();
  }

  async buildSnapshot(
    args: {
      mode?: 'dom' | 'accessibility' | undefined;
      selector?: string | undefined;
      verbose?: boolean | undefined;
      maxElements?: number | undefined;
    },
    options: { signal?: AbortSignal; skipSettle?: boolean } = {}
  ): Promise<{
    text: string;
    count: number;
    truncated: boolean;
  }> {
    if (args.mode === 'accessibility') {
      return this.accessibilitySnapshotBuilder.build(args, options);
    }
    return this.snapshotBuilder.build(args, options);
  }

  formatActionFeedback(feedback: ActionFeedback): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    if (feedback.navigation) result.navigation = feedback.navigation;
    if (feedback.openedPages?.length) result.openedPages = feedback.openedPages;
    if (feedback.dialogs?.length) result.dialogs = feedback.dialogs;
    if (feedback.consoleErrors?.length) result.consoleErrors = feedback.consoleErrors;
    return result;
  }

  private async snapshotAfterAction(
    includeSnapshot: boolean | undefined,
    options: { alreadySettled?: boolean } = {},
    base: Record<string, unknown> = { ok: true }
  ): Promise<Record<string, unknown>> {
    if (!includeSnapshot) return base;
    // 动作后刚做过视觉等待时不再重复等待一次。
    const snapshot = await this.buildSnapshot({}, { skipSettle: options.alreadySettled === true });
    return { ...base, snapshot: snapshot.text, snapshotCount: snapshot.count, snapshotTruncated: snapshot.truncated };
  }

  async click(args: Omit<ClickArgs, 'pageId'>, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const target = await this.resolveTarget({
      uid: args.uid,
      selector: args.selector,
      blockId: args.blockId,
      dataType: args.dataType,
      dataSubtype: args.dataSubtype,
    });
    const clickOptions = {
      button: args.button ?? 'left',
      clickCount: args.dblClick ? 2 : 1,
      ...(args.timeout === undefined ? {} : { timeout: args.timeout }),
    };
    const waitFor: WaitStrategy = args.includeSnapshot ? 'visual' : 'dom';
    const { feedback } = await this.actionRunner.run(
      async () => {
        if (target.kind === 'snapshot') await target.handle.click(clickOptions);
        else await target.locator.click(clickOptions);
      },
      { waitFor, dialog: this.dialogPolicy(args), ...(options.signal ? { signal: options.signal } : {}) }
    );
    return this.snapshotAfterAction(
      args.includeSnapshot,
      { alreadySettled: waitFor === 'visual' },
      { ok: true, ...this.formatActionFeedback(feedback) }
    );
  }

  async hover(args: Omit<HoverArgs, 'pageId'>, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const target = await this.resolveTarget({
      uid: args.uid,
      selector: args.selector,
      blockId: args.blockId,
      dataType: args.dataType,
      dataSubtype: args.dataSubtype,
    });
    const hoverOptions = args.timeout === undefined ? {} : { timeout: args.timeout };
    const waitFor: WaitStrategy = args.includeSnapshot ? 'visual' : 'dom';
    const { feedback } = await this.actionRunner.run(
      async () => {
        if (target.kind === 'snapshot') await target.handle.hover(hoverOptions);
        else await target.locator.hover(hoverOptions);
      },
      { waitFor, dialog: this.dialogPolicy(args), ...(options.signal ? { signal: options.signal } : {}) }
    );
    return this.snapshotAfterAction(
      args.includeSnapshot,
      { alreadySettled: waitFor === 'visual' },
      { ok: true, ...this.formatActionFeedback(feedback) }
    );
  }

  async fill(args: Omit<FillArgs, 'pageId'>, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const target = await this.resolveTarget({
      uid: args.uid,
      selector: args.selector,
      blockId: args.blockId,
      dataType: args.dataType,
      dataSubtype: args.dataSubtype,
    });
    const actionOptions = args.timeout === undefined ? {} : { timeout: args.timeout };
    const tag =
      target.kind === 'snapshot'
        ? await target.handle.evaluate((el: Element) => el.tagName.toLowerCase())
        : await target.locator.evaluate((el: Element) => el.tagName.toLowerCase());
    const waitFor: WaitStrategy = args.includeSnapshot ? 'visual' : 'dom';
    const { feedback } = await this.actionRunner.run(
      async () => {
        if (tag === 'select') {
          if (target.kind === 'snapshot') await target.handle.selectOption(args.value, actionOptions);
          else await target.locator.selectOption(args.value, actionOptions);
        } else if (target.kind === 'snapshot') {
          await target.handle.fill(args.value, actionOptions);
        } else {
          await target.locator.fill(args.value, actionOptions);
        }
      },
      { waitFor, dialog: this.dialogPolicy(args), ...(options.signal ? { signal: options.signal } : {}) }
    );
    return this.snapshotAfterAction(
      args.includeSnapshot,
      { alreadySettled: waitFor === 'visual' },
      { ok: true, ...this.formatActionFeedback(feedback) }
    );
  }

  async pressKey(args: Omit<PressKeyArgs, 'pageId'>, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    if (!args.key) throw new UserError('press_key 需要 key，如 Enter / Control+A', 'INVALID_ARGUMENT');
    const { feedback } = await this.actionRunner.run(
      async () => {
        await this.page.keyboard.press(args.key);
      },
      { waitFor: 'dom', dialog: this.dialogPolicy(args), ...(options.signal ? { signal: options.signal } : {}) }
    );
    return { ok: true, ...this.formatActionFeedback(feedback) };
  }

  async drag(args: Omit<DragArgs, 'pageId'>, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const fromTarget = await this.resolveTarget(args.from);
    const toTarget = await this.resolveTarget(args.to);
    const fromLocator = fromTarget.kind === 'selector' ? fromTarget.locator : null;
    const toLocator = toTarget.kind === 'selector' ? toTarget.locator : null;
    const { feedback } = await this.actionRunner.run(
      async () => {
        if (fromLocator && toLocator) {
          await fromLocator.dragTo(toLocator, args.timeout === undefined ? {} : { timeout: args.timeout });
          return;
        }
        // uid/混合目标用句柄包围盒驱动鼠标，避免把 uid 反推 CSS selector（支持 shadow DOM）。
        const fromHandle = await this.targetHandle(fromTarget);
        const toHandle = await this.targetHandle(toTarget);
        if (!fromHandle || !toHandle) {
          throw new UserError('拖拽目标句柄已失效，请重新 take_snapshot', 'STALE_UID');
        }
        try {
          const fromBox = await fromHandle.boundingBox();
          const toBox = await toHandle.boundingBox();
          if (!fromBox || !toBox) throw new UserError('拖拽目标当前不可见或尺寸为 0', 'PAGE_ACTION_FAILED');
          const sx = fromBox.x + fromBox.width / 2;
          const sy = fromBox.y + fromBox.height / 2;
          const tx = toBox.x + toBox.width / 2;
          const ty = toBox.y + toBox.height / 2;
          await this.page.mouse.move(sx, sy);
          await this.page.mouse.down();
          await this.page.mouse.move((sx + tx) / 2, (sy + ty) / 2, { steps: 5 });
          await this.page.mouse.move(tx, ty, { steps: 10 });
          await this.page.mouse.up();
        } finally {
          if (fromTarget.kind === 'selector') await fromHandle.dispose().catch(() => undefined);
          if (toTarget.kind === 'selector') await toHandle.dispose().catch(() => undefined);
        }
      },
      { waitFor: 'dom', dialog: this.dialogPolicy(args), ...(options.signal ? { signal: options.signal } : {}) }
    );
    return { ok: true, ...this.formatActionFeedback(feedback) };
  }

  /** 用键盘逐键输入；不传目标时输入到当前焦点元素（适合 Protyle 富文本）。 */
  async typeText(
    args: Omit<TypeTextArgs, 'pageId'>,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    if (!args.text) throw new UserError('type_text 的 text 不能为空', 'INVALID_ARGUMENT');
    const target = hasTargetFields(args)
      ? await this.resolveTarget({
          uid: args.uid,
          selector: args.selector,
          blockId: args.blockId,
          dataType: args.dataType,
          dataSubtype: args.dataSubtype,
        })
      : null;
    const waitFor: WaitStrategy = args.includeSnapshot ? 'visual' : 'dom';
    const { feedback } = await this.actionRunner.run(
      async () => {
        if (target) {
          const clickOptions = args.timeout === undefined ? {} : { timeout: args.timeout };
          if (target.kind === 'snapshot') await target.handle.click(clickOptions);
          else await target.locator.click(clickOptions);
        }
        await this.page.keyboard.type(args.text, args.delay === undefined ? {} : { delay: args.delay });
      },
      { waitFor, dialog: this.dialogPolicy(args), ...(options.signal ? { signal: options.signal } : {}) }
    );
    return this.snapshotAfterAction(
      args.includeSnapshot,
      { alreadySettled: waitFor === 'visual' },
      { ok: true, typed: args.text.length, ...this.formatActionFeedback(feedback) }
    );
  }

  /** 上传本地文件到 input[type=file]，或点击目标触发 filechooser 后选择文件。 */
  async uploadFile(
    args: Omit<UploadFileArgs, 'pageId'>,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const target = await this.resolveTarget({
      uid: args.uid,
      selector: args.selector,
      blockId: args.blockId,
      dataType: args.dataType,
      dataSubtype: args.dataSubtype,
    });
    if (!args.files.length) throw new UserError('upload_file 至少需要一个文件路径', 'INVALID_ARGUMENT');
    const resolvedFiles: string[] = [];
    for (const file of args.files) {
      const resolved = this.pathPolicy.resolve(file, 'read');
      const info = await stat(resolved).catch(() => null);
      if (!info || !info.isFile()) {
        throw new UserError(`上传文件不存在或不是普通文件：${file}`, 'FILE_NOT_FOUND');
      }
      resolvedFiles.push(resolved);
    }
    const timeout = args.timeout ?? 30_000;
    let mode: 'input' | 'filechooser' = 'input';
    const { feedback } = await this.actionRunner.run(
      async () => {
        const isInputFile = await (target.kind === 'snapshot'
          ? target.handle.evaluate(
              (el: Element) => el.tagName.toLowerCase() === 'input' && (el as HTMLInputElement).type === 'file'
            )
          : target.locator.evaluate(
              (el: Element) => el.tagName.toLowerCase() === 'input' && (el as HTMLInputElement).type === 'file'
            ));
        if (isInputFile) {
          mode = 'input';
          const optionsArg = { timeout };
          if (target.kind === 'snapshot') await target.handle.setInputFiles(resolvedFiles, optionsArg);
          else await target.locator.setInputFiles(resolvedFiles, optionsArg);
          return;
        }
        mode = 'filechooser';
        const chooserPromise = this.page.waitForEvent('filechooser', { timeout });
        try {
          if (target.kind === 'snapshot') await target.handle.click({ timeout });
          else await target.locator.click({ timeout });
        } catch (cause) {
          void chooserPromise.catch(() => undefined);
          throw cause;
        }
        const chooser = await chooserPromise;
        await chooser.setFiles(resolvedFiles, { timeout });
      },
      { waitFor: args.includeSnapshot ? 'visual' : 'dom', dialog: this.dialogPolicy(args), ...(options.signal ? { signal: options.signal } : {}) }
    );
    return this.snapshotAfterAction(
      args.includeSnapshot,
      { alreadySettled: Boolean(args.includeSnapshot) },
      { ok: true, mode, count: resolvedFiles.length, ...this.formatActionFeedback(feedback) }
    );
  }

  async getCssStyles(args: Omit<CssStylesArgs, 'pageId'>, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    return this.cssInspector.getStyles(args, options);
  }

  async evaluateScript(
    args: Omit<EvaluateScriptArgs, 'pageId'>,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const format = args.format ?? 'function';
    const source = args.function.trim();
    if (!source) throw new UserError('evaluate_script 需要非空的 function 参数', 'INVALID_ARGUMENT');
    const waitStable = args.waitForStableDom !== false;
    if (waitStable) await this.waitForDomStable(options.signal ? { signal: options.signal } : {});
    try {
      const { value, feedback } = await this.actionRunner.run(
        async () => {
          if (format === 'script') {
            if (args.args?.length) throw new UserError('format=script 不支持 args', 'INVALID_ARGUMENT');
            const expression = `(async () => {${source}\n})()`;
            try {
              // 直接在页面侧编译执行，避免 Node 与浏览器 V8 版本差异造成误判，也不做 Node 预编译双编译。
              return await this.page.evaluate(expression);
            } catch (cause) {
              if (/SyntaxError/.test(describeError(cause))) {
                throw new UserError(`脚本语法错误：${describeError(cause)}`, 'INVALID_SCRIPT');
              }
              throw cause;
            }
          }

          // 在页面里把源码求值成函数（Node 侧不编译也不执行用户表达式），再用真实元素句柄调用。
          let fnHandle;
          try {
            fnHandle = await this.page.evaluateHandle(`(\n${source}\n)`);
          } catch (cause) {
            if (/SyntaxError/.test(describeError(cause))) {
              throw new UserError(`函数语法错误：${describeError(cause)}`, 'INVALID_SCRIPT');
            }
            throw cause;
          }
          try {
            const kind = await fnHandle.evaluate((fn: unknown) => typeof fn);
            if (kind !== 'function') {
              throw new UserError('format=function 时 function 必须是函数表达式，如 (el) => el.textContent', 'INVALID_SCRIPT');
            }
            const handles: ElementHandle[] = [];
            for (const uid of args.args ?? []) handles.push(await this.resolveElementHandle(uid));
            if (handles.length === 0) {
              return await this.page.evaluate((fn: () => unknown) => fn(), fnHandle as unknown as () => unknown);
            }
            if (handles.length === 1) {
              return await this.page.evaluate(
                ([fn, arg]: [(value: unknown) => unknown, unknown]) => fn(arg),
                [fnHandle, handles[0]] as unknown as [(value: unknown) => unknown, unknown]
              );
            }
            return await this.page.evaluate(
              ([fn, values]: [(...params: unknown[]) => unknown, unknown[]]) => fn(...values),
              [fnHandle, handles] as unknown as [(...params: unknown[]) => unknown, unknown[]]
            );
          } finally {
            await fnHandle.dispose().catch(() => undefined);
          }
        },
        { waitFor: 'none', dialog: this.dialogPolicy(args), ...(options.signal ? { signal: options.signal } : {}) }
      );
      if (waitStable) await this.page.evaluate(settle);
      options.signal?.throwIfAborted();
      return { result: value ?? null, ...this.formatActionFeedback(feedback) };
    } catch (cause) {
      if (cause instanceof UserError) throw cause;
      if (options.signal?.aborted) throw cause;
      throw new UserError(`脚本执行失败：${describeError(cause)}`, 'SCRIPT_ERROR');
    }
  }

  async takeScreenshot(args: Omit<ScreenshotArgs, 'pageId'>, options: OperationOptions = {}): Promise<ScreenshotResult> {
    options.signal?.throwIfAborted();
    const format = args.format ?? 'png';
    const hasTarget = Boolean(args.uid || args.selector || args.blockId || args.dataType || args.dataSubtype);
    const target = hasTarget
      ? await this.resolveTarget({
          uid: args.uid,
          selector: args.selector,
          blockId: args.blockId,
          dataType: args.dataType,
          dataSubtype: args.dataSubtype,
        })
      : null;
    if (target && args.fullPage) {
      throw new UserError('fullPage 只适用于整页截图，不能和 uid/selector/语义定位同时使用', 'INVALID_ARGUMENT');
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
      await mkdir(dirname(filePath), { recursive: true });
    }
    await this.waitForDomStable(options.signal ? { signal: options.signal } : {});
    await this.page.evaluate(settle);
    options.signal?.throwIfAborted();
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
    if (filePath) await writeFile(filePath, buffer);
    options.signal?.throwIfAborted();
    const mimeType = format === 'jpeg' ? 'image/jpeg' : 'image/png';
    return { buffer, mimeType, filePath, bytes: buffer.length };
  }

  async resize(width: number, height: number, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const viewport = validateViewport(width, height);
    await this.applyViewport(viewport);
    options.signal?.throwIfAborted();
    return { ok: true, pageId: this.id, viewport: { ...this.viewport } };
  }

  async emulate(args: Omit<EmulateArgs, 'pageId'>, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const result = await this.appearance.emulate(args, options);
    options.signal?.throwIfAborted();
    return { ok: true, pageId: this.id, ...result };
  }

  async waitFor(
    args: Omit<WaitForArgs, 'pageId'>,
    options: OperationOptions = {}
  ): Promise<{ ok: true; matched: string | null; text: string[]; visible: boolean }> {
    options.signal?.throwIfAborted();
    if (!args.text.length || args.text.some((text) => text.trim() === '')) {
      throw new UserError('wait_for 需要至少一个非空 text', 'INVALID_ARGUMENT');
    }
    const visible = args.visible === true;
    const timeout = args.timeout ?? 10_000;
    const deadline = Date.now() + timeout;
    const patterns = args.text.map((raw) => {
      const normalized = raw.replace(/\s+/g, ' ').trim();
      const source = escapeRegExp(normalized).replace(/ /g, '\\s+');
      return { raw, regex: new RegExp(source) };
    });

    while (true) {
      options.signal?.throwIfAborted();
      if (this.page.isClosed()) {
        throw new UserError(`等待文本失败，页面已关闭：${args.text.join(' / ')}`, 'PAGE_CLOSED');
      }
      for (const frame of this.page.frames()) {
        try {
          for (const pattern of patterns) {
            const base = frame.getByText(pattern.regex);
            const locator = visible ? base.filter({ visible: true }) : base;
            if ((await locator.count()) > 0) {
              await this.settle().catch(() => undefined);
              return { ok: true, matched: pattern.raw, text: args.text, visible };
            }
          }
        } catch (cause) {
          if (options.signal?.aborted) throw cause;
          if (this.page.isClosed()) {
            throw new UserError(`等待文本失败，页面已关闭：${args.text.join(' / ')}`, 'PAGE_CLOSED');
          }
          const message = describeError(cause);
          // 轮询期间发生导航/执行上下文重建属于正常瞬态，下一轮继续；其余异常不伪装成超时。
          if (!/detached|execution context was destroyed|cannot find context|navigating/i.test(message)) {
            throw new UserError(`等待文本失败：${message}`, 'PAGE_ACTION_FAILED');
          }
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleepWithSignal(Math.min(100, remaining), options.signal);
    }
    throw new UserError(`等待文本超时（${timeout}ms）：${args.text.join(' / ')}`, 'WAIT_TIMEOUT');
  }

  hasOpenDialog(): boolean {
    return this.dialogCollector.hasPending();
  }

  async handleDialog(
    args: Omit<HandleDialogArgs, 'pageId'>,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    if (!args.action || (args.action !== 'accept' && args.action !== 'dismiss')) {
      throw new UserError(`handle_dialog 的 action 只能是 accept 或 dismiss：${String(args.action)}`, 'INVALID_ARGUMENT');
    }
    const record = await this.dialogCollector.handle(args.id, args.action, args.promptText);
    options.signal?.throwIfAborted();
    return { ok: true, pageId: this.id, dialog: record };
  }

  async listConsoleMessages(
    args: Omit<ConsoleArgs, 'pageId'>,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const pageIdx = args.pageIdx ?? 0;
    const pageSize = args.pageSize ?? 20;
    if (!Number.isInteger(pageIdx) || pageIdx < 0) throw new UserError(`pageIdx 必须是非负整数：${pageIdx}`, 'INVALID_ARGUMENT');
    if (!Number.isInteger(pageSize) || pageSize < 1) throw new UserError(`pageSize 必须是正整数：${pageSize}`, 'INVALID_ARGUMENT');
    const types = args.types;
    const messages: ConsoleMessage[] = this.consoleCollector.getData();
    const filtered = types?.length ? messages.filter((message) => types.includes(message.type)) : messages;
    const start = pageIdx * pageSize;
    // 列表只返回紧凑摘要；完整文本、参数摘要与堆栈通过 get_console_message 读取。
    const summary = filtered.slice(start, start + pageSize).map((message) => ({
      id: message.id,
      type: message.type,
      text: message.text.length > 500 ? `${message.text.slice(0, 500)}…` : message.text,
      url: message.url,
      line: message.line,
      column: message.column,
      timestamp: message.timestamp,
    }));
    return {
      messages: summary,
      total: filtered.length,
      pageIdx,
      pageSize,
    };
  }

  async getConsoleMessage(
    args: Omit<GetConsoleMessageArgs, 'pageId'>,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    if (!Number.isInteger(args.id) || args.id < 1) {
      throw new UserError(`id 必须是正整数：${args.id}`, 'INVALID_ARGUMENT');
    }
    const message = this.consoleCollector.getById(args.id);
    if (!message) {
      const ids = this.consoleCollector.getData().map((item) => item.id);
      const hint =
        ids.length > 0
          ? `当前保留 ${ids.length} 条消息，最近 id: ${ids.slice(-10).join(', ')}`
          : '当前没有保留的消息（可能已被导航清空）';
      throw new UserError(`未找到 console 消息 id=${args.id}；${hint}`, 'CONSOLE_MESSAGE_NOT_FOUND');
    }
    options.signal?.throwIfAborted();
    return { ok: true, pageId: this.id, message };
  }

  async getPerformanceMetrics(options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const snapshot = (await this.page.evaluate(readPerformanceSnapshotScript)) as PerformanceSnapshot;
    options.signal?.throwIfAborted();
    let browserMetrics: Record<string, number> | null = null;
    let browserMetricsError: string | undefined;
    try {
      browserMetrics = await this.performanceInspector.getMetrics();
    } catch (cause) {
      browserMetricsError = describeError(cause);
    }
    options.signal?.throwIfAborted();
    return {
      ok: true,
      pageId: this.id,
      url: this.url,
      collectedAt: Date.now(),
      ...snapshot,
      browserMetrics,
      ...(browserMetricsError ? { browserMetricsError } : {}),
    };
  }

  async listDialogs(
    args: Omit<ListDialogsArgs, 'pageId'>,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const pageIdx = args.pageIdx ?? 0;
    const pageSize = args.pageSize ?? 20;
    if (!Number.isInteger(pageIdx) || pageIdx < 0) {
      throw new UserError(`pageIdx 必须是非负整数：${pageIdx}`, 'INVALID_ARGUMENT');
    }
    if (!Number.isInteger(pageSize) || pageSize < 1) {
      throw new UserError(`pageSize 必须是正整数：${pageSize}`, 'INVALID_ARGUMENT');
    }
    const records = this.dialogCollector.getData();
    const start = pageIdx * pageSize;
    const dialogs = records.slice(start, start + pageSize).map((record) => ({ ...record }));
    options.signal?.throwIfAborted();
    return { dialogs, total: records.length, pageIdx, pageSize };
  }

  async listNetworkRequests(
    args: Omit<NetworkRequestsArgs, 'pageId'>,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const pageIdx = args.pageIdx ?? 0;
    const pageSize = args.pageSize ?? 20;
    if (!Number.isInteger(pageIdx) || pageIdx < 0) {
      throw new UserError(`pageIdx 必须是非负整数：${pageIdx}`, 'INVALID_ARGUMENT');
    }
    if (!Number.isInteger(pageSize) || pageSize < 1) {
      throw new UserError(`pageSize 必须是正整数：${pageSize}`, 'INVALID_ARGUMENT');
    }
    const result = this.networkCollector.list({
      ...(args.resourceTypes ? { resourceTypes: args.resourceTypes } : {}),
      ...(args.methods ? { methods: args.methods } : {}),
      ...(args.onlyFailed !== undefined ? { onlyFailed: args.onlyFailed } : {}),
      ...(args.urlContains ? { urlContains: args.urlContains } : {}),
      pageIdx,
      pageSize,
    });
    options.signal?.throwIfAborted();
    return { ...result };
  }

  async getNetworkRequest(
    args: Omit<GetNetworkRequestArgs, 'pageId'>,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    if (!Number.isInteger(args.id) || args.id < 1) {
      throw new UserError(`id 必须是正整数：${args.id}`, 'INVALID_ARGUMENT');
    }
    const request = await this.networkCollector.getDetail(args.id, defaultArtifactStore);
    if (!request) {
      throw new UserError(
        `未找到网络请求 id=${args.id}；先调用 list_network_requests 获取当前保留的 id`,
        'NETWORK_REQUEST_NOT_FOUND'
      );
    }
    options.signal?.throwIfAborted();
    return { ok: true, pageId: this.id, request };
  }

  // ─── Performance trace / 原生录屏 / 渲染时间线 / 动画控制 ─────────────────────────────

  async startPerformanceTrace(
    args: Omit<PerformanceStartTraceArgs, 'pageId'>,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const reload = args.reload === true;
    const autoStop = args.autoStop === true;
    if (args.ignoreCache && !reload) {
      throw new UserError('ignoreCache 仅在 reload=true 时有效（只在刷新期间临时禁用缓存）', 'INVALID_ARGUMENT');
    }
    let plannedPath: string | null = null;
    if (args.filePath !== undefined) {
      assertTracePath(args.filePath);
      plannedPath = this.pathPolicy.resolve(args.filePath);
    }

    const start = await this.traceRecorder.start(options);
    this.pendingTraceFilePath = plannedPath;
    try {
      if (reload) {
        let cacheCdp: CDPSession | null = null;
        try {
          if (args.ignoreCache) {
            cacheCdp = await this.context.newCDPSession(this.page);
            await cacheCdp.send('Network.enable');
            await cacheCdp.send('Network.setCacheDisabled', { cacheDisabled: true });
          }
          await this.navigate({ type: 'reload' }, options);
        } finally {
          if (cacheCdp) {
            await cacheCdp.send('Network.setCacheDisabled', { cacheDisabled: false }).catch(() => undefined);
            await cacheCdp.detach().catch(() => undefined);
          }
        }
      }
      if (autoStop) {
        await sleepWithSignal(5_000, options.signal);
        const stopped = await this.stopPerformanceTrace({}, options);
        return { ...stopped, autoStopped: true, autoStopWaitMs: 5000 };
      }
      return {
        ok: true,
        pageId: this.id,
        recordingId: start.recordingId,
        recording: true,
        reload,
        autoStop,
        ignoreCache: reload && args.ignoreCache === true,
        filePath: plannedPath,
        startedAtEpochMs: start.startedAtEpochMs,
        safetyLimitMs: start.safetyLimitMs,
        notice: `trace 正在后台录制（浏览器级 Tracing 会话，可能同时记录同一 Chrome 中其它标签页的活动）；请执行交互后调用 performance_stop_trace 停止并解析。后台安全时长上限 ${start.safetyLimitMs}ms，到时自动 seal 并可在随后 stop 取回。`,
      };
    } catch (cause) {
      this.pendingTraceFilePath = null;
      await this.traceRecorder.abort();
      throw cause;
    }
  }

  async stopPerformanceTrace(
    args: Omit<PerformanceStopTraceArgs, 'pageId'>,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    if (args.filePath !== undefined) assertTracePath(args.filePath);
    const startPath = this.pendingTraceFilePath;
    // 在结束录制前先校验路径，避免非法/越界 filePath 白白丢掉已录制的 trace；写盘前还会复查。
    const chosenPath = args.filePath !== undefined ? args.filePath : startPath ?? undefined;
    const finalResolved = chosenPath !== undefined ? this.pathPolicy.resolve(chosenPath) : null;
    const isGzip = finalResolved !== null ? /\.json\.gz$/i.test(finalResolved) : true;

    const capture = await this.traceRecorder.stop(options);
    this.pendingTraceFilePath = null;

    // 只压缩一次（异步 zlib.gzip，不阻塞主线程）；分析输入用不可被外部路径覆盖的受管数据。
    const gzBuf = await gzipBuffer(capture.rawBuffer);
    let filePath: string;
    let exportedBytes: number;
    let autoSaved = false;
    let analysisPath: string;
    let cachePath: string | null = null;
    if (finalResolved !== null) {
      filePath = this.pathPolicy.resolve(finalResolved);
      await mkdir(dirname(filePath), { recursive: true });
      const outBuf = isGzip ? gzBuf : capture.rawBuffer;
      await writeFile(filePath, outBuf);
      exportedBytes = outBuf.length;
      // 用户自选路径之后可能被其它页面同名覆盖或改动：为离线分析留存独立受管 gzip 副本。
      const cacheSaved = await defaultArtifactStore.saveBuffer(gzBuf, {
        extension: '.json.gz',
        prefix: 'trace-cache',
      });
      cachePath = cacheSaved.filePath;
      analysisPath = cachePath;
    } else {
      const saved = await defaultArtifactStore.saveBuffer(gzBuf, {
        extension: '.json.gz',
        prefix: 'trace',
      });
      filePath = saved.filePath;
      exportedBytes = saved.bytes;
      autoSaved = true;
      // autoSaved 本身就是带 UUID 的受管临时文件，不会被外部路径覆盖，直接复用避免多余副本。
      analysisPath = filePath;
    }

    let summary: TraceSummaryProjection | null = null;
    let parseError: string | null = null;
    try {
      const safeAnalysisPath = this.pathPolicy.resolve(analysisPath, 'read');
      summary = await analyzeTraceSummary(safeAnalysisPath, options.signal ? { signal: options.signal } : {});
    } catch (cause) {
      parseError = describeError(cause);
    }
    const prevCache = this.lastTraceState?.cachePath ?? null;
    this.lastTraceState = { recordingId: capture.recordingId, filePath, analysisPath, cachePath, summary, parseError };
    if (prevCache && prevCache !== cachePath) {
      await unlink(prevCache).catch(() => undefined);
    }

    return {
      ok: true,
      pageId: this.id,
      recordingId: capture.recordingId,
      recording: false,
      filePath,
      autoSaved,
      bytes: exportedBytes,
      rawBytes: capture.rawBuffer.length,
      compressed: isGzip,
      format: isGzip ? '.json.gz' : '.json',
      wallDurationMs: capture.durationMs,
      safetyLimitMs: MAX_TRACE_DURATION_MS,
      autoStoppedBySafetyLimit: capture.sealedByTimeLimit === true,
      dataLossOccurred: capture.dataLossOccurred,
      traceFormat: capture.traceFormat,
      summary,
      ...(parseError
        ? {
            parseError,
            parseErrorNote: `原始 trace 文件已完整保留在 ${filePath}（未因解析失败删除），可在 Chrome DevTools Performance 面板直接打开。`,
          }
        : {}),
    };
  }

  #requireLastTrace(): {
    recordingId: string;
    filePath: string;
    analysisPath: string;
    summary: TraceSummaryProjection;
  } {
    const state = this.lastTraceState;
    if (!state) {
      throw new UserError('本页还没有已完成的 trace；请先 performance_start_trace 并 performance_stop_trace', 'TRACE_NOT_FOUND');
    }
    if (!state.summary) {
      throw new UserError(
        `本页最近一次 trace 离线解析失败：${state.parseError ?? '未知原因'}；原始文件保留在 ${state.filePath}`,
        'TRACE_PARSE_FAILED'
      );
    }
    // 分析读取的始终是受管路径，且每次读取前重新做 PathPolicy 校验。
    const safeAnalysisPath = this.pathPolicy.resolve(state.analysisPath, 'read');
    return { recordingId: state.recordingId, filePath: state.filePath, analysisPath: safeAnalysisPath, summary: state.summary };
  }

  async analyzePerformanceInsight(
    args: Omit<PerformanceAnalyzeInsightArgs, 'pageId'>,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const last = this.#requireLastTrace();
    const set = last.summary.insightSets.find((item) => item.id === args.insightSetId);
    if (!set && last.summary.insightSetsTruncated) {
      // 超出内联预览数量的 insightSet 交给 worker 精确查找校验（未知仍报 INSIGHT_SET_NOT_FOUND / INSIGHT_NOT_FOUND）。
      const detail = await analyzeTraceInsight(last.analysisPath, args.insightSetId, args.insightName, options);
      options.signal?.throwIfAborted();
      return { ok: true, pageId: this.id, traceRecordingId: last.recordingId, traceFilePath: last.filePath, ...detail };
    }
    if (!set) {
      throw new UserError(
        `上次 trace 摘要中没有 insightSetId="${args.insightSetId}"；可用 id：${last.summary.insightSets.map((s) => s.id).join(', ') || '(无 insightSet)'}`,
        'INSIGHT_SET_NOT_FOUND'
      );
    }
    if (!set.insights.some((item) => item.name === args.insightName)) {
      const failed = set.errors.find((e) => e.name === args.insightName);
      if (failed) {
        throw new UserError(`insight "${args.insightName}" 在引擎计算时出错：${failed.message}`, 'INSIGHT_COMPUTE_ERROR');
      }
      throw new UserError(
        `insightSet "${set.id}" 中没有 insightName="${args.insightName}"；可用 name：${set.insights.map((i) => i.name).join(', ') || '(无)'}`,
        'INSIGHT_NOT_FOUND'
      );
    }
    const detail = await analyzeTraceInsight(last.analysisPath, set.id, args.insightName, options);
    options.signal?.throwIfAborted();
    return {
      ok: true,
      pageId: this.id,
      traceRecordingId: last.recordingId,
      traceFilePath: last.filePath,
      ...detail,
      unitsNote:
        'metricSavings 中 FCP/LCP/TBT/INP 单位 ms（CLS 为分数）；事件 ts/dur 为微秒，durationMs/startRelativeMs 为毫秒；model 字段已做有界投影。',
    };
  }

  async analyzePerformanceCustomTrack(
    args: Omit<PerformanceAnalyzeCustomTrackArgs, 'pageId'>,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const last = this.#requireLastTrace();
    if (!args.trackName || !args.trackName.trim()) {
      throw new UserError('trackName 不能为空', 'INVALID_ARGUMENT');
    }
    if (args.min !== undefined && args.max !== undefined && args.min > args.max) {
      throw new UserError(`min 不能大于 max：min=${args.min}µs, max=${args.max}µs`, 'INVALID_ARGUMENT');
    }
    const pageIdx = args.pageIdx ?? 0;
    const pageSize = args.pageSize ?? 50;
    if (!Number.isInteger(pageIdx) || pageIdx < 0) {
      throw new UserError(`pageIdx 必须是非负整数（0 起）：${pageIdx}`, 'INVALID_ARGUMENT');
    }
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 500) {
      throw new UserError(`pageSize 必须是 1–500 的整数：${pageSize}`, 'INVALID_ARGUMENT');
    }
    const result = await analyzeTraceCustomTrack(
      last.analysisPath,
      {
        trackName: args.trackName,
        trackGroup: args.trackGroup,
        min: args.min,
        max: args.max,
        pageIdx,
        pageSize,
      },
      options
    );
    options.signal?.throwIfAborted();
    return {
      ok: true,
      pageId: this.id,
      traceRecordingId: last.recordingId,
      traceFilePath: last.filePath,
      ...result,
      unitsNote:
        'min/max/ts/dur/inclusiveDurationUs 为微秒（min/max/ts 是 trace 绝对时间轴 µs）；startMs/durationMs/inclusiveDurationMs 为毫秒。byName 是对过滤后全部条目的 inclusive duration 汇总（重叠条目会重复计入），matchedWallTimeMs 为合并区间后不重叠的墙钟时长。',
    };
  }

  async startScreencast(
    args: Omit<ScreencastStartArgs, 'pageId'>,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const result = await this.screencastRecorder.start(args, options);
    options.signal?.throwIfAborted();
    return { ...result };
  }

  async stopScreencast(options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const result = await this.screencastRecorder.stop(options);
    options.signal?.throwIfAborted();
    return { ...result };
  }

  async getVisibilityDiagnostics(
    args: Omit<GetVisibilityDiagnosticsArgs, 'pageId'>,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    return await this.visibilityInspector.inspect(
      {
        target: {
          uid: args.uid,
          selector: args.selector,
          blockId: args.blockId,
          dataType: args.dataType,
          dataSubtype: args.dataSubtype,
        },
        includeAncestors: args.includeAncestors,
      },
      options
    );
  }

  async startRenderRecording(
    args: Omit<RenderStartRecordingArgs, 'pageId'>,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    return await this.renderRecorder.start(args, options);
  }

  async stopRenderRecording(
    args: Omit<RenderStopRecordingArgs, 'pageId'>,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    return await this.renderRecorder.stop(args, options);
  }

  async getRenderFrame(
    args: Omit<GetRenderFrameArgs, 'pageId'>,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    return await this.renderRecorder.getFrame(args, options);
  }

  async listAnimations(
    args: AnimationListInput,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    return await this.animationInspector.list(args, options);
  }

  async controlAnimations(
    args: AnimationControlInput,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    return await this.animationInspector.control(args, options);
  }

  dispose(): Promise<void> {
    if (!this.disposePromise) {
      this.disposePromise = this.#dispose();
    }
    return this.disposePromise;
  }

  async #dispose(): Promise<void> {
    let failure: unknown;
    const cleanups: Array<() => Promise<void>> = [
      () => this.renderRecorder.dispose(),
      () => this.screencastRecorder.dispose(),
      () => this.traceRecorder.dispose(),
    ];
    for (const cleanup of cleanups) {
      try {
        await cleanup();
      } catch (error) {
        failure ??= error;
      }
    }
    const traceCachePath = this.lastTraceState?.cachePath ?? null;
    this.lastTraceState = null;
    if (traceCachePath) {
      await unlink(traceCachePath).catch(() => undefined);
    }
    try {
      await this.driver.resetCpuThrottlingRate();
    } catch {
      // 尽力恢复 CPU 节流。
    }
    for (const collector of [this.consoleCollector, this.networkCollector, this.dialogCollector]) {
      try {
        collector.dispose();
      } catch (error) {
        failure ??= error;
      }
    }
    try {
      this.page.off('framenavigated', this.onFrameNavigated);
      this.page.off('load', this.onPageLoad);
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
    await this.cssInspector.dispose();
    await this.accessibilitySnapshotBuilder.dispose();
    await this.performanceInspector.dispose();
    if (failure) throw failure;
  }
}
