/**
 * 单个页面的组装与生命周期门面：
 * 持有底层 Page、driver、收集器与各子服务的共享实例并管理其生命周期，具体能力委托给对应领域服务。
 */
import type { BrowserContext, ElectronApplication, Frame, Page } from 'playwright-core';
import { ConsoleCollector } from './collectors/ConsoleCollector.ts';
import { NetworkCollector } from './collectors/NetworkCollector.ts';
import { DialogCollector } from './collectors/DialogCollector.ts';
import type { DeviceProfile } from './config/device.ts';
import type { TargetKind } from './config/target.ts';
import type { Frontend } from './config/url.ts';
import { validateViewport, type Viewport } from './config/viewport.ts';
import type { Density, ThemeMode } from './page-scripts/index.ts';
import { AccessibilitySnapshotBuilder } from './page/snapshot/AccessibilitySnapshotBuilder.ts';
import { AppearanceController, observedDensityOf, observedThemeOf } from './page/appearance/AppearanceController.ts';
import { AnimationInspector } from './page/rendering/AnimationInspector.ts';
import { CssInspector } from './page/appearance/CssInspector.ts';
import { ElementResolver } from './page/ElementResolver.ts';
import {
  PageActionRunner,
  formatActionFeedback,
  type ActionFeedback,
  type KnownPageCandidate,
} from './page/actions/PageActionRunner.ts';
import { PageInteractions } from './page/actions/PageInteractions.ts';
import { ScriptEvaluator } from './page/actions/ScriptEvaluator.ts';
import { PageDiagnostics } from './page/PageDiagnostics.ts';
import { PageNavigation } from './page/PageNavigation.ts';
import { PerformanceInspector } from './page/performance/PerformanceInspector.ts';
import { TraceService } from './page/performance/TraceService.ts';
import { RenderRecorder } from './page/rendering/RenderRecorder.ts';
import { ScreencastRecorder } from './page/recording/ScreencastRecorder.ts';
import { PageScreenshot } from './page/recording/PageScreenshot.ts';
import { SnapshotBuilder, type BuiltSnapshot, type SnapshotBuildOptions } from './page/snapshot/SnapshotBuilder.ts';
import { VisibilityInspector } from './page/rendering/VisibilityInspector.ts';
import { SnapshotStore } from './page/snapshot/SnapshotStore.ts';
import { PathPolicy } from './utils/path-policy.ts';
import { createPageDriver, type PageDriver } from './drivers/PageDriver.ts';
import type { ElectronMode, EmulationOverrides, OperationOptions, PageInfo, ScreenshotResult } from './types.ts';
import type { ClickArgs, DragArgs, FillArgs, HoverArgs, PressKeyArgs, TypeTextArgs, UploadFileArgs, EvaluateScriptArgs } from './tools/schemas/input.ts';
import type { CssStylesArgs, EmulateArgs, ScreenshotArgs, SnapshotArgs } from './tools/schemas/inspection.ts';
import type { ConsoleArgs, GetConsoleMessageArgs, GetNetworkRequestArgs, HandleDialogArgs, ListDialogsArgs, NetworkRequestsArgs } from './tools/schemas/diagnostics.ts';
import type { NavigateArgs, WaitForArgs } from './tools/schemas/pages.ts';
import type { PerformanceAnalyzeCustomTrackArgs, PerformanceAnalyzeInsightArgs, PerformanceStartTraceArgs, PerformanceStopTraceArgs } from './tools/schemas/performance.ts';
import type { GetRenderFrameArgs, GetVisibilityDiagnosticsArgs, ListAnimationsArgs, RenderStartRecordingArgs, RenderStopRecordingArgs, ScreencastStartArgs, ControlAnimationsArgs } from './tools/schemas/rendering.ts';

export interface McpPageOptions {
  id: number;
  page: Page;
  context: BrowserContext;
  contextKey: string | null;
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
  /** 当前已跟踪页面候选快照（含 Page 供核对 opener 归属），用于动作反馈对比本动作新增页面。 */
  listKnownPages?: (() => KnownPageCandidate[]) | undefined;
  /** --sandbox-only 会话：禁止 browserWindow 等跨目标录制能力。 */
  sandboxOnly?: boolean | undefined;
}

export class McpPage {
  readonly id: number;
  readonly page: Page;
  readonly context: BrowserContext;
  readonly contextKey: string | null;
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
  /** 页面级 target 差异全部收在 driver 里（Chrome / Electron）。 */
  private readonly driver: PageDriver;
  /** Node 侧 uid → 元素句柄表；页面里不存任何引用状态。 */
  private readonly snapshots: SnapshotStore;
  private readonly resolver: ElementResolver;
  private readonly snapshotBuilder: SnapshotBuilder;
  private readonly accessibilitySnapshotBuilder: AccessibilitySnapshotBuilder;
  private readonly performanceInspector: PerformanceInspector;
  private readonly cssInspector: CssInspector;
  private readonly screencastRecorder: ScreencastRecorder;
  private readonly renderRecorder: RenderRecorder;
  private readonly visibilityInspector: VisibilityInspector;
  private readonly animationInspector: AnimationInspector;
  private readonly actionRunner: PageActionRunner;
  private readonly interactions: PageInteractions;
  private readonly scriptEvaluator: ScriptEvaluator;
  private readonly pageScreenshot: PageScreenshot;
  private readonly diagnostics: PageDiagnostics;
  private readonly navigation: PageNavigation;
  private readonly traceService: TraceService;
  private readonly onClose: (() => void) | undefined;
  private disposePromise: Promise<void> | null = null;
  /** 主 frame 导航后旧 uid 一律失效，并重置文档级外观回放状态。 */
  private readonly onFrameNavigated = (frame: Frame): void => {
    if (frame === this.page.mainFrame()) {
      this.snapshots.invalidate();
      this.navigation.handleMainFrameNavigated();
    }
  };
  /** 内核广播 reloadui 等外部刷新触发 load 时，交由 navigation 去重回放本页外观 override。 */
  private readonly onPageLoad = (): void => {
    this.navigation.handleLoad();
  };
  private readonly onPageClosed = (): void => {
    try {
      this.onClose?.();
    } finally {
      // 即使脱离 McpContext 构造也确保录制/定时器/句柄/CDP 被清理。
      void this.dispose().catch(() => undefined);
    }
  };
  /** 自动发现页面的后台初始化；工具调用前会先等它完成。 */
  private setupPromise: Promise<void>;
  private setupSettled = false;
  private lastTitle = '';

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
    const pathPolicy = options.pathPolicy ?? new PathPolicy();
    this.snapshots = new SnapshotStore(options.allocateSnapshotId);
    this.resolver = new ElementResolver(options.page, this.snapshots);
    this.snapshotBuilder = new SnapshotBuilder(options.page, this.snapshots);
    this.accessibilitySnapshotBuilder = new AccessibilitySnapshotBuilder(options.page, this.snapshots);
    this.performanceInspector = new PerformanceInspector(options.page);
    this.cssInspector = new CssInspector(options.page, this.resolver);
    this.screencastRecorder = new ScreencastRecorder({
      page: options.page,
      pageId: this.id,
      pathPolicy,
      sandboxOnly: options.sandboxOnly ?? false,
    });
    this.renderRecorder = new RenderRecorder({
      page: options.page,
      pageId: this.id,
      resolver: this.resolver,
      pathPolicy,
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
    this.navigation = new PageNavigation({
      page: options.page,
      actionRunner: this.actionRunner,
      appearance: this.appearance,
      allowInsecure: options.allowInsecure,
      checkNavigation: options.checkNavigation,
      maybeWaitForReady: (timeout, opts) => this.maybeWaitForReady(timeout, opts),
    });
    this.interactions = new PageInteractions({
      page: options.page,
      resolver: this.resolver,
      actionRunner: this.actionRunner,
      pathPolicy,
      buildSnapshot: (opts) => this.buildSnapshot({}, opts),
    });
    this.scriptEvaluator = new ScriptEvaluator({
      page: options.page,
      resolver: this.resolver,
      actionRunner: this.actionRunner,
      waitForDomStable: (opts) => this.waitForDomStable(opts),
    });
    this.pageScreenshot = new PageScreenshot({
      page: options.page,
      driver: this.driver,
      resolver: this.resolver,
      pathPolicy,
      waitForDomStable: (opts) => this.waitForDomStable(opts),
    });
    this.diagnostics = new PageDiagnostics({
      pageId: this.id,
      consoleCollector: this.consoleCollector,
      networkCollector: this.networkCollector,
      dialogCollector: this.dialogCollector,
    });
    this.traceService = new TraceService({
      page: options.page,
      context: options.context,
      pageId: this.id,
      pathPolicy,
      reload: (opts) => this.navigate({ type: 'reload' }, opts),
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
    if (this.setupSettled && !this.navigation.documentAppearanceTask()) return;
    await this.untilDialog(async () => {
      if (!this.setupSettled) await this.setupPromise;
      await this.navigation.documentAppearanceTask()?.catch(() => undefined);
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
    return this.navigation.waitForDomStable(options);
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
    return this.navigation.settle();
  }

  async maybeWaitForReady(timeout: number, options: OperationOptions = {}): Promise<void> {
    return this.navigation.maybeWaitForReady(timeout, options);
  }

  /** 应用调用方显式请求的外观 override（懒捕获 baseline；只记录传入的字段）。 */
  async applyInitialAppearance(theme: ThemeMode | null, density: Density | null): Promise<void> {
    return this.navigation.applyInitialAppearance(theme, density);
  }

  /** 关闭该页时是否需要真实关闭底层页面（browser 关闭标签页；electron 只解除 MCP 跟踪）。 */
  get closesUnderlyingPage(): boolean {
    return this.driver.kind === 'browser';
  }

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
      isolatedContext: this.target === 'browser' ? this.contextKey : null,
    };
  }

  async navigate(
    args: NavigateArgs,
    options: OperationOptions = {}
  ): Promise<{ navigationType: string; feedback: ActionFeedback }> {
    return this.navigation.navigate(args, options);
  }

  async buildSnapshot(
    args: SnapshotArgs,
    options: SnapshotBuildOptions = {}
  ): Promise<BuiltSnapshot> {
    if (args.mode === 'accessibility') {
      return this.accessibilitySnapshotBuilder.build(args, options);
    }
    return this.snapshotBuilder.build(args, options);
  }

  formatActionFeedback(feedback: ActionFeedback): Record<string, unknown> {
    return formatActionFeedback(feedback);
  }

  async click(args: ClickArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    return this.interactions.click(args, options);
  }

  async hover(args: HoverArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    return this.interactions.hover(args, options);
  }

  async fill(args: FillArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    return this.interactions.fill(args, options);
  }

  async pressKey(args: PressKeyArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    return this.interactions.pressKey(args, options);
  }

  async drag(args: DragArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    return this.interactions.drag(args, options);
  }

  async typeText(args: TypeTextArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    return this.interactions.typeText(args, options);
  }

  async uploadFile(args: UploadFileArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    return this.interactions.uploadFile(args, options);
  }

  async getCssStyles(args: CssStylesArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    return this.cssInspector.getStyles(args, options);
  }

  async evaluateScript(
    args: EvaluateScriptArgs,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    return this.scriptEvaluator.evaluate(args, options);
  }

  async takeScreenshot(args: ScreenshotArgs, options: OperationOptions = {}): Promise<ScreenshotResult> {
    return this.pageScreenshot.take(args, options);
  }

  async resize(width: number, height: number, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const viewport = validateViewport(width, height);
    await this.applyViewport(viewport);
    options.signal?.throwIfAborted();
    return { ok: true, pageId: this.id, viewport: { ...this.viewport } };
  }

  async emulate(args: EmulateArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const result = await this.appearance.emulate(args, options);
    options.signal?.throwIfAborted();
    return { ok: true, pageId: this.id, ...result };
  }

  async waitFor(
    args: WaitForArgs,
    options: OperationOptions = {}
  ): Promise<{ ok: true; matched: string | null; text: string[]; visible: boolean }> {
    return this.navigation.waitFor(args, options);
  }

  hasOpenDialog(): boolean {
    return this.dialogCollector.hasPending();
  }

  async handleDialog(args: HandleDialogArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    return this.diagnostics.handleDialog(args, options);
  }

  async listConsoleMessages(args: ConsoleArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    return this.diagnostics.listConsoleMessages(args, options);
  }

  async getConsoleMessage(
    args: GetConsoleMessageArgs,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    return this.diagnostics.getConsoleMessage(args, options);
  }

  async getPerformanceMetrics(options: OperationOptions = {}): Promise<Record<string, unknown>> {
    const result = await this.performanceInspector.collectPageMetrics(options);
    return { ok: true, pageId: this.id, ...result };
  }

  async listDialogs(args: ListDialogsArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    return this.diagnostics.listDialogs(args, options);
  }

  async listNetworkRequests(
    args: NetworkRequestsArgs,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    return this.diagnostics.listNetworkRequests(args, options);
  }

  async getNetworkRequest(
    args: GetNetworkRequestArgs,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    return this.diagnostics.getNetworkRequest(args, options);
  }

  async startPerformanceTrace(
    args: PerformanceStartTraceArgs,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    return this.traceService.start(args, options);
  }

  async stopPerformanceTrace(
    args: PerformanceStopTraceArgs,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    return this.traceService.stop(args, options);
  }

  async analyzePerformanceInsight(
    args: PerformanceAnalyzeInsightArgs,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    return this.traceService.analyzeInsight(args, options);
  }

  async analyzePerformanceCustomTrack(
    args: PerformanceAnalyzeCustomTrackArgs,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    return this.traceService.analyzeCustomTrack(args, options);
  }

  async startScreencast(
    args: ScreencastStartArgs,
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
    args: GetVisibilityDiagnosticsArgs,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    return await this.visibilityInspector.inspect(args, options);
  }

  async startRenderRecording(
    args: RenderStartRecordingArgs,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    return await this.renderRecorder.start(args, options);
  }

  async stopRenderRecording(
    args: RenderStopRecordingArgs,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    return await this.renderRecorder.stop(args, options);
  }

  async getRenderFrame(
    args: GetRenderFrameArgs,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    return await this.renderRecorder.getFrame(args, options);
  }

  async listAnimations(
    args: ListAnimationsArgs,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    return await this.animationInspector.list(args, options);
  }

  async controlAnimations(
    args: ControlAnimationsArgs,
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
    let hasFailure = false;
    let failure: unknown;
    // 记录首个异常（含 throw 0 / null / undefined 等 falsy 值），其余清理步骤继续执行。
    const recordFailure = (error: unknown): void => {
      if (!hasFailure) {
        hasFailure = true;
        failure = error;
      }
    };
    const cleanups: Array<() => Promise<void>> = [
      () => this.renderRecorder.dispose(),
      () => this.screencastRecorder.dispose(),
      () => this.traceService.dispose(),
      () => this.cssInspector.dispose(),
      () => this.accessibilitySnapshotBuilder.dispose(),
      () => this.performanceInspector.dispose(),
    ];
    for (const cleanup of cleanups) {
      try {
        await cleanup();
      } catch (error) {
        recordFailure(error);
      }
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
        recordFailure(error);
      }
    }
    // 每个监听器移除与快照失效各自独立保护，任一失败不影响其余监听器与 driver 清理。
    try {
      this.page.off('framenavigated', this.onFrameNavigated);
    } catch (error) {
      recordFailure(error);
    }
    try {
      this.page.off('load', this.onPageLoad);
    } catch (error) {
      recordFailure(error);
    }
    try {
      this.page.off('close', this.onPageClosed);
    } catch (error) {
      recordFailure(error);
    }
    try {
      this.snapshots.invalidate();
    } catch (error) {
      recordFailure(error);
    }
    try {
      await this.driver.dispose();
    } catch (error) {
      recordFailure(error);
    }
    if (hasFailure) throw failure;
  }
}
