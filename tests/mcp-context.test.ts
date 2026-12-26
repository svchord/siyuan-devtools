/** McpContext 生命周期、页面注册表与失败回滚；使用 fake BrowserManager/Page。 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { BrowserContext, ElectronApplication, Page } from 'playwright-core';
import type { BrowserManager, ElectronConnection } from '../src/BrowserManager.ts';
import { ServerConfig } from '../src/config/ServerConfig.ts';
import { McpContext } from '../src/McpContext.ts';
import { ToolHandler } from '../src/ToolHandler.ts';
import { emulationTools } from '../src/tools/emulation.ts';

const APP_URL = 'http://127.0.0.1:6806/stage/build/app/';
const DESKTOP_URL = 'http://127.0.0.1:6806/stage/build/desktop/';

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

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
  const off = vi.fn((event: string | symbol, listener: (...args: any[]) => void) => {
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
      key: name ?? '__default__',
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
      key: name ?? '__default__',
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

  it('Chrome 创建标签失败时也释放尚未登记页面的隔离上下文', async () => {
    const fake = fakeBrowserManager();
    vi.mocked(fake.context.newPage).mockRejectedValueOnce(new Error('new page failed'));
    const context = createContext(fake.manager);
    await expect(context.newPage({ target: 'browser', isolatedContext: 'iso' })).rejects.toThrow('new page failed');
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
      key: name ?? '__default__',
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
      key: name ?? '__default__',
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
      key: name ?? '__default__',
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
      expect(context['discoveryDisposers'].size).toBe(0);
      await page.page.close();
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
      key: name ?? '__default__',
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
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await context.listPages()).map((page) => page.pageId)).toEqual([2]);
    await context.close();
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
