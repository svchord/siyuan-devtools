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
  readDevToolsActivePort,
  resolveElectronExecutable,
  verifyDevToolsActivePort,
} from './config/electron.ts';
import { ServerConfig } from './config/ServerConfig.ts';
import { frontendUrl, isSiyuanAppUrl, type Frontend } from './config/url.ts';
import { DESKTOP_VIEWPORT } from './config/viewport.ts';
import { EnvironmentError, UserError, describeError } from './utils/errors.ts';
import { resolve as resolvePath } from 'node:path';

export type ElectronConnection =
  | {
      mode: 'launch';
      app: ElectronApplication;
      executablePath: string;
      endpoint: string;
      kernelOrigin?: string | null;
    }
  | {
      mode: 'attach';
      browser: Browser;
      endpoint: string;
      kernelOrigin?: string | null;
    };

export interface EnsureElectronOptions {
  /** 是否允许在无法 attach 时拉起新的桌面客户端（默认 true；new_page 传 false，只连接已运行客户端）。 */
  allowLaunch?: boolean;
}

export interface BrowserManagerOptions {
  onBrowserDisconnected?: () => void;
  onElectronDisconnected?: (connection: ElectronConnection) => void;
}

export interface BrowserManagerDependencies {
  launchBrowser?: typeof chromium.launch;
  connectOverCdp?: (url: string, options?: { timeout?: number }) => Promise<Browser>;
  launchElectron?: typeof electron.launch;
  findFreePort?: typeof findFreePort;
  findRunningSiyuanProcess?: typeof findRunningSiyuanProcess;
  resolveElectronExecutable?: typeof resolveElectronExecutable;
  buildElectronLaunchArgs?: typeof buildElectronLaunchArgs;
  readDevToolsActivePort?: typeof readDevToolsActivePort;
  verifyDevToolsActivePort?: typeof verifyDevToolsActivePort;
  /** 查询内核当前工作空间目录（默认 POST /api/system/getWorkspaceInfo，失败返回 null）。 */
  fetchWorkspaceInfo?: (kernelOrigin: string, timeoutMs: number) => Promise<string | null>;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolveDelay, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveDelay();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function closedError(): EnvironmentError {
  return new EnvironmentError('浏览器管理器已关闭', 'BROWSER_MANAGER_CLOSED');
}

async function defaultFetchWorkspaceInfo(kernelOrigin: string, timeoutMs: number): Promise<string | null> {
  try {
    const response = await fetch(`${kernelOrigin.replace(/\/+$/, '')}/api/system/getWorkspaceInfo`, {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { code?: unknown; data?: { workspaceDir?: unknown } | null } | null;
    if (!body || body.code !== 0 || typeof body.data?.workspaceDir !== 'string' || !body.data.workspaceDir) return null;
    return body.data.workspaceDir;
  } catch {
    return null;
  }
}

function normalizeWorkspacePath(value: string): string {
  const resolved = resolvePath(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function originOfPage(page: Page): string | null {
  try {
    return new URL(page.url()).origin;
  } catch {
    return null;
  }
}

function isClosedError(cause: unknown): boolean {
  return cause instanceof EnvironmentError && cause.code === 'BROWSER_MANAGER_CLOSED';
}

async function closeWithTimeout(close: () => Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      close().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function settleWithTimeout(promises: readonly Promise<unknown>[], timeoutMs: number): Promise<void> {
  if (promises.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(promises).then(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class BrowserManager {
  private browser: Browser | null = null;
  private browserPromise: Promise<Browser> | null = null;
  private electron: ElectronConnection | null = null;
  private electronPromise: Promise<ElectronConnection> | null = null;
  /** 仅存活的 electron 连接状态：active / closing；关闭或断开后立即从 Map 删除，避免强引用累积。 */
  private readonly electronStates = new Map<ElectronConnection, 'active' | 'closing'>();
  private readonly contexts = new Map<string, BrowserContext>();
  private readonly pendingContexts = new Set<Promise<BrowserContext>>();
  private readonly closeController = new AbortController();
  private closePromise: Promise<void> | null = null;
  private closed = false;
  private readonly config: ServerConfig;
  private readonly log: (message: string) => void;
  private readonly options: BrowserManagerOptions;
  private readonly dependencies: Required<BrowserManagerDependencies>;

  constructor(
    config: ServerConfig = ServerConfig.create({ env: process.env }),
    log: (message: string) => void = () => undefined,
    options: BrowserManagerOptions = {},
    dependencies: BrowserManagerDependencies = {}
  ) {
    this.config = config;
    this.log = log;
    this.options = options;
    this.dependencies = {
      launchBrowser:
        dependencies.launchBrowser ?? ((launchOptions) => chromium.launch(launchOptions)),
      connectOverCdp:
        dependencies.connectOverCdp ??
        ((url, connectOptions) => chromium.connectOverCDP(url, connectOptions)),
      launchElectron:
        dependencies.launchElectron ?? ((launchOptions) => electron.launch(launchOptions)),
      findFreePort: dependencies.findFreePort ?? findFreePort,
      findRunningSiyuanProcess: dependencies.findRunningSiyuanProcess ?? findRunningSiyuanProcess,
      resolveElectronExecutable: dependencies.resolveElectronExecutable ?? resolveElectronExecutable,
      buildElectronLaunchArgs: dependencies.buildElectronLaunchArgs ?? buildElectronLaunchArgs,
      readDevToolsActivePort: dependencies.readDevToolsActivePort ?? readDevToolsActivePort,
      verifyDevToolsActivePort: dependencies.verifyDevToolsActivePort ?? verifyDevToolsActivePort,
      fetchWorkspaceInfo: dependencies.fetchWorkspaceInfo ?? defaultFetchWorkspaceInfo,
    };
  }

  get electronConnection(): ElectronConnection | null {
    return this.electron;
  }

  get activeBrowser(): Browser | null {
    return this.browser;
  }

  private assertOpen(): void {
    if (this.closed) throw closedError();
  }

  async ensureBrowser(): Promise<Browser> {
    this.assertOpen();
    if (this.browser && this.browser.isConnected()) return this.browser;
    if (this.browserPromise) return this.browserPromise;
    const headless = this.config.headless;
    const channel = this.config.browserChannel;
    this.log(`Launching Chrome (channel=${channel}, headless=${headless})`);
    let pending!: Promise<Browser>;
    pending = (async () => {
      try {
        const browser = await this.dependencies.launchBrowser({ channel, headless });
        if (this.closed) {
          await browser.close().catch(() => undefined);
          throw closedError();
        }
        this.browser = browser;
        this.log(`Chrome launched (channel=${channel})`);
        browser.once('disconnected', () => {
          if (this.browser !== browser) return;
          this.browser = null;
          this.browserPromise = null;
          this.contexts.clear();
          this.options.onBrowserDisconnected?.();
        });
        return browser;
      } catch (cause: unknown) {
        if (isClosedError(cause)) throw cause;
        if (this.closed) throw closedError();
        this.log(`Chrome launch failed: ${describeError(cause)}`);
        throw new EnvironmentError(
          `无法启动 Chrome（channel=${channel}）：${describeError(cause)}；确认已安装 Chrome，或设置 --browser-channel / SIYUAN_DEVTOOLS_BROWSER_CHANNEL`,
          'BROWSER_LAUNCH_FAILED'
        );
      } finally {
        if (this.browserPromise === pending) this.browserPromise = null;
      }
    })();
    this.browserPromise = pending;
    return pending;
  }

  async getContext(name: string | null): Promise<{ context: BrowserContext; key: string }> {
    this.assertOpen();
    const key = name ?? '__default__';
    const existing = this.contexts.get(key);
    if (existing) return { context: existing, key };
    const browser = await this.ensureBrowser();
    this.assertOpen();
    const contextPromise = browser.newContext({ viewport: DESKTOP_VIEWPORT, locale: 'zh-CN' });
    this.pendingContexts.add(contextPromise);
    let context: BrowserContext;
    try {
      context = await contextPromise;
    } finally {
      this.pendingContexts.delete(contextPromise);
    }
    if (this.closed) {
      await context.close().catch(() => undefined);
      throw closedError();
    }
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
    this.assertOpen();
    const deadline = Date.now() + timeout;
    for (;;) {
      this.assertOpen();
      if (this.electronStates.get(conn) !== 'active') return [];
      let appPages: Page[] = [];
      try {
        appPages = this.electronPagesList(conn).filter(
          (page) => !page.isClosed() && isSiyuanAppUrl(page.url())
        );
      } catch {
        return [];
      }
      if (appPages.length > 0 && this.isElectronConnectionAlive(conn)) {
        return appPages;
      }
      if (appPages.length > 0) return [];
      if (Date.now() >= deadline) return [];
      await delay(200, this.closeController.signal);
    }
  }

  private clearElectron(conn: ElectronConnection): void {
    if (!this.electronStates.has(conn)) return;
    this.electronStates.delete(conn);
    if (this.electron !== conn) return;
    this.electron = null;
    this.options.onElectronDisconnected?.(conn);
  }

  private registerElectronConnection(conn: ElectronConnection): void {
    this.electronStates.set(conn, 'active');
    if (conn.mode === 'launch') {
      conn.app.once('close', () => this.clearElectron(conn));
    } else {
      conn.browser.once('disconnected', () => this.clearElectron(conn));
    }
  }

  private isElectronConnectionAlive(conn: ElectronConnection): boolean {
    if (this.electronStates.get(conn) !== 'active') return false;
    if (conn.mode === 'attach') return conn.browser.isConnected();
    try {
      const child = conn.app.process();
      return child.exitCode === null && !child.killed;
    } catch {
      // 某些 fake/旧版 ElectronApplication 不暴露 process()，由 close 监听兜底。
      return true;
    }
  }

  private async closeElectronConnection(conn: ElectronConnection): Promise<void> {
    if (this.electronStates.get(conn) !== 'active') return;
    this.electronStates.set(conn, 'closing');
    if (conn.mode === 'launch') {
      await closeWithTimeout(() => conn.app.close(), 5_000);
    } else {
      await closeWithTimeout(() => conn.browser.close(), 5_000);
    }
    this.clearElectron(conn);
  }

  private async attachElectron(
    endpoint: { url: string; explicit: boolean },
    timeout: number
  ): Promise<ElectronConnection | null> {
    let browser: Browser;
    try {
      browser = await this.dependencies.connectOverCdp(endpoint.url, {
        timeout: Math.min(Math.max(timeout, 2_000), 10_000),
      });
    } catch (cause) {
      if (this.closed) throw closedError();
      if (endpoint.explicit) {
        throw new EnvironmentError(
          `无法连接桌面客户端调试端口 ${endpoint.url}：${describeError(cause)}`,
          'ELECTRON_ATTACH_FAILED'
        );
      }
      return null;
    }
    if (this.closed) {
      await browser.close().catch(() => undefined);
      throw closedError();
    }
    const conn: ElectronConnection = { mode: 'attach', browser, endpoint: endpoint.url };
    this.registerElectronConnection(conn);
    try {
      const wait = endpoint.explicit ? Math.min(timeout, 5_000) : Math.min(timeout, 1_500);
      const pages = await this.waitForAppPages(conn, wait);
      if (pages.length > 0) {
        conn.kernelOrigin = originOfPage(pages[0]!);
        return conn;
      }
      if (endpoint.explicit && !this.closed) {
        throw new EnvironmentError(
          `调试地址 ${endpoint.url} 上没有找到 SiYuan 桌面窗口（/stage/build/app/）`,
          'ELECTRON_ATTACH_FAILED'
        );
      }
      await this.closeElectronConnection(conn);
      if (this.closed) throw closedError();
      return null;
    } catch (cause) {
      await this.closeElectronConnection(conn);
      throw cause;
    }
  }

  private async launchElectron(workspace: string | undefined, timeout: number): Promise<ElectronConnection> {
    const executablePath = this.dependencies.resolveElectronExecutable({
      ...(this.config.electronExecutablePath ? { executablePath: this.config.electronExecutablePath } : {}),
    });
    const port = await this.dependencies.findFreePort().catch(() => 0);
    this.assertOpen();
    // 用 --remote-debugging-port=0 让系统分配空闲端口，避免固定端口被占用导致启动失败；
    // 启动后必须从 DevToolsActivePort 读取实际端口（跨 MCP 会话/重启后也靠它重新 attach）。
    // Playwright 自身也会注入 --remote-debugging-port=0，这里显式追加确保该约定不依赖 Playwright 实现细节。
    // 未显式指定工作空间时由 buildElectronLaunchArgs 读取 workspace.json 中最后仍存在的默认工作空间并传 --workspace（读不到则省略）。
    const args = [
      ...this.dependencies.buildElectronLaunchArgs({
        ...(workspace === undefined ? {} : { workspace }),
        ...(port ? { port } : {}),
      }),
      '--remote-debugging-port=0',
    ];
    this.log(`Launching SiYuan desktop: ${executablePath} ${args.join(' ')}`);
    let app: ElectronApplication;
    try {
      // ELECTRON_RUN_AS_NODE=1（常见于 Electron 宿主终端）会让 Electron 退化成 Node 运行并报 bad option。
      const launchEnv: Record<string, string> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined) launchEnv[key] = value;
      }
      delete launchEnv.ELECTRON_RUN_AS_NODE;
      app = await this.dependencies.launchElectron({
        executablePath,
        args,
        timeout: Math.max(timeout, 1_000),
        env: launchEnv,
      });
    } catch (cause) {
      if (this.closed) throw closedError();
      const detail = `${describeError(cause)} ${String((cause as { log?: unknown } | null)?.log ?? '')}`;
      if (/single instance/i.test(detail)) {
        this.log('Electron launch blocked by single-instance lock');
        throw new EnvironmentError(
          '已有 SiYuan 桌面客户端占用单实例锁，无法再启动第二个实例。请关闭现有客户端后重试（由 MCP 启动时会自动读取 DevToolsActivePort），或改用 target:"browser"。',
          'ELECTRON_ATTACH_REQUIRED'
        );
      }
      this.log(`Electron launch failed: ${describeError(cause)}`);
      throw new EnvironmentError(`启动 SiYuan 桌面客户端失败：${describeError(cause)}`, 'ELECTRON_LAUNCH_FAILED');
    }
    if (this.closed) {
      await app.close().catch(() => undefined);
      throw closedError();
    }
    const conn: ElectronConnection = { mode: 'launch', app, executablePath, endpoint: '' };
    this.registerElectronConnection(conn);
    try {
      const endpoint = await this.waitForLaunchedDevToolsPort(timeout);
      if (!this.isElectronConnectionAlive(conn)) {
        throw new EnvironmentError('SiYuan 桌面客户端在读取 DevToolsActivePort 前已退出', 'ELECTRON_LAUNCH_FAILED');
      }
      conn.endpoint = endpoint;
      const pages = await this.waitForAppPages(conn, timeout);
      if (pages.length > 0) {
        conn.kernelOrigin = originOfPage(pages[0]!);
        return conn;
      }
      if (!this.closed) {
        throw new EnvironmentError(
          'SiYuan 桌面客户端已启动，但未出现 /stage/build/app/ 主窗口；若是首次运行，请先打开思源选择工作空间，或通过 workspace 参数指定工作空间',
          'ELECTRON_LAUNCH_FAILED'
        );
      }
      throw closedError();
    } catch (cause) {
      await this.closeElectronConnection(conn);
      throw cause;
    }
  }

  /** 启动后必须从 DevToolsActivePort 解析并验证实际 CDP 端口；读不到或端点无效视为启动失败。 */
  private async waitForLaunchedDevToolsPort(timeout: number): Promise<string> {
    const deadline = Date.now() + Math.max(timeout, 500);
    for (;;) {
      this.assertOpen();
      const info = this.dependencies.readDevToolsActivePort();
      if (info && (await this.dependencies.verifyDevToolsActivePort(info))) {
        this.log(`Electron DevToolsActivePort resolved: ${info.url}`);
        return info.url;
      }
      if (Date.now() >= deadline) break;
      await delay(100, this.closeController.signal);
    }
    throw new EnvironmentError(
      'SiYuan 桌面客户端已启动，但未从 DevToolsActivePort 读取到可用的远程调试端口；请确认 Electron 默认 userData 目录（SiYuan-Electron）可读写，且客户端以 --remote-debugging-port=0 启动',
      'ELECTRON_DEBUG_PORT_UNAVAILABLE'
    );
  }

  private firstAppOrigin(conn: ElectronConnection): string | null {
    try {
      const page = this.electronPagesList(conn).find(
        (item) => !item.isClosed() && isSiyuanAppUrl(item.url())
      );
      return page ? originOfPage(page) : null;
    } catch {
      return null;
    }
  }

  /** 查询内核当前工作空间目录；接口不可用或超时返回 null。 */
  async getKernelWorkspaceDir(kernelOrigin: string): Promise<string | null> {
    return await this.dependencies.fetchWorkspaceInfo(kernelOrigin, 2_000);
  }

  private async assertElectronWorkspace(conn: ElectronConnection, workspace: string | undefined): Promise<void> {
    const wanted = workspace?.trim();
    if (!wanted) return;
    const origin = conn.kernelOrigin ?? this.firstAppOrigin(conn);
    if (!origin) return;
    conn.kernelOrigin = origin;
    const observed = await this.getKernelWorkspaceDir(origin);
    if (observed && normalizeWorkspacePath(observed) !== normalizeWorkspacePath(wanted)) {
      throw new UserError(
        `工作空间不匹配：期望 ${resolvePath(wanted)}，当前桌面客户端打开的是 ${observed}。请先关闭当前客户端后用 launch_client 指定 workspace，或改用不带 workspace 的 launch_client。`,
        'WORKSPACE_MISMATCH'
      );
    }
  }

  async ensureElectron(
    workspace: string | undefined,
    timeout: number,
    options: EnsureElectronOptions = {}
  ): Promise<ElectronConnection> {
    this.assertOpen();
    const allowLaunch = options.allowLaunch !== false;
    let connectionPromise: Promise<ElectronConnection>;
    if (this.electron) {
      if (this.isElectronConnectionAlive(this.electron)) {
        connectionPromise = Promise.resolve(this.electron);
      } else {
        this.clearElectron(this.electron);
        connectionPromise = this.connectOrLaunchElectron(workspace, timeout, allowLaunch);
      }
    } else if (this.electronPromise) {
      connectionPromise = this.electronPromise;
    } else {
      connectionPromise = this.connectOrLaunchElectron(workspace, timeout, allowLaunch);
    }
    const conn = await connectionPromise;
    await this.assertElectronWorkspace(conn, workspace);
    return conn;
  }

  private connectOrLaunchElectron(
    workspace: string | undefined,
    timeout: number,
    allowLaunch: boolean
  ): Promise<ElectronConnection> {
    let pending!: Promise<ElectronConnection>;
    pending = (async () => {
      try {
        const endpoint = this.config.electronEndpoint;
        const tryAttach = async (
          candidate: { url: string; explicit: boolean }
        ): Promise<ElectronConnection | null> => {
          const attached = await this.attachElectron(candidate, timeout);
          if (!attached) return null;
          if (this.closed) {
            await this.closeElectronConnection(attached);
            throw closedError();
          }
          if (!this.isElectronConnectionAlive(attached)) {
            await this.closeElectronConnection(attached);
            throw new EnvironmentError(
              '桌面客户端调试连接在窗口就绪后已断开',
              'ELECTRON_ATTACH_FAILED'
            );
          }
          return attached;
        };

        let attached: ElectronConnection | null = null;
        if (endpoint.url) {
          attached = await tryAttach({ url: endpoint.url, explicit: endpoint.explicit });
        } else {
          // 默认流程：必须从 DevToolsActivePort 读取实际调试端口（适配 --remote-debugging-port=0）。
          const portInfo = this.dependencies.readDevToolsActivePort();
          if (portInfo) {
            if (await this.dependencies.verifyDevToolsActivePort(portInfo)) {
              this.log(`Attaching Electron via DevToolsActivePort: ${portInfo.url}`);
              attached = await tryAttach({ url: portInfo.url, explicit: false });
            } else {
              this.log(`Ignoring stale DevToolsActivePort: ${portInfo.url}`);
            }
          }
        }
        if (attached) {
          this.electron = attached;
          return attached;
        }
        if (!allowLaunch) {
          if (this.dependencies.findRunningSiyuanProcess()) {
            throw new EnvironmentError(
              '检测到 SiYuan 桌面客户端正在运行，但未从 DevToolsActivePort 读取到可连接的调试端口。请先关闭客户端后调用 launch_client（会以 --remote-debugging-port=0 启动），或显式配置 --electron-cdp-url / --electron-port。',
              'ELECTRON_ATTACH_REQUIRED'
            );
          }
          throw new EnvironmentError(
            '未检测到可连接的桌面客户端：请先调用 launch_client 启动桌面客户端（new_page 不会自动拉起桌面客户端）',
            'CLIENT_NOT_RUNNING'
          );
        }
        if (this.dependencies.findRunningSiyuanProcess()) {
          throw new EnvironmentError(
            '检测到 SiYuan 桌面客户端正在运行，但未从 DevToolsActivePort 读取到可连接的调试端口。请关闭客户端后调用 launch_client（会以 --remote-debugging-port=0 启动并读取 DevToolsActivePort），或显式配置 --electron-cdp-url / --electron-port，或改用 target:"browser"。',
            'ELECTRON_ATTACH_REQUIRED'
          );
        }
        const effectiveWorkspace = workspace ?? this.config.workspace ?? undefined;
        const launched = await this.launchElectron(effectiveWorkspace, timeout);
        if (this.closed) {
          await this.closeElectronConnection(launched);
          throw closedError();
        }
        if (!this.isElectronConnectionAlive(launched)) {
          await this.closeElectronConnection(launched);
          throw new EnvironmentError(
            'SiYuan 桌面客户端在窗口就绪后已退出',
            'ELECTRON_LAUNCH_FAILED'
          );
        }
        this.electron = launched;
        return launched;
      } finally {
        if (this.electronPromise === pending) this.electronPromise = null;
      }
    })();
    this.electronPromise = pending;
    return pending;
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
   * browser 模式只连接已在运行的思源内核/页面，不自动拉起桌面客户端或内核。
   * 目标 URL 不可达时直接报 SIYUAN_SERVER_UNAVAILABLE，提示显式使用 launch_client 或 sandbox_start。
   */
  async resolveBrowserUrl(frontend: Frontend, explicitUrl: string | null): Promise<string> {
    const targetUrl = explicitUrl
      ? frontendUrl(frontend, explicitUrl, { allowInsecure: this.config.allowInsecure })
      : frontendUrl(frontend, null, {
          port: this.config.port,
          allowInsecure: this.config.allowInsecure,
        });
    if (await this.isUrlReachable(targetUrl)) return targetUrl;
    throw new EnvironmentError(
      `无法连接思源服务 ${targetUrl}：请先调用 launch_client 启动桌面客户端，或调用 sandbox_start 启动沙盒内核（使用返回的 frontendUrl 作为 url），或检查指定 url 是否可达`,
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

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = (async () => {
      this.closed = true;
      if (!this.closeController.signal.aborted) this.closeController.abort(closedError());
      const contexts = [...this.contexts.values()];
      this.contexts.clear();
      const connections = [...this.electronStates.keys()];
      const pending: Promise<unknown>[] = [];
      if (this.browserPromise) pending.push(this.browserPromise.then(() => undefined));
      if (this.electronPromise) pending.push(this.electronPromise.then(() => undefined));
      for (const contextPromise of this.pendingContexts) {
        pending.push(contextPromise.then(() => undefined));
      }
      this.electron = null;
      this.electronPromise = null;
      const browser = this.browser;
      this.browser = null;
      this.browserPromise = null;
      await Promise.allSettled(contexts.map((context) => context.close()));
      await Promise.allSettled(connections.map((connection) => this.closeElectronConnection(connection)));
      this.electronStates.clear();
      await settleWithTimeout(pending, 5_000);
      if (browser) await closeWithTimeout(() => browser.close(), 5_000);
    })();
    return this.closePromise;
  }
}
