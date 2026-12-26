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
import type { DevToolsActivePortInfo } from '../src/config/electron.ts';

const APP_URL = 'http://127.0.0.1:6806/stage/build/app/';
const DEVTOOLS_PORT_INFO: DevToolsActivePortInfo = {
  port: 51501,
  browserPath: '/devtools/browser/test',
  url: 'http://127.0.0.1:51501',
};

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

function fakeBrowser(pages: Page[] = []) {
  const emitter = new EventEmitter();
  let connected = true;
  const close = vi.fn(async (): Promise<void> => {
    connected = false;
    emitter.emit('disconnected');
  });
  const newContext = vi.fn(async (): Promise<BrowserContext> =>
    Object.assign(new EventEmitter(), { close: async () => {} }) as unknown as BrowserContext);
  const browser = Object.assign(emitter, {
    isConnected: () => connected,
    close,
    newContext,
    contexts: () => [{ pages: () => pages }],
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
    readDevToolsActivePort: vi.fn(() => DEVTOOLS_PORT_INFO),
    verifyDevToolsActivePort: vi.fn(async () => true),
    ...overrides,
  };
}

function createManager(
  deps: BrowserManagerDependencies,
  options = {},
  config = ServerConfig.create({ env: {} })
): BrowserManager {
  return new BrowserManager(config, () => undefined, options, deps);
}

describe('BrowserManager lifecycle', () => {
  it('Chrome 启动同步抛错后可以用同一实例重试', async () => {
    const browser = fakeBrowser();
    const launchBrowser = vi.fn(async () => browser.browser)
      .mockImplementationOnce(() => { throw new Error('launch failed'); });
    const manager = createManager(dependencies({ launchBrowser: launchBrowser as never }));
    await expect(manager.ensureBrowser()).rejects.toMatchObject({ code: 'BROWSER_LAUNCH_FAILED' });
    await expect(manager.ensureBrowser()).resolves.toBe(browser.browser);
    expect(launchBrowser).toHaveBeenCalledTimes(2);
    await manager.close();
  });

  it('已关闭的上下文不能再次从缓存取得', async () => {
    const browser = fakeBrowser();
    const closed = new EventEmitter();
    browser.newContext.mockResolvedValueOnce(closed as unknown as BrowserContext);
    const manager = createManager(dependencies({ launchBrowser: async () => browser.browser }));
    await manager.getContext(null);
    closed.emit('close');
    expect((await manager.getContext(null)).context).not.toBe(closed);
    expect(browser.newContext).toHaveBeenCalledTimes(2);
    await manager.close();
  });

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

  it('默认流程必须读取 DevToolsActivePort 并直接 attach，不探测 9222', async () => {
    const browser = fakeBrowser([fakePage()]);
    const connectOverCdp = vi.fn(async (_url: string) => browser.browser);
    const readDevToolsActivePort = vi.fn(() => DEVTOOLS_PORT_INFO);
    const verifyDevToolsActivePort = vi.fn(async () => true);
    const manager = createManager(
      dependencies({
        connectOverCdp: connectOverCdp as never,
        readDevToolsActivePort,
        verifyDevToolsActivePort,
      })
    );

    const connection = await manager.ensureElectron(undefined, 1_000);
    expect(connection).toMatchObject({ mode: 'attach', endpoint: DEVTOOLS_PORT_INFO.url });
    expect(readDevToolsActivePort).toHaveBeenCalled();
    expect(verifyDevToolsActivePort).toHaveBeenCalledWith(DEVTOOLS_PORT_INFO);
    expect(connectOverCdp).toHaveBeenCalledTimes(1);
    expect(connectOverCdp.mock.calls[0]?.[0]).toBe(DEVTOOLS_PORT_INFO.url);
  });

  it('缺少 DevToolsActivePort 时不猜测 9222，运行中的客户端报 ELECTRON_ATTACH_REQUIRED', async () => {
    const connectOverCdp = vi.fn(async () => fakeBrowser([fakePage()]).browser);
    const manager = createManager(
      dependencies({
        connectOverCdp: connectOverCdp as never,
        readDevToolsActivePort: vi.fn(() => null),
        findRunningSiyuanProcess: vi.fn(() => true),
      })
    );

    await expect(manager.ensureElectron(undefined, 1_000)).rejects.toMatchObject({
      code: 'ELECTRON_ATTACH_REQUIRED',
    });
    expect(connectOverCdp).not.toHaveBeenCalled();
  });

  it('DevToolsActivePort 指向失效端点时忽略并报 ELECTRON_ATTACH_REQUIRED', async () => {
    const connectOverCdp = vi.fn(async () => fakeBrowser([fakePage()]).browser);
    const manager = createManager(
      dependencies({
        connectOverCdp: connectOverCdp as never,
        verifyDevToolsActivePort: vi.fn(async () => false),
        findRunningSiyuanProcess: vi.fn(() => true),
      })
    );

    await expect(manager.ensureElectron(undefined, 1_000)).rejects.toMatchObject({
      code: 'ELECTRON_ATTACH_REQUIRED',
    });
    expect(connectOverCdp).not.toHaveBeenCalled();
  });

  it('显式调试端点连不上时不会回退读取 DevToolsActivePort', async () => {
    const readDevToolsActivePort = vi.fn(() => DEVTOOLS_PORT_INFO);
    const manager = createManager(
      dependencies({ readDevToolsActivePort }),
      {},
      ServerConfig.create({ env: { SIYUAN_DEVTOOLS_ELECTRON_PORT: '9333' } })
    );

    await expect(manager.ensureElectron(undefined, 1_000)).rejects.toMatchObject({
      code: 'ELECTRON_ATTACH_FAILED',
    });
    expect(readDevToolsActivePort).not.toHaveBeenCalled();
  });

  it('MCP 拉起客户端使用 --remote-debugging-port=0，并通过 DevToolsActivePort 解析实际端点', async () => {
    const app = fakeElectronApp([fakePage()]);
    const launchElectron = vi.fn(async () => app.app);
    const buildElectronLaunchArgs = vi.fn(() => ['--port=51498']);
    const manager = createManager(
      dependencies({
        launchElectron: launchElectron as never,
        buildElectronLaunchArgs,
      })
    );

    const connection = await manager.ensureElectron(undefined, 1_000);
    expect(connection).toMatchObject({ mode: 'launch', endpoint: DEVTOOLS_PORT_INFO.url });
    expect(buildElectronLaunchArgs).toHaveBeenCalledWith({});
    expect(launchElectron).toHaveBeenCalledWith(
      expect.objectContaining({
        args: ['--port=51498', '--remote-debugging-port=0'],
      })
    );
  });

  it('启动后读不到有效 DevToolsActivePort 时报 ELECTRON_DEBUG_PORT_UNAVAILABLE 并关闭客户端', async () => {
    const app = fakeElectronApp([fakePage()]);
    const launchElectron = vi.fn(async () => app.app);
    const manager = createManager(
      dependencies({
        launchElectron: launchElectron as never,
        readDevToolsActivePort: vi.fn(() => null),
      })
    );

    await expect(manager.ensureElectron(undefined, 500)).rejects.toMatchObject({
      code: 'ELECTRON_DEBUG_PORT_UNAVAILABLE',
    });
    expect(launchElectron).toHaveBeenCalledTimes(1);
    expect(app.close).toHaveBeenCalledTimes(1);
  });

  it('启动后 DevToolsActivePort 验证失败时报 ELECTRON_DEBUG_PORT_UNAVAILABLE 并关闭客户端', async () => {
    const app = fakeElectronApp([fakePage()]);
    const manager = createManager(
      dependencies({
        launchElectron: vi.fn(async () => app.app) as never,
        verifyDevToolsActivePort: vi.fn(async () => false),
      })
    );

    await expect(manager.ensureElectron(undefined, 500)).rejects.toMatchObject({
      code: 'ELECTRON_DEBUG_PORT_UNAVAILABLE',
    });
    expect(app.close).toHaveBeenCalledTimes(1);
  });
});
