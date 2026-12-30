/**
 * MCP 上下文：负责页面注册表、选中页、ID 与任务队列、
 * 桌面主窗口采纳、显式 newPage/closePage 与沙盒生命周期协调。
 * 浏览器/桌面客户端连接生命周期委托给 BrowserManager，沙盒选路与页面归属委托给 SandboxRouter，
 * 自动发现与 popup 注册委托给 PageDiscovery；页面级工具由 ToolHandler 解析 pageId 后直接操作 McpPage。
 */
import type { BrowserContext, Page } from 'playwright-core';
import { BrowserManager, type ElectronConnection } from './BrowserManager.ts';
import { deviceNameFor, deviceProfile, type DeviceProfile } from './config/device.ts';
import { ServerConfig } from './config/ServerConfig.ts';
import { resolveTargetChoice } from './config/target.ts';
import { frontendUrl, validateUrl, type Frontend } from './config/url.ts';
import { parseViewport, viewportFor, type Viewport } from './config/viewport.ts';
import { McpPage } from './McpPage.ts';
import { PageDiscovery, type PageDiscoveryMeta } from './page/PageDiscovery.ts';
import { PageRegistry } from './page/PageRegistry.ts';
import type { ElectronMode, PageInfo } from './types.ts';
import type { LaunchClientArgs, NewPageArgs } from './tools/schemas/pages.ts';
import type { SandboxStartArgs } from './tools/schemas/sandbox.ts';
import { SandboxManager, type SandboxInfo, type SandboxStopResult } from './sandbox/SandboxManager.ts';
import { SandboxRouter } from './sandbox/SandboxRouter.ts';
import { EnvironmentError, UserError, describeError } from './utils/errors.ts';
import { TaskRunner, type TaskGuard, type TaskQueue } from './utils/TaskRunner.ts';
import { PathPolicy } from './utils/path-policy.ts';

const READY_TIMEOUT_MS = 20_000;

export class McpContext {
  readonly config: ServerConfig;
  private readonly browserManager: BrowserManager;
  private readonly registry = new PageRegistry();
  private nextPageId = 1;
  private nextSnapshotId = 1;
  private readonly initializingPages = new Set<number>();
  private readonly taskRunner = new TaskRunner();
  private readonly pathPolicy: PathPolicy;
  private closing = false;
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private readonly shutdown = new AbortController();
  private readonly sandboxManager: SandboxManager;
  private readonly sandboxRouter: SandboxRouter;
  private readonly discovery: PageDiscovery;
  /** 上下文队列：与所有页面队列相关（互斥），生命周期/注册表操作走这里。 */
  readonly taskQueue: TaskQueue;
  private readonly pageTaskQueues = new Map<number, TaskQueue>();

  constructor(
    config: ServerConfig = ServerConfig.create({ env: process.env }),
    log: (message: string) => void = () => undefined,
    browserManager?: BrowserManager,
    sandboxManager?: SandboxManager
  ) {
    this.config = config;
    this.taskQueue = this.taskRunner.createQueue();
    this.pathPolicy = new PathPolicy({
      ...(config.filesystemRoot ? { roots: [config.filesystemRoot] } : {}),
      allowUnrestrictedPaths: config.allowUnrestrictedPaths,
    });
    this.browserManager =
      browserManager ??
      new BrowserManager(config, log, {
        onBrowserDisconnected: () => this.handleBrowserDisconnected(),
        onElectronDisconnected: () => this.handleElectronDisconnected(),
      });
    this.sandboxManager = sandboxManager ?? new SandboxManager({
      log,
      kernelPath: config.kernelPath,
      electronPath: config.electronExecutablePath,
    });
    this.sandboxManager.setClosePages((id) => this.closeSandboxPages(id));
    this.sandboxRouter = new SandboxRouter({
      config: { sandboxOnly: config.sandboxOnly, target: config.target, url: config.url },
      listSandboxes: () => this.sandboxManager.list(),
    });
    this.discovery = new PageDiscovery({
      registry: this.registry,
      sandboxRouter: this.sandboxRouter,
      readyTimeoutMs: READY_TIMEOUT_MS,
      isClosed: () => this.closing || this.closed,
      createEntry: (input) => this.createPageEntry(input),
      beginInit: (id) => {
        this.initializingPages.add(id);
      },
      endInit: (id) => {
        this.initializingPages.delete(id);
      },
      cleanupFailedInit: async (entry, meta) => {
        this.disposePageQueue(entry.id, new UserError(`页面 ${entry.id} 已关闭`, 'PAGE_CLOSED'));
        this.registry.unregister(entry.id);
        await entry.dispose().catch(() => undefined);
        if (meta.target === 'browser') await this.releaseContextIfUnused(meta.contextKey);
      },
    });
  }

  private assertOpen(): void {
    if (this.closing || this.closed) {
      throw new UserError('MCP 上下文已关闭', 'CONTEXT_CLOSED');
    }
  }

  private allocatePageId(): number {
    const id = this.nextPageId;
    this.nextPageId += 1;
    return id;
  }

  private allocateSnapshotId = (): number => this.nextSnapshotId++;

  private handleTargetDisconnected(target: 'browser' | 'electron'): void {
    for (const entry of [...this.registry.list()]) {
      if (entry.target !== target) continue;
      this.disposePageQueue(entry.id, new UserError(`页面 ${entry.id} 的连接已断开`, 'PAGE_CLOSED'));
      void entry.dispose().catch(() => undefined);
      this.registry.unregister(entry.id);
    }
  }

  private createPageEntry(input: {
    page: Page;
    context: BrowserContext;
    meta: PageDiscoveryMeta;
    frontend: Frontend;
    viewport: Viewport;
    device?: string | null;
    deviceProfile?: DeviceProfile | null;
  }): McpPage {
    const { meta } = input;
    const id = this.allocatePageId();
    return new McpPage({
      id,
      page: input.page,
      context: input.context,
      contextKey: meta.contextKey,
      target: meta.target,
      electronMode: meta.electronMode,
      frontend: input.frontend,
      viewport: { ...input.viewport },
      device: input.device ?? null,
      deviceProfile: input.deviceProfile ?? null,
      allowInsecure: this.config.allowInsecure,
      pathPolicy: this.pathPolicy,
      sandboxOnly: this.config.sandboxOnly,
      ...(this.config.sandboxOnly ? {
        checkNavigation: (url: string) => this.sandboxRouter.checkSandboxUrl(url, input.page),
      } : {}),
      electronApp: meta.electronApp,
      allocateSnapshotId: this.allocateSnapshotId,
      onClose: () => this.handlePageClosed(id),
      ...this.discovery.hooksFor(meta),
    });
  }

  private handleBrowserDisconnected(): void {
    this.handleTargetDisconnected('browser');
  }

  private handleElectronDisconnected(): void {
    this.sandboxRouter.clearElectronOrigin();
    this.handleTargetDisconnected('electron');
  }

  private async releaseContextIfUnused(contextKey: string | null): Promise<void> {
    if (contextKey === null) return;
    const stillUsed = this.registry
      .list()
      .some((entry) => entry.target === 'browser' && entry.contextKey === contextKey);
    if (!stillUsed) await this.browserManager.releaseContext(contextKey);
  }

  private handlePageClosed(pageId: number): void {
    if (this.initializingPages.has(pageId)) return;
    const entry = this.registry.get(pageId);
    if (!entry) return;
    this.disposePageQueue(pageId, new UserError(`页面 ${pageId} 已关闭`, 'PAGE_CLOSED'));
    this.registry.unregister(pageId);
    void (async () => {
      try {
        await entry.dispose();
      } finally {
        if (entry.target === 'browser') await this.releaseContextIfUnused(entry.contextKey);
      }
    })().catch(() => undefined);
  }

  /** 当前选中页的 pageId；没有页面时为 null（供 ToolHandler 解析省略的 pageId）。 */
  getSelectedPageId(): number | null {
    return this.registry.selectedId;
  }

  /** 页面工具入口：按 pageId 取得已注册的页面。 */
  getPage(pageId: number): McpPage {
    this.assertOpen();
    if (!Number.isInteger(pageId)) throw new UserError(`pageId 必须是整数：${pageId}`, 'INVALID_ARGUMENT');
    const entry = this.registry.get(pageId);
    if (!entry) {
      const ids = this.registry.ids().join(', ') || '(无)';
      throw new UserError(`pageId ${pageId} 不存在；当前页面: ${ids}。先调用 list_pages 或 new_page。`, 'PAGE_NOT_FOUND');
    }
    return entry;
  }

  /**
   * 页面级任务队列：每个页面一个，与上下文队列相关、与其它页面队列无关（可并行）。
   * 页面还不存在时退回上下文队列，让 handler 返回 PAGE_NOT_FOUND 而不是新建一个孤儿队列。
   */
  pageTaskQueue(pageId: number): TaskQueue {
    const existing = this.pageTaskQueues.get(pageId);
    if (existing) return existing;
    if (!this.registry.has(pageId)) return this.taskQueue;
    const queue = this.taskRunner.createQueue(this.taskQueue);
    this.pageTaskQueues.set(pageId, queue);
    return queue;
  }

  /** 页面关闭 / 断线时拒绝还在等待的页面任务（当前正在跑的任务继续持有队列直到结束）。 */
  private disposePageQueue(pageId: number, reason: Error): void {
    this.pageTaskQueues.get(pageId)?.dispose(reason);
    this.pageTaskQueues.delete(pageId);
  }

  private async adoptElectronPage(
    page: Page,
    conn: ElectronConnection,
    timeout: number
  ): Promise<McpPage> {
    const meta: PageDiscoveryMeta = {
      target: 'electron',
      contextKey: null,
      electronMode: conn.mode,
      electronApp: conn.mode === 'launch' ? conn.app : null,
    };
    this.assertOpen();
    const entry = this.createPageEntry({
      page,
      context: page.context(),
      meta,
      frontend: 'app',
      viewport: viewportFor('desktop'),
    });
    const id = entry.id;
    this.assertOpen();
    this.registry.register(entry);
    this.initializingPages.add(id);
    try {
      await entry.initialize();
      this.assertOpen();
      await entry.maybeWaitForReady(timeout);
      this.assertOpen();
      const viewport = await entry.readActualViewport();
      this.assertOpen();
      entry.viewport = viewport;
      if (page.isClosed() || !this.registry.has(id)) {
        throw new UserError(`页面 ${id} 已关闭`, 'PAGE_CLOSED');
      }
    } catch (cause) {
      this.disposePageQueue(id, new UserError(`页面 ${id} 已关闭`, 'PAGE_CLOSED'));
      this.registry.unregister(id);
      // electron 只清理 MCP 跟踪与资源，绝不关闭真实桌面窗口。
      await entry.dispose().catch(() => undefined);
      this.assertOpen();
      throw cause;
    } finally {
      this.initializingPages.delete(id);
    }
    return entry;
  }

  private async adoptElectronWindows(
    conn: ElectronConnection,
    timeout: number
  ): Promise<McpPage> {
    const appPages = await this.browserManager.waitForAppPages(conn, timeout);
    this.assertOpen();
    if (appPages.length === 0) {
      if (conn.mode === 'attach') {
        throw new EnvironmentError(
          '调试连接上没有找到桌面客户端主窗口（/stage/build/app/）',
          'ELECTRON_ATTACH_NO_WINDOW'
        );
      }
      throw new EnvironmentError(
        '没有找到桌面客户端主窗口（/stage/build/app/）',
        'ELECTRON_LAUNCH_FAILED'
      );
    }
    const mainWindows = new Set(appPages.filter((page) =>
      !conn.kernelOrigin || new URL(page.url()).origin === conn.kernelOrigin
    ));
    const previousSelected = this.registry.selectedId;
    const newlyAdopted: McpPage[] = [];
    try {
      for (const page of mainWindows) {
        this.assertOpen();
        const existing = this.registry.findByPlaywrightPage(page);
        if (existing) continue;
        const entry = await this.adoptElectronPage(page, conn, timeout);
        if (page.isClosed() || !this.registry.has(entry.id)) {
          throw new UserError(`页面 ${entry.id} 已关闭`, 'PAGE_CLOSED');
        }
        newlyAdopted.push(entry);
      }
      const electronEntries = this.registry.list().filter((item) => item.target === 'electron' && mainWindows.has(item.page));
      if (electronEntries.length === 0) {
        throw new EnvironmentError('没有可跟踪的桌面客户端窗口', 'ELECTRON_LAUNCH_FAILED');
      }
      return (
        newlyAdopted[0] ??
        electronEntries.find((item) => item.id === this.registry.selectedId) ??
        electronEntries[0]!
      );
    } catch (cause) {
      for (const entry of newlyAdopted.reverse()) {
        this.disposePageQueue(entry.id, new UserError(`页面 ${entry.id} 已关闭`, 'PAGE_CLOSED'));
        this.registry.unregister(entry.id);
        await entry.dispose().catch(() => undefined);
      }
      if (!this.closing && !this.closed) this.registry.restoreSelection(previousSelected);
      this.assertOpen();
      throw cause;
    }
  }

  private rememberKernelOrigin(pageUrl: string, conn: ElectronConnection): string | null {
    try {
      const origin = new URL(pageUrl).origin;
      if (!origin || origin === 'null') return null;
      this.sandboxRouter.setElectronOrigin(origin);
      conn.kernelOrigin = origin;
      return origin;
    } catch {
      return null;
    }
  }

  private async newElectronPage(
    args: NewPageArgs,
    timeout: number,
    viewport: Viewport | undefined
  ): Promise<PageInfo> {
    // new_page 不自动拉起桌面客户端：只 attach 已运行客户端或复用本会话已有连接。
    const conn = await this.browserManager.ensureElectron(args.workspace, timeout, { allowLaunch: false });
    this.discovery.watchElectronConnection(conn);
    const chosen = await this.adoptElectronWindows(conn, timeout);
    this.assertOpen();
    if (args.theme || args.density) {
      await chosen.applyInitialAppearance(args.theme ?? null, args.density ?? null);
    }
    if (viewport) await chosen.applyViewport(viewport);
    this.assertOpen();
    this.registry.select(chosen.id);
    this.rememberKernelOrigin(chosen.url, conn);
    return await chosen.info(true);
  }

  /** 显式启动/连接真实桌面客户端（幂等 attach 优先，不可达时 launch），返回主窗口与真实内核地址。 */
  async launchClient(
    args: LaunchClientArgs = {}
  ): Promise<{
    mode: ElectronMode;
    page: PageInfo;
    workspaceDir: string | null;
    kernelUrl: string;
    kernelPort: number;
  }> {
    this.assertOpen();
    const timeout = args.timeout ?? READY_TIMEOUT_MS;
    if (this.config.sandboxOnly) throw new UserError('沙盒模式禁用桌面连接', 'SANDBOX_ONLY');
    const conn = await this.browserManager.ensureElectron(args.workspace, timeout, { allowLaunch: true });
    this.discovery.watchElectronConnection(conn);
    const chosen = await this.adoptElectronWindows(conn, timeout);
    this.assertOpen();
    this.registry.select(chosen.id);
    const kernelUrl = this.rememberKernelOrigin(chosen.url, conn);
    if (!kernelUrl) {
      throw new EnvironmentError('无法从桌面客户端主窗口 URL 解析内核地址', 'ELECTRON_LAUNCH_FAILED');
    }
    const parsed = new URL(kernelUrl);
    const workspaceDir = conn.workspaceDir ?? null;
    return {
      mode: conn.mode,
      page: await chosen.info(true),
      workspaceDir,
      kernelUrl,
      kernelPort: Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80)),
    };
  }

  async sandboxStart(args: SandboxStartArgs = {}, signal?: AbortSignal): Promise<SandboxInfo> {
    this.assertOpen();
    if (this.config.sandboxOnly && (args.linkAssets || args.linkDirs?.length)) {
      throw new UserError('沙盒模式禁用可写共享目录', 'SANDBOX_ONLY');
    }
    const cancellation = signal ? AbortSignal.any([signal, this.shutdown.signal]) : this.shutdown.signal;
    const info = await this.sandboxManager.start(args, cancellation);
    if (cancellation.aborted) {
      await this.sandboxManager.stop(info.sandboxId);
      cancellation.throwIfAborted();
    }
    this.sandboxRouter.noteSandboxStarted();
    return info;
  }

  async sandboxStop(sandboxId: string): Promise<SandboxStopResult> {
    this.assertOpen();
    return this.sandboxManager.stop(sandboxId);
  }

  async listPages(): Promise<PageInfo[]> {
    this.assertOpen();
    return await Promise.all(this.registry.list().map((entry) => entry.info(entry.id === this.registry.selectedId)));
  }

  async newPage(args: NewPageArgs): Promise<PageInfo> {
    this.assertOpen();
    const choice = resolveTargetChoice({
      target: args.target,
      frontend: args.frontend,
      defaultTarget: this.sandboxRouter.defaultTarget(),
    });
    const { target, frontend } = choice;
    if (frontend === 'mobile' && args.density === 'compact') {
      throw new UserError('移动端没有紧凑模式，无法设置 density=compact', 'INVALID_ARGUMENT');
    }
    const parsedViewport = args.viewport ? parseViewport(args.viewport) : undefined;
    const deviceName = deviceNameFor(frontend, args.device ?? null);
    const profile = deviceName ? deviceProfile(deviceName) : null;
    const timeout = args.timeout ?? READY_TIMEOUT_MS;

    const explicitUrl = args.url ? validateUrl(args.url, { allowInsecure: this.config.allowInsecure }) : null;
    if (target === 'electron') {
      if (this.config.sandboxOnly) throw new UserError('沙盒模式禁用桌面连接', 'SANDBOX_ONLY');
      // resolveTargetChoice 已保证 target=electron 时 frontend 固定为 app，并拒绝了非 app 前端。
      if (explicitUrl) {
        throw new UserError('target=electron 不支持 url；桌面客户端入口由自身决定，需要自定义 URL 请用 target:"browser"', 'INVALID_ARGUMENT');
      }
      if (args.device) {
        throw new UserError('target=electron 不支持 device 模拟；移动端/设备模拟请用 target:"browser"', 'INVALID_ARGUMENT');
      }
      if (args.isolatedContext) {
        throw new UserError('target=electron 不支持 isolatedContext；请用 target:"browser"', 'INVALID_ARGUMENT');
      }
      return this.newElectronPage(args, timeout, parsedViewport);
    }

    if (args.workspace) {
      throw new UserError(
        'target:"browser" 不接受 workspace。请用 launch_client 返回的 kernelUrl 拼接前端路径，或传入 sandbox_start 的 frontendUrl',
        'INVALID_ARGUMENT'
      );
    }
    const viewport = parsedViewport ?? this.config.viewport ?? viewportFor(frontend);
    const url = explicitUrl ?? frontendUrl(frontend, this.sandboxRouter.defaultBrowserUrl(frontend), {
      allowInsecure: this.config.allowInsecure, port: this.config.port,
    });
    if (this.config.sandboxOnly) this.sandboxRouter.checkSandboxUrl(url);
    const entry = await this.openBrowserEntry({
      url,
      previewUrl: explicitUrl ? null : this.sandboxRouter.localPreviewUrl(url),
      frontend,
      viewport,
      deviceName,
      profile,
      timeout,
      isolatedContext: args.isolatedContext ?? null,
      theme: args.theme ?? null,
      density: args.density ?? null,
    });
    return entry.info(true);
  }

  private async openBrowserEntry(input: {
    url: string;
    previewUrl: string | null;
    frontend: Frontend;
    viewport: Viewport;
    deviceName: string | null;
    profile: DeviceProfile | null;
    timeout: number;
    isolatedContext: string | null;
    theme: 'light' | 'dark' | null;
    density: 'default' | 'compact' | null;
  }): Promise<McpPage> {
    const { url, frontend, viewport, deviceName, profile, timeout } = input;
    const { context, key } = await this.browserManager.getContext(input.isolatedContext);
    this.assertOpen();
    const browserMeta: PageDiscoveryMeta = {
      target: 'browser',
      contextKey: key,
      electronMode: null,
      electronApp: null,
    };
    this.discovery.watchContext(context, browserMeta);
    let page: Page | null = null;
    let entry: McpPage | null = null;
    let navigationStarted: number | undefined;
    let pageCreated = false;
    const previousSelected = this.registry.selectedId;
    try {
      page = await context.newPage();
      pageCreated = true;
      this.assertOpen();
      this.sandboxRouter.rememberPageOwner(page, url);
      entry = this.createPageEntry({
        page,
        context,
        meta: browserMeta,
        frontend,
        viewport,
        device: deviceName,
        deviceProfile: profile,
      });
      const id = entry.id;
      this.registry.register(entry);
      this.registry.select(id);
      this.initializingPages.add(id);
      await entry.initialize();
      this.assertOpen();
      // 直接使用导航响应，避免预探测消耗一次性 URL 或额外占用超时。
      navigationStarted = Date.now();
      const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
      navigationStarted = undefined;
      this.assertOpen();
      if (this.config.sandboxOnly) this.sandboxRouter.checkSandboxUrl(page.url(), page);
      if (response && response.status() >= 500) {
        throw new EnvironmentError('思源服务返回 HTTP ' + response.status(), 'SIYUAN_SERVER_UNAVAILABLE');
      }
      await entry.maybeWaitForReady(timeout);
      await entry.applyInitialAppearance(input.theme, input.density);
      this.assertOpen();
      if (page.isClosed() || !this.registry.has(id)) {
        throw new UserError(`页面 ${id} 已关闭`, 'PAGE_CLOSED');
      }
      return entry;
    } catch (cause) {
      if (entry) {
        this.disposePageQueue(entry.id, new UserError(`页面 ${entry.id} 已关闭`, 'PAGE_CLOSED'));
        this.registry.unregister(entry.id);
        if (!this.closing && !this.closed) this.registry.restoreSelection(previousSelected);
        await entry.dispose().catch(() => undefined);
      }
      // 只销毁本次显式新建的 browser 页面（electron 分支不进入这里，绝不关真实桌面窗口）。
      if (page) await page.close().catch(() => undefined);
      await this.releaseContextIfUnused(key);
      // 关闭中优先报 CONTEXT_CLOSED；context.newPage 本身失败原样保留原异常；导航失败才映射 NAVIGATION_ERROR。
      this.assertOpen();
      if (!pageCreated) throw cause;
      // Chrome 会异步导航到证书错误页，复用该页可能中断预览。仅在初次导航失败后换页一次。
      if (input.previewUrl && navigationStarted !== undefined && describeError(cause).includes('net::ERR_CERT_AUTHORITY_INVALID')) {
        const remaining = timeout - (Date.now() - navigationStarted);
        if (remaining > 0) return this.openBrowserEntry({ ...input, url: input.previewUrl, previewUrl: null, timeout: remaining });
      }
      if (cause instanceof UserError || cause instanceof EnvironmentError) throw cause;
      if (/net::ERR_(?:CONNECTION_|ADDRESS_|NAME_NOT_RESOLVED|UNSAFE_PORT|EMPTY_RESPONSE|TIMED_OUT|PROXY_CONNECTION_)/.test(describeError(cause))) {
        throw new EnvironmentError('无法连接思源服务，请检查 url 或先调用 launch_client / sandbox_start。' +
          describeError(cause), 'SIYUAN_SERVER_UNAVAILABLE');
      }
      throw new UserError(`打开页面失败：${describeError(cause)}`, 'NAVIGATION_ERROR');
    } finally {
      if (entry) this.initializingPages.delete(entry.id);
    }
  }

  async selectPage(pageId: number, bringToFront = false): Promise<PageInfo> {
    const entry = this.getPage(pageId);
    this.registry.select(pageId);
    if (bringToFront && !entry.hasOpenDialog()) await entry.bringToFront();
    return entry.info(true);
  }

  private async destroyBrowserPage(entry: McpPage): Promise<void> {
    if (!this.registry.has(entry.id)) return;
    await entry.dialogCollector.dismissAllPending().catch(() => undefined);
    this.disposePageQueue(entry.id, new UserError(`页面 ${entry.id} 已关闭`, 'PAGE_CLOSED'));
    this.registry.unregister(entry.id);
    await entry.dispose().catch(() => undefined);
    await entry.page.close().catch(() => undefined);
    await this.releaseContextIfUnused(entry.contextKey);
  }

  private async closeSandboxPages(sandboxId: string): Promise<void> {
    const pages = this.registry.list().filter((entry) => this.sandboxRouter.belongsToSandbox(entry.page, sandboxId));
    await Promise.all(pages.map((entry) => this.destroyBrowserPage(entry)));
  }

  async closePage(pageId: number): Promise<{ closed: number; remaining: number[] }> {
    const entry = this.getPage(pageId);
    if (!entry.closesUnderlyingPage) {
      // electron：只解除 MCP 跟踪，不关闭桌面窗口；解除前清掉 pending 弹窗避免残留模态框。
      await entry.dialogCollector.dismissAllPending().catch(() => undefined);
      this.discovery.dismissPage(entry.page);
      this.disposePageQueue(pageId, new UserError(`页面 ${pageId} 已关闭`, 'PAGE_CLOSED'));
      try {
        await entry.dispose().catch(() => undefined);
      } finally {
        this.registry.unregister(pageId);
      }
      return { closed: pageId, remaining: this.registry.ids() };
    }
    if (this.registry.size <= 1) {
      throw new UserError('不能关闭最后一个页面；直接结束 MCP 会话或新建页面后再关', 'LAST_PAGE');
    }
    await this.destroyBrowserPage(entry);
    return { closed: pageId, remaining: this.registry.ids() };
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = this.#close();
    return this.closePromise;
  }

  async #close(): Promise<void> {
    // 先移除发现监听并取消待派发定时器，再取消/清空队列。
    this.discovery.dispose();
    const reason = new UserError('MCP 上下文已关闭', 'CONTEXT_CLOSED');
    this.shutdown.abort(reason);
    this.taskQueue.dispose(reason);
    for (const [pageId, queue] of this.pageTaskQueues) {
      queue.dispose(new UserError(`页面 ${pageId} 已关闭`, 'PAGE_CLOSED'));
    }
    this.pageTaskQueues.clear();
    let guard: TaskGuard | null = null;
    try {
      guard = await this.taskRunner.pause(AbortSignal.timeout(2_000));
    } catch {
      guard = null;
    }
    try {
      // 先停沙盒（其回调会内部关闭沙盒页面，不受 LAST_PAGE 限制），再兜底关闭其余页面。
      await this.sandboxManager.closeAll();
    } catch {
      // 沙盒回收失败不阻塞浏览器/连接关闭
    }
    try {
      for (const entry of this.registry.detachAll()) {
        try {
          await entry.dispose();
        } catch {
          // 继续释放其余页面和浏览器连接。
        }
        if (entry.closesUnderlyingPage) await entry.page.close().catch(() => undefined);
      }
      this.initializingPages.clear();
      this.sandboxRouter.clearElectronOrigin();
    } finally {
      try {
        await this.browserManager.close();
      } catch {
        // 关闭流程保持幂等，不向退出路径抛清理错误。
      }
      guard?.release();
      this.closed = true;
      this.closing = false;
    }
  }
}
