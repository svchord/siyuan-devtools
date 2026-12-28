/**
 * 页面与窗口自动发现：监听 BrowserContext / ElectronApplication 新页面事件，延后一任务合并重复发现，
 * 负责 popup 受控采纳回调、发现接纳与后台初始化编排；ID 分配、任务队列与 entry 构造由 McpContext 经窄回调控制。
 */
import type { BrowserContext, ElectronApplication, Page } from 'playwright-core';
import type { ElectronConnection } from '../BrowserManager.ts';
import type { TargetKind } from '../config/target.ts';
import { detectFrontendFromUrl, type Frontend } from '../config/url.ts';
import { viewportFor, type Viewport } from '../config/viewport.ts';
import type { ElectronMode } from '../types.ts';
import { UserError } from '../utils/errors.ts';
import type { SandboxRouter } from '../sandbox/SandboxRouter.ts';
import type { McpPage } from '../McpPage.ts';
import type { KnownPageCandidate } from './actions/PageActionRunner.ts';
import type { PageRegistry } from './PageRegistry.ts';

export interface PageDiscoveryMeta {
  target: TargetKind;
  contextKey: string | null;
  electronMode: ElectronMode | null;
  electronApp: ElectronApplication | null;
}

export interface PageDiscoveryEntryInput {
  page: Page;
  context: BrowserContext;
  meta: PageDiscoveryMeta;
  frontend: Frontend;
  viewport: Viewport;
}

export interface PageDiscoveryOptions {
  registry: PageRegistry;
  sandboxRouter: SandboxRouter;
  readyTimeoutMs: number;
  isClosed: () => boolean;
  createEntry: (input: PageDiscoveryEntryInput) => McpPage;
  beginInit: (id: number) => void;
  endInit: (id: number) => void;
  cleanupFailedInit: (entry: McpPage, meta: PageDiscoveryMeta) => Promise<void>;
}

export class PageDiscovery {
  readonly #registry: PageRegistry;
  readonly #sandboxRouter: SandboxRouter;
  readonly #readyTimeoutMs: number;
  readonly #isClosed: () => boolean;
  readonly #createEntry: (input: PageDiscoveryEntryInput) => McpPage;
  readonly #beginInit: (id: number) => void;
  readonly #endInit: (id: number) => void;
  readonly #cleanupFailedInit: (entry: McpPage, meta: PageDiscoveryMeta) => Promise<void>;

  private readonly watchedContexts = new WeakSet<BrowserContext>();
  private readonly watchedElectronApps = new WeakSet<ElectronApplication>();
  private readonly discoveryDisposers = new Set<() => void>();
  private readonly pendingAdoptions = new WeakMap<Page, Promise<McpPage | null>>();
  /** electron close_page 只解除 MCP 跟踪后，避免自动发现把同一窗口重新注册回来。 */
  private readonly dismissedPages = new WeakSet<Page>();
  /** 每个底层 Page 最多一个待派发定时器，重复事件直接合并；timer 回调与 dispose 都清理此表。 */
  private readonly pendingTimers = new Map<Page, ReturnType<typeof setTimeout>>();
  private disposed = false;

  constructor(options: PageDiscoveryOptions) {
    this.#registry = options.registry;
    this.#sandboxRouter = options.sandboxRouter;
    this.#readyTimeoutMs = options.readyTimeoutMs;
    this.#isClosed = options.isClosed;
    this.#createEntry = options.createEntry;
    this.#beginInit = options.beginInit;
    this.#endInit = options.endInit;
    this.#cleanupFailedInit = options.cleanupFailedInit;
  }

  /** 动作反馈 / popup 注册共用的页面发现回调（由 McpContext 挂到新建 entry 上）。 */
  hooksFor(meta: PageDiscoveryMeta): {
    onPopup: (page: Page) => Promise<{ pageId: number; url: string } | null>;
    listKnownPages: () => KnownPageCandidate[];
  } {
    return {
      onPopup: async (popup) => {
        const adopted = await this.adoptDiscoveredPage(popup, meta);
        return adopted ? { pageId: adopted.id, url: adopted.url } : null;
      },
      listKnownPages: () =>
        this.#registry.list().map((entry) => ({ pageId: entry.id, url: entry.url, page: entry.page })),
    };
  }

  watchContext(context: BrowserContext, meta: PageDiscoveryMeta): void {
    if (this.disposed || typeof context.on !== 'function' || this.watchedContexts.has(context)) return;
    this.watchedContexts.add(context);
    // 存活 token：context 关闭后，本 watcher 已排定或正在 await opener/URL 的发现一律失效；不影响其它 watcher 或 popup hook。
    const token = { active: true };
    const onPage = (page: Page): void => {
      this.scheduleDiscovery(page, meta, token);
    };
    context.on('page', onPage);
    const dispose = () => {
      if (!token.active) return;
      token.active = false;
      this.discoveryDisposers.delete(dispose);
      this.watchedContexts.delete(context);
      context.off('page', onPage);
      context.off('close', dispose);
    };
    this.discoveryDisposers.add(dispose);
    context.on('close', dispose);
  }

  watchElectronConnection(conn: ElectronConnection): void {
    if (this.disposed) return;
    if (conn.mode === 'launch') {
      if (typeof conn.app.on !== 'function' || this.watchedElectronApps.has(conn.app)) return;
      this.watchedElectronApps.add(conn.app);
      const token = { active: true };
      const meta: PageDiscoveryMeta = {
        target: 'electron',
        contextKey: null,
        electronMode: 'launch',
        electronApp: conn.app,
      };
      const onWindow = (page: Page): void => {
        this.scheduleDiscovery(page, meta, token);
      };
      conn.app.on('window', onWindow);
      const dispose = () => {
        if (!token.active) return;
        token.active = false;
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
      contextKey: null,
      electronMode: 'attach',
      electronApp: null,
    };
    const contexts = conn.browser && typeof conn.browser.contexts === 'function' ? conn.browser.contexts() : [];
    for (const context of contexts) this.watchContext(context, meta);
  }

  /** electron 解除跟踪后标记不再自动采纳（不关闭底层窗口）。 */
  dismissPage(page: Page): void {
    this.dismissedPages.add(page);
  }

  scheduleDiscovery(page: Page, meta: PageDiscoveryMeta, token?: { active: boolean }): void {
    if (this.disposed || this.#isClosed() || (token && !token.active)) return;
    if (this.pendingTimers.has(page)) return;
    // 延后一个任务：显式 new_page 正在注册的页面会在事件派发后的微任务里完成登记。
    const timer = setTimeout(() => {
      this.pendingTimers.delete(page);
      if (this.disposed || this.#isClosed() || (token && !token.active)) return;
      void this.adoptDiscoveredPage(page, meta, token).catch(() => undefined);
    }, 0);
    this.pendingTimers.set(page, timer);
  }

  adoptDiscoveredPage(page: Page, meta: PageDiscoveryMeta, token?: { active: boolean }): Promise<McpPage | null> {
    if (this.disposed || this.#isClosed() || (token && !token.active)) return Promise.resolve(null);
    if (this.dismissedPages.has(page) || page.isClosed()) return Promise.resolve(null);
    const existing = this.#registry.findByPlaywrightPage(page);
    if (existing) return Promise.resolve(existing);
    const pending = this.pendingAdoptions.get(page);
    if (pending) return pending;
    const promise = this.discoverPage(page, meta, token)
      .catch(() => null)
      .finally(() => {
        this.pendingAdoptions.delete(page);
      });
    this.pendingAdoptions.set(page, promise);
    return promise;
  }

  async discoverPage(page: Page, meta: PageDiscoveryMeta, token?: { active: boolean }): Promise<McpPage | null> {
    const isStale = (): boolean => this.disposed || this.#isClosed() || (token !== undefined && !token.active);
    if (isStale() || this.dismissedPages.has(page) || page.isClosed()) return null;
    const existing = this.#registry.findByPlaywrightPage(page);
    if (existing) return existing;
    if (!/^https?:\/\//i.test(page.url())) {
      if (meta.target === 'electron' && typeof page.waitForURL === 'function') {
        await page.waitForURL(/^https?:\/\//i, { timeout: 3000 }).catch(() => undefined);
      }
      if (!/^https?:\/\//i.test(page.url()) || isStale() || page.isClosed()) return null;
    }
    if (isStale() || this.dismissedPages.has(page) || page.isClosed()) return null;
    if (meta.target === 'browser') {
      const opener = await page.opener?.().catch(() => null);
      if (isStale() || page.isClosed()) return null;
      this.#sandboxRouter.inheritOrRememberOwner(page, opener ?? null);
      if (!this.#sandboxRouter.isDiscoveredPageAllowed(page)) {
        // 受限会话不登记其他内核的弹出页，也不让它脱离管理留在 Chrome 中。
        await page.close().catch(() => undefined);
        return null;
      }
    }
    if (isStale() || this.dismissedPages.has(page) || page.isClosed()) return null;
    const existingLater = this.#registry.findByPlaywrightPage(page);
    if (existingLater) return existingLater;

    let context: BrowserContext;
    try {
      context = page.context();
    } catch {
      return null;
    }
    if (isStale()) return null;
    const frontend = detectFrontendFromUrl(page.url()) ?? (meta.target === 'electron' ? 'app' : 'desktop');
    const entry = this.#createEntry({
      page,
      context,
      meta,
      frontend,
      viewport: viewportFor(frontend),
    });
    const id = entry.id;
    this.#registry.register(entry);
    // 自动发现不抢占当前选中页；只有此前没有任何页面时才设为选中。
    if (this.#registry.selectedId === null) this.#registry.select(id);
    this.#beginInit(id);
    const setup = (async () => {
      try {
        await entry.initialize();
        await entry.maybeWaitForReady(this.#readyTimeoutMs);
        if (page.isClosed() || !this.#registry.has(id) || isStale()) {
          throw new UserError(`页面 ${id} 已关闭`, 'PAGE_CLOSED');
        }
        // readActualViewport 的 observe 对页面关闭容错返回；读取结束后必须复查关闭/注册/关停状态，统一走失败清理。
        const viewport = await entry.readActualViewport();
        if (page.isClosed() || !this.#registry.has(id) || isStale()) {
          throw new UserError(`页面 ${id} 已关闭`, 'PAGE_CLOSED');
        }
        entry.viewport = viewport;
      } catch (cause) {
        await this.#cleanupFailedInit(entry, meta);
        throw cause;
      } finally {
        this.#endInit(id);
      }
    })();
    entry.setSetupPromise(setup);
    return entry;
  }

  /** 取消尚未派发的发现定时器并移除全部 watcher；容忍目标已断开。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const timer of this.pendingTimers.values()) clearTimeout(timer);
    this.pendingTimers.clear();
    for (const dispose of [...this.discoveryDisposers]) {
      try {
        dispose();
      } catch {
        // 连接已断开时 off 可能失败，忽略并继续移除其它 watcher。
      }
    }
    this.discoveryDisposers.clear();
  }
}
