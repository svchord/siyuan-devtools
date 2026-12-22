/** BrowserManager 生命周期与 Electron 连接竞态；全部使用 fake，不启动真实浏览器。 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type {
  Browser,
  BrowserContext,
  ElectronApplication,
  Page,
} from 'playwright-core';
import {
  BrowserManager,
  type BrowserManagerDependencies,
} from '../src/BrowserManager.ts';
import { ServerConfig } from '../src/config/ServerConfig.ts';

const APP_URL = 'http://127.0.0.1:6806/stage/build/app/';

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakePage(): Page {
  return {
    isClosed: () => false,
    url: () => APP_URL,
  } as unknown as Page;
}

function fakeBrowser() {
  const emitter = new EventEmitter();
  let connected = true;
  const close = vi.fn(async (): Promise<void> => {
    connected = false;
    emitter.emit('disconnected');
  });
  const newContext = vi.fn(async (): Promise<BrowserContext> => ({}) as BrowserContext);
  const browser = Object.assign(emitter, {
    isConnected: () => connected,
    close,
    newContext,
  }) as unknown as Browser;
  return { browser, close, newContext };
}

function fakeElectronApp(pages: Page[] = []) {
  const emitter = new EventEmitter();
  const processState = { exitCode: null as number | null, killed: false };
  const windows = vi.fn(() => pages);
  const close = vi.fn(async (): Promise<void> => {
    processState.exitCode = 0;
    emitter.emit('close');
  });
  const app = Object.assign(emitter, {
    windows,
    close,
    process: () => processState,
  }) as unknown as ElectronApplication;
  return { app, windows, close, processState, emitter };
}

function dependencies(
  overrides: Partial<BrowserManagerDependencies> = {}
): BrowserManagerDependencies {
  return {
    launchBrowser: vi.fn(async () => fakeBrowser().browser) as never,
    connectOverCdp: vi.fn(async () => {
      throw new Error('no CDP endpoint');
    }) as never,
    launchElectron: vi.fn(async () => fakeElectronApp([fakePage()]).app) as never,
    findFreePort: vi.fn(async () => 0),
    findRunningSiyuanProcess: vi.fn(() => false),
    resolveElectronExecutable: vi.fn(() => 'fake-electron'),
    buildElectronLaunchArgs: vi.fn(() => []),
    ...overrides,
  };
}

function createManager(deps: BrowserManagerDependencies, options = {}): BrowserManager {
  return new BrowserManager(ServerConfig.create({ env: {} }), () => undefined, options, deps);
}

describe('BrowserManager lifecycle', () => {
  it('ensureBrowser 期间 close 会关闭迟到浏览器且不写回缓存', async () => {
    const launch = deferred<Browser>();
    const browser = fakeBrowser();
    const launchBrowser = vi.fn(() => launch.promise);
    const manager = createManager(dependencies({ launchBrowser: launchBrowser as never }));

    const pending = manager.ensureBrowser();
    await vi.waitFor(() => expect(launchBrowser).toHaveBeenCalledTimes(1));
    const closing = manager.close();
    launch.resolve(browser.browser);

    await expect(pending).rejects.toMatchObject({ code: 'BROWSER_MANAGER_CLOSED' });
    await closing;
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(manager.activeBrowser).toBeNull();
  });

  it('ensureElectron launch 期间 close 会关闭迟到应用', async () => {
    const launch = deferred<ElectronApplication>();
    const app = fakeElectronApp([fakePage()]);
    const launchElectron = vi.fn(() => launch.promise);
    const manager = createManager(dependencies({ launchElectron: launchElectron as never }));

    const pending = manager.ensureElectron(undefined, 1_000);
    await vi.waitFor(() => expect(launchElectron).toHaveBeenCalledTimes(1));
    const closing = manager.close();
    launch.resolve(app.app);

    await expect(pending).rejects.toMatchObject({ code: 'BROWSER_MANAGER_CLOSED' });
    await closing;
    expect(app.close).toHaveBeenCalledTimes(1);
    expect(manager.electronConnection).toBeNull();
  });

  it('ensureElectron attach 期间 close 会关闭迟到 CDP 连接', async () => {
    const connect = deferred<Browser>();
    const browser = fakeBrowser();
    const connectOverCdp = vi.fn(() => connect.promise);
    const manager = createManager(dependencies({ connectOverCdp: connectOverCdp as never }));

    const pending = manager.ensureElectron(undefined, 1_000);
    await vi.waitFor(() => expect(connectOverCdp).toHaveBeenCalledTimes(1));
    const closing = manager.close();
    connect.resolve(browser.browser);

    await expect(pending).rejects.toMatchObject({ code: 'BROWSER_MANAGER_CLOSED' });
    await closing;
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(manager.electronConnection).toBeNull();
  });

  it('等待主窗口期间 close 会中止等待并关闭应用', async () => {
    const app = fakeElectronApp([]);
    const launchElectron = vi.fn(async () => app.app);
    const manager = createManager(dependencies({ launchElectron: launchElectron as never }));

    const pending = manager.ensureElectron(undefined, 5_000);
    await vi.waitFor(() => expect(app.windows).toHaveBeenCalled());
    const closing = manager.close();

    await expect(pending).rejects.toMatchObject({ code: 'BROWSER_MANAGER_CLOSED' });
    await closing;
    expect(app.close).toHaveBeenCalledTimes(1);
    expect(manager.electronConnection).toBeNull();
  });

  it('应用在等待主窗口期间退出会立即结束等待，不缓存死连接', async () => {
    const app = fakeElectronApp([]);
    const onElectronDisconnected = vi.fn();
    const manager = createManager(
      dependencies({ launchElectron: vi.fn(async () => app.app) as never }),
      { onElectronDisconnected }
    );

    const pending = manager.ensureElectron(undefined, 5_000);
    await vi.waitFor(() => expect(app.windows).toHaveBeenCalled());
    app.processState.exitCode = 1;
    app.emitter.emit('close');

    await expect(pending).rejects.toMatchObject({ code: 'ELECTRON_LAUNCH_FAILED' });
    expect(app.close).not.toHaveBeenCalled();
    expect(manager.electronConnection).toBeNull();
  });

  it('窗口刚出现就断开时不会把已断开的连接写入缓存', async () => {
    const pages = [fakePage()];
    const app = fakeElectronApp(pages);
    app.windows.mockImplementation(() => {
      app.processState.exitCode = 1;
      app.emitter.emit('close');
      return pages;
    });
    const manager = createManager(
      dependencies({ launchElectron: vi.fn(async () => app.app) as never })
    );

    await expect(manager.ensureElectron(undefined, 1_000)).rejects.toMatchObject({
      code: 'ELECTRON_LAUNCH_FAILED',
    });
    expect(manager.electronConnection).toBeNull();
    expect(app.close).not.toHaveBeenCalled();
  });

  it('缓存的 launch 连接主进程已退出时重新建立连接', async () => {
    const first = fakeElectronApp([fakePage()]);
    const second = fakeElectronApp([fakePage()]);
    const launchElectron = vi
      .fn()
      .mockResolvedValueOnce(first.app)
      .mockResolvedValueOnce(second.app);
    const manager = createManager(dependencies({ launchElectron: launchElectron as never }));

    const connection1 = await manager.ensureElectron(undefined, 1_000);
    expect(connection1).toMatchObject({ mode: 'launch', app: first.app });
    first.processState.exitCode = 1;

    const connection2 = await manager.ensureElectron(undefined, 1_000);
    expect(connection2).toMatchObject({ mode: 'launch', app: second.app });
    expect(launchElectron).toHaveBeenCalledTimes(2);
    await manager.close();
    expect(second.close).toHaveBeenCalledTimes(1);
  });

  it('close 幂等并只关闭一次连接', async () => {
    const app = fakeElectronApp([fakePage()]);
    const manager = createManager(
      dependencies({ launchElectron: vi.fn(async () => app.app) as never })
    );
    await manager.ensureElectron(undefined, 1_000);

    const first = manager.close();
    const second = manager.close();
    expect(second).toBe(first);
    await first;
    expect(app.close).toHaveBeenCalledTimes(1);
    await expect(manager.ensureElectron(undefined, 1_000)).rejects.toMatchObject({
      code: 'BROWSER_MANAGER_CLOSED',
    });
  });
});
