/**
 * MCP 上下文：参考 Chrome DevTools MCP 的 McpContext，集中管理浏览器/思源桌面连接、
 * 隔离上下文、页面注册表、选中页与任务调度；页面自身状态与操作委托给 McpPage。
 */
import {
  _electron as electron,
  chromium,
  type Browser,
  type BrowserContext,
  type ElectronApplication,
  type Page,
} from 'playwright-core';
import {
  buildElectronLaunchArgs,
  findFreePort,
  findRunningSiyuanProcess,
  resolveElectronExecutable,
} from './config/electron.ts';
import { deviceNameFor, deviceProfile } from './config/device.ts';
import { ServerConfig } from './config/ServerConfig.ts';
import { resolveTargetChoice } from './config/target.ts';
import { frontendUrl, frontendUrlFromAppUrl, isSiyuanAppUrl, validateUrl, type Frontend } from './config/url.ts';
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

type ElectronConnection =
  | {
      mode: 'launch';
      app: ElectronApplication;
      executablePath: string;
    }
  | {
      mode: 'attach';
      browser: Browser;
      endpoint: string;
    };

const READY_TIMEOUT_MS = 20_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

export class McpContext {
  private browser: Browser | null = null;
  private browserPromise: Promise<Browser> | null = null;
  private electron: ElectronConnection | null = null;
  private electronPromise: Promise<ElectronConnection> | null = null;
  private contexts = new Map<string, BrowserContext>();
  private pages = new Map<number, McpPage>();
  private nextPageId = 1;
  private selectedPageId: number | null = null;
  private readonly taskRunner = new TaskRunner();
  private readonly config: ServerConfig;
  private readonly log: (message: string) => void;

  constructor(
    config: ServerConfig = ServerConfig.create({ env: process.env }),
    log: (message: string) => void = () => undefined
  ) {
    this.config = config;
    this.log = log;
  }

  private async ensureBrowser(): Promise<Browser> {
    if (this.browser && this.browser.isConnected()) return this.browser;
    if (this.browserPromise) return this.browserPromise;
    const headless = this.config.headless;
    const channel = this.config.browserChannel;
    this.log(`Launching Chrome (channel=${channel}, headless=${headless})`);
    this.browserPromise = chromium
      .launch({ channel, headless })
      .then((browser) => {
        this.browser = browser;
        this.log(`Chrome launched (channel=${channel})`);
        browser.on('disconnected', () => {
          this.browser = null;
          this.browserPromise = null;
          this.contexts.clear();
          this.pages.clear();
          this.selectedPageId = null;
        });
        return browser;
      })
      .catch((cause: unknown) => {
        this.browserPromise = null;
        this.log(`Chrome launch failed: ${describeError(cause)}`);
        throw new EnvironmentError(
          `无法启动 Chrome（channel=${channel}）：${describeError(cause)}；确认已安装 Chrome，或设置 --browser-channel / SIYUAN_DEVTOOLS_BROWSER_CHANNEL`,
          'BROWSER_LAUNCH_FAILED'
        );
      });
    return this.browserPromise;
  }

  private async getContext(name: string | null): Promise<{ context: BrowserContext; key: string }> {
    const key = name ?? '__default__';
    const existing = this.contexts.get(key);
    if (existing) return { context: existing, key };
    const browser = await this.ensureBrowser();
    const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: 'zh-CN' });
    this.contexts.set(key, context);
    return { context, key };
  }

  private electronPagesList(conn: ElectronConnection): Page[] {
    if (conn.mode === 'launch') return conn.app.windows();
    const pages: Page[] = [];
    for (const context of conn.browser.contexts()) {
      for (const page of context.pages()) pages.push(page);
    }
    return pages;
  }

  private async waitForElectronAppPage(conn: ElectronConnection, timeout: number): Promise<Page[]> {
    const deadline = Date.now() + timeout;
    for (;;) {
      const appPages = this.electronPagesList(conn).filter(
        (page) => !page.isClosed() && isSiyuanAppUrl(page.url())
      );
      if (appPages.length > 0) return appPages;
      if (Date.now() >= deadline) return [];
      await delay(200);
    }
  }

  private clearElectron(conn: ElectronConnection): void {
    if (this.electron !== conn) return;
    this.electron = null;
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

  private async attachElectron(
    endpoint: { url: string; explicit: boolean },
    timeout: number
  ): Promise<ElectronConnection | null> {
    let browser: Browser;
    try {
      browser = await chromium.connectOverCDP(endpoint.url, {
        timeout: Math.min(Math.max(timeout, 2_000), 10_000),
      });
    } catch (cause) {
      if (endpoint.explicit) {
        throw new EnvironmentError(
          `无法连接桌面客户端调试端口 ${endpoint.url}：${describeError(cause)}`,
          'ELECTRON_ATTACH_FAILED'
        );
      }
      return null;
    }
    const conn: ElectronConnection = { mode: 'attach', browser, endpoint: endpoint.url };
    const wait = endpoint.explicit ? Math.min(timeout, 5_000) : Math.min(timeout, 1_500);
    const pages = await this.waitForElectronAppPage(conn, wait);
    if (pages.length === 0) {
      await browser.close().catch(() => undefined);
      if (endpoint.explicit) {
        throw new EnvironmentError(
          `调试地址 ${endpoint.url} 上没有找到 SiYuan 桌面窗口（/stage/build/app/）`,
          'ELECTRON_ATTACH_FAILED'
        );
      }
      return null;
    }
    browser.on('disconnected', () => this.clearElectron(conn));
    return conn;
  }

  private async launchElectron(workspace: string | undefined, timeout: number): Promise<ElectronConnection> {
    const executablePath = resolveElectronExecutable({
      ...(this.config.electronExecutablePath ? { executablePath: this.config.electronExecutablePath } : {}),
    });
    const port = await findFreePort().catch(() => 0);
    // 未显式指定工作空间时不传 --workspace，让思源复用其上次使用的工作空间与配置。
    const args = buildElectronLaunchArgs({
      ...(workspace === undefined ? {} : { workspace }),
      ...(port ? { port } : {}),
    });
    this.log(`Launching SiYuan desktop: ${executablePath} ${args.join(' ')}`);
    let app: ElectronApplication;
    try {
      app = await electron.launch({ executablePath, args, timeout: Math.max(timeout, 1_000) });
    } catch (cause) {
      const detail = `${describeError(cause)} ${String((cause as { log?: unknown } | null)?.log ?? '')}`;
      if (/single instance/i.test(detail)) {
        this.log('Electron launch blocked by single-instance lock');
        throw new EnvironmentError(
          '已有 SiYuan 桌面客户端占用单实例锁，无法再启动第二个实例。请用 SiYuan --remote-debugging-port=9222 重启现有客户端，或关闭它后重试，或改用 target:"browser"。',
          'ELECTRON_ATTACH_REQUIRED'
        );
      }
      this.log(`Electron launch failed: ${describeError(cause)}`);
      throw new EnvironmentError(`启动 SiYuan 桌面客户端失败：${describeError(cause)}`, 'ELECTRON_LAUNCH_FAILED');
    }
    const conn: ElectronConnection = { mode: 'launch', app, executablePath };
    const pages = await this.waitForElectronAppPage(conn, timeout);
    if (pages.length === 0) {
      await app.close().catch(() => undefined);
      throw new EnvironmentError(
        'SiYuan 桌面客户端已启动，但未出现 /stage/build/app/ 主窗口；若是首次运行，请先打开思源选择工作空间，或通过 workspace 参数指定工作空间',
        'ELECTRON_LAUNCH_FAILED'
      );
    }
    app.on('close', () => this.clearElectron(conn));
    return conn;
  }

  private async ensureElectron(workspace: string | undefined, timeout: number): Promise<ElectronConnection> {
    if (this.electron) return this.electron;
    if (this.electronPromise) return this.electronPromise;
    this.electronPromise = (async () => {
      const endpoint = this.config.electronEndpoint;
      const attached = await this.attachElectron(endpoint, timeout);
      if (attached) {
        this.electron = attached;
        return attached;
      }
      if (findRunningSiyuanProcess()) {
        throw new EnvironmentError(
          '检测到 SiYuan 桌面客户端正在运行，但它没有开启远程调试端口。请用 SiYuan --remote-debugging-port=9222 重启客户端，或关闭它后让 MCP 启动桌面客户端，或改用 target:"browser"。',
          'ELECTRON_ATTACH_REQUIRED'
        );
      }
      const effectiveWorkspace = workspace ?? this.config.workspace ?? undefined;
      const launched = await this.launchElectron(effectiveWorkspace, timeout);
      this.electron = launched;
      return launched;
    })().finally(() => {
      this.electronPromise = null;
    });
    return this.electronPromise;
  }

  private async isUrlReachable(url: string, timeoutMs = 2_000): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, { method: 'GET', redirect: 'manual', signal: controller.signal });
      await response.body?.cancel().catch(() => undefined);
      return response.status >= 200 && response.status < 500;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * browser 模式默认要连本地思源内核；没有内核时自动拉起（或复用）桌面客户端。
   * 显式 url 或 SIYUAN_PORT 视为用户指定目标，失败时不擅自另起客户端。
   */
  private async resolveBrowserUrl(
    frontend: Frontend,
    explicitUrl: string | null,
    workspace: string | undefined,
    timeout: number
  ): Promise<string> {
    if (explicitUrl) {
      return frontendUrl(frontend, explicitUrl, { allowInsecure: this.config.allowInsecure });
    }
    const defaultUrl = frontendUrl(frontend, null, {
      port: this.config.port,
      allowInsecure: this.config.allowInsecure,
    });
    if (await this.isUrlReachable(defaultUrl)) return defaultUrl;
    if (this.config.portExplicit) {
      throw new EnvironmentError(
        `无法连接思源内核 ${defaultUrl}；请先启动思源客户端，或移除 --port / SIYUAN_PORT 让 MCP 自动拉起桌面客户端`,
        'SIYUAN_SERVER_UNAVAILABLE'
      );
    }
    const conn = await this.ensureElectron(workspace, timeout);
    const appPages = await this.waitForElectronAppPage(conn, timeout);
    if (await this.isUrlReachable(defaultUrl)) return defaultUrl;
    for (const appPage of appPages) {
      const candidate = frontendUrlFromAppUrl(frontend, appPage.url());
      if (candidate && (await this.isUrlReachable(candidate))) return candidate;
    }
    throw new EnvironmentError(
      '已启动思源桌面客户端，但无法访问其前端服务；请确认思源能正常打开工作空间',
      'SIYUAN_SERVER_UNAVAILABLE'
    );
  }

  private async applyPageViewport(entry: McpPage, viewport: Viewport): Promise<Viewport> {
    if (entry.target === 'electron') {
      const conn = this.electron;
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
    const conn = await this.ensureElectron(args.workspace, timeout);
    const appPages = await this.waitForElectronAppPage(conn, timeout);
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
    return this.taskRunner.runPage(pageId, () => fn(this.getEntry(pageId)));
  }

  async listPages(): Promise<PageInfo[]> {
    return this.taskRunner.runGlobal(async () => {
      const result: PageInfo[] = [];
      for (const entry of this.pages.values()) result.push(await entry.info(this.selectedPageId === entry.id));
      return result;
    });
  }

  async newPage(args: NewPageArgs): Promise<PageInfo> {
    return this.taskRunner.runGlobal(async () => {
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
      const url = await this.resolveBrowserUrl(
        frontend,
        pageExplicitUrl,
        args.workspace ?? this.config.workspace ?? undefined,
        timeout
      );
      const { context, key } = await this.getContext(args.isolatedContext ?? null);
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
    });
  }

  async selectPage(pageId: number, bringToFront = false): Promise<PageInfo> {
    return this.taskRunner.runGlobal(async () => {
      const entry = this.getEntry(pageId);
      this.selectedPageId = pageId;
      if (bringToFront) {
        if (entry.target === 'electron' && this.electron?.mode === 'launch') {
          try {
            await this.electron.app.evaluate(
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
    });
  }

  async closePage(pageId: number): Promise<{ closed: number; remaining: number[] }> {
    return this.taskRunner.runGlobal(async () => {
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
          this.contexts.delete(entry.contextKey);
          await entry.context.close().catch(() => undefined);
        }
      }
      return { closed: pageId, remaining: [...this.pages.keys()] };
    });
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
        for (const context of this.contexts.values()) await context.close().catch(() => undefined);
        this.contexts.clear();
        this.selectedPageId = null;
        const conn = this.electron;
        this.electron = null;
        this.electronPromise = null;
        if (conn) {
          if (conn.mode === 'launch') {
            await Promise.race([conn.app.close().catch(() => undefined), delay(5_000)]);
          } else {
            await conn.browser.close().catch(() => undefined);
          }
        }
        if (this.browser) {
          const browser = this.browser;
          this.browser = null;
          this.browserPromise = null;
          await browser.close().catch(() => undefined);
        }
      })
      .catch(() => undefined);
  }
}