/** McpContext 生命周期、页面注册表与失败回滚；使用 fake BrowserManager/Page。 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { BrowserContext, ElectronApplication, Page } from 'playwright-core';
import type { BrowserManager, ElectronConnection } from '../src/BrowserManager.ts';
import { ServerConfig } from '../src/config/ServerConfig.ts';
import { McpContext } from '../src/McpContext.ts';
import { McpPage } from '../src/McpPage.ts';
import { ToolHandler } from '../src/ToolHandler.ts';
import { emulationTools } from '../src/tools/emulation.ts';

const APP_URL = 'http://127.0.0.1:6806/stage/build/app/';
const DESKTOP_URL = 'http://127.0.0.1:6806/stage/build/desktop/';

import { deferred } from './helpers/deferred.ts';
function fakePage(options: {
  url?: string;
  failGoto?: boolean;
  failWait?: boolean;
  closeAfterReady?: boolean;
} = {}) {
  const emitter = new EventEmitter();
  let closed = false;
  const cdp = {
    send: vi.fn(async () => undefined),
    detach: vi.fn(async () => undefined),
  };
  const context = {
    newCDPSession: vi.fn(async () => cdp),
  } as unknown as BrowserContext;
  const mainFrame = {};
  const evaluate = vi.fn(async () => ({
    viewport: { width: 1024, height: 768 },
    themeMode: 'light',
    uiDensity: 'default',
  }));
  const waitForFunction = vi.fn(async () => {
    if (options.failWait) throw new Error('ready timeout');
    if (options.closeAfterReady) await close();
  });
  const goto = vi.fn(async () => {
    if (options.failGoto) throw new Error('navigation failed');
  });
  const close = vi.fn(async () => {
    if (closed) return;
    closed = true;
    emitter.emit('close');
  });
  const originalOff = emitter.off.bind(emitter);
  const off = vi.fn((event: string | symbol, listener: (...args: unknown[]) => void) => {
    originalOff(event, listener);
    return emitter;
  });
  const page = Object.assign(emitter, {
    context: () => context,
    mainFrame: () => mainFrame,
    isClosed: () => closed,
    url: () => options.url ?? APP_URL,
    title: vi.fn(async () => 'SiYuan'),
    evaluate,
    waitForFunction,
    goto,
    close,
    off,
  }) as unknown as Page;
  return { page, context, cdp, evaluate, waitForFunction, goto, close, off };
}

function fakeBrowserManager(pages: Page[] = []) {
  const context = {
    newPage: vi.fn(async () => pages.shift()!),
    close: vi.fn(async () => undefined),
    newCDPSession: vi.fn(async () => ({
      send: vi.fn(async () => undefined),
      detach: vi.fn(async () => undefined),
    })),
  } as unknown as BrowserContext;
  const app = new EventEmitter() as unknown as ElectronApplication;
  const connection: ElectronConnection = {
    mode: 'launch',
    app,
    executablePath: 'fake-electron',
    endpoint: 'http://127.0.0.1:51501',
  };
  const manager = {
    getContext: vi.fn(async (name: string | null) => ({
      context,
      key: name,
    })),
    ensureElectron: vi.fn(async () => connection),
    waitForAppPages: vi.fn(async () => pages),
    releaseContext: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    electronConnection: connection,
  };
  return {
    manager: manager as unknown as BrowserManager,
    stub: manager,
    context,
    connection,
  };
}

function createContext(manager: BrowserManager): McpContext {
  return new McpContext(ServerConfig.create({ env: {} }), () => undefined, manager);
}

describe('McpContext lifecycle', () => {
  it('等待页面初始化期间出现弹窗时释放队列，让调用方可以处理弹窗', async () => {
    const fake = fakePage({ url: DESKTOP_URL });
    const context = createContext(fakeBrowserManager([fake.page]).manager);
    const { pageId } = await context.newPage({ target: 'browser' });
    const entry = context.getPage(pageId);
    const setup = deferred<void>();
    entry.setSetupPromise(setup.promise);
    const waiting = vi.spyOn(entry, 'waitSetup');
    const handler = new ToolHandler(emulationTools.find((tool) => tool.name === 'resize_page')!);
    const result = handler.handle({ pageId, width: 900, height: 700 }, context);
    try {
      await vi.waitFor(() => expect(waiting).toHaveBeenCalled());
      (fake.page as unknown as EventEmitter).emit('dialog', {
        type: () => 'alert', message: () => 'test', dismiss: async () => setup.resolve(),
      });
      const response = await Promise.race([result, new Promise<null>((resolve) => setTimeout(resolve, 500, null))]);
      expect(response?.content[0]).toMatchObject({ text: expect.stringContaining('DIALOG_OPEN') });
      await entry.dialogCollector.handle(undefined, 'dismiss');
      await entry.waitSetup();
    } finally {
      setup.resolve();
      await context.close();
    }
  });

  it('用户关闭页面后移除注册、重选页面并拒绝该页排队任务', async () => {
    const page = fakePage({ url: DESKTOP_URL });
    const fake = fakeBrowserManager([page.page]);
    fake.stub.getContext.mockImplementation(async (name: string | null) => ({
      context: {
        newPage: async () => page.page,
      } as unknown as BrowserContext,
      key: name,
    }));
    const context = createContext(fake.manager);
    await context.newPage({ target: 'browser', frontend: 'desktop', url: DESKTOP_URL });
    const queue = context.pageTaskQueue(1);

    await page.close();

    expect(context.getSelectedPageId()).toBeNull();
    expect(await context.listPages()).toEqual([]);
    await expect(queue.scheduleTask()).rejects.toMatchObject({ code: 'PAGE_CLOSED' });
    await context.close();
  });

  it('Chrome 创建标签失败时原样抛原异常且只释放一次隔离上下文', async () => {
    const fake = fakeBrowserManager();
    const boom = new Error('new page failed');
    vi.mocked(fake.context.newPage).mockRejectedValueOnce(boom);
    const context = createContext(fake.manager);
    const caught = await context.newPage({ target: 'browser', isolatedContext: 'iso' }).then(
      () => null,
      (e: unknown) => e
    );
    expect(caught).toBe(boom);
    expect(fake.stub.releaseContext).toHaveBeenCalledTimes(1);
    expect(fake.stub.releaseContext).toHaveBeenCalledWith('iso');
    await context.close();
  });

  it('browser new_page 失败会关闭页面并释放隔离上下文', async () => {
    const page = fakePage({ url: DESKTOP_URL, failGoto: true });
    const fake = fakeBrowserManager();
    fake.stub.getContext.mockImplementation(async (name: string | null) => ({
      context: {
        newPage: async () => page.page,
      } as unknown as BrowserContext,
      key: name,
    }));
    const context = createContext(fake.manager);
    page.off.mockImplementation(() => {
      throw new Error('dispose failed');
    });

    await expect(
      context.newPage({
        target: 'browser',
        frontend: 'desktop',
        url: DESKTOP_URL,
        isolatedContext: 'iso',
      })
    ).rejects.toMatchObject({ code: 'NAVIGATION_ERROR' });

    expect(page.close).toHaveBeenCalledTimes(1);
    expect(page.off).toHaveBeenCalledWith('framenavigated', expect.any(Function));
    expect(page.off).toHaveBeenCalledWith('close', expect.any(Function));
    expect(fake.stub.releaseContext).toHaveBeenCalledWith('iso');
    expect(await context.listPages()).toEqual([]);
    await context.close();
  });

  it('页面在初始化期间关闭时不会留在注册表中', async () => {
    const page = fakePage({ url: DESKTOP_URL, closeAfterReady: true });
    const fake = fakeBrowserManager([page.page]);
    fake.stub.getContext.mockImplementation(async (name: string | null) => ({
      context: {
        newPage: async () => page.page,
      } as unknown as BrowserContext,
      key: name,
    }));
    const context = createContext(fake.manager);

    await expect(
      context.newPage({ target: 'browser', frontend: 'desktop', url: DESKTOP_URL })
    ).rejects.toMatchObject({ code: 'PAGE_CLOSED' });

    expect(context.getSelectedPageId()).toBeNull();
    expect(await context.listPages()).toEqual([]);
    await context.close();
  });

  it('Electron 部分窗口采纳失败时回滚本轮已采纳页面', async () => {
    const first = fakePage({ url: APP_URL });
    const second = fakePage({ url: APP_URL, failWait: true });
    const fake = fakeBrowserManager([first.page, second.page]);
    const context = createContext(fake.manager);

    await expect(context.newPage({ target: 'electron' })).rejects.toMatchObject({
      code: 'READY_TIMEOUT',
    });

    expect(context.getSelectedPageId()).toBeNull();
    expect(await context.listPages()).toEqual([]);
    expect(first.off).toHaveBeenCalled();
    expect(second.off).toHaveBeenCalled();
    await context.close();
  });

  it('attach 模式没有窗口时返回独立的错误码', async () => {
    const fake = fakeBrowserManager();
    (fake.connection as { mode: 'launch' | 'attach' }).mode = 'attach';
    const context = createContext(fake.manager);

    await expect(context.newPage({ target: 'electron' })).rejects.toMatchObject({
      code: 'ELECTRON_ATTACH_NO_WINDOW',
    });
    await context.close();
  });

  it('close 会拒绝排队任务、等待运行中任务且关闭后不再接受工具操作', async () => {
    const fake = fakeBrowserManager();
    const context = createContext(fake.manager);
    const gate = deferred<void>();
    let releaseRunning!: () => void;
    const running = (async () => {
      const guard = await context.taskQueue.scheduleTask();
      releaseRunning = guard.release;
      await gate.promise;
      guard.release();
    })();
    const queued = context.taskQueue.scheduleTask();
    await vi.waitFor(() => expect(releaseRunning).toBeTypeOf('function'));

    const closing = context.close();
    const secondClose = context.close();
    expect(secondClose).toBe(closing);
    await expect(queued).rejects.toMatchObject({ code: 'CONTEXT_CLOSED' });

    let finished = false;
    void closing.then(() => {
      finished = true;
    });
    await Promise.resolve();
    expect(finished).toBe(false);

    gate.resolve();
    await running;
    await closing;
    expect(finished).toBe(true);
    expect(fake.stub.close).toHaveBeenCalledTimes(1);
    await expect(context.listPages()).rejects.toMatchObject({ code: 'CONTEXT_CLOSED' });
    await expect(context.newPage({ target: 'browser', frontend: 'desktop', url: DESKTOP_URL }))
      .rejects.toMatchObject({ code: 'CONTEXT_CLOSED' });
  });

  it('单页 dispose 抛错不会跳过 BrowserManager.close', async () => {
    const page = fakePage({ url: DESKTOP_URL });
    const fake = fakeBrowserManager([page.page]);
    fake.stub.getContext.mockImplementation(async (name: string | null) => ({
      context: {
        newPage: async () => page.page,
      } as unknown as BrowserContext,
      key: name,
    }));
    const context = createContext(fake.manager);
    await context.newPage({ target: 'browser', frontend: 'desktop', url: DESKTOP_URL });
    page.off.mockImplementation(() => {
      throw new Error('dispose failed');
    });

    await expect(context.close()).resolves.toBeUndefined();
    expect(fake.stub.close).toHaveBeenCalledTimes(1);
  });

  it('反复关闭隔离上下文时同步释放发现监听器和清理回调', async () => {
    const fake = fakeBrowserManager([]);
    const context = createContext(fake.manager);
    for (let i = 0; i < 3; i++) {
      const page = fakePage({ url: DESKTOP_URL });
      const group = Object.assign(new EventEmitter(), {
        newPage: async () => page.page,
        newCDPSession: async () => ({ send: async () => undefined, detach: async () => undefined }),
      });
      fake.stub.getContext.mockResolvedValueOnce({ context: group as unknown as BrowserContext, key: 'isolated' });
      await context.newPage({ target: 'browser', isolatedContext: 'isolated' });
      expect(group.listenerCount('page')).toBe(1);
      group.emit('close');
      expect(group.listenerCount('page')).toBe(0);
      expect(group.listenerCount('close')).toBe(0);
      await page.page.close();
      // 行为断言：原 context 即使随后再派发 page 事件也不会触发发现或残留页面。
      const stray = fakePage({ url: DESKTOP_URL });
      group.emit('page', stray.page);
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(await context.listPages()).toEqual([]);
    }
    await context.close();
  });

  it('browser context 出现新页面时自动注册，不抢占当前选中页', async () => {
    const first = fakePage({ url: DESKTOP_URL });
    const second = fakePage({ url: APP_URL });
    const browserContext = Object.assign(new EventEmitter(), {
      newPage: vi.fn(async () => first.page),
      close: vi.fn(async () => undefined),
      newCDPSession: vi.fn(async () => ({
        send: vi.fn(async () => undefined),
        detach: vi.fn(async () => undefined),
      })),
    });
    const fake = fakeBrowserManager([first.page]);
    fake.stub.getContext.mockImplementation(async (name: string | null) => ({
      context: browserContext as unknown as BrowserContext,
      key: name,
    }));
    const context = createContext(fake.manager);
    await context.newPage({ target: 'browser', frontend: 'desktop', url: DESKTOP_URL });

    browserContext.emit('page', second.page);
    await vi.waitFor(async () => {
      expect(await context.listPages()).toHaveLength(2);
    });
    const pages = await context.listPages();
    expect(pages.map((page) => page.pageId)).toEqual([1, 2]);
    expect(pages[0]?.selected).toBe(true);
    expect(pages[1]?.selected).toBe(false);
    expect(pages[1]?.frontend).toBe('app');
    await context.close();
  });

  it('Electron launch 模式出现新窗口时自动采纳；close_page 解除跟踪后不再自动注册回来', async () => {
    const first = fakePage({ url: APP_URL });
    const second = fakePage({ url: APP_URL });
    const fake = fakeBrowserManager([first.page]);
    const appEmitter = fake.connection.app as unknown as EventEmitter;
    const context = createContext(fake.manager);
    await context.newPage({ target: 'electron' });

    appEmitter.emit('window', second.page);
    await vi.waitFor(async () => {
      expect(await context.listPages()).toHaveLength(2);
    });

    // electron close_page 只解除 MCP 跟踪，不关闭真实窗口。
    await context.closePage(1);
    expect(first.close).not.toHaveBeenCalled();
    expect((await context.listPages()).map((page) => page.pageId)).toEqual([2]);

    appEmitter.emit('window', first.page);
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
    expect((await context.listPages()).map((page) => page.pageId)).toEqual([2]);
    await context.close();
  });

  it('browser isolatedContext 原名保留（含 __default__ / __electron__），info 与闲置释放不误伤默认或 electron', async () => {
    const pages = [
      fakePage({ url: DESKTOP_URL }),
      fakePage({ url: DESKTOP_URL }),
      fakePage({ url: DESKTOP_URL }),
    ];
    const fake = fakeBrowserManager();
    const contextsByName = new Map<string | null, BrowserContext>();
    fake.stub.getContext.mockImplementation(async (name: string | null) => {
      let ctx = contextsByName.get(name);
      if (!ctx) {
        const idx = contextsByName.size;
        ctx = {
          newPage: vi.fn(async () => pages[idx]!.page),
          close: vi.fn(async () => undefined),
          newCDPSession: async () => ({ send: async () => undefined, detach: async () => undefined }),
        } as unknown as BrowserContext;
        contextsByName.set(name, ctx);
      }
      return { context: ctx, key: name };
    });
    const context = createContext(fake.manager);
    try {
      const namedDefault = await context.newPage({ target: 'browser', frontend: 'desktop', url: DESKTOP_URL, isolatedContext: '__default__' });
      const namedElectron = await context.newPage({ target: 'browser', frontend: 'desktop', url: DESKTOP_URL, isolatedContext: '__electron__' });
      const def = await context.newPage({ target: 'browser', frontend: 'desktop', url: DESKTOP_URL });
      expect(namedDefault.isolatedContext).toBe('__default__');
      expect(namedElectron.isolatedContext).toBe('__electron__');
      expect(def.isolatedContext).toBeNull();

      const electronPage = fakePage({ url: APP_URL });
      fake.stub.waitForAppPages.mockResolvedValueOnce([electronPage.page]);
      const electronInfo = await context.newPage({ target: 'electron' });
      expect(electronInfo.isolatedContext).toBeNull();
      expect(context.getPage(electronInfo.pageId).contextKey).toBeNull();
      await context.closePage(electronInfo.pageId);
      expect(fake.stub.releaseContext).not.toHaveBeenCalled();

      await context.closePage(namedDefault.pageId);
      expect(fake.stub.releaseContext).toHaveBeenCalledWith('__default__');
      expect(fake.stub.releaseContext).not.toHaveBeenCalledWith(null);

      await context.closePage(namedElectron.pageId);
      expect(fake.stub.releaseContext).toHaveBeenCalledWith('__electron__');

      await pages[2]!.close();
      await vi.waitFor(async () => {
        expect(await context.listPages()).toEqual([]);
      });
      expect(fake.stub.releaseContext).not.toHaveBeenCalledWith(null);
    } finally {
      await context.close();
    }
  });

  it('同一底层页面的重复 page 事件合并去重只注册一次，且不抢占已选中页', async () => {
    const first = fakePage({ url: DESKTOP_URL });
    const second = fakePage({ url: APP_URL });
    const browserContext = Object.assign(new EventEmitter(), {
      newPage: vi.fn(async () => first.page),
      close: vi.fn(async () => undefined),
      newCDPSession: vi.fn(async () => ({ send: async () => undefined, detach: async () => undefined })),
    });
    const fake = fakeBrowserManager([first.page]);
    fake.stub.getContext.mockImplementation(async (name: string | null) => ({
      context: browserContext as unknown as BrowserContext,
      key: name,
    }));
    const context = createContext(fake.manager);
    try {
      await context.newPage({ target: 'browser', frontend: 'desktop', url: DESKTOP_URL });
      for (let i = 0; i < 4; i++) browserContext.emit('page', second.page);
      await vi.waitFor(async () => {
        expect(await context.listPages()).toHaveLength(2);
      });
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      const pages = await context.listPages();
      expect(pages).toHaveLength(2);
      expect(new Set(pages.map((p) => p.pageId)).size).toBe(2);
      expect(pages[0]).toMatchObject({ pageId: 1, selected: true });
      expect(pages[1]).toMatchObject({ pageId: 2, selected: false });
    } finally {
      await context.close();
    }
  });

  it('close 取消尚未派发的发现定时器，关闭后的悬挂事件不再注册或触发错误', async () => {
    const first = fakePage({ url: DESKTOP_URL });
    const late = fakePage({ url: APP_URL });
    const browserContext = Object.assign(new EventEmitter(), {
      newPage: vi.fn(async () => first.page),
      close: vi.fn(async () => undefined),
      newCDPSession: vi.fn(async () => ({ send: async () => undefined, detach: async () => undefined })),
    });
    const fake = fakeBrowserManager([first.page]);
    fake.stub.getContext.mockImplementation(async (name: string | null) => ({
      context: browserContext as unknown as BrowserContext,
      key: name,
    }));
    const context = createContext(fake.manager);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      await context.newPage({ target: 'browser', frontend: 'desktop', url: DESKTOP_URL });
      const lateContextSpy = vi.fn(() => browserContext as unknown as BrowserContext);
      (late.page as unknown as { context: unknown }).context = lateContextSpy;
      // 派发后立即 close：0ms 发现定时器尚未触发就应被清理。
      browserContext.emit('page', late.page);
      await context.close();
      browserContext.emit('page', late.page);
      for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
      expect(lateContextSpy).not.toHaveBeenCalled();
      expect(browserContext.listenerCount('page')).toBe(0);
      expect(browserContext.listenerCount('close')).toBe(0);
      expect(context.getSelectedPageId()).toBeNull();
      await expect(context.listPages()).rejects.toMatchObject({ code: 'CONTEXT_CLOSED' });
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('自动发现在 readActualViewport 期间页面关闭会走统一清理，不残留注册且不误释放仍用上下文', async () => {
    const first = fakePage({ url: DESKTOP_URL });
    const second = fakePage({ url: APP_URL });
    const group = Object.assign(new EventEmitter(), {
      newPage: vi.fn(async () => first.page),
      close: vi.fn(async () => undefined),
      newCDPSession: vi.fn(async () => ({ send: vi.fn(async () => undefined), detach: vi.fn(async () => undefined) })),
    });
    const fake = fakeBrowserManager([first.page]);
    fake.stub.getContext.mockImplementation(async (name: string | null) => ({
      context: group as unknown as BrowserContext,
      key: name,
    }));
    const context = createContext(fake.manager);
    try {
      await context.newPage({ target: 'browser', isolatedContext: 'iso-vp', url: DESKTOP_URL });
      // newPage 完成后下一次 readActualViewport 只会来自新发现页的 setup；用信号精确卡在最后读取处。
      const readGate = deferred<{ width: number; height: number }>();
      let notifyRead!: () => void;
      const readReached = new Promise<void>((resolve) => {
        notifyRead = resolve;
      });
      const readSpy = vi.spyOn(McpPage.prototype, 'readActualViewport').mockImplementationOnce(() => {
        notifyRead();
        return readGate.promise;
      });
      try {
        group.emit('page', second.page);
        await readReached;
        expect((await context.listPages()).map((p) => p.pageId)).toEqual([1, 2]);

        // 页面在最后读取期间关闭：handlePageClosed 因 initializingPages 跳过，容错视口照常 resolve。
        await second.close();
        readGate.resolve({ width: 1024, height: 768 });
        await vi.waitFor(async () => {
          expect((await context.listPages()).map((p) => p.pageId)).toEqual([1]);
        });
        expect(() => context.getPage(2)).toThrow();
        expect(fake.stub.releaseContext).not.toHaveBeenCalledWith('iso-vp');

        // 第一页关闭后 iso-vp 已无 browser 页面使用，正常释放。
        await first.close();
        await vi.waitFor(() => {
          expect(fake.stub.releaseContext).toHaveBeenCalledWith('iso-vp');
        });
      } finally {
        readGate.resolve({ width: 1024, height: 768 });
        readSpy.mockRestore();
      }
    } finally {
      await context.close();
    }
  });

  it('watcher 关闭使已排定与等待 opener 的在途发现失效，重复事件不堆叠定时器', async () => {
    const first = fakePage({ url: DESKTOP_URL });
    const late1 = fakePage({ url: APP_URL });
    const late2 = fakePage({ url: APP_URL });
    const group1 = Object.assign(new EventEmitter(), {
      newPage: vi.fn(async () => first.page),
      close: vi.fn(async () => undefined),
      newCDPSession: vi.fn(async () => ({ send: vi.fn(async () => undefined), detach: vi.fn(async () => undefined) })),
    });
    const secondOpen = fakePage({ url: DESKTOP_URL });
    const group2 = Object.assign(new EventEmitter(), {
      newPage: vi.fn(async () => secondOpen.page),
      close: vi.fn(async () => undefined),
      newCDPSession: vi.fn(async () => ({ send: vi.fn(async () => undefined), detach: vi.fn(async () => undefined) })),
    });
    const fake = fakeBrowserManager();
    fake.stub.getContext.mockImplementationOnce(async (name: string | null) => ({
      context: group1 as unknown as BrowserContext,
      key: name,
    })).mockImplementationOnce(async (name: string | null) => ({
      context: group2 as unknown as BrowserContext,
      key: name,
    }));
    const context = createContext(fake.manager);
    try {
      await context.newPage({ target: 'browser', isolatedContext: 'iso-1', url: DESKTOP_URL });

      vi.useFakeTimers();
      group1.emit('page', late1.page);
      const timersForOnePage = vi.getTimerCount();
      for (let i = 0; i < 4; i++) group1.emit('page', late1.page);
      expect(vi.getTimerCount(), '同一页重复事件不得堆叠定时器').toBe(timersForOnePage);
      group1.emit('close');
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
      expect((await context.listPages()).map((p) => p.pageId)).toEqual([1]);

      // 在途发现等待 opener 期间 watcher close：resolve 后也不得注册（检查 page.context 未被触碰即知未走到注册前步骤）。
      await context.newPage({ target: 'browser', isolatedContext: 'iso-2', url: DESKTOP_URL });
      let notifyOpener!: () => void;
      const openerCalled = new Promise<void>((resolve) => {
        notifyOpener = resolve;
      });
      let releaseOpener!: (value: null) => void;
      const openerPromise = new Promise<null>((resolve) => {
        releaseOpener = resolve;
      });
      (late2.page as unknown as { opener: unknown }).opener = () => {
        notifyOpener();
        return openerPromise;
      };
      const late2ContextSpy = vi.fn(() => ({} as BrowserContext));
      (late2.page as unknown as { context: unknown }).context = late2ContextSpy;

      group2.emit('page', late2.page);
      await openerCalled;
      group2.emit('close');
      releaseOpener(null);
      for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));

      expect(late2ContextSpy).not.toHaveBeenCalled();
      expect((await context.listPages()).map((p) => p.pageId)).toEqual([1, 2]);
    } finally {
      vi.useRealTimers();
      await context.close();
    }
  });

  it('显式 browser newPage 在 context.newPage 等待中 close 后不再注册/导航，只清理自身新建标签', async () => {
    const tab = fakePage({ url: DESKTOP_URL });
    const tabGate = deferred<Page>();
    const group = Object.assign(new EventEmitter(), {
      newPage: vi.fn(() => tabGate.promise),
      close: vi.fn(async () => undefined),
      newCDPSession: vi.fn(async () => ({ send: vi.fn(async () => undefined), detach: vi.fn(async () => undefined) })),
    });
    const fake = fakeBrowserManager();
    fake.stub.getContext.mockResolvedValueOnce({ context: group as unknown as BrowserContext, key: null });
    const context = createContext(fake.manager);

    const pending = context.newPage({ target: 'browser', url: DESKTOP_URL }).then(
      (v) => ({ ok: true as const, v }),
      (err: unknown) => ({ ok: false as const, err })
    );
    await vi.waitFor(() => expect(group.newPage).toHaveBeenCalledTimes(1));
    await context.close();
    tabGate.resolve(tab.page);
    const outcome = await pending;

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect((outcome.err as { code?: string }).code).toBe('CONTEXT_CLOSED');
    expect(tab.goto).not.toHaveBeenCalled();
    expect(tab.close).toHaveBeenCalledTimes(1);
    expect(context.getSelectedPageId()).toBeNull();
  });

  it('Electron 在 waitForAppPages 等待中 close 后不再采纳窗口也不关闭真实 Electron 窗口', async () => {
    const appWin = fakePage({ url: APP_URL });
    const fake = fakeBrowserManager();
    const appGate = deferred<Page[]>();
    let notifyWait!: () => void;
    const waitStarted = new Promise<void>((resolve) => {
      notifyWait = resolve;
    });
    fake.stub.waitForAppPages.mockImplementationOnce(() => {
      notifyWait();
      return appGate.promise;
    });
    const context = createContext(fake.manager);

    const pending = context.newPage({ target: 'electron' }).then(
      (v) => ({ ok: true as const, v }),
      (err: unknown) => ({ ok: false as const, err })
    );
    await waitStarted;
    await context.close();
    appGate.resolve([appWin.page]);
    const outcome = await pending;

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect((outcome.err as { code?: string }).code).toBe('CONTEXT_CLOSED');
    expect(appWin.close).not.toHaveBeenCalled();
    expect(appWin.waitForFunction).not.toHaveBeenCalled();
    expect(appWin.evaluate).not.toHaveBeenCalled();
    expect(context.getSelectedPageId()).toBeNull();
  });

  it('移动端 new_page 拒绝 density=compact', async () => {
    const fake = fakeBrowserManager();
    const context = createContext(fake.manager);
    await expect(
      context.newPage({ target: 'browser', frontend: 'mobile', density: 'compact' })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await context.close();
  });
});
