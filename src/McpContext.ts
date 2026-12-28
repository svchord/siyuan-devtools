/**
 * MCP 上下文：参考 Chrome DevTools MCP 的 McpContext，负责页面注册表、选中页、
 * 页面创建/关闭、共享资源与任务队列；浏览器/桌面客户端连接生命周期委托给 BrowserManager。
 * 页面级操作不再经这里转发：页面工具由 ToolHandler 解析 pageId 后直接操作注入的 McpPage。
 */
import type { BrowserContext, ElectronApplication, Page } from 'playwright-core';
import { BrowserManager, type ElectronConnection } from './BrowserManager.ts';
import { deviceNameFor, deviceProfile, type DeviceProfile } from './config/device.ts';
import { ServerConfig } from './config/ServerConfig.ts';
import { resolveTargetChoice, type TargetKind } from './config/target.ts';
import { detectFrontendFromUrl, frontendUrl, validateUrl, type Frontend } from './config/url.ts';
import { parseViewport, viewportFor, type Viewport } from './config/viewport.ts';
import { McpPage } from './McpPage.ts';
import { PageRegistry } from './page/PageRegistry.ts';
import type { ElectronMode, NewPageArgs, PageInfo } from './types.ts';
import { SandboxManager, type SandboxInfo, type SandboxStartArgs, type SandboxStopResult } from './sandbox/SandboxManager.ts';
import { EnvironmentError, UserError, describeError } from './utils/errors.ts';
import { TaskRunner, type TaskGuard, type TaskQueue } from './utils/TaskRunner.ts';
import { PathPolicy } from './utils/path-policy.ts';

const READY_TIMEOUT_MS = 20_000;

interface PageDiscoveryMeta {
  target: TargetKind;
  contextKey: string;
  electronMode: ElectronMode | null;
  electronApp: ElectronApplication | null;
}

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
  private electronOrigin: string | null = null;
  private usedSandbox = false;
  private readonly sandboxOwners = new WeakMap<Page, string>();
  /** 上下文队列：与所有页面队列相关（互斥），生命周期/注册表操作走这里。 */
  readonly taskQueue: TaskQueue;
  private readonly pageTaskQueues = new Map<number, TaskQueue>();
  private readonly watchedContexts = new WeakSet<BrowserContext>();
  private readonly watchedElectronApps = new WeakSet<ElectronApplication>();
  private readonly discoveryDisposers = new Set<() => void>();
  private readonly pendingAdoptions = new WeakMap<Page, Promise<McpPage | null>>();
  /** electron close_page 只解除 MCP 跟踪后，避免自动发现把同一窗口重新注册回来。 */
  private readonly dismissedPages = new WeakSet<Page>();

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
  }

  private assertOpen(): void {
    if (this.closing || this.closed) {
      throw new UserError('MCP 上下文已关闭', 'CONTEXT_CLOSED');
    }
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

  /** 动作反馈 / popup 注册共用的页面发现回调。 */
  private pageDiscoveryHooks(meta: PageDiscoveryMeta): {
    onPopup: (page: Page) => Promise<{ pageId: number; url: string } | null>;
    listKnownPages: () => Array<{ pageId: number; url: string }>;
  } {
    return {
      onPopup: async (popup) => {
        const adopted = await this.adoptDiscoveredPage(popup, meta);
        return adopted ? { pageId: adopted.id, url: adopted.url } : null;
      },
      listKnownPages: () => this.registry.list().map((entry) => ({ pageId: entry.id, url: entry.url })),
    };
  }

  private watchContext(context: BrowserContext, meta: PageDiscoveryMeta): void {
    if (typeof context.on !== 'function' || this.watchedContexts.has(context)) return;
    this.watchedContexts.add(context);
    const onPage = (page: Page): void => {
      this.scheduleDiscovery(page, meta);
    };
    context.on('page', onPage);
    const dispose = () => {
      this.discoveryDisposers.delete(dispose);
      this.watchedContexts.delete(context);
      context.off('page', onPage);
      context.off('close', dispose);
    };
    this.discoveryDisposers.add(dispose);
    context.on('close', dispose);
  }

  private watchElectronConnection(conn: ElectronConnection): void {
    if (conn.mode === 'launch') {
      if (typeof conn.app.on !== 'function' || this.watchedElectronApps.has(conn.app)) return;
      this.watchedElectronApps.add(conn.app);
      const meta: PageDiscoveryMeta = {
        target: 'electron',
        contextKey: '__electron__',
        electronMode: 'launch',
        electronApp: conn.app,
      };
      const onWindow = (page: Page): void => {
        this.scheduleDiscovery(page, meta);
      };
      conn.app.on('window', onWindow);
      const dispose = () => {
        this.discoveryDisposers.delete(dispose);
        this.watchedElectronApps.delete(conn.app);
        conn.app.off('window', onWindow);
        conn.app.off('close', dispose);
      };
      this.discoveryDisposers.add(dispose);
      conn.app.on('close', dispose);
      return;
    }
    const meta: PageDiscoveryMeta = {
      target: 'electron',
      contextKey: '__electron__',
      electronMode: 'attach',
      electronApp: null,
    };
    const contexts = conn.browser && typeof conn.browser.contexts === 'function' ? conn.browser.contexts() : [];
    for (const context of contexts) this.watchContext(context, meta);
  }

  private scheduleDiscovery(page: Page, meta: PageDiscoveryMeta): void {
    // 延后一个任务：显式 new_page 正在注册的页面会在事件派发后的微任务里完成登记。
    setTimeout(() => {
      if (this.closing || this.closed) return;
      void this.adoptDiscoveredPage(page, meta).catch(() => undefined);
    }, 0);
  }

  private adoptDiscoveredPage(page: Page, meta: PageDiscoveryMeta): Promise<McpPage | null> {
    if (this.closing || this.closed) return Promise.resolve(null);
    if (this.dismissedPages.has(page) || page.isClosed()) return Promise.resolve(null);
    const existing = this.registry.findByPlaywrightPage(page);
    if (existing) return Promise.resolve(existing);
    const pending = this.pendingAdoptions.get(page);
    if (pending) return pending;
    const promise = this.discoverPage(page, meta)
      .catch(() => null)
      .finally(() => {
        this.pendingAdoptions.delete(page);
      });
    this.pendingAdoptions.set(page, promise);
    return promise;
  }

  private createPageEntry(input: {
    id: number;
    page: Page;
    context: BrowserContext;
    meta: PageDiscoveryMeta;
    frontend: Frontend;
    viewport: Viewport;
    device?: string | null;
    deviceProfile?: DeviceProfile | null;
  }): McpPage {
    const { meta } = input;
    return new McpPage({
      id: input.id,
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
        checkNavigation: (url: string) => this.checkSandboxUrl(url, input.page),
      } : {}),
      electronApp: meta.electronApp,
      allocateSnapshotId: this.allocateSnapshotId,
      onClose: () => this.handlePageClosed(input.id),
      ...this.pageDiscoveryHooks(meta),
    });
  }

  private async discoverPage(page: Page, meta: PageDiscoveryMeta): Promise<McpPage | null> {
    if (this.closing || this.closed || this.dismissedPages.has(page) || page.isClosed()) return null;
    const existing = this.registry.findByPlaywrightPage(page);
    if (existing) return existing;
    if (!/^https?:\/\//i.test(page.url())) {
      if (meta.target === 'electron' && typeof page.waitForURL === 'function') {
        await page.waitForURL(/^https?:\/\//i, { timeout: 3000 }).catch(() => undefined);
      }
      if (!/^https?:\/\//i.test(page.url())) return null;
    }
    if (this.closing || this.closed || this.dismissedPages.has(page) || page.isClosed()) return null;
    if (meta.target === 'browser') {
      const opener = await page.opener?.().catch(() => null);
      if (this.closing || this.closed || page.isClosed()) return null;
      const owner = opener && this.sandboxOwners.get(opener);
      if (owner) this.sandboxOwners.set(page, owner);
      else this.rememberSandbox(page, page.url());
      if (this.config.sandboxOnly && !this.isSandboxUrl(page.url(), page)) {
        // 受限会话不登记其他内核的弹出页，也不让它脱离管理留在 Chrome 中。
        await page.close().catch(() => undefined);
        return null;
      }
    }
    const existingLater = this.registry.findByPlaywrightPage(page);
    if (existingLater) return existingLater;

    let context: BrowserContext;
    try {
      context = page.context();
    } catch {
      return null;
    }
    const frontend = detectFrontendFromUrl(page.url()) ?? (meta.target === 'electron' ? 'app' : 'desktop');
    const id = this.nextPageId;
    this.nextPageId += 1;
    const entry = this.createPageEntry({
      id,
      page,
      context,
      meta,
      frontend,
      viewport: viewportFor(frontend),
    });
    this.registry.register(entry);
    // 自动发现不抢占当前选中页；只有此前没有任何页面时才设为选中。
    if (this.registry.selectedId === null) this.registry.select(id);
    this.initializingPages.add(id);
    const setup = (async () => {
      try {
        await entry.initialize();
        await entry.maybeWaitForReady(READY_TIMEOUT_MS);
        if (page.isClosed() || !this.registry.has(id)) {
          throw new UserError(`页面 ${id} 已关闭`, 'PAGE_CLOSED');
        }
        entry.viewport = await entry.readActualViewport();
      } catch (cause) {
        this.disposePageQueue(id, new UserError(`页面 ${id} 已关闭`, 'PAGE_CLOSED'));
        this.registry.unregister(id);
        await entry.dispose().catch(() => undefined);
        if (meta.target === 'browser') await this.releaseContextIfUnused(meta.contextKey);
        throw cause;
      } finally {
        this.initializingPages.delete(id);
      }
    })();
    entry.setSetupPromise(setup);
    return entry;
  }

  private handleBrowserDisconnected(): void {
    this.handleTargetDisconnected('browser');
  }

  private handleElectronDisconnected(): void {
    this.electronOrigin = null;
    this.handleTargetDisconnected('electron');
  }

  private async releaseContextIfUnused(contextKey: string): Promise<void> {
    if (contextKey === '__default__') return;
    const stillUsed = this.registry.list().some((entry) => entry.contextKey === contextKey);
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
    const id = this.nextPageId;
    this.nextPageId += 1;
    const meta: PageDiscoveryMeta = {
      target: 'electron',
      contextKey: '__electron__',
      electronMode: conn.mode,
      electronApp: conn.mode === 'launch' ? conn.app : null,
    };
    const entry = this.createPageEntry({
      id,
      page,
      context: page.context(),
      meta,
      frontend: 'app',
      viewport: viewportFor('desktop'),
    });
    this.registry.register(entry);
    this.initializingPages.add(id);
    try {
      await entry.initialize();
      await entry.maybeWaitForReady(timeout);
      entry.viewport = await entry.readActualViewport();
      if (page.isClosed() || !this.registry.has(id)) {
        throw new UserError(`页面 ${id} 已关闭`, 'PAGE_CLOSED');
      }
    } catch (cause) {
      this.registry.unregister(id);
      await entry.dispose().catch(() => undefined);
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
      this.registry.restoreSelection(previousSelected);
      throw cause;
    }
  }

  private rememberKernelOrigin(pageUrl: string, conn: ElectronConnection): string | null {
    try {
      const origin = new URL(pageUrl).origin;
      if (!origin || origin === 'null') return null;
      this.electronOrigin = origin;
      if (!this.sandboxManager.list().length) this.usedSandbox = false;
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
    this.watchElectronConnection(conn);
    const chosen = await this.adoptElectronWindows(conn, timeout);
    if (args.theme || args.density) {
      await chosen.applyInitialAppearance(args.theme ?? null, args.density ?? null);
    }
    if (viewport) await chosen.applyViewport(viewport);
    this.registry.select(chosen.id);
    this.rememberKernelOrigin(chosen.url, conn);
    return await chosen.info(true);
  }

  /** 显式启动/连接真实桌面客户端（幂等 attach 优先，不可达时 launch），返回主窗口与真实内核地址。 */
  async launchClient(
    args: { workspace?: string | undefined; timeout?: number | undefined } = {}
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
    this.watchElectronConnection(conn);
    const chosen = await this.adoptElectronWindows(conn, timeout);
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
    this.usedSandbox = true;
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
      defaultTarget: this.usedSandbox || this.config.sandboxOnly ? 'browser' : this.config.target,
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
    const url = explicitUrl ?? frontendUrl(frontend, this.defaultBrowserUrl(frontend), {
      allowInsecure: this.config.allowInsecure, port: this.config.port,
    });
    if (this.config.sandboxOnly) this.checkSandboxUrl(url);
    const { context, key } = await this.browserManager.getContext(args.isolatedContext ?? null);
    const browserMeta: PageDiscoveryMeta = {
      target: 'browser',
      contextKey: key,
      electronMode: null,
      electronApp: null,
    };
    this.watchContext(context, browserMeta);
    const page = await context.newPage().catch(async (cause: unknown) => {
      await this.releaseContextIfUnused(key);
      throw cause;
    });
    this.rememberSandbox(page, url);
    const id = this.nextPageId;
    this.nextPageId += 1;
    const entry = this.createPageEntry({
      id,
      page,
      context,
      meta: browserMeta,
      frontend,
      viewport,
      device: deviceName,
      deviceProfile: profile,
    });
    const previousSelected = this.registry.selectedId;
    this.registry.register(entry);
    this.registry.select(id);
    this.initializingPages.add(id);
    try {
      await entry.initialize();
      // 直接使用导航响应，避免预探测消耗一次性 URL 或额外占用超时。
      const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
      if (this.config.sandboxOnly) this.checkSandboxUrl(page.url(), page);
      if (response && response.status() >= 500) {
        throw new EnvironmentError('思源服务返回 HTTP ' + response.status(), 'SIYUAN_SERVER_UNAVAILABLE');
      }
      await entry.maybeWaitForReady(timeout);
      await entry.applyInitialAppearance(args.theme ?? null, args.density ?? null);
      if (page.isClosed() || !this.registry.has(id)) {
        throw new UserError(`页面 ${id} 已关闭`, 'PAGE_CLOSED');
      }
    } catch (cause) {
      this.registry.unregister(id);
      this.registry.restoreSelection(previousSelected);
      await entry.dispose().catch(() => undefined);
      await page.close().catch(() => undefined);
      await this.releaseContextIfUnused(key);
      if (cause instanceof UserError || cause instanceof EnvironmentError) throw cause;
      if (/net::ERR_(?:CONNECTION_|ADDRESS_|NAME_NOT_RESOLVED|UNSAFE_PORT|EMPTY_RESPONSE|TIMED_OUT|PROXY_CONNECTION_)/.test(describeError(cause))) {
        throw new EnvironmentError('无法连接思源服务，请检查 url 或先调用 launch_client / sandbox_start。' +
          describeError(cause), 'SIYUAN_SERVER_UNAVAILABLE');
      }
      throw new UserError(`打开页面失败：${describeError(cause)}`, 'NAVIGATION_ERROR');
    } finally {
      this.initializingPages.delete(id);
    }
    return entry.info(true);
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

  private defaultBrowserUrl(frontend: Frontend): string | null {
    const active = this.sandboxManager.list();
    if (active.length > 1 || (active.length === 1 && this.electronOrigin)) {
      throw new UserError('有多个内核，请显式指定 url', 'AMBIGUOUS_KERNEL');
    }
    if (active.length) return active[0]!.kernelUrl + '/stage/build/' + frontend + '/';
    if (this.usedSandbox || this.config.sandboxOnly) {
      throw new UserError('当前没有运行中的沙盒，请先调用 sandbox_start', 'SANDBOX_NOT_RUNNING');
    }
    return this.config.url ?? (this.electronOrigin ? this.electronOrigin + '/stage/build/' + frontend + '/' : null);
  }

  private sandboxForUrl(url: string): SandboxInfo | undefined {
    const origin = URL.parse(url)?.origin;
    return this.sandboxManager.list().find((item) => item.kernelUrl === origin);
  }

  private isSandboxUrl(url: string, page?: Page): boolean {
    const sandbox = this.sandboxForUrl(url);
    return !!sandbox && (!page || this.sandboxOwners.get(page) === sandbox.sandboxId);
  }

  private checkSandboxUrl(url: string, page?: Page): void {
    if (!this.isSandboxUrl(url, page)) {
      throw new UserError('请使用当前沙盒返回的 frontendUrl', 'SANDBOX_ONLY');
    }
  }

  private rememberSandbox(page: Page, url: string): void {
    const sandbox = this.sandboxForUrl(url);
    if (sandbox) this.sandboxOwners.set(page, sandbox.sandboxId);
  }

  private async closeSandboxPages(sandboxId: string): Promise<void> {
    const pages = this.registry.list().filter((entry) => this.sandboxOwners.get(entry.page) === sandboxId);
    await Promise.all(pages.map((entry) => this.destroyBrowserPage(entry)));
  }

  async closePage(pageId: number): Promise<{ closed: number; remaining: number[] }> {
    const entry = this.getPage(pageId);
    if (!entry.closesUnderlyingPage) {
      // electron：只解除 MCP 跟踪，不关闭桌面窗口；解除前清掉 pending 弹窗避免残留模态框。
      await entry.dialogCollector.dismissAllPending().catch(() => undefined);
      this.dismissedPages.add(entry.page);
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
    for (const dispose of this.discoveryDisposers) {
      try {
        dispose();
      } catch {
        // 连接已断开时 off 可能失败，忽略。
      }
    }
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
      this.electronOrigin = null;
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
