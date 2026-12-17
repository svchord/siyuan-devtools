/**
 * 浏览器会话管理：直接使用 playwright-core 库 API，一个 MCP server 进程内
 * 持有 Browser / BrowserContext / Page，页面状态跨工具调用保留。
 */
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import {
  _electron as electron,
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type ElectronApplication,
  type ElementHandle,
  type Locator,
  type Page,
} from 'playwright-core';
import { deviceNameFor, deviceProfile, type DeviceProfile } from './device.ts';
import {
  createTempWorkspace,
  electronEndpointFromEnv,
  findFreePort,
  findRunningSiyuanProcess,
  resolveElectronExecutable,
} from './electron.ts';
import { EnvironmentError, UserError, describeError } from './errors.ts';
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
} from './scripts.ts';
import { resolveTargetChoice, type TargetKind } from './target.ts';
import { frontendUrl, isSiyuanAppUrl, isSiyuanFrontendUrl, validateUrl, type Frontend } from './url.ts';
import { isRecord } from './util.ts';
import { parseViewport, validateViewport, viewportFor, type Viewport } from './viewport.ts';

export interface Target {
  uid?: string | undefined;
  selector?: string | undefined;
}

export interface ConsoleMessage {
  type: 'log' | 'debug' | 'info' | 'error' | 'warning';
  text: string;
  url: string | null;
  line: number | null;
}

export type ElectronMode = 'launch' | 'attach';

export interface PageEntry {
  id: number;
  page: Page;
  context: BrowserContext;
  contextKey: string;
  target: TargetKind;
  electronMode: ElectronMode | null;
  frontend: Frontend;
  viewport: Viewport;
  device: string | null;
  profile: DeviceProfile | null;
  theme: ThemeMode | null;
  density: Density | null;
  createdAt: number;
  consoleMessages: ConsoleMessage[];
  /** electron attach 模式下用于 CDP 视口模拟的会话（保持原 DPR）。 */
  attachCdp: CDPSession | null;
  attachDpr: number | null;
}

export interface PageInfo {
  pageId: number;
  url: string;
  title: string;
  selected: boolean;
  target: TargetKind;
  electronMode: ElectronMode | null;
  frontend: Frontend;
  viewport: Viewport;
  device: string | null;
  theme: ThemeMode | null;
  density: Density | null;
  isolatedContext: string | null;
}

export interface NewPageArgs {
  target?: TargetKind | undefined;
  url?: string | undefined;
  frontend?: Frontend | undefined;
  viewport?: string | undefined;
  device?: string | undefined;
  theme?: ThemeMode | undefined;
  density?: Density | undefined;
  isolatedContext?: string | undefined;
  workspace?: string | undefined;
  timeout?: number | undefined;
}

export interface NavigateArgs {
  pageId: number;
  type?: 'url' | 'back' | 'forward' | 'reload' | undefined;
  url?: string | undefined;
  timeout?: number | undefined;
}

export interface ClickArgs {
  pageId: number;
  uid?: string | undefined;
  selector?: string | undefined;
  dblClick?: boolean | undefined;
  button?: 'left' | 'right' | 'middle' | undefined;
  timeout?: number | undefined;
  includeSnapshot?: boolean | undefined;
}

export interface HoverArgs {
  pageId: number;
  uid?: string | undefined;
  selector?: string | undefined;
  timeout?: number | undefined;
  includeSnapshot?: boolean | undefined;
}

export interface FillArgs {
  pageId: number;
  uid?: string | undefined;
  selector?: string | undefined;
  value: string;
  timeout?: number | undefined;
  includeSnapshot?: boolean | undefined;
}

export interface PressKeyArgs {
  pageId: number;
  key: string;
}

export interface DragArgs {
  pageId: number;
  from: Target;
  to: Target;
  timeout?: number | undefined;
}

export interface SnapshotArgs {
  pageId: number;
  selector?: string | undefined;
  verbose?: boolean | undefined;
  maxElements?: number | undefined;
}

export interface CssStylesArgs {
  pageId: number;
  uid?: string | undefined;
  selector?: string | undefined;
  computedProperties?: string[] | undefined;
  customProperties?: string[] | undefined;
  pseudo?: Pseudo | undefined;
}

export interface EvaluateScriptArgs {
  pageId: number;
  function: string;
  format?: 'function' | 'script' | undefined;
  args?: string[] | undefined;
  waitForStableDom?: boolean | undefined;
}

export interface ScreenshotArgs {
  pageId: number;
  uid?: string | undefined;
  selector?: string | undefined;
  fullPage?: boolean | undefined;
  format?: 'png' | 'jpeg' | undefined;
  quality?: number | undefined;
  filePath?: string | undefined;
  omitBackground?: boolean | undefined;
}

export interface EmulateArgs {
  pageId: number;
  viewport?: string | undefined;
  theme?: ThemeMode | undefined;
  density?: Density | undefined;
  colorScheme?: 'light' | 'dark' | 'no-preference' | undefined;
  reducedMotion?: 'reduce' | 'no-preference' | undefined;
}

export interface WaitForArgs {
  pageId: number;
  text: string[];
  visible?: boolean | undefined;
  timeout?: number | undefined;
}

export interface ConsoleArgs {
  pageId: number;
  types?: Array<'log' | 'debug' | 'info' | 'error' | 'warning'> | undefined;
  pageSize?: number | undefined;
  pageIdx?: number | undefined;
}

export interface ScreenshotResult {
  buffer: Buffer;
  mimeType: string;
  filePath: string | null;
  bytes: number;
}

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

const READY_TIMEOUT_MS = 20_000;

function parseAppearanceTheme(value: string | null): ThemeMode | null {
  return value === 'light' || value === 'dark' ? value : null;
}

function parseAppearanceDensity(value: string | null): Density | null {
  return value === 'compact' ? 'compact' : value === null ? 'default' : null;
}

type ElectronConnection =
  | {
      mode: 'launch';
      app: ElectronApplication;
      tempWorkspace: string | null;
      executablePath: string;
    }
  | {
      mode: 'attach';
      browser: Browser;
      endpoint: string;
    };

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function targetLabel(target: Target): string {
  if (target.uid) return `uid=${target.uid}`;
  if (target.selector) return `selector=${target.selector}`;
  return '(空目标)';
}

export class BrowserManager {
  private browser: Browser | null = null;
  private browserPromise: Promise<Browser> | null = null;
  private electron: ElectronConnection | null = null;
  private electronPromise: Promise<ElectronConnection> | null = null;
  private contexts = new Map<string, BrowserContext>();
  private pages = new Map<number, PageEntry>();
  private nextPageId = 1;
  private selectedPageId: number | null = null;
  private queue: Promise<void> = Promise.resolve();

  /** 串行执行浏览器操作，避免多个并发工具调用互相踩页面状态。 */
  private run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn);
    this.queue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  private async ensureBrowser(): Promise<Browser> {
    if (this.browser && this.browser.isConnected()) return this.browser;
    if (this.browserPromise) return this.browserPromise;
    const headed = process.env.SIYUAN_DEVTOOLS_HEADED === '1';
    const channel = process.env.SIYUAN_DEVTOOLS_BROWSER_CHANNEL?.trim() || 'chrome';
    this.browserPromise = chromium
      .launch({ channel, headless: !headed })
      .then((browser) => {
        this.browser = browser;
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
        throw new EnvironmentError(
          `无法启动 Chrome（channel=${channel}）：${describeError(cause)}；确认已安装 Chrome，或设置 SIYUAN_DEVTOOLS_BROWSER_CHANNEL`,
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
        if (entry.attachCdp) void entry.attachCdp.detach().catch(() => undefined);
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
    const executablePath = resolveElectronExecutable();
    const configuredWorkspace = workspace?.trim() || process.env.SIYUAN_DEVTOOLS_ELECTRON_WORKSPACE?.trim();
    let tempWorkspace: string | null = null;
    let workspaceDir: string;
    if (configuredWorkspace) {
      workspaceDir = resolve(process.cwd(), configuredWorkspace);
      mkdirSync(workspaceDir, { recursive: true });
    } else {
      tempWorkspace = createTempWorkspace(tmpdir());
      workspaceDir = tempWorkspace;
    }
    const port = await findFreePort().catch(() => 0);
    const args = [`--workspace=${workspaceDir}`, ...(port ? [`--port=${port}`] : [])];
    let app: ElectronApplication;
    try {
      app = await electron.launch({ executablePath, args, timeout: Math.max(timeout, 1_000) });
    } catch (cause) {
      if (tempWorkspace) rmSync(tempWorkspace, { recursive: true, force: true });
      const detail = `${describeError(cause)} ${String((cause as { log?: unknown } | null)?.log ?? '')}`;
      if (/single instance/i.test(detail)) {
        throw new EnvironmentError(
          '已有 SiYuan 桌面客户端占用单实例锁，无法再启动第二个实例。请用 SiYuan --remote-debugging-port=9222 重启现有客户端，或关闭它后重试，或改用 target:"browser"。',
          'ELECTRON_ATTACH_REQUIRED'
        );
      }
      throw new EnvironmentError(`启动 SiYuan 桌面客户端失败：${describeError(cause)}`, 'ELECTRON_LAUNCH_FAILED');
    }
    const conn: ElectronConnection = { mode: 'launch', app, tempWorkspace, executablePath };
    const pages = await this.waitForElectronAppPage(conn, timeout);
    if (pages.length === 0) {
      await app.close().catch(() => undefined);
      if (tempWorkspace) rmSync(tempWorkspace, { recursive: true, force: true });
      throw new EnvironmentError('SiYuan 桌面客户端已启动，但未出现 /stage/build/app/ 主窗口', 'ELECTRON_LAUNCH_FAILED');
    }
    app.on('close', () => {
      this.clearElectron(conn);
      if (tempWorkspace) {
        try {
          rmSync(tempWorkspace, { recursive: true, force: true });
        } catch {
          // 临时目录清理失败不影响退出
        }
      }
    });
    return conn;
  }

  private async ensureElectron(workspace: string | undefined, timeout: number): Promise<ElectronConnection> {
    if (this.electron) return this.electron;
    if (this.electronPromise) return this.electronPromise;
    this.electronPromise = (async () => {
      const endpoint = electronEndpointFromEnv();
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
      const launched = await this.launchElectron(workspace, timeout);
      this.electron = launched;
      return launched;
    })().finally(() => {
      this.electronPromise = null;
    });
    return this.electronPromise;
  }

  private async readActualViewport(page: Page): Promise<Viewport> {
    try {
      const appearance = await page.evaluate(readAppearance);
      const width = Math.round(appearance.viewport.width);
      const height = Math.round(appearance.viewport.height);
      if (width > 0 && height > 0) return { width, height };
    } catch {
      // fall through to desktop preset
    }
    return { ...viewportFor('desktop') };
  }

  private async applyPageViewport(entry: PageEntry, viewport: Viewport): Promise<Viewport> {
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
          await entry.page.setViewportSize(viewport);
        }
      } else if (conn?.mode === 'attach') {
        try {
          const dpr =
            entry.attachDpr ??
            (await entry.page.evaluate(() => {
              const value = window.devicePixelRatio;
              return Number.isFinite(value) && value > 0 ? value : 1;
            }));
          if (!entry.attachCdp) {
            entry.attachCdp = await entry.page.context().newCDPSession(entry.page);
          }
          entry.attachDpr = dpr;
          await entry.attachCdp.send('Emulation.setDeviceMetricsOverride', {
            width: viewport.width,
            height: viewport.height,
            deviceScaleFactor: dpr,
            mobile: false,
            screenWidth: viewport.width,
            screenHeight: viewport.height,
            screenOrientation: { type: 'landscapePrimary', angle: 90 },
          });
          await entry.attachCdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
        } catch {
          await entry.page.setViewportSize(viewport);
        }
      } else {
        await entry.page.setViewportSize(viewport);
      }
      await entry.page.evaluate(settle);
      entry.viewport = await this.readActualViewport(entry.page);
      return entry.viewport;
    }
    await entry.page.setViewportSize(viewport);
    entry.viewport = viewport;
    return viewport;
  }

  private async applyInitialAppearance(
    entry: PageEntry,
    theme: ThemeMode | null,
    density: Density | null
  ): Promise<void> {
    const page = entry.page;
    if (theme) {
      await page.evaluate(applyTheme, theme);
      await page.evaluate(settle);
      entry.theme = theme;
    }
    if (density) {
      await page.evaluate(applyDensity, density);
      await page.evaluate(settle);
      entry.density = density;
    }
    if (!entry.theme || !entry.density) {
      const appearance = await page.evaluate(readAppearance);
      entry.theme = entry.theme ?? parseAppearanceTheme(appearance.themeMode);
      entry.density = entry.density ?? parseAppearanceDensity(appearance.uiDensity);
    }
  }

  private async registerElectronPage(
    page: Page,
    conn: ElectronConnection,
    options: { theme: ThemeMode | null; density: Density | null; timeout: number }
  ): Promise<PageEntry> {
    const placeholder: Omit<PageEntry, 'consoleMessages'> = {
      id: 0,
      page,
      context: page.context(),
      contextKey: '__electron__',
      target: 'electron',
      electronMode: conn.mode,
      frontend: 'app',
      viewport: { ...viewportFor('desktop') },
      device: null,
      profile: null,
      theme: null,
      density: null,
      createdAt: Date.now(),
      attachCdp: null,
      attachDpr: null,
    };
    const consoleMessages = this.attachConsoleLogging(placeholder);
    const id = this.nextPageId;
    this.nextPageId += 1;
    const entry: PageEntry = { ...placeholder, id, consoleMessages };
    this.pages.set(id, entry);
    const previousSelected = this.selectedPageId;
    this.selectedPageId = id;
    try {
      await this.maybeWaitForReady(page, options.timeout);
      entry.viewport = await this.readActualViewport(page);
      await this.applyInitialAppearance(entry, options.theme, options.density);
    } catch (cause) {
      this.pages.delete(id);
      this.selectedPageId = previousSelected;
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
    const newlyAdopted: PageEntry[] = [];
    for (const page of appPages) {
      const existing = [...this.pages.values()].find((item) => item.page === page);
      if (existing) continue;
      const entry = await this.registerElectronPage(page, conn, {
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
        await this.applyInitialAppearance(chosen, args.theme ?? null, args.density ?? null);
      }
    }
    this.selectedPageId = chosen.id;
    if (viewport) await this.applyPageViewport(chosen, viewport);
    return this.pageInfo(chosen);
  }

  private async applyDeviceMetrics(page: Page, profile: DeviceProfile | null, viewport: Viewport): Promise<void> {
    const session: CDPSession = await page.context().newCDPSession(page);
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

  private attachConsoleLogging(entry: Omit<PageEntry, 'consoleMessages'>): ConsoleMessage[] {
    const messages: ConsoleMessage[] = [];
    entry.page.on('console', (message) => {
      const rawType = message.type();
      const type: ConsoleMessage['type'] =
        rawType === 'error'
          ? 'error'
          : rawType === 'warning'
            ? 'warning'
            : rawType === 'debug'
              ? 'debug'
              : rawType === 'info'
                ? 'info'
                : 'log';
      const location = message.location();
      messages.push({
        type,
        text: message.text(),
        url: location.url || null,
        line: typeof location.lineNumber === 'number' ? location.lineNumber : null,
      });
      if (messages.length > 300) messages.splice(0, messages.length - 300);
    });
    entry.page.on('pageerror', (error) => {
      messages.push({ type: 'error', text: error.message, url: null, line: null });
      if (messages.length > 300) messages.splice(0, messages.length - 300);
    });
    entry.page.on('framenavigated', (frame) => {
      if (frame === entry.page.mainFrame()) messages.splice(0, messages.length);
    });
    return messages;
  }

  private async waitForReady(page: Page, timeout: number): Promise<void> {
    try {
      await page.waitForFunction(ready, undefined, { timeout, polling: 100 });
    } catch (cause) {
      throw new UserError(`思源前端在 ${timeout}ms 内没有就绪：${describeError(cause)}`, 'READY_TIMEOUT');
    }
    await page.evaluate(settle);
  }

  private async maybeWaitForReady(page: Page, timeout: number): Promise<void> {
    const current = page.url();
    try {
      if (current && isSiyuanFrontendUrl(current)) await this.waitForReady(page, timeout);
      else await page.waitForLoadState('domcontentloaded', { timeout });
    } catch (cause) {
      if (cause instanceof UserError) throw cause;
      throw new UserError(`页面加载超时：${describeError(cause)}`, 'NAVIGATION_ERROR');
    }
  }

  private async getEntry(pageId: number): Promise<PageEntry> {
    if (!Number.isInteger(pageId)) throw new UserError(`pageId 必须是整数：${pageId}`, 'INVALID_ARGUMENT');
    const entry = this.pages.get(pageId);
    if (!entry) {
      const ids = [...this.pages.keys()].join(', ') || '(无)';
      throw new UserError(`pageId ${pageId} 不存在；当前页面: ${ids}。先调用 list_pages 或 new_page。`, 'PAGE_NOT_FOUND');
    }
    return entry;
  }

  private async pageInfo(entry: PageEntry): Promise<PageInfo> {
    let title = '';
    try {
      title = await entry.page.title();
    } catch {
      title = '';
    }
    return {
      pageId: entry.id,
      url: entry.page.url(),
      title,
      selected: this.selectedPageId === entry.id,
      target: entry.target,
      electronMode: entry.electronMode,
      frontend: entry.frontend,
      viewport: { ...entry.viewport },
      device: entry.device,
      theme: entry.theme,
      density: entry.density,
      isolatedContext: entry.target === 'electron' || entry.contextKey === '__default__' ? null : entry.contextKey,
    };
  }

  async listPages(): Promise<PageInfo[]> {
    return this.run(async () => {
      const result: PageInfo[] = [];
      for (const entry of this.pages.values()) result.push(await this.pageInfo(entry));
      return result;
    });
  }

  async getPage(pageId: number): Promise<PageInfo> {
    return this.run(async () => this.pageInfo(await this.getEntry(pageId)));
  }

  async newPage(args: NewPageArgs): Promise<PageInfo> {
    return this.run(async () => {
      const choice = resolveTargetChoice({ target: args.target, frontend: args.frontend });
      const { target, frontend } = choice;
      const parsedViewport = args.viewport ? parseViewport(args.viewport) : undefined;
      const deviceName = deviceNameFor(frontend, args.device ?? null);
      const profile = deviceName ? deviceProfile(deviceName) : null;
      const explicitUrl = args.url ? validateUrl(args.url) : null;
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

      if (args.workspace) {
        throw new UserError('workspace 只适用于 target=electron', 'INVALID_ARGUMENT');
      }
      const viewport = parsedViewport ?? viewportFor(frontend);
      const url = frontendUrl(frontend, explicitUrl);
      const { context, key } = await this.getContext(args.isolatedContext ?? null);
      const page = await context.newPage();
      await this.applyDeviceMetrics(page, profile, viewport);
      const placeholder: Omit<PageEntry, 'consoleMessages'> = {
        id: 0,
        page,
        context,
        contextKey: key,
        target: 'browser',
        electronMode: null,
        frontend,
        viewport,
        device: deviceName,
        profile,
        theme: args.theme ?? null,
        density: args.density ?? null,
        createdAt: Date.now(),
        attachCdp: null,
        attachDpr: null,
      };
      const consoleMessages = this.attachConsoleLogging(placeholder);
      const id = this.nextPageId;
      this.nextPageId += 1;
      const entry: PageEntry = { ...placeholder, id, consoleMessages };
      this.pages.set(id, entry);
      this.selectedPageId = id;
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
        await this.maybeWaitForReady(page, timeout);
        await this.applyInitialAppearance(entry, args.theme ?? null, args.density ?? null);
      } catch (cause) {
        this.pages.delete(id);
        if (this.selectedPageId === id) this.selectedPageId = null;
        await page.close().catch(() => undefined);
        if (cause instanceof UserError) throw cause;
        throw new UserError(`打开页面失败：${describeError(cause)}`, 'NAVIGATION_ERROR');
      }
      return this.pageInfo(entry);
    });
  }

  async selectPage(pageId: number, bringToFront = false): Promise<PageInfo> {
    return this.run(async () => {
      const entry = await this.getEntry(pageId);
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
      return this.pageInfo(entry);
    });
  }

  async closePage(pageId: number): Promise<{ closed: number; remaining: number[] }> {
    return this.run(async () => {
      const entry = await this.getEntry(pageId);
      if (entry.target === 'electron') {
        await entry.attachCdp?.detach().catch(() => undefined);
        this.pages.delete(pageId);
        if (this.selectedPageId === pageId) {
          const next = this.pages.values().next().value as PageEntry | undefined;
          this.selectedPageId = next?.id ?? null;
        }
        return { closed: pageId, remaining: [...this.pages.keys()] };
      }
      if (this.pages.size <= 1) {
        throw new UserError('不能关闭最后一个页面；直接结束 MCP 会话或新建页面后再关', 'LAST_PAGE');
      }
      this.pages.delete(pageId);
      if (this.selectedPageId === pageId) {
        const next = this.pages.values().next().value as PageEntry | undefined;
        this.selectedPageId = next?.id ?? null;
      }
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
    return this.run(async () => {
      const entry = await this.getEntry(args.pageId);
      const type = args.type ?? (args.url ? 'url' : 'reload');
      const timeout = args.timeout ?? 30_000;
      if (type === 'url') {
        if (!args.url) throw new UserError('navigate_page 的 type=url 需要 url 参数', 'INVALID_ARGUMENT');
        const target = validateUrl(args.url);
        try {
          await entry.page.goto(target, { waitUntil: 'domcontentloaded', timeout });
        } catch (cause) {
          throw new UserError(`导航失败：${describeError(cause)}`, 'NAVIGATION_ERROR');
        }
      } else {
        if (args.url) throw new UserError(`navigate_page 的 type=${type} 不接受 url 参数`, 'INVALID_ARGUMENT');
        if (type === 'reload') {
          try {
            await entry.page.reload({ waitUntil: 'domcontentloaded', timeout });
          } catch (cause) {
            throw new UserError(`刷新失败：${describeError(cause)}`, 'NAVIGATION_ERROR');
          }
        } else {
          const response = type === 'back' ? await entry.page.goBack({ waitUntil: 'domcontentloaded', timeout }) : await entry.page.goForward({ waitUntil: 'domcontentloaded', timeout });
          if (response === null) {
            throw new UserError(`没有可用的${type === 'back' ? '后退' : '前进'}历史`, 'NO_HISTORY');
          }
        }
      }
      await this.maybeWaitForReady(entry.page, timeout);
      if (entry.theme) {
        await entry.page.evaluate(applyTheme, entry.theme);
        await entry.page.evaluate(settle);
      }
      if (entry.density) {
        await entry.page.evaluate(applyDensity, entry.density);
        await entry.page.evaluate(settle);
      }
      return { ...(await this.pageInfo(entry)), navigationType: type };
    });
  }

  private async targetSelector(entry: PageEntry, target: Target): Promise<string> {
    const hasUid = Boolean(target.uid && target.uid.trim());
    const hasSelector = Boolean(target.selector && target.selector.trim());
    if (hasUid === hasSelector) {
      throw new UserError('必须且只能提供 uid 或 selector 之一（推荐 take_snapshot 返回的 uid）', 'INVALID_TARGET');
    }
    if (target.selector) return target.selector.trim();
    const uid = target.uid!.trim();
    const selector = await entry.page.evaluate((id: string) => {
      const w = window as unknown as { __sydRefSelectors?: Map<string, string> };
      const map = w.__sydRefSelectors;
      return map instanceof Map ? (map.get(id) ?? null) : null;
    }, uid);
    if (!selector) {
      throw new UserError(`uid 不存在或页面已变化：${uid}；请重新调用 take_snapshot`, 'STALE_UID');
    }
    return selector;
  }

  private async resolveLocator(entry: PageEntry, target: Target): Promise<Locator> {
    const selector = await this.targetSelector(entry, target);
    const locator = entry.page.locator(selector);
    let count = 0;
    try {
      count = await locator.count();
    } catch (cause) {
      throw new UserError(`选择器不合法：${selector}（${describeError(cause)}）`, 'INVALID_SELECTOR');
    }
    if (count === 0) {
      throw new UserError(`找不到元素：${targetLabel(target)}（${selector}）`, 'ELEMENT_NOT_FOUND');
    }
    if (count > 1) {
      throw new UserError(`目标命中 ${count} 个元素：${selector}；请收窄 selector 或改用 take_snapshot 的 uid`, 'SELECTION_AMBIGUOUS');
    }
    return locator;
  }

  private async resolveElementHandle(entry: PageEntry, uid: string): Promise<ElementHandle> {
    const locator = await this.resolveLocator(entry, { uid });
    const handle = await locator.elementHandle({ timeout: 3_000 }).catch(() => null);
    if (!handle) {
      throw new UserError(`uid 对应元素已从页面移除：${uid}；请重新调用 take_snapshot`, 'STALE_UID');
    }
    return handle;
  }

  private async buildSnapshot(
    entry: PageEntry,
    args: { selector?: string | undefined; verbose?: boolean | undefined; maxElements?: number | undefined }
  ): Promise<{ text: string; count: number; truncated: boolean }> {
    await entry.page.evaluate(settle);
    const result = await entry.page.evaluate(takeSnapshot, {
      ...(args.selector === undefined ? {} : { selector: args.selector }),
      ...(args.verbose === undefined ? {} : { verbose: args.verbose }),
      ...(args.maxElements === undefined ? {} : { maxElements: args.maxElements }),
    });
    if (result.error === 'SELECTOR_NOT_FOUND') {
      throw new UserError(`take_snapshot 的 selector 找不到元素：${args.selector ?? ''}`, 'ELEMENT_NOT_FOUND');
    }
    return { text: result.text, count: result.count, truncated: result.truncated };
  }

  async takeSnapshot(args: SnapshotArgs): Promise<{ text: string; count: number; truncated: boolean }> {
    return this.run(async () => {
      const entry = await this.getEntry(args.pageId);
      return this.buildSnapshot(entry, args);
    });
  }

  private async snapshotAfterAction(entry: PageEntry, includeSnapshot: boolean | undefined): Promise<Record<string, unknown>> {
    const base: Record<string, unknown> = { ok: true };
    if (!includeSnapshot) return base;
    const snapshot = await this.buildSnapshot(entry, {});
    return { ...base, snapshot: snapshot.text, snapshotCount: snapshot.count, snapshotTruncated: snapshot.truncated };
  }

  async click(args: ClickArgs): Promise<Record<string, unknown>> {
    return this.run(async () => {
      const entry = await this.getEntry(args.pageId);
      const locator = await this.resolveLocator(entry, { uid: args.uid, selector: args.selector });
      await locator.click({
        button: args.button ?? 'left',
        clickCount: args.dblClick ? 2 : 1,
        ...(args.timeout === undefined ? {} : { timeout: args.timeout }),
      });
      await entry.page.evaluate(settle);
      return this.snapshotAfterAction(entry, args.includeSnapshot);
    });
  }

  async hover(args: HoverArgs): Promise<Record<string, unknown>> {
    return this.run(async () => {
      const entry = await this.getEntry(args.pageId);
      const locator = await this.resolveLocator(entry, { uid: args.uid, selector: args.selector });
      await locator.hover(args.timeout === undefined ? {} : { timeout: args.timeout });
      await entry.page.evaluate(settle);
      return this.snapshotAfterAction(entry, args.includeSnapshot);
    });
  }

  async fill(args: FillArgs): Promise<Record<string, unknown>> {
    return this.run(async () => {
      const entry = await this.getEntry(args.pageId);
      const locator = await this.resolveLocator(entry, { uid: args.uid, selector: args.selector });
      const tag = await locator.evaluate((el: Element) => el.tagName.toLowerCase());
      if (tag === 'select') await locator.selectOption(args.value, args.timeout === undefined ? {} : { timeout: args.timeout });
      else await locator.fill(args.value, args.timeout === undefined ? {} : { timeout: args.timeout });
      await entry.page.evaluate(settle);
      return this.snapshotAfterAction(entry, args.includeSnapshot);
    });
  }

  async pressKey(args: PressKeyArgs): Promise<{ ok: true }> {
    return this.run(async () => {
      const entry = await this.getEntry(args.pageId);
      if (!args.key) throw new UserError('press_key 需要 key，如 Enter / Control+A', 'INVALID_ARGUMENT');
      await entry.page.keyboard.press(args.key);
      await entry.page.evaluate(settle);
      return { ok: true };
    });
  }

  async drag(args: DragArgs): Promise<{ ok: true }> {
    return this.run(async () => {
      const entry = await this.getEntry(args.pageId);
      const from = await this.resolveLocator(entry, args.from);
      const to = await this.resolveLocator(entry, args.to);
      await from.dragTo(to, args.timeout === undefined ? {} : { timeout: args.timeout });
      await entry.page.evaluate(settle);
      return { ok: true };
    });
  }

  async getCssStyles(args: CssStylesArgs): Promise<Record<string, unknown>> {
    return this.run(async () => {
      const entry = await this.getEntry(args.pageId);
      const locator = await this.resolveLocator(entry, { uid: args.uid, selector: args.selector });
      const requested = args.computedProperties ?? [];
      const props = [...new Set([...DEFAULT_STYLE_PROPERTIES, ...requested])];
      const pseudo: Pseudo | null = args.pseudo ?? null;
      const result = await locator.evaluate(readElementStyles, {
        computedProperties: props,
        customProperties: args.customProperties ?? [],
        pseudo,
      });
      return { ...result, target: { ...(args.uid ? { uid: args.uid } : {}), ...(args.selector ? { selector: args.selector } : {}) } };
    });
  }

  async evaluateScript(args: EvaluateScriptArgs): Promise<{ result: unknown }> {
    return this.run(async () => {
      const entry = await this.getEntry(args.pageId);
      const format = args.format ?? 'function';
      const source = args.function.trim();
      if (!source) throw new UserError('evaluate_script 需要非空的 function 参数', 'INVALID_ARGUMENT');
      const waitStable = args.waitForStableDom !== false;
      if (waitStable) await entry.page.evaluate(settle);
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
          const value = await entry.page.evaluate(runner);
          if (waitStable) await entry.page.evaluate(settle);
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
        for (const uid of args.args ?? []) handles.push(await this.resolveElementHandle(entry, uid));
        let value: unknown;
        if (handles.length === 0) {
          value = await entry.page.evaluate(fn as (arg?: unknown) => unknown);
        } else if (handles.length === 1) {
          value = await entry.page.evaluate(fn as (arg?: unknown) => unknown, handles[0]);
        } else {
          const spread = new Function('handles', `return (${source})(...handles);`) as (values: unknown[]) => unknown;
          value = await entry.page.evaluate(spread as (arg?: unknown) => unknown, handles);
        }
        if (waitStable) await entry.page.evaluate(settle);
        return { result: value ?? null };
      } catch (cause) {
        if (cause instanceof UserError) throw cause;
        throw new UserError(`脚本执行失败：${describeError(cause)}`, 'SCRIPT_ERROR');
      } finally {
        for (const handle of handles) await handle.dispose().catch(() => undefined);
      }
    });
  }

  async takeScreenshot(args: ScreenshotArgs): Promise<ScreenshotResult> {
    return this.run(async () => {
      const entry = await this.getEntry(args.pageId);
      const format = args.format ?? 'png';
      const hasTarget = Boolean(args.uid || args.selector);
      const locator = hasTarget ? await this.resolveLocator(entry, { uid: args.uid, selector: args.selector }) : null;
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
      const options: { type: 'png' | 'jpeg'; omitBackground: boolean; quality?: number; path?: string } = {
        type: format,
        omitBackground: args.omitBackground === true,
      };
      if (format === 'jpeg' && quality !== undefined) options.quality = quality;
      if (args.filePath) {
        const fullPath = resolve(process.cwd(), args.filePath);
        mkdirSync(dirname(fullPath), { recursive: true });
        options.path = fullPath;
      }
      await entry.page.evaluate(settle);
      let buffer: Buffer;
      if (locator) buffer = await locator.screenshot(options);
      else buffer = await entry.page.screenshot({ ...options, fullPage: args.fullPage === true });
      const filePath = options.path ?? null;
      const mimeType = format === 'jpeg' ? 'image/jpeg' : 'image/png';
      return { buffer, mimeType, filePath, bytes: buffer.length };
    });
  }

  async emulate(args: EmulateArgs): Promise<Record<string, unknown>> {
    return this.run(async () => {
      const entry = await this.getEntry(args.pageId);
      if (entry.frontend === 'mobile' && args.density === 'compact') {
        throw new UserError('移动端没有紧凑模式，无法设置 density=compact', 'INVALID_ARGUMENT');
      }
      const changes: string[] = [];
      if (args.viewport !== undefined) {
        const viewport = parseViewport(args.viewport);
        await this.applyPageViewport(entry, viewport);
        changes.push('viewport');
      }
      if (args.colorScheme !== undefined || args.reducedMotion !== undefined) {
        await entry.page.emulateMedia({
          ...(args.colorScheme === undefined ? {} : { colorScheme: args.colorScheme }),
          ...(args.reducedMotion === undefined ? {} : { reducedMotion: args.reducedMotion }),
        });
        changes.push('media');
      }
      if (args.theme !== undefined) {
        const themeResult = await entry.page.evaluate(applyTheme, args.theme);
        entry.theme = args.theme;
        changes.push('theme');
        await entry.page.evaluate(settle);
        if (!isRecord(themeResult)) throw new UserError('主题切换返回了意外结果', 'PAGE_ACTION_FAILED');
      }
      if (args.density !== undefined) {
        await entry.page.evaluate(applyDensity, args.density);
        entry.density = args.density;
        changes.push('density');
        await entry.page.evaluate(settle);
      }
      await entry.page.evaluate(settle);
      const appearance = await entry.page.evaluate(readAppearance);
      return { ok: true, pageId: entry.id, changes, appearance };
    });
  }

  async resizePage(pageId: number, width: number, height: number): Promise<Record<string, unknown>> {
    return this.run(async () => {
      const entry = await this.getEntry(pageId);
      const viewport = validateViewport(width, height);
      const applied = await this.applyPageViewport(entry, viewport);
      await entry.page.evaluate(settle);
      return { ok: true, pageId, viewport: applied };
    });
  }

  async waitFor(args: WaitForArgs): Promise<{ ok: true; matched: string | null; text: string[]; visible: boolean }> {
    return this.run(async () => {
      const entry = await this.getEntry(args.pageId);
      if (!args.text.length) throw new UserError('wait_for 需要至少一个 text', 'INVALID_ARGUMENT');
      const visible = args.visible === true;
      const timeout = args.timeout ?? 10_000;
      try {
        const handle = await entry.page.waitForFunction(
          textPresent,
          { texts: args.text, visible },
          { timeout, polling: 100 }
        );
        const value = (await handle.jsonValue()) as { matched: string | null };
        await handle.dispose().catch(() => undefined);
        await entry.page.evaluate(settle);
        return { ok: true, matched: value.matched ?? args.text[0] ?? null, text: args.text, visible };
      } catch (cause) {
        throw new UserError(`等待文本超时（${timeout}ms）：${args.text.join(' / ')}`, 'WAIT_TIMEOUT');
      }
    });
  }

  async listConsoleMessages(args: ConsoleArgs): Promise<Record<string, unknown>> {
    return this.run(async () => {
      const entry = await this.getEntry(args.pageId);
      const pageIdx = args.pageIdx ?? 0;
      const pageSize = args.pageSize ?? 20;
      if (!Number.isInteger(pageIdx) || pageIdx < 0) throw new UserError(`pageIdx 必须是非负整数：${pageIdx}`, 'INVALID_ARGUMENT');
      if (!Number.isInteger(pageSize) || pageSize < 1) throw new UserError(`pageSize 必须是正整数：${pageSize}`, 'INVALID_ARGUMENT');
      const types = args.types;
      const filtered = types?.length ? entry.consoleMessages.filter((message) => types.includes(message.type)) : entry.consoleMessages;
      const start = pageIdx * pageSize;
      return {
        messages: filtered.slice(start, start + pageSize),
        total: filtered.length,
        pageIdx,
        pageSize,
      };
    });
  }

  async close(): Promise<void> {
    await this.run(async () => {
      for (const entry of this.pages.values()) {
        if (entry.target === 'browser') await entry.page.close().catch(() => undefined);
        else await entry.attachCdp?.detach().catch(() => undefined);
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
          if (conn.tempWorkspace) {
            try {
              rmSync(conn.tempWorkspace, { recursive: true, force: true });
            } catch {
              // 临时目录清理失败不影响退出
            }
          }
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
    }).catch(() => undefined);
  }
}