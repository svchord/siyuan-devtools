/** BrowserManager 显式桌面连接约束与 McpContext 沙盒联动；不启动真实浏览器/内核。 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { BrowserContext, Browser, ElectronApplication, Page } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserManager, type BrowserManagerDependencies } from '../src/BrowserManager.ts';
import { ServerConfig } from '../src/config/ServerConfig.ts';
import { McpContext } from '../src/McpContext.ts';
import { SandboxManager } from '../src/sandbox/SandboxManager.ts';
import type { DevToolsActivePortInfo } from '../src/config/electron.ts';

const APP_URL = 'http://127.0.0.1:6806/stage/build/app/';
const DEVTOOLS_PORT_INFO: DevToolsActivePortInfo = {
  port: 51501,
  browserPath: '/devtools/browser/test',
  url: 'http://127.0.0.1:51501',
};

const tempRoots: string[] = [];
afterEach(async () => {
  while (tempRoots.length > 0) {
    await fsp.rm(tempRoots.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function fakeElectronApp(pages: Page[] = []) {
  const emitter = new EventEmitter();
  const app = Object.assign(emitter, {
    windows: () => pages,
    close: async () => undefined,
    process: () => ({ exitCode: null, killed: false }),
  }) as unknown as ElectronApplication;
  return app;
}

function fakeCdpBrowser(pages: Page[]) {
  const emitter = new EventEmitter();
  const browser = Object.assign(emitter, {
    isConnected: () => true,
    close: async () => {
      emitter.emit('disconnected');
    },
    contexts: () => [{ pages: () => pages }],
  }) as unknown as Browser;
  return browser;
}

describe('BrowserManager 显式桌面连接与纯连接 resolveBrowserUrl', () => {
  function makeManager(overrides: Partial<BrowserManagerDependencies> = {}, config = ServerConfig.create({ env: {} })) {
    const launchElectron = vi.fn(async () => fakeElectronApp([fakePageWithUrl(APP_URL)])) as never;
    const deps: BrowserManagerDependencies = {
      connectOverCdp: vi.fn(async () => { throw new Error('no CDP'); }) as never,
      launchElectron,
      findFreePort: async () => 0,
      findRunningSiyuanProcess: () => false,
      resolveElectronExecutable: () => 'fake-electron',
      buildElectronLaunchArgs: () => [],
      readDevToolsActivePort: () => null,
      verifyDevToolsActivePort: async () => false,
      ...overrides,
    };
    return { manager: new BrowserManager(config, () => undefined, {}, deps), launchElectron };
  }

  function fakePageWithUrl(url: string): Page {
    return { isClosed: () => false, url: () => url } as unknown as Page;
  }

  it('allowLaunch:false 在无运行客户端时报 CLIENT_NOT_RUNNING 且不 launch', async () => {
    const { manager, launchElectron } = makeManager();
    await expect(manager.ensureElectron(undefined, 500, { allowLaunch: false })).rejects.toMatchObject({
      code: 'CLIENT_NOT_RUNNING',
    });
    expect(launchElectron).not.toHaveBeenCalled();
  });

  it('allowLaunch:false 在有客户端但无调试端口时报 ELECTRON_ATTACH_REQUIRED', async () => {
    const { manager, launchElectron } = makeManager({ findRunningSiyuanProcess: () => true });
    await expect(manager.ensureElectron(undefined, 500, { allowLaunch: false })).rejects.toMatchObject({
      code: 'ELECTRON_ATTACH_REQUIRED',
    });
    expect(launchElectron).not.toHaveBeenCalled();
  });

  it('attach 成功时校验 workspace：一致通过、不一致报 WORKSPACE_MISMATCH', async () => {
    const appPage = fakePageWithUrl(APP_URL);
    const fetchWorkspaceInfo = vi.fn(async () => 'D:\\real-ws');
    const { manager } = makeManager({
      connectOverCdp: vi.fn(async () => fakeCdpBrowser([appPage])) as never,
      fetchWorkspaceInfo,
      readDevToolsActivePort: () => DEVTOOLS_PORT_INFO,
      verifyDevToolsActivePort: async () => true,
    });

    const okConn = await manager.ensureElectron('D:\\real-ws', 1000, { allowLaunch: false });
    expect(okConn.mode).toBe('attach');
    expect(okConn.kernelOrigin).toBe('http://127.0.0.1:6806');

    await expect(
      manager.ensureElectron('D:\\other-ws', 1000, { allowLaunch: false })
    ).rejects.toMatchObject({ code: 'WORKSPACE_MISMATCH' });
  });

  it('resolveBrowserUrl 目标不可达时直接报 SIYUAN_SERVER_UNAVAILABLE，绝不调 ensureElectron', async () => {
    const { manager, launchElectron } = makeManager();
    const reachableSpy = vi.spyOn(manager, 'isUrlReachable').mockResolvedValue(false);
    await expect(
      manager.resolveBrowserUrl('desktop', 'http://127.0.0.1:16801/stage/build/desktop/')
    ).rejects.toMatchObject({ code: 'SIYUAN_SERVER_UNAVAILABLE' });
    await expect(manager.resolveBrowserUrl('desktop', null)).rejects.toMatchObject({
      code: 'SIYUAN_SERVER_UNAVAILABLE',
    });
    expect(launchElectron).not.toHaveBeenCalled();

    reachableSpy.mockResolvedValue(true);
    await expect(manager.resolveBrowserUrl('desktop', null)).resolves.toBe('http://127.0.0.1:6806/stage/build/desktop/');
  });
});

interface FakeBrowserPageHandle {
  page: Page;
  close: ReturnType<typeof vi.fn>;
  currentUrl: () => string;
}

function makeFakeBrowserPage(initialUrl: string): FakeBrowserPageHandle {
  const emitter = new EventEmitter();
  let closed = false;
  let current = initialUrl;
  const cdp = { send: vi.fn(async () => undefined), detach: vi.fn(async () => undefined) };
  const context = {
    newCDPSession: vi.fn(async () => cdp),
    close: vi.fn(async () => undefined),
  } as unknown as BrowserContext;
  const close = vi.fn(async () => {
    if (closed) return;
    closed = true;
    emitter.emit('close');
  });
  const page = Object.assign(emitter, {
    context: () => context,
    mainFrame: () => ({}),
    isClosed: () => closed,
    url: () => current,
    title: vi.fn(async () => 'SiYuan'),
    goto: vi.fn(async (target: string) => { current = target; return null; }),
    reload: vi.fn(async () => null),
    waitForFunction: vi.fn(async () => undefined),
    setViewportSize: vi.fn(async () => undefined),
    close,
    evaluate: vi.fn(async (fn: { name?: string }) => {
      if (fn?.name === 'readAppearance') {
        return {
          frontend: 'desktop',
          themeMode: 'light',
          uiDensity: 'default',
          compactMode: false,
          mode: 0,
          url: current,
          title: 'SiYuan',
          viewport: { width: 1280, height: 800, dpr: 1 },
        };
      }
      return { ok: true };
    }),
  }) as unknown as Page;
  return { page, close, currentUrl: () => current };
}

function makeFakeBrowserManagerForContext(appPages: Page[]) {
  const createdPages: FakeBrowserPageHandle[] = [];
  const browserContext = {
    newPage: vi.fn(async () => {
      const handle = makeFakeBrowserPage('about:blank');
      createdPages.push(handle);
      return handle.page;
    }),
    newCDPSession: vi.fn(async () => ({ send: async () => undefined, detach: async () => undefined })),
    close: vi.fn(async () => undefined),
  } as unknown as BrowserContext;
  const app = new EventEmitter() as unknown as ElectronApplication;
  const electronConnection = {
    mode: 'attach' as const,
    browser: {} as Browser,
    endpoint: 'http://127.0.0.1:51501',
  };
  void electronConnection;
  const manager = {
    resolveBrowserUrl: vi.fn(async (_frontend: string, explicitUrl: string | null) => {
      if (explicitUrl) return explicitUrl;
      throw new Error('no default url');
    }),
    getContext: vi.fn(async (name: string | null) => ({ context: browserContext, key: name ?? '__default__' })),
    ensureElectron: vi.fn(async () => ({ mode: 'launch', app, executablePath: 'fake', endpoint: 'http://127.0.0.1:51501' })),
    waitForAppPages: vi.fn(async () => appPages),
    getKernelWorkspaceDir: vi.fn(async () => 'D:\\mock-workspace'),
    releaseContext: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  };
  return { manager: manager as unknown as BrowserManager, stub: manager, createdPages };
}

function createSourceForContext(root: string): string {
  const source = path.join(root, 'src-ws');
  fs.mkdirSync(path.join(source, 'conf'), { recursive: true });
  fs.writeFileSync(path.join(source, 'conf', 'conf.json'), JSON.stringify({ appearance: { mode: 0 }, sync: { enabled: false } }), 'utf8');
  fs.mkdirSync(path.join(source, 'data'), { recursive: true });
  return source;
}

describe('McpContext 沙盒与 launch_client 联动', () => {
  it('launch_client 返回主窗口与真实 kernelUrl 并缓存，后续 browser new_page 复用该内核', async () => {
    const appPage = makeFakeBrowserPage(APP_URL);
    const browserFake = makeFakeBrowserManagerForContext([appPage.page]);
    browserFake.stub.resolveBrowserUrl = vi.fn(async (_frontend: string, url: string | null) => url ?? '');
    const context = new McpContext(ServerConfig.create({ env: {} }), () => undefined, browserFake.manager);

    const launched = await context.launchClient({ workspace: 'D:\\mock-workspace' });
    expect(launched.mode).toBe('launch');
    expect(launched.kernelUrl).toBe('http://127.0.0.1:6806');
    expect(launched.kernelPort).toBe(6806);
    expect(launched.workspaceDir).toBe('D:\\mock-workspace');
    expect(launched.page.pageId).toBeGreaterThan(0);

    // 不传 url 的 browser new_page 应使用 launch_client 缓存的 kernelUrl 拼入口
    const opened = await context.newPage({ target: 'browser' });
    expect(opened.url).toBe('http://127.0.0.1:6806/stage/build/desktop/');
    expect(browserFake.stub.resolveBrowserUrl).toHaveBeenCalledWith('desktop', 'http://127.0.0.1:6806/stage/build/desktop/');
    await context.close();
  });

  it('new_page({target:"electron"}) 调 ensureElectron 时传 allowLaunch:false 不自动拉起', async () => {
    const appPage = makeFakeBrowserPage(APP_URL);
    const browserFake = makeFakeBrowserManagerForContext([appPage.page]);
    const context = new McpContext(ServerConfig.create({ env: {} }), () => undefined, browserFake.manager);
    await context.newPage({ target: 'electron' });
    expect(browserFake.stub.ensureElectron).toHaveBeenCalledWith(undefined, expect.any(Number), { allowLaunch: false });
    await context.close();
  });

  it('sandbox_stop 在沙盒页是唯一页面时也能关闭（不报 LAST_PAGE），McpContext.close 自动回收未停沙盒', async () => {
    const root = makeTempDir('syd-ctx-sandbox-');
    const source = createSourceForContext(root);
    const wt = path.join(root, 'wt');
    fs.mkdirSync(path.join(wt, 'public'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'public', 'theme.json'), JSON.stringify({ name: 'MyTheme' }), 'utf8');

    const wsByPort = new Map<number, string>();
    let nextPort = 18301;
    const portsQueue: number[] = [];
    const children: Array<{ exitCode: number | null } & EventEmitter> = [];
    const fakeSpawn = vi.fn((_cmd: string, args: string[]) => {
      const ws = args[args.indexOf('--workspace') + 1]!;
      const port = portsQueue.shift()!;
      wsByPort.set(port, ws);
      const child = Object.assign(new EventEmitter(), {
        pid: 52000 + children.length,
        exitCode: null as number | null,
        signalCode: null as string | null,
      });
      children.push(child);
      return child;
    }) as never;
    const fakeFetch = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.endsWith('/api/system/getWorkspaceInfo')) {
        const port = Number(new URL(url).port);
        return { ok: true, json: async () => ({ code: 0, data: { workspaceDir: wsByPort.get(port) } }) } as unknown as Response;
      }
      if (url.endsWith('/api/system/exit')) {
        for (const c of children) {
          if (c.exitCode === null) {
            c.exitCode = 0;
            setTimeout(() => c.emit('exit', 0), 5);
          }
        }
        return { ok: true, json: async () => ({ code: 0 }) } as unknown as Response;
      }
      throw new Error(`unexpected url ${url}`);
    }) as unknown as typeof fetch;

    const sandboxManager = new SandboxManager({
      dependencies: {
        spawn: fakeSpawn,
        fetchImpl: fakeFetch,
        findFreePort: async () => {
          const p = nextPort++;
          portsQueue.push(p);
          return p;
        },
        resolveKernel: () => ({ kernelPath: '/fake/kernel', resourcesDir: '/fake/resources' }),
        tmpRoot: root,
      },
    });

    const browserFake = makeFakeBrowserManagerForContext([]);
    browserFake.stub.resolveBrowserUrl = vi.fn(async (_f: string, url: string | null) => url!);
    const context = new McpContext(
      ServerConfig.create({ env: {} }),
      () => undefined,
      browserFake.manager,
      sandboxManager
    );

    const s1 = await context.sandboxStart({ worktree: wt, sourceWorkspace: source });
    const p1 = await context.newPage({ target: 'browser', url: s1.frontendUrl });
    expect((await context.listPages()).map((p) => p.pageId)).toEqual([p1.pageId]);

    const stopped = await context.sandboxStop(s1.sandboxId);
    expect(stopped).toMatchObject({ stopped: true, cleanupPending: false });
    expect(await context.listPages()).toEqual([]);
    expect(fs.existsSync(s1.workspaceDir)).toBe(false);

    // 再启动一个沙盒但不显式 stop，验证 MCP close 自动回收
    const s2 = await context.sandboxStart({ worktree: wt, sourceWorkspace: source });
    await context.newPage({ target: 'browser', url: s2.frontendUrl });
    await context.close();
    expect(fs.existsSync(s2.workspaceDir)).toBe(false);
    expect(await context.listPages().catch(() => [])).toEqual([]);
  });
});
