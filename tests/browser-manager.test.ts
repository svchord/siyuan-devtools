/** BrowserManager 生命周期与 Electron 连接竞态；全部使用 fake，不启动真实浏览器。 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { Browser, BrowserContext, ElectronApplication } from 'playwright-core';

import {
  BrowserManager,
  type BrowserManagerDependencies,
  type BrowserManagerOptions,
} from '../src/BrowserManager.ts';
import { ServerConfig } from '../src/config/ServerConfig.ts';

import { DEVTOOLS_PORT_INFO, fakeBrowser, fakeElectronApp, fakeUrlPage } from './helpers/playwright.ts';
import { deferred } from './helpers/deferred.ts';

function dependencies(
  overrides: Partial<BrowserManagerDependencies> = {}
): BrowserManagerDependencies {
  return {
    launchBrowser: vi.fn(async () => fakeBrowser().browser),
    connectOverCdp: vi.fn(async () => {
      throw new Error('no CDP endpoint');
    }),
    launchElectron: vi.fn(async () => fakeElectronApp([fakeUrlPage()]).app),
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
  options: BrowserManagerOptions = {},
  config = ServerConfig.create({ env: {} })
): BrowserManager {
  return new BrowserManager(config, () => undefined, options, deps);
}

describe('BrowserManager lifecycle', () => {
  it('Chrome 启动同步抛错后可以用同一实例重试', async () => {
    const browser = fakeBrowser();
    const launchBrowser = vi.fn(async () => browser.browser)
      .mockImplementationOnce(() => { throw new Error('launch failed'); });
    const manager = createManager(dependencies({ launchBrowser: launchBrowser }));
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

  it('context key 为 string | null：默认、__default__、__electron__ 各自独立且同名复用，释放互不影响默认上下文', async () => {
    const browser = fakeBrowser();
    const manager = createManager(dependencies({ launchBrowser: async () => browser.browser }));
    try {
      const def = await manager.getContext(null);
      const namedDefault = await manager.getContext('__default__');
      const namedElectron = await manager.getContext('__electron__');
      expect(def.key).toBeNull();
      expect(namedDefault.key).toBe('__default__');
      expect(namedElectron.key).toBe('__electron__');
      expect(def.context).not.toBe(namedDefault.context);
      expect(def.context).not.toBe(namedElectron.context);
      expect(namedDefault.context).not.toBe(namedElectron.context);

      expect((await manager.getContext(null)).context).toBe(def.context);
      expect((await manager.getContext('__default__')).context).toBe(namedDefault.context);
      expect((await manager.getContext('__electron__')).context).toBe(namedElectron.context);

      await manager.releaseContext('__default__');
      expect((await manager.getContext('__default__')).context).not.toBe(namedDefault.context);
      expect((await manager.getContext(null)).context).toBe(def.context);
      expect((await manager.getContext('__electron__')).context).toBe(namedElectron.context);

      await manager.releaseContext(null);
      expect((await manager.getContext(null)).context).toBe(def.context);

      await manager.releaseContext('__electron__');
      expect((await manager.getContext('__electron__')).context).not.toBe(namedElectron.context);
      expect(browser.newContext).toHaveBeenCalledTimes(5);
    } finally {
      await manager.close();
    }
  });

  it('同一 key 并发 getContext 只 newContext 一次并共享实例；不同 key 并行且默认与命名键隔离', async () => {
    const browser = fakeBrowser();
    const gate = deferred<BrowserContext>();
    browser.newContext.mockImplementationOnce(() => gate.promise);
    const manager = createManager(dependencies({ launchBrowser: async () => browser.browser }));
    try {
      const p1 = manager.getContext('same');
      const p2 = manager.getContext('same');
      await vi.waitFor(() => expect(browser.newContext).toHaveBeenCalledTimes(1));
      const made = Object.assign(new EventEmitter(), { close: async () => {} }) as unknown as BrowserContext;
      gate.resolve(made);
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.context).toBe(made);
      expect(r2.context).toBe(made);
      expect(r1.key).toBe('same');
      expect(browser.newContext).toHaveBeenCalledTimes(1);

      // 不同 key 并行创建，且 null、'__default__'、'__electron__' 互不复用。
      const [def, magicDef, magicEle] = await Promise.all([
        manager.getContext(null),
        manager.getContext('__default__'),
        manager.getContext('__electron__'),
      ]);
      expect(new Set([def.context, magicDef.context, magicEle.context]).size).toBe(3);
      expect(def.key).toBeNull();
      expect(magicDef.key).toBe('__default__');
      expect(magicEle.key).toBe('__electron__');
      expect(browser.newContext).toHaveBeenCalledTimes(4);
      expect((await manager.getContext('same')).context).toBe(made);
    } finally {
      await manager.close();
    }
  });

  it('建 context 失败清理 inflight 可重试；断连后迟到的 context 尽力关闭且不写回新连接缓存', async () => {
    const firstBrowser = fakeBrowser();
    const lateGate = deferred<BrowserContext>();
    let calls = 0;
    firstBrowser.newContext.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw new Error('transient newContext failure');
      if (calls === 3) return lateGate.promise;
      return Object.assign(new EventEmitter(), { close: async () => {} }) as unknown as BrowserContext;
    });

    const secondBrowser = fakeBrowser();
    let launched = 0;
    const manager = createManager(
      dependencies({
        launchBrowser: async () => (++launched === 1 ? firstBrowser.browser : secondBrowser.browser),
      })
    );
    try {
      await expect(manager.getContext('k-retry')).rejects.toThrow('transient newContext failure');
      // inflight 失败后清理，重试同 key 可成功。
      const retried = await manager.getContext('k-retry');
      expect(retried.key).toBe('k-retry');
      expect(calls).toBe(2);

      const latePromise = manager.getContext('k-late').then(
        (v) => ({ ok: true as const, v }),
        (err: unknown) => ({ ok: false as const, err })
      );
      await vi.waitFor(() => expect(calls).toBe(3));

      // 旧 browser 断开 -> 新连接下同名 key 重新创建，旧迟到结果不得覆盖缓存。
      await firstBrowser.close();
      const freshOnNew = await manager.getContext('k-late');
      expect(secondBrowser.newContext).toHaveBeenCalledTimes(1);

      const lateCtxClose = vi.fn(async () => undefined);
      const lateCtx = Object.assign(new EventEmitter(), { close: lateCtxClose }) as unknown as BrowserContext;
      lateGate.resolve(lateCtx);
      const lateResult = await latePromise;
      expect(lateResult.ok).toBe(false);
      expect(lateCtxClose).toHaveBeenCalledTimes(1);
      expect((await manager.getContext('k-late')).context).toBe(freshOnNew.context);
    } finally {
      await manager.close();
    }
  });

  it('context.close 卡住期间另一 newContext 拒绝：close 立即接管拒绝无 unhandledRejection，放行后完成并关闭浏览器', async () => {
    const browser = fakeBrowser();
    const closeGate = deferred<void>();
    const closeSpy = vi.fn(() => closeGate.promise);
    const slowCtx = Object.assign(new EventEmitter(), { close: closeSpy }) as unknown as BrowserContext;
    const stuckGate = deferred<BrowserContext>();
    browser.newContext.mockResolvedValueOnce(slowCtx).mockImplementationOnce(() => stuckGate.promise);
    const manager = createManager(dependencies({ launchBrowser: async () => browser.browser }));
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown) => unhandled.push(r);
    process.on('unhandledRejection', onUnhandled);
    try {
      await manager.getContext('slow');
      const caller = manager.getContext('stuck').then(
        () => ({ ok: true as const }),
        (err: unknown) => ({ ok: false as const, err })
      );
      await vi.waitFor(() => expect(browser.newContext).toHaveBeenCalledTimes(2));

      const closing = manager.close();
      expect(manager.close()).toBe(closing);
      // 在 close 尚未完成、仍在等旧 context.close 时 reject 新 context 的挂起 Promise。
      const failure = new Error('stuck newContext rejected during close');
      stuckGate.reject(failure);
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);

      closeGate.resolve();
      await closing;
      const callerResult = await caller;
      expect(callerResult).toEqual({ ok: false, err: failure });
      expect(browser.close).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      closeGate.resolve();
      await manager.close();
    }
  });

  it('newContext 挂起直到 close 超时之后才 resolve 时，迟到 context 被尽力关闭且不写缓存', async () => {
    vi.useFakeTimers();
    const browser = fakeBrowser();
    const gate = deferred<BrowserContext>();
    browser.newContext.mockImplementationOnce(() => gate.promise);
    const manager = createManager(dependencies({ launchBrowser: async () => browser.browser }));
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown) => unhandled.push(r);
    process.on('unhandledRejection', onUnhandled);
    try {
      const pending = manager.getContext('late').then(
        () => ({ ok: true as const }),
        (err: unknown) => ({ ok: false as const, err })
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(browser.newContext).toHaveBeenCalledTimes(1);
      const closing = manager.close();
      // 推进超过 settleWithin 的有界超时，让 close 不等迟到 newContext 也能完成。
      await vi.advanceTimersByTimeAsync(6_000);
      await closing;
      expect(browser.close).toHaveBeenCalledTimes(1);

      const lateClose = vi.fn(async () => undefined);
      const lateCtx = Object.assign(new EventEmitter(), { close: lateClose }) as unknown as BrowserContext;
      gate.resolve(lateCtx);
      const result = await pending;
      expect(result.ok).toBe(false);
      if (!result.ok) expect((result.err as { code?: string }).code).toBe('BROWSER_MANAGER_CLOSED');
      await vi.advanceTimersByTimeAsync(0);
      expect(lateClose).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      vi.useRealTimers();
    }
  });

  it('workspace 查询或 verifyDevToolsActivePort 挂起期间 close 后不再迟到 attach 或返回失效连接', async () => {
    // A. verifyDevToolsActivePort 挂起时 close -> 不允许继续发起 connectOverCdp attach
    {
      const verifyGate = deferred<boolean>();
      const connectOverCdp = vi.fn(async () => fakeBrowser([fakeUrlPage()]).browser);
      const verifyDevToolsActivePort = vi.fn(() => verifyGate.promise);
      const manager = createManager(
        dependencies({
          connectOverCdp: connectOverCdp,
          readDevToolsActivePort: vi.fn(() => DEVTOOLS_PORT_INFO),
          verifyDevToolsActivePort,
        })
      );
      const pending = manager.ensureElectron(undefined, 1_000).then(
        () => ({ ok: true as const }),
        (err: unknown) => ({ ok: false as const, err })
      );
      await vi.waitFor(() => expect(verifyDevToolsActivePort).toHaveBeenCalled());
      const closing = manager.close();
      verifyGate.resolve(true);
      await closing;
      const result = await pending;
      expect(result.ok).toBe(false);
      if (!result.ok) expect((result.err as { code?: string }).code).toBe('BROWSER_MANAGER_CLOSED');
      expect(connectOverCdp).not.toHaveBeenCalled();
    }

    // B. 已 attach 后 fetchWorkspaceInfo 挂起时 close -> 不返回已失效连接
    {
      const wsGate = deferred<string | null>();
      const fetchWorkspaceInfo = vi.fn(() => wsGate.promise);
      const browser = fakeBrowser([fakeUrlPage()]);
      const connectOverCdp = vi.fn(async () => browser.browser);
      const manager = createManager(
        dependencies({
          connectOverCdp: connectOverCdp,
          fetchWorkspaceInfo,
          readDevToolsActivePort: vi.fn(() => DEVTOOLS_PORT_INFO),
          verifyDevToolsActivePort: vi.fn(async () => true),
        })
      );
      // ensureElectron 在 allowLaunch=true 时即使无 wanted 也会查询 workspace，第一次调用即触发 fetchWorkspaceInfo。
      const pending = manager.ensureElectron(undefined, 1_000).then(
        () => ({ ok: true as const }),
        (err: unknown) => ({ ok: false as const, err })
      );
      await vi.waitFor(() => expect(fetchWorkspaceInfo).toHaveBeenCalledTimes(1));
      const closing = manager.close();
      wsGate.resolve('D:\\ws-after-close');
      await closing;
      const result = await pending;
      expect(result.ok).toBe(false);
      if (!result.ok) expect((result.err as { code?: string }).code).toBe('BROWSER_MANAGER_CLOSED');
      expect(manager.electronConnection).toBeNull();
    }
  });

  it('ensureBrowser 期间 close 会关闭迟到浏览器且不写回缓存', async () => {
    const launch = deferred<Browser>();
    const browser = fakeBrowser();
    const launchBrowser = vi.fn(() => launch.promise);
    const manager = createManager(dependencies({ launchBrowser: launchBrowser }));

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
    const app = fakeElectronApp([fakeUrlPage()]);
    const launchElectron = vi.fn(() => launch.promise);
    const manager = createManager(dependencies({ launchElectron: launchElectron }));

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
    const manager = createManager(dependencies({ connectOverCdp: connectOverCdp }));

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
    const manager = createManager(dependencies({ launchElectron: launchElectron }));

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
      dependencies({ launchElectron: vi.fn(async () => app.app) }),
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
    const pages = [fakeUrlPage()];
    const app = fakeElectronApp(pages);
    app.windows.mockImplementation(() => {
      app.processState.exitCode = 1;
      app.emitter.emit('close');
      return pages;
    });
    const manager = createManager(
      dependencies({ launchElectron: vi.fn(async () => app.app) })
    );

    await expect(manager.ensureElectron(undefined, 1_000)).rejects.toMatchObject({
      code: 'ELECTRON_LAUNCH_FAILED',
    });
    expect(manager.electronConnection).toBeNull();
    expect(app.close).not.toHaveBeenCalled();
  });

  it('缓存的 launch 连接主进程已退出时重新建立连接', async () => {
    const first = fakeElectronApp([fakeUrlPage()]);
    const second = fakeElectronApp([fakeUrlPage()]);
    const launchElectron = vi
      .fn<() => Promise<ElectronApplication>>()
      .mockResolvedValueOnce(first.app)
      .mockResolvedValueOnce(second.app);
    const manager = createManager(dependencies({ launchElectron: launchElectron }));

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
    const app = fakeElectronApp([fakeUrlPage()]);
    const manager = createManager(
      dependencies({ launchElectron: vi.fn(async () => app.app) })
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
    const browser = fakeBrowser([fakeUrlPage()]);
    const connectOverCdp = vi.fn(async (_url: string) => browser.browser);
    const readDevToolsActivePort = vi.fn(() => DEVTOOLS_PORT_INFO);
    const verifyDevToolsActivePort = vi.fn(async () => true);
    const manager = createManager(
      dependencies({
        connectOverCdp: connectOverCdp,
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
    const connectOverCdp = vi.fn(async () => fakeBrowser([fakeUrlPage()]).browser);
    const manager = createManager(
      dependencies({
        connectOverCdp: connectOverCdp,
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
    const connectOverCdp = vi.fn(async () => fakeBrowser([fakeUrlPage()]).browser);
    const manager = createManager(
      dependencies({
        connectOverCdp: connectOverCdp,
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
    const app = fakeElectronApp([fakeUrlPage()]);
    const launchElectron = vi.fn(async () => app.app);
    const buildElectronLaunchArgs = vi.fn(() => ['--port=51498']);
    const manager = createManager(
      dependencies({
        launchElectron: launchElectron,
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
    const app = fakeElectronApp([fakeUrlPage()]);
    const launchElectron = vi.fn(async () => app.app);
    const manager = createManager(
      dependencies({
        launchElectron: launchElectron,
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
    const app = fakeElectronApp([fakeUrlPage()]);
    const manager = createManager(
      dependencies({
        launchElectron: vi.fn(async () => app.app),
        verifyDevToolsActivePort: vi.fn(async () => false),
      })
    );

    await expect(manager.ensureElectron(undefined, 500)).rejects.toMatchObject({
      code: 'ELECTRON_DEBUG_PORT_UNAVAILABLE',
    });
    expect(app.close).toHaveBeenCalledTimes(1);
  });

  it('attach 工作空间查询期间断开后新连接接管：旧请求失败且不覆盖新连接工作空间、不关新连接、回调一次', async () => {
    const wantedWs = 'D:\\ws-fresh';
    const firstB = fakeBrowser([fakeUrlPage()]);
    const secondB = fakeBrowser([fakeUrlPage()]);
    let connectCalls = 0;
    const connectOverCdp = vi.fn(async (_url: string) =>
      ++connectCalls === 1 ? firstB.browser : secondB.browser
    );
    const wsGate = deferred<string | null>();
    let wsCalls = 0;
    const fetchWorkspaceInfo = vi.fn(async (_origin: string): Promise<string | null> => {
      wsCalls += 1;
      if (wsCalls === 1) return wsGate.promise;
      return wantedWs;
    });
    const onElectronDisconnected = vi.fn();
    const manager = createManager(
      dependencies({ connectOverCdp, fetchWorkspaceInfo }),
      { onElectronDisconnected },
      ServerConfig.create({ env: { SIYUAN_DEVTOOLS_ELECTRON_PORT: '9333' } })
    );
    try {
      const stalePromise = manager.ensureElectron(wantedWs, 1_000).then(
        (v) => ({ ok: true as const, v }),
        (err: unknown) => ({ ok: false as const, err })
      );
      await vi.waitFor(() => expect(fetchWorkspaceInfo).toHaveBeenCalledTimes(1));

      // 第一个 browser 断开（事件清理 + isConnected=false），不调用其 close()。
      firstB.emitter.emit('disconnected');
      vi.spyOn(firstB.browser, 'isConnected').mockReturnValue(false);

      const fresh = await manager.ensureElectron(wantedWs, 1_000);
      expect(fresh).toMatchObject({ mode: 'attach', browser: secondB.browser, workspaceDir: wantedWs });
      expect(manager.electronConnection).toBe(fresh);

      wsGate.resolve('D:\\ws-stale');
      const staleResult = await stalePromise;
      expect(staleResult.ok).toBe(false);
      if (!staleResult.ok) expect((staleResult.err as { code?: string }).code).toBe('ELECTRON_ATTACH_FAILED');

      expect(fresh.workspaceDir).toBe(wantedWs);
      expect(fresh.kernelOrigin).toBe('http://127.0.0.1:6806');
      expect(manager.electronConnection).toBe(fresh);
      expect(firstB.close).not.toHaveBeenCalled();
      expect(secondB.close).not.toHaveBeenCalled();
      expect(onElectronDisconnected).toHaveBeenCalledTimes(1);

      // 当前 fresh 连接未被旧请求的失效处理摘除，后续 ensure 直接复用。
      expect((await manager.ensureElectron(wantedWs, 1_000))).toBe(fresh);
      expect(connectOverCdp).toHaveBeenCalledTimes(2);
      expect(onElectronDisconnected).toHaveBeenCalledTimes(1);
    } finally {
      wsGate.resolve(null);
      await manager.close();
    }
  });

  it('launch 无 close 事件但进程 exitCode 非 null：旧工作空间查询失效，重试新 app 成功且不误关新 app', async () => {
    const wantedWs = 'D:\\ws-two';
    const firstApp = fakeElectronApp([fakeUrlPage()]);
    const secondApp = fakeElectronApp([fakeUrlPage()]);
    const launchElectron = vi
      .fn<() => Promise<ElectronApplication>>()
      .mockResolvedValueOnce(firstApp.app)
      .mockResolvedValueOnce(secondApp.app);
    const wsGate = deferred<string | null>();
    const fetchWorkspaceInfo = vi
      .fn<() => Promise<string | null>>()
      .mockImplementationOnce(() => wsGate.promise)
      .mockImplementation(async () => wantedWs);
    const onElectronDisconnected = vi.fn();
    const manager = createManager(
      dependencies({ launchElectron, fetchWorkspaceInfo }),
      { onElectronDisconnected }
    );
    try {
      const stalePromise = manager.ensureElectron(wantedWs, 1_000).then(
        (v) => ({ ok: true as const, v }),
        (err: unknown) => ({ ok: false as const, err })
      );
      await vi.waitFor(() => expect(fetchWorkspaceInfo).toHaveBeenCalledTimes(1));

      // 进程已退出但不发 close 事件（模拟事件丢失/未送达）。
      firstApp.processState.exitCode = 1;

      const fresh = await manager.ensureElectron(wantedWs, 1_000);
      expect(fresh).toMatchObject({ mode: 'launch', app: secondApp.app, workspaceDir: wantedWs });
      expect(launchElectron).toHaveBeenCalledTimes(2);

      wsGate.resolve('D:\\ws-stale');
      const staleResult = await stalePromise;
      expect(staleResult.ok).toBe(false);
      if (!staleResult.ok) expect((staleResult.err as { code?: string }).code).toBe('ELECTRON_LAUNCH_FAILED');

      expect(fresh.workspaceDir).toBe(wantedWs);
      expect(manager.electronConnection).toBe(fresh);
      expect(firstApp.close).not.toHaveBeenCalled();
      expect(secondApp.close).not.toHaveBeenCalled();
      expect(onElectronDisconnected).toHaveBeenCalledTimes(1);

      await manager.close();
      expect(secondApp.close).toHaveBeenCalledTimes(1);
      expect(firstApp.close).not.toHaveBeenCalled();
    } finally {
      wsGate.resolve(null);
      await manager.close();
    }
  });

  it('旧 browser 静默失联（isConnected=false 但未发 disconnected）时同 key 不返回旧 context，迟到断线不清新代', async () => {
    const firstB = fakeBrowser();
    const secondB = fakeBrowser();
    let launchCount = 0;
    const launchBrowser = vi.fn(async () => (++launchCount === 1 ? firstB.browser : secondB.browser));
    const onBrowserDisconnected = vi.fn();
    const manager = createManager(
      dependencies({ launchBrowser }),
      { onBrowserDisconnected }
    );
    try {
      const oldCtx = (await manager.getContext('k')).context;
      expect(firstB.newContext).toHaveBeenCalledTimes(1);

      // 静默失联：仅 isConnected() 变为 false，不发 disconnected 事件。
      vi.spyOn(firstB.browser, 'isConnected').mockReturnValue(false);

      const fresh = await manager.getContext('k');
      expect(fresh.context).not.toBe(oldCtx);
      expect(secondB.newContext).toHaveBeenCalledTimes(1);
      expect(manager.activeBrowser).toBe(secondB.browser);
      expect(onBrowserDisconnected).toHaveBeenCalledTimes(1);

      // 旧 browser 迟到的 disconnected 事件到达：不能清掉新 browser 或其 context，也不重复回调。
      firstB.emitter.emit('disconnected');
      expect(manager.activeBrowser).toBe(secondB.browser);
      expect((await manager.getContext('k')).context).toBe(fresh.context);
      expect(secondB.newContext).toHaveBeenCalledTimes(1);
      expect(onBrowserDisconnected).toHaveBeenCalledTimes(1);
    } finally {
      await manager.close();
    }
  });

  it('断线后迟到 newContext 的 context.close 永久挂起时，原调用方在 5s 界内收到断线错误', async () => {
    vi.useFakeTimers();
    try {
      const browser = fakeBrowser();
      const gate = deferred<BrowserContext>();
      browser.newContext.mockImplementationOnce(() => gate.promise);
      const manager = createManager(dependencies({ launchBrowser: async () => browser.browser }));

      const caller = manager.getContext('late').then(
        (v) => ({ ok: true as const, v }),
        (err: unknown) => ({ ok: false as const, err })
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(browser.newContext).toHaveBeenCalledTimes(1);

      vi.spyOn(browser.browser, 'isConnected').mockReturnValue(false);
      browser.emitter.emit('disconnected');

      const hangingClose = deferred<void>();
      const lateClose = vi.fn(() => hangingClose.promise);
      const lateCtx = Object.assign(new EventEmitter(), { close: lateClose }) as unknown as BrowserContext;
      gate.resolve(lateCtx);

      await vi.advanceTimersByTimeAsync(5_100);
      const result = await caller;
      expect(result.ok).toBe(false);
      if (!result.ok) expect((result.err as { code?: string }).code).toBe('BROWSER_LAUNCH_FAILED');
      expect(lateClose).toHaveBeenCalledTimes(1);

      vi.useRealTimers();
      await manager.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('close 期间迟到 launchBrowser 的 browser.close 永久挂起时，close 与 ensureBrowser 均在界内完成', async () => {
    vi.useFakeTimers();
    try {
      const launchGate = deferred<Browser>();
      const hangingClose = deferred<void>();
      const lateClose = vi.fn(() => hangingClose.promise);
      const lateBrowser = Object.assign(new EventEmitter(), {
        isConnected: () => true,
        close: lateClose,
      }) as unknown as Browser;
      const manager = createManager(dependencies({ launchBrowser: vi.fn(() => launchGate.promise) }));

      const ensureP = manager.ensureBrowser().then(
        () => ({ ok: true as const }),
        (err: unknown) => ({ ok: false as const, err })
      );
      await vi.advanceTimersByTimeAsync(0);
      const closing = manager.close();
      launchGate.resolve(lateBrowser);

      await vi.advanceTimersByTimeAsync(6_000);
      await closing;
      const result = await ensureP;
      expect(result.ok).toBe(false);
      if (!result.ok) expect((result.err as { code?: string }).code).toBe('BROWSER_MANAGER_CLOSED');
      expect(lateClose).toHaveBeenCalledTimes(1);
      expect(manager.activeBrowser).toBeNull();

      vi.useRealTimers();
    } finally {
      vi.useRealTimers();
    }
  });
});
