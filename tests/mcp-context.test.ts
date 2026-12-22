/** McpContext 生命周期、页面注册表与失败回滚；使用 fake BrowserManager/Page。 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { BrowserContext, ElectronApplication, Page } from 'playwright-core';
import type { BrowserManager, ElectronConnection } from '../src/BrowserManager.ts';
import { ServerConfig } from '../src/config/ServerConfig.ts';
import { McpContext } from '../src/McpContext.ts';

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
  const app = {} as ElectronApplication;
  const connection: ElectronConnection = {
    mode: 'launch',
    app,
    executablePath: 'fake-electron',
  };
  const manager = {
    resolveBrowserUrl: vi.fn(async () => DESKTOP_URL),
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
});
