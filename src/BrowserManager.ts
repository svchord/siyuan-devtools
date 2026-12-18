/**
 * 浏览器/桌面客户端生命周期管理：独立于 McpContext，负责 Chrome 启动、
 * Electron 附加/拉起、隔离上下文与断线清理。参考 Chrome DevTools MCP 的 BrowserManager。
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
import { ServerConfig } from './config/ServerConfig.ts';
import { frontendUrl, frontendUrlFromAppUrl, isSiyuanAppUrl, type Frontend } from './config/url.ts';
import { DESKTOP_VIEWPORT } from './config/viewport.ts';
import { EnvironmentError, describeError } from './utils/errors.ts';

export type ElectronConnection =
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

export interface BrowserManagerOptions {
  onBrowserDisconnected?: () => void;
  onElectronDisconnected?: (connection: ElectronConnection) => void;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

export class BrowserManager {
  private browser: Browser | null = null;
  private browserPromise: Promise<Browser> | null = null;
  private electron: ElectronConnection | null = null;
  private electronPromise: Promise<ElectronConnection> | null = null;
  private readonly contexts = new Map<string, BrowserContext>();
  private readonly config: ServerConfig;
  private readonly log: (message: string) => void;
  private readonly options: BrowserManagerOptions;

  constructor(
    config: ServerConfig = ServerConfig.create({ env: process.env }),
    log: (message: string) => void = () => undefined,
    options: BrowserManagerOptions = {}
  ) {
    this.config = config;
    this.log = log;
    this.options = options;
  }

  get electronConnection(): ElectronConnection | null {
    return this.electron;
  }

  get activeBrowser(): Browser | null {
    return this.browser;
  }

  async ensureBrowser(): Promise<Browser> {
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
          if (this.browser !== browser) return;
          this.browser = null;
          this.browserPromise = null;
          this.contexts.clear();
          this.options.onBrowserDisconnected?.();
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

  async getContext(name: string | null): Promise<{ context: BrowserContext; key: string }> {
    const key = name ?? '__default__';
    const existing = this.contexts.get(key);
    if (existing) return { context: existing, key };
    const browser = await this.ensureBrowser();
    const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT, locale: 'zh-CN' });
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

  async waitForAppPages(conn: ElectronConnection, timeout: number): Promise<Page[]> {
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
    this.options.onElectronDisconnected?.(conn);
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
    const pages = await this.waitForAppPages(conn, wait);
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
    const pages = await this.waitForAppPages(conn, timeout);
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

  async ensureElectron(workspace: string | undefined, timeout: number): Promise<ElectronConnection> {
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

  async isUrlReachable(url: string, timeoutMs = 2_000): Promise<boolean> {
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
  async resolveBrowserUrl(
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
    const appPages = await this.waitForAppPages(conn, timeout);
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

  async releaseContext(key: string): Promise<void> {
    if (key === '__default__') return;
    const context = this.contexts.get(key);
    if (!context) return;
    this.contexts.delete(key);
    await context.close().catch(() => undefined);
  }

  async close(): Promise<void> {
    for (const context of this.contexts.values()) {
      await context.close().catch(() => undefined);
    }
    this.contexts.clear();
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
  }
}