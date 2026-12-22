/**
 * MCP 上下文：参考 Chrome DevTools MCP 的 McpContext，负责页面注册表、选中页、
 * 页面对象与任务调度；浏览器/桌面客户端连接生命周期委托给 BrowserManager。
 */
import type { Page } from 'playwright-core';
import { BrowserManager, type ElectronConnection } from './BrowserManager.ts';
import { deviceNameFor, deviceProfile } from './config/device.ts';
import { ServerConfig } from './config/ServerConfig.ts';
import { resolveTargetChoice } from './config/target.ts';
import { validateUrl } from './config/url.ts';
import { parseViewport, validateViewport, viewportFor, type Viewport } from './config/viewport.ts';
import { McpPage } from './McpPage.ts';
import type {
  ClickArgs,
  ConsoleArgs,
  CssStylesArgs,
  DragArgs,
  EmulateArgs,
  EvaluateScriptArgs,
  FillArgs,
  HoverArgs,
  NavigateArgs,
  NewPageArgs,
  PageInfo,
  PressKeyArgs,
  ScreenshotArgs,
  ScreenshotResult,
  SnapshotArgs,
  WaitForArgs,
} from './types.ts';
import { EnvironmentError, UserError, describeError } from './utils/errors.ts';
import { TaskRunner, type TaskGuard, type TaskQueue } from './utils/TaskRunner.ts';
import { PathPolicy } from './utils/path-policy.ts';

const READY_TIMEOUT_MS = 20_000;

export class McpContext {
  readonly config: ServerConfig;
  private readonly browserManager: BrowserManager;
  private readonly pages = new Map<number, McpPage>();
  private nextPageId = 1;
  private nextSnapshotId = 1;
  private selectedPageId: number | null = null;
  private readonly initializingPages = new Set<number>();
  private readonly taskRunner = new TaskRunner();
  private readonly pathPolicy: PathPolicy;
  private closing = false;
  private closed = false;
  private closePromise: Promise<void> | null = null;
  /** 上下文队列：与所有页面队列相关（互斥），生命周期/注册表操作走这里。 */
  readonly taskQueue: TaskQueue;
  private readonly pageTaskQueues = new Map<number, TaskQueue>();

  constructor(
    config: ServerConfig = ServerConfig.create({ env: process.env }),
    log: (message: string) => void = () => undefined,
    browserManager?: BrowserManager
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
  }

  private assertOpen(): void {
    if (this.closing || this.closed) {
      throw new UserError('MCP 上下文已关闭', 'CONTEXT_CLOSED');
    }
  }

  private allocateSnapshotId = (): number => this.nextSnapshotId++;

  private handleBrowserDisconnected(): void {
    for (const [id, entry] of [...this.pages]) {
      if (entry.target !== 'browser') continue;
      this.disposePageQueue(id, new UserError(`页面 ${id} 的连接已断开`, 'PAGE_CLOSED'));
      void entry.dispose().catch(() => undefined);
      this.pages.delete(id);
    }
    if (this.selectedPageId !== null && !this.pages.has(this.selectedPageId)) {
      this.selectedPageId = this.pages.keys().next().value ?? null;
    }
  }

  private handleElectronDisconnected(): void {
    for (const [id, entry] of [...this.pages]) {
      if (entry.target === 'electron') {
        this.disposePageQueue(id, new UserError(`页面 ${id} 的连接已断开`, 'PAGE_CLOSED'));
        void entry.dispose().catch(() => undefined);
        this.pages.delete(id);
      }
    }
    if (this.selectedPageId !== null && !this.pages.has(this.selectedPageId)) {
      this.selectedPageId = this.pages.keys().next().value ?? null;
    }
  }

  private async releaseContextIfUnused(contextKey: string): Promise<void> {
    if (contextKey === '__default__') return;
    const stillUsed = [...this.pages.values()].some((entry) => entry.contextKey === contextKey);
    if (!stillUsed) await this.browserManager.releaseContext(contextKey);
  }

  private handlePageClosed(pageId: number): void {
    if (this.initializingPages.has(pageId)) return;
    const entry = this.pages.get(pageId);
    if (!entry) return;
    this.disposePageQueue(pageId, new UserError(`页面 ${pageId} 已关闭`, 'PAGE_CLOSED'));
    this.pages.delete(pageId);
    if (this.selectedPageId === pageId) {
      this.selectedPageId = this.pages.keys().next().value ?? null;
    }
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
    return this.selectedPageId;
  }

  /**
   * 页面级任务队列：每个页面一个，与上下文队列相关、与其它页面队列无关（可并行）。
   * 页面还不存在时退回上下文队列，让 handler 返回 PAGE_NOT_FOUND 而不是新建一个孤儿队列。
   */
  pageTaskQueue(pageId: number): TaskQueue {
    const existing = this.pageTaskQueues.get(pageId);
    if (existing) return existing;
    if (!this.pages.has(pageId)) return this.taskQueue;
    const queue = this.taskRunner.createQueue(this.taskQueue);
    this.pageTaskQueues.set(pageId, queue);
    return queue;
  }

  /** 页面关闭 / 断线时拒绝还在等待的页面任务（当前正在跑的任务继续持有队列直到结束）。 */
  private disposePageQueue(pageId: number, reason: Error): void {
    this.pageTaskQueues.get(pageId)?.dispose(reason);
    this.pageTaskQueues.delete(pageId);
  }

  private async applyPageViewport(entry: McpPage, viewport: Viewport): Promise<Viewport> {
    return await entry.applyViewport(viewport);
  }

  private async adoptElectronPage(
    page: Page,
    conn: ElectronConnection,
    timeout: number
  ): Promise<McpPage> {
    const id = this.nextPageId;
    this.nextPageId += 1;
    const entry = new McpPage({
      id,
      page,
      context: page.context(),
      contextKey: '__electron__',
      target: 'electron',
      electronMode: conn.mode,
      frontend: 'app',
      viewport: { ...viewportFor('desktop') },
      device: null,
      deviceProfile: null,
      theme: null,
      density: null,
      allowInsecure: this.config.allowInsecure,
      pathPolicy: this.pathPolicy,
      electronApp: conn.mode === 'launch' ? conn.app : null,
      allocateSnapshotId: this.allocateSnapshotId,
      onClose: () => this.handlePageClosed(id),
    });
    this.pages.set(id, entry);
    this.initializingPages.add(id);
    try {
      await entry.initialize();
      await entry.maybeWaitForReady(timeout);
      entry.viewport = await entry.readActualViewport();
      if (page.isClosed() || !this.pages.has(id)) {
        throw new UserError(`页面 ${id} 已关闭`, 'PAGE_CLOSED');
      }
    } catch (cause) {
      this.pages.delete(id);
      await entry.dispose().catch(() => undefined);
      throw cause;
    } finally {
      this.initializingPages.delete(id);
    }
    return entry;
  }

  private async newElectronPage(
    args: NewPageArgs,
    timeout: number,
    viewport: Viewport | undefined
  ): Promise<PageInfo> {
    const conn = await this.browserManager.ensureElectron(args.workspace, timeout);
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
    const previousSelected = this.selectedPageId;
    const newlyAdopted: McpPage[] = [];
    try {
      for (const page of appPages) {
        const existing = [...this.pages.values()].find((item) => item.page === page);
        if (existing) continue;
        const entry = await this.adoptElectronPage(page, conn, timeout);
        if (page.isClosed() || !this.pages.has(entry.id)) {
          throw new UserError(`页面 ${entry.id} 已关闭`, 'PAGE_CLOSED');
        }
        newlyAdopted.push(entry);
      }
      const electronEntries = [...this.pages.values()].filter((item) => item.target === 'electron');
      if (electronEntries.length === 0) {
        throw new EnvironmentError('没有可跟踪的桌面客户端窗口', 'ELECTRON_LAUNCH_FAILED');
      }
      let chosen = newlyAdopted[0];
      if (!chosen) {
        chosen = electronEntries.find((item) => item.id === this.selectedPageId) ?? electronEntries[0]!;
      }
      if (args.theme || args.density) {
        await chosen.applyInitialAppearance(args.theme ?? null, args.density ?? null);
      }
      if (viewport) await this.applyPageViewport(chosen, viewport);
      this.selectedPageId = chosen.id;
      return await chosen.info(this.selectedPageId === chosen.id);
    } catch (cause) {
      for (const entry of newlyAdopted.reverse()) {
        this.disposePageQueue(entry.id, new UserError(`页面 ${entry.id} 已关闭`, 'PAGE_CLOSED'));
        this.pages.delete(entry.id);
        await entry.dispose().catch(() => undefined);
      }
      this.selectedPageId =
        previousSelected !== null && this.pages.has(previousSelected)
          ? previousSelected
          : (this.pages.keys().next().value ?? null);
      throw cause;
    }
  }

  private getEntry(pageId: number): McpPage {
    this.assertOpen();
    if (!Number.isInteger(pageId)) throw new UserError(`pageId 必须是整数：${pageId}`, 'INVALID_ARGUMENT');
    const entry = this.pages.get(pageId);
    if (!entry) {
      const ids = [...this.pages.keys()].join(', ') || '(无)';
      throw new UserError(`pageId ${pageId} 不存在；当前页面: ${ids}。先调用 list_pages 或 new_page。`, 'PAGE_NOT_FOUND');
    }
    return entry;
  }

  private runPage<T>(pageId: number, fn: (entry: McpPage) => Promise<T>): Promise<T> {
    return fn(this.getEntry(pageId));
  }

  async listPages(): Promise<PageInfo[]> {
    this.assertOpen();
    const result: PageInfo[] = [];
    for (const entry of this.pages.values()) result.push(await entry.info(this.selectedPageId === entry.id));
    return result;
  }

  async newPage(args: NewPageArgs): Promise<PageInfo> {
    this.assertOpen();
    const choice = resolveTargetChoice({
      target: args.target,
      frontend: args.frontend,
      defaultTarget: this.config.target,
    });
    const { target, frontend } = choice;
    const parsedViewport = args.viewport ? parseViewport(args.viewport) : undefined;
    const deviceName = deviceNameFor(frontend, args.device ?? null);
    const profile = deviceName ? deviceProfile(deviceName) : null;
    const explicitUrl = args.url
      ? validateUrl(args.url, { allowInsecure: this.config.allowInsecure })
      : null;
    const timeout = args.timeout ?? READY_TIMEOUT_MS;

    if (target === 'electron') {
      if (frontend !== 'app') {
        throw new UserError('target=electron 只支持 app 前端；desktop/mobile 请用 target=browser', 'INVALID_ARGUMENT');
      }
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

    const pageExplicitUrl = explicitUrl ?? this.config.url;
    if (args.workspace && pageExplicitUrl) {
      throw new UserError('workspace 只用于自动拉起桌面客户端，不能与 url 同时使用', 'INVALID_ARGUMENT');
    }
    const viewport = parsedViewport ?? this.config.viewport ?? viewportFor(frontend);
    const url = await this.browserManager.resolveBrowserUrl(
      frontend,
      pageExplicitUrl,
      args.workspace ?? this.config.workspace ?? undefined,
      timeout
    );
    const { context, key } = await this.browserManager.getContext(args.isolatedContext ?? null);
    const page = await context.newPage();
    const id = this.nextPageId;
    this.nextPageId += 1;
    const entry = new McpPage({
      id,
      page,
      context,
      contextKey: key,
      target: 'browser',
      electronMode: null,
      frontend,
      viewport,
      device: deviceName,
      deviceProfile: profile,
      theme: args.theme ?? null,
      density: args.density ?? null,
      allowInsecure: this.config.allowInsecure,
      pathPolicy: this.pathPolicy,
      allocateSnapshotId: this.allocateSnapshotId,
      onClose: () => this.handlePageClosed(id),
    });
    const previousSelected = this.selectedPageId;
    this.pages.set(id, entry);
    this.selectedPageId = id;
    this.initializingPages.add(id);
    try {
      await entry.initialize();
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
      await entry.maybeWaitForReady(timeout);
      await entry.applyInitialAppearance(args.theme ?? null, args.density ?? null);
      if (page.isClosed() || !this.pages.has(id)) {
        throw new UserError(`页面 ${id} 已关闭`, 'PAGE_CLOSED');
      }
    } catch (cause) {
      this.pages.delete(id);
      if (this.selectedPageId === id) {
        this.selectedPageId =
          previousSelected !== null && this.pages.has(previousSelected)
            ? previousSelected
            : (this.pages.keys().next().value ?? null);
      }
      await entry.dispose().catch(() => undefined);
      await page.close().catch(() => undefined);
      await this.releaseContextIfUnused(key);
      if (cause instanceof UserError) throw cause;
      throw new UserError(`打开页面失败：${describeError(cause)}`, 'NAVIGATION_ERROR');
    } finally {
      this.initializingPages.delete(id);
    }
    return entry.info(this.selectedPageId === entry.id);
  }

  async selectPage(pageId: number, bringToFront = false): Promise<PageInfo> {
    const entry = this.getEntry(pageId);
    this.selectedPageId = pageId;
    if (bringToFront) await entry.bringToFront();
    return entry.info(true);
  }

  async closePage(pageId: number): Promise<{ closed: number; remaining: number[] }> {
    const entry = this.getEntry(pageId);
    if (entry.target === 'electron') {
      this.disposePageQueue(pageId, new UserError(`页面 ${pageId} 已关闭`, 'PAGE_CLOSED'));
      try {
        await entry.dispose().catch(() => undefined);
      } finally {
        this.pages.delete(pageId);
        if (this.selectedPageId === pageId) {
          const next = this.pages.values().next().value as McpPage | undefined;
          this.selectedPageId = next?.id ?? null;
        }
      }
      return { closed: pageId, remaining: [...this.pages.keys()] };
    }
    if (this.pages.size <= 1) {
      throw new UserError('不能关闭最后一个页面；直接结束 MCP 会话或新建页面后再关', 'LAST_PAGE');
    }
    this.disposePageQueue(pageId, new UserError(`页面 ${pageId} 已关闭`, 'PAGE_CLOSED'));
    this.pages.delete(pageId);
    if (this.selectedPageId === pageId) {
      const next = this.pages.values().next().value as McpPage | undefined;
      this.selectedPageId = next?.id ?? null;
    }
    await entry.dispose().catch(() => undefined);
    await entry.page.close().catch(() => undefined);
    await this.releaseContextIfUnused(entry.contextKey);
    return { closed: pageId, remaining: [...this.pages.keys()] };
  }

  async navigatePage(args: NavigateArgs): Promise<PageInfo & { navigationType: string }> {
    return this.runPage(args.pageId, async (entry) => {
      const navigationType = await entry.navigate(args);
      return { ...(await entry.info(this.selectedPageId === entry.id)), navigationType };
    });
  }

  async takeSnapshot(args: SnapshotArgs): Promise<{ text: string; count: number; truncated: boolean }> {
    return this.runPage(args.pageId, (entry) => entry.buildSnapshot(args));
  }

  async click(args: ClickArgs): Promise<Record<string, unknown>> {
    return this.runPage(args.pageId, (entry) => entry.click(args));
  }

  async hover(args: HoverArgs): Promise<Record<string, unknown>> {
    return this.runPage(args.pageId, (entry) => entry.hover(args));
  }

  async fill(args: FillArgs): Promise<Record<string, unknown>> {
    return this.runPage(args.pageId, (entry) => entry.fill(args));
  }

  async pressKey(args: PressKeyArgs): Promise<{ ok: true }> {
    return this.runPage(args.pageId, (entry) => entry.pressKey(args));
  }

  async drag(args: DragArgs): Promise<{ ok: true }> {
    return this.runPage(args.pageId, (entry) => entry.drag(args));
  }

  async getCssStyles(args: CssStylesArgs): Promise<Record<string, unknown>> {
    return this.runPage(args.pageId, (entry) => entry.getCssStyles(args));
  }

  async evaluateScript(args: EvaluateScriptArgs): Promise<{ result: unknown }> {
    return this.runPage(args.pageId, (entry) => entry.evaluateScript(args));
  }

  async takeScreenshot(args: ScreenshotArgs): Promise<ScreenshotResult> {
    return this.runPage(args.pageId, (entry) => entry.takeScreenshot(args));
  }

  async emulate(args: EmulateArgs): Promise<Record<string, unknown>> {
    return this.runPage(args.pageId, (entry) => entry.emulate(args));
  }

  async resizePage(pageId: number, width: number, height: number): Promise<Record<string, unknown>> {
    return this.runPage(pageId, async (entry) => {
      const viewport = validateViewport(width, height);
      const applied = await this.applyPageViewport(entry, viewport);
      await entry.settle();
      return { ok: true, pageId, viewport: applied };
    });
  }

  async waitFor(args: WaitForArgs): Promise<{ ok: true; matched: string | null; text: string[]; visible: boolean }> {
    return this.runPage(args.pageId, (entry) => entry.waitFor(args));
  }

  async listConsoleMessages(args: ConsoleArgs): Promise<Record<string, unknown>> {
    return this.runPage(args.pageId, (entry) => entry.listConsoleMessages(args));
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = this.#close();
    return this.closePromise;
  }

  async #close(): Promise<void> {
    const reason = new UserError('MCP 上下文已关闭', 'CONTEXT_CLOSED');
    this.taskQueue.dispose(reason);
    for (const [pageId, queue] of this.pageTaskQueues) {
      queue.dispose(new UserError(`页面 ${pageId} 已关闭`, 'PAGE_CLOSED'));
    }
    this.pageTaskQueues.clear();
    let guard: TaskGuard | null = null;
    try {
      guard = await this.taskRunner.pause();
    } catch {
      guard = null;
    }
    try {
      for (const entry of [...this.pages.values()]) {
        try {
          await entry.dispose();
        } catch {
          // 继续释放其余页面和浏览器连接。
        }
        if (entry.target === 'browser') await entry.page.close().catch(() => undefined);
      }
      this.pages.clear();
      this.initializingPages.clear();
      this.selectedPageId = null;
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
