/**
 * 浏览器/桌面客户端生命周期管理：独立于 McpContext，负责 Chrome 启动、隔离上下文缓存与断线/关闭清理；
 * Electron 附加/拉起与连接状态委托给 ElectronManager。作为外部统一入口。
 */
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { ServerConfig } from './config/ServerConfig.ts';
import { DESKTOP_VIEWPORT } from './config/viewport.ts';
import { EnvironmentError, describeError } from './utils/errors.ts';
import { settleWithin } from './utils/async.ts';
import {
  ElectronManager,
  type ElectronConnection,
  type ElectronDependencies,
  type EnsureElectronOptions,
} from './electron/ElectronManager.ts';

export type { ElectronConnection, EnsureElectronOptions } from './electron/ElectronManager.ts';

export interface BrowserManagerOptions {
  onBrowserDisconnected?: () => void;
  onElectronDisconnected?: (connection: ElectronConnection) => void;
}

export interface BrowserManagerDependencies extends ElectronDependencies {
  launchBrowser?: typeof chromium.launch;
}

function closedError(): EnvironmentError {
  return new EnvironmentError('浏览器管理器已关闭', 'BROWSER_MANAGER_CLOSED');
}

function isClosedError(cause: unknown): boolean {
  return cause instanceof EnvironmentError && cause.code === 'BROWSER_MANAGER_CLOSED';
}

export class BrowserManager {
  private browser: Browser | null = null;
  private browserPromise: Promise<Browser> | null = null;
  private readonly contexts = new Map<string | null, BrowserContext>();
  /** 当前活动 browser 下每个 key 的单份在途创建 Promise；注册/失败/断线/关闭均按身份清理。 */
  private readonly inflightContexts = new Map<string | null, { browser: Browser; promise: Promise<BrowserContext> }>();
  private readonly electronManager: ElectronManager;
  private closePromise: Promise<void> | null = null;
  private closed = false;
  private readonly config: ServerConfig;
  private readonly log: (message: string) => void;
  private readonly options: BrowserManagerOptions;
  private readonly launchBrowserImpl: typeof chromium.launch;

  constructor(
    config: ServerConfig = ServerConfig.create({ env: process.env }),
    log: (message: string) => void = () => undefined,
    options: BrowserManagerOptions = {},
    dependencies: BrowserManagerDependencies = {}
  ) {
    this.config = config;
    this.log = log;
    this.options = options;
    this.launchBrowserImpl = dependencies.launchBrowser ?? ((launchOptions) => chromium.launch(launchOptions));
    this.electronManager = new ElectronManager({
      config,
      log,
      ...(options.onElectronDisconnected ? { onElectronDisconnected: options.onElectronDisconnected } : {}),
      dependencies,
    });
  }

  get electronConnection(): ElectronConnection | null {
    return this.electronManager.connection;
  }

  get activeBrowser(): Browser | null {
    return this.browser;
  }

  private assertOpen(): void {
    if (this.closed) throw closedError();
  }

  /** 按 browser 实例身份清理当前引用、缓存 context 与该实例的 inflight 记录；幂等，不触达新代连接。 */
  private invalidateBrowser(browser: Browser, notify: boolean): void {
    if (this.browser !== browser) return;
    this.browser = null;
    this.browserPromise = null;
    this.contexts.clear();
    for (const [key, entry] of this.inflightContexts) {
      if (entry.browser === browser) this.inflightContexts.delete(key);
    }
    if (notify) this.options.onBrowserDisconnected?.();
  }

  async ensureBrowser(): Promise<Browser> {
    this.assertOpen();
    const current = this.browser;
    if (current) {
      if (current.isConnected()) return current;
      // disconnected 事件尚未送达但已失联：先按实例失效旧 contexts/inflight，再重启。
      this.invalidateBrowser(current, true);
    }
    const pending = this.browserPromise ??= this.launchBrowser();
    try {
      await pending;
      this.assertOpen();
      // await 后重查当前 browser 缓存：并发启动可能已完成并由他人写回更新连接。
      if (this.browser && this.browser.isConnected()) return this.browser;
      if (this.browser) this.invalidateBrowser(this.browser, true);
      throw new EnvironmentError('浏览器连接在启动完成后已断开，请重试', 'BROWSER_LAUNCH_FAILED');
    } finally {
      if (this.browserPromise === pending) this.browserPromise = null;
    }
  }

  private async launchBrowser(): Promise<Browser> {
    const headless = this.config.headless;
    const channel = this.config.browserChannel;
    this.log(`Launching Chrome (channel=${channel}, headless=${headless})`);
    try {
      const browser = await this.launchBrowserImpl({ channel, headless });
      if (this.closed) {
        await settleWithin([Promise.resolve().then(() => browser.close())], 5_000);
        throw closedError();
      }
      this.browser = browser;
      this.log(`Chrome launched (channel=${channel})`);
      browser.once('disconnected', () => {
        // 仅当该 browser 仍是当前实例时清理并回调；迟到的断线事件不会清除新代连接或重复通知。
        this.invalidateBrowser(browser, true);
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
    }
  }

  async getContext(key: string | null): Promise<{ context: BrowserContext; key: string | null }> {
    this.assertOpen();
    for (let attempt = 0; attempt < 3; attempt++) {
      const known = this.browser;
      if (known) {
        if (known.isConnected()) {
          // 缓存 context 仅属于当前 browser；browser 存活时直接返回，不重复 isConnected。
          const cached = this.contexts.get(key);
          if (cached) return { context: cached, key };
        } else {
          // 旧 browser 尚未发 disconnected 但已失联：按实例统一失效其 contexts/inflight，避免同 key 返回旧 context。
          this.invalidateBrowser(known, true);
        }
      }

      const browser = await this.ensureBrowser();
      this.assertOpen();
      if (this.browser !== browser || !browser.isConnected()) {
        if (this.browser === browser) this.invalidateBrowser(browser, true);
        continue;
      }

      // await ensureBrowser 后重查缓存：并发同 key 请求可能已完成创建并移除 inflight。
      const cachedAfterWait = this.contexts.get(key);
      if (cachedAfterWait) return { context: cachedAfterWait, key };

      const pending = this.inflightContexts.get(key);
      if (pending && pending.browser === browser) {
        return { context: await pending.promise, key };
      }

      // 同步创建并登记 inflight（在任何新 await 让出之前），保证并发同 key 复用同一个 Promise。
      const promise = this.createContextForBrowser(key, browser);
      this.inflightContexts.set(key, { browser, promise });
      try {
        return { context: await promise, key };
      } finally {
        if (this.inflightContexts.get(key)?.promise === promise) this.inflightContexts.delete(key);
      }
    }
    throw new EnvironmentError('浏览器连接在创建上下文期间多次变化，请重试', 'BROWSER_LAUNCH_FAILED');
  }

  private async createContextForBrowser(key: string | null, browser: Browser): Promise<BrowserContext> {
    const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT, locale: 'zh-CN' });
    // 迟到结果校验：已关闭或 browser 已换代/断开时尽力关闭（有界等待 close）并拒绝，绝不写回缓存。
    if (this.closed || this.browser !== browser || !browser.isConnected()) {
      await settleWithin([Promise.resolve().then(() => context.close())], 5_000);
      throw this.closed ? closedError() : new EnvironmentError('浏览器连接已断开，新建上下文已作废', 'BROWSER_LAUNCH_FAILED');
    }
    this.contexts.set(key, context);
    context.once('close', () => {
      if (this.contexts.get(key) === context) this.contexts.delete(key);
    });
    return context;
  }

  async ensureElectron(
    workspace: string | undefined,
    timeout: number,
    options: EnsureElectronOptions = {}
  ): Promise<ElectronConnection> {
    this.assertOpen();
    return this.electronManager.ensureElectron(workspace, timeout, options);
  }

  async waitForAppPages(conn: ElectronConnection, timeout: number): Promise<Page[]> {
    this.assertOpen();
    return this.electronManager.waitForAppPages(conn, timeout);
  }

  async releaseContext(key: string | null): Promise<void> {
    if (key === null) return;
    const context = this.contexts.get(key);
    if (!context) return;
    this.contexts.delete(key);
    await context.close().catch(() => undefined);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = (async () => {
      // 同步置关闭标志并立即挂 allSettled 观察所有在途 Promise，再进入有界 best-effort 清理。
      this.closed = true;
      const contexts = [...this.contexts.values()];
      this.contexts.clear();
      const pendingContexts = [...this.inflightContexts.values()].map((entry) => entry.promise);
      this.inflightContexts.clear();
      const browser = this.browser;
      this.browser = null;
      const browserPromise = this.browserPromise;
      this.browserPromise = null;

      try {
        const electronClose = this.electronManager.close();
        await Promise.all([
          electronClose,
          settleWithin(pendingContexts, 5_000),
          settleWithin(contexts.map((context) => Promise.resolve().then(() => context.close())), 5_000),
          browserPromise ? settleWithin([browserPromise], 5_000) : Promise.resolve(),
        ]);
      } finally {
        if (browser) {
          await settleWithin([Promise.resolve().then(() => browser.close())], 5_000);
        }
      }
    })();
    return this.closePromise;
  }
}
