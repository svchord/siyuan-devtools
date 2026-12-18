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
import type { Density, ThemeMode } from './PageScripts.ts';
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
import { TaskRunner } from './utils/TaskRunner.ts';

const READY_TIMEOUT_MS = 20_000;

export class McpContext {
  readonly config: ServerConfig;
  private readonly browserManager: BrowserManager;
  private readonly pages = new Map<number, McpPage>();
  private nextPageId = 1;
  private selectedPageId: number | null = null;
  private readonly taskRunner = new TaskRunner();

  constructor(
    config: ServerConfig = ServerConfig.create({ env: process.env }),
    log: (message: string) => void = () => undefined
  ) {
    this.config = config;
    this.browserManager = new BrowserManager(config, log, {
      onBrowserDisconnected: () => this.handleBrowserDisconnected(),
      onElectronDisconnected: () => this.handleElectronDisconnected(),
    });
  }

  private handleBrowserDisconnected(): void {
    for (const [id, entry] of [...this.pages]) {
      if (entry.target !== 'browser') continue;
      void entry.dispose();
      this.pages.delete(id);
    }
    if (this.selectedPageId !== null && !this.pages.has(this.selectedPageId)) {
      this.selectedPageId = this.pages.keys().next().value ?? null;
    }
  }

  private handleElectronDisconnected(): void {
    for (const [id, entry] of [...this.pages]) {
      if (entry.target === 'electron') {
        void entry.dispose();
        this.pages.delete(id);
      }
    }
    if (this.selectedPageId !== null && !this.pages.has(this.selectedPageId)) {
      this.selectedPageId = this.pages.keys().next().value ?? null;
    }
  }

  /** 由 ToolHandler 调用：进入全局任务队列（可响应取消信号）。 */
  runGlobalTask<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.taskRunner.runGlobal(fn, signal);
  }

  /** 由 ToolHandler 调用：进入指定页面的串行队列（可响应取消信号）。 */
  runPageTask<T>(pageId: number, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.taskRunner.runPage(pageId, fn, signal);
  }

  private async applyPageViewport(entry: McpPage, viewport: Viewport): Promise<Viewport> {
    if (entry.target === 'electron') {
      const conn = this.browserManager.electronConnection;
      if (conn?.mode === 'launch') {
        try {
          await conn.app.evaluate(
            async (electronModule: any, payload: { url: string; width: number; height: number }) => {
              const { BrowserWindow } = electronModule;
              const windows = BrowserWindow.getAllWindows();
              const target = windows.find(
                (win: any) => typeof win.webContents?.getURL === 'function' && win.webContents.getURL() === payload.url
              );
              if (target) {
                if (target.isMaximized()) target.unmaximize();
                target.setContentSize(payload.width, payload.height);
              }
            },
            { url: entry.page.url(), width: viewport.width, height: viewport.height }
          );
        } catch {
          await entry.setViewportSize(viewport);
        }
      } else if (conn?.mode === 'attach') {
        await entry.applyAttachViewport(viewport);
      } else {
        await entry.setViewportSize(viewport);
      }
      await entry.settle();
      entry.viewport = await entry.readActualViewport();
      return entry.viewport;
    }
    return entry.applyBrowserViewport(viewport);
  }

  private async adoptElectronPage(
    page: Page,
    conn: ElectronConnection,
    options: { theme: ThemeMode | null; density: Density | null; timeout: number }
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
    });
    const previousSelected = this.selectedPageId;
    this.selectedPageId = id;
    this.pages.set(id, entry);
    try {
      await entry.initializeElectronFocus();
      await entry.maybeWaitForReady(options.timeout);
      entry.viewport = await entry.readActualViewport();
      await entry.applyInitialAppearance(options.theme, options.density);
    } catch (cause) {
      this.pages.delete(id);
      this.selectedPageId = previousSelected;
      await entry.dispose();
      throw cause;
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
      throw new EnvironmentError('没有找到桌面客户端主窗口（/stage/build/app/）', 'ELECTRON_LAUNCH_FAILED');
    }
    const newlyAdopted: McpPage[] = [];
    for (const page of appPages) {
      const existing = [...this.pages.values()].find((item) => item.page === page);
      if (existing) continue;
      const entry = await this.adoptElectronPage(page, conn, {
        theme: args.theme ?? null,
        density: args.density ?? null,
        timeout,
      });
      newlyAdopted.push(entry);
    }
    const electronEntries = [...this.pages.values()].filter((item) => item.target === 'electron');
    if (electronEntries.length === 0) {
      throw new EnvironmentError('没有可跟踪的桌面客户端窗口', 'ELECTRON_LAUNCH_FAILED');
    }
    let chosen = newlyAdopted[0];
    if (!chosen) {
      chosen = electronEntries.find((item) => item.id === this.selectedPageId) ?? electronEntries[0]!;
      if (args.theme || args.density) {
        await chosen.applyInitialAppearance(args.theme ?? null, args.density ?? null);
      }
    }
    this.selectedPageId = chosen.id;
    if (viewport) await this.applyPageViewport(chosen, viewport);
    return chosen.info(this.selectedPageId === chosen.id);
  }

  private getEntry(pageId: number): McpPage {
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
    const result: PageInfo[] = [];
    for (const entry of this.pages.values()) result.push(await entry.info(this.selectedPageId === entry.id));
    return result;
  }

  async newPage(args: NewPageArgs): Promise<PageInfo> {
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
      });
      const previousSelected = this.selectedPageId;
      this.pages.set(id, entry);
      this.selectedPageId = id;
      try {
        await entry.initializeBrowser();
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
        await entry.maybeWaitForReady(timeout);
        await entry.applyInitialAppearance(args.theme ?? null, args.density ?? null);
      } catch (cause) {
        this.pages.delete(id);
        if (this.selectedPageId === id) this.selectedPageId = previousSelected;
        await entry.dispose();
        await page.close().catch(() => undefined);
        if (cause instanceof UserError) throw cause;
        throw new UserError(`打开页面失败：${describeError(cause)}`, 'NAVIGATION_ERROR');
      }
      return entry.info(this.selectedPageId === entry.id);
  }

  async selectPage(pageId: number, bringToFront = false): Promise<PageInfo> {
    const entry = this.getEntry(pageId);
    this.selectedPageId = pageId;
    if (bringToFront) {
      const conn = this.browserManager.electronConnection;
      if (entry.target === 'electron' && conn?.mode === 'launch') {
        try {
          await conn.app.evaluate(
            async (electronModule: any, url: string) => {
              const target = electronModule.BrowserWindow.getAllWindows().find(
                (win: any) => typeof win.webContents?.getURL === 'function' && win.webContents.getURL() === url
              );
              if (target) {
                target.show();
                target.focus();
              }
            },
            entry.page.url()
          );
        } catch {
          await entry.page.bringToFront();
        }
      } else {
        await entry.page.bringToFront();
      }
    }
    return entry.info(true);
  }

  async closePage(pageId: number): Promise<{ closed: number; remaining: number[] }> {
    const entry = this.getEntry(pageId);
    if (entry.target === 'electron') {
      await entry.dispose();
      this.pages.delete(pageId);
      if (this.selectedPageId === pageId) {
        const next = this.pages.values().next().value as McpPage | undefined;
        this.selectedPageId = next?.id ?? null;
      }
      return { closed: pageId, remaining: [...this.pages.keys()] };
    }
    if (this.pages.size <= 1) {
      throw new UserError('不能关闭最后一个页面；直接结束 MCP 会话或新建页面后再关', 'LAST_PAGE');
    }
    this.pages.delete(pageId);
    if (this.selectedPageId === pageId) {
      const next = this.pages.values().next().value as McpPage | undefined;
      this.selectedPageId = next?.id ?? null;
    }
    await entry.dispose();
    await entry.page.close().catch(() => undefined);
    if (entry.contextKey !== '__default__') {
      const stillUsed = [...this.pages.values()].some((item) => item.contextKey === entry.contextKey);
      if (!stillUsed) {
        await this.browserManager.releaseContext(entry.contextKey);
      }
    }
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
    return this.runPage(args.pageId, (entry) =>
      entry.emulate(args, (viewport) => this.applyPageViewport(entry, viewport))
    );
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

  async close(): Promise<void> {
    await this.taskRunner
      .runGlobal(async () => {
        for (const entry of this.pages.values()) {
          await entry.dispose();
          if (entry.target === 'browser') await entry.page.close().catch(() => undefined);
        }
        this.pages.clear();
        this.selectedPageId = null;
        await this.browserManager.close();
      })
      .catch(() => undefined);
  }
}