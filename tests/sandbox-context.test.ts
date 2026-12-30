/** BrowserManager 显式桌面连接约束与 McpContext 沙盒联动；不启动真实浏览器/内核。 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import type { BrowserContext, ElectronApplication, Page } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserManager, type BrowserManagerDependencies } from '../src/BrowserManager.ts';
import { ServerConfig } from '../src/config/ServerConfig.ts';
import { McpContext } from '../src/McpContext.ts';
import { ToolHandler } from '../src/ToolHandler.ts';
import { sandboxTools } from '../src/tools/sandbox.ts';
import { SandboxManager, type SandboxInfo } from '../src/sandbox/SandboxManager.ts';
import { SandboxRouter } from '../src/sandbox/SandboxRouter.ts';

import type { DevToolsActivePortInfo } from '../src/electron/devtools.ts';
import { APP_URL, DEVTOOLS_PORT_INFO, fakeBrowser, fakeElectronApp, fakeUrlPage } from './helpers/playwright.ts';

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

function makeSandboxInfo(sandboxId: string, kernelUrl: string): SandboxInfo {
  return {
    sandboxId,
    port: Number(new URL(kernelUrl).port) || 0,
    workspaceDir: '/tmp/syd-sandbox-ws',
    homeDir: '/tmp/syd-sandbox-home',
    kernelUrl,
    frontendUrl: kernelUrl + '/stage/build/desktop/',
    kind: 'theme',
    packageName: 'demo',
    installDir: '/tmp/syd-sandbox-pkg',
    env: {},
    watchCommand: '',
    logs: { kernel: '/tmp/syd-sandbox-kernel.log' },
  };
}

describe('BrowserManager 显式桌面连接', () => {
  function makeManager(overrides: Partial<BrowserManagerDependencies> = {}, config = ServerConfig.create({ env: {} })) {
    const launchElectron = vi.fn(async () => fakeElectronApp([fakeUrlPage(APP_URL)]).app);
    const deps: BrowserManagerDependencies = {
      connectOverCdp: vi.fn(async () => { throw new Error('no CDP'); }),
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

  it('allowLaunch:false 在无运行客户端时报 CLIENT_NOT_RUNNING 且不 launch', async () => {
    const { manager, launchElectron } = makeManager();
    await expect(manager.ensureElectron(undefined, 500, { allowLaunch: false })).rejects.toMatchObject({
      code: 'CLIENT_NOT_RUNNING',
    });
    expect(launchElectron).not.toHaveBeenCalled();
  });

  it('无端口同步失败后清除连接缓存，同一实例可以重试 launch', async () => {
    const read = vi.fn(() => DEVTOOLS_PORT_INFO as DevToolsActivePortInfo | null)
      .mockReturnValueOnce(null).mockReturnValueOnce(null);
    const { manager, launchElectron } = makeManager({
      readDevToolsActivePort: read, verifyDevToolsActivePort: async () => true,
      fetchWorkspaceInfo: async () => null,
    });
    await expect(manager.ensureElectron(undefined, 500, { allowLaunch: false }))
      .rejects.toMatchObject({ code: 'CLIENT_NOT_RUNNING' });
    const conn = await manager.ensureElectron(undefined, 500);
    expect(conn).toMatchObject({ mode: 'launch', workspaceDir: null });
    expect(launchElectron).toHaveBeenCalledTimes(1);
    await manager.close();
  });

  it('无法证实显式 workspace 时拒绝，绝不将参数冒充观测值', async () => {
    const fetchWorkspaceInfo = vi.fn(async () => null);
    const { manager } = makeManager({
      connectOverCdp: vi.fn(async () => fakeBrowser([fakeUrlPage(APP_URL)]).browser),
      readDevToolsActivePort: () => DEVTOOLS_PORT_INFO,
      verifyDevToolsActivePort: async () => true,
      fetchWorkspaceInfo,
    });
    await expect(manager.ensureElectron('wanted', 500)).rejects.toMatchObject({ code: 'WORKSPACE_UNVERIFIED' });
    expect(fetchWorkspaceInfo).toHaveBeenCalledTimes(1);
    await manager.close();
  });

  it('服务启动时指定的 workspace 同样用于 new_page 附加桌面客户端', async () => {
    const { manager } = makeManager({
      connectOverCdp: vi.fn(async () => fakeBrowser([fakeUrlPage(APP_URL)]).browser),
      readDevToolsActivePort: () => DEVTOOLS_PORT_INFO,
      verifyDevToolsActivePort: async () => true,
      fetchWorkspaceInfo: async () => 'current',
    }, ServerConfig.create({ env: {}, cliArgs: { workspace: 'wanted' } }));
    await expect(manager.ensureElectron(undefined, 500, { allowLaunch: false }))
      .rejects.toMatchObject({ code: 'WORKSPACE_MISMATCH' });
    await manager.close();
  });

  it('allowLaunch:false 在有客户端但无调试端口时报 ELECTRON_ATTACH_REQUIRED', async () => {
    const { manager, launchElectron } = makeManager({ findRunningSiyuanProcess: () => true });
    await expect(manager.ensureElectron(undefined, 500, { allowLaunch: false })).rejects.toMatchObject({
      code: 'ELECTRON_ATTACH_REQUIRED',
    });
    expect(launchElectron).not.toHaveBeenCalled();
  });

  it('attach 成功时校验 workspace：一致通过、不一致报 WORKSPACE_MISMATCH', async () => {
    const appPage = fakeUrlPage(APP_URL);
    const fetchWorkspaceInfo = vi.fn(async () => 'D:\\real-ws');
    const { manager } = makeManager({
      connectOverCdp: vi.fn(async () => fakeBrowser([appPage]).browser),
      fetchWorkspaceInfo,
      readDevToolsActivePort: () => DEVTOOLS_PORT_INFO,
      verifyDevToolsActivePort: async () => true,
    });

    const okConn = await manager.ensureElectron('D:\\real-ws', 1000, { allowLaunch: false });
    expect(okConn.mode).toBe('attach');
    expect(okConn.workspaceDir).toBe('D:\\real-ws');
    expect(fetchWorkspaceInfo).toHaveBeenCalledTimes(1);
    expect(okConn.kernelOrigin).toBe('http://127.0.0.1:6806');

    await expect(
      manager.ensureElectron('D:\\other-ws', 1000, { allowLaunch: false })
    ).rejects.toMatchObject({ code: 'WORKSPACE_MISMATCH' });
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
    waitForLoadState: vi.fn(async () => undefined),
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
  const browserContext = Object.assign(new EventEmitter(), {
    newPage: vi.fn(async () => {
      const handle = makeFakeBrowserPage('about:blank');
      createdPages.push(handle);
      return handle.page;
    }),
    newCDPSession: vi.fn(async () => ({ send: async () => undefined, detach: async () => undefined })),
    close: vi.fn(async () => undefined),
  });
  const app = new EventEmitter() as unknown as ElectronApplication;
  const manager = {
    getContext: vi.fn(async (name: string | null) => ({ context: browserContext, key: name })),
    ensureElectron: vi.fn(async () => ({ mode: 'launch', app, workspaceDir: 'D:\\mock-workspace', executablePath: 'fake', endpoint: 'http://127.0.0.1:51501' })),
    waitForAppPages: vi.fn(async () => appPages),
    releaseContext: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  };
  return { manager: manager as unknown as BrowserManager, stub: manager, createdPages, app, browserContext };
}

function createSourceForContext(root: string): string {
  const source = path.join(root, 'src-ws');
  fs.mkdirSync(path.join(source, 'conf'), { recursive: true });
  fs.writeFileSync(path.join(source, 'conf', 'conf.json'), JSON.stringify({ appearance: { mode: 0 }, sync: { enabled: false } }), 'utf8');
  fs.mkdirSync(path.join(source, 'data'), { recursive: true });
  return source;
}

describe('McpContext 沙盒与 launch_client 联动', () => {
  it.each(['http', 'https'])('launch_client 和 browser new_page 保留主窗口的 %s 协议和端口', async (scheme) => {
    const origin = scheme + '://127.0.0.1:6806';
    const appPage = makeFakeBrowserPage(origin + '/stage/build/app/');
    const browserFake = makeFakeBrowserManagerForContext([appPage.page]);
    const context = new McpContext(ServerConfig.create({ env: {} }), () => undefined, browserFake.manager);

    const launched = await context.launchClient({ workspace: 'D:\\mock-workspace' });
    expect(launched.mode).toBe('launch');
    expect(launched.kernelUrl).toBe(origin);
    expect(launched.kernelPort).toBe(6806);
    expect(launched.workspaceDir).toBe('D:\\mock-workspace');
    expect(launched.page.pageId).toBeGreaterThan(0);

    const popup = makeFakeBrowserPage('http://127.0.0.1:8801/popup');
    (browserFake.app as unknown as EventEmitter).emit('window', popup.page);
    await vi.waitFor(async () => expect(await context.listPages()).toHaveLength(2));
    const child = (await context.listPages()).find((p) => p.url === popup.page.url())!;
    await context.selectPage(child.pageId);
    const again = await context.launchClient();
    expect(again.page.pageId).toBe(launched.page.pageId);
    expect(again.kernelUrl).toBe(launched.kernelUrl);

    // 不传 url 的 browser new_page 应使用 launch_client 缓存的 kernelUrl 拼入口
    const opened = await context.newPage({ target: 'browser' });
    expect(opened.url).toBe(origin + '/stage/build/desktop/');
    await context.close();
  });

  it.each(['desktop', 'mobile'] as const)('自动发现的 HTTPS 证书不受信时，仅重试本机同端口的 %s 入口', async (frontend) => {
    const origin = 'https://127.0.0.1:16806';
    const browser = makeFakeBrowserManagerForContext([makeFakeBrowserPage(origin + '/stage/build/app/').page]);
    const context = new McpContext(ServerConfig.create({ env: {} }), () => undefined, browser.manager);
    const { page } = makeFakeBrowserPage('about:blank');
    const goto = vi.mocked(page.goto).mockRejectedValueOnce(new Error('net::ERR_CERT_AUTHORITY_INVALID'));
    browser.browserContext.newPage.mockResolvedValueOnce(page);
    const desktop = await context.launchClient();
    const opened = await context.newPage({ target: 'browser', frontend });
    const path = '/stage/build/' + frontend + '/';
    expect(goto.mock.calls.map(([url]) => url)).toEqual([origin + path]);
    expect(page.isClosed()).toBe(true);
    expect(browser.createdPages).toHaveLength(1);
    expect(browser.createdPages[0]!.page.goto).toHaveBeenCalledTimes(1);
    expect(opened.url).toBe('http://127.0.0.1:16806' + path);
    expect((await context.launchClient()).kernelUrl).toBe(desktop.kernelUrl);
    expect(await context.listPages()).toHaveLength(2);
    await context.close();
  });

  it('本机预览重试失败后关闭两张浏览器页并保留选中的桌面窗口', async () => {
    const app = makeFakeBrowserPage('https://127.0.0.1:16806/stage/build/app/');
    const browser = makeFakeBrowserManagerForContext([app.page]);
    const context = new McpContext(ServerConfig.create({ env: {} }), () => undefined, browser.manager);
    const failed = [makeFakeBrowserPage('about:blank'), makeFakeBrowserPage('about:blank')];
    for (const { page } of failed) {
      vi.mocked(page.goto).mockRejectedValue(new Error('net::ERR_CERT_AUTHORITY_INVALID'));
      browser.browserContext.newPage.mockResolvedValueOnce(page);
    }
    const desktop = await context.launchClient();
    await expect(context.newPage({ frontend: 'mobile' })).rejects.toMatchObject({ code: 'NAVIGATION_ERROR' });
    expect(browser.browserContext.newPage).toHaveBeenCalledTimes(2);
    expect(failed.every(({ page }) => page.isClosed())).toBe(true);
    expect(await context.listPages()).toMatchObject([{ pageId: desktop.page.pageId, selected: true }]);
    expect(app.page.isClosed()).toBe(false);
    await context.close();
  });

  it.each(['explicit', 'configured', 'remote', 'other-error', 'default-port'])('保留导航错误且不改写地址 · %s', async (kind) => {
    const origin = kind === 'remote' ? 'https://example.org:6806' : kind === 'default-port' ? 'https://localhost' : 'https://127.0.0.1:6806';
    const url = origin + '/stage/build/desktop/';
    const browser = makeFakeBrowserManagerForContext([makeFakeBrowserPage(origin + '/stage/build/app/').page]);
    const config = ServerConfig.create({ env: {}, cliArgs: kind === 'configured' ? { url } : {} });
    const context = new McpContext(config, () => undefined, browser.manager);
    const { page } = makeFakeBrowserPage('about:blank');
    const error = kind === 'other-error' ? 'net::ERR_CERT_DATE_INVALID' : 'net::ERR_CERT_AUTHORITY_INVALID';
    const goto = vi.mocked(page.goto).mockRejectedValue(new Error(error));
    browser.browserContext.newPage.mockResolvedValueOnce(page);
    await context.launchClient();
    await expect(context.newPage({ target: 'browser', ...(kind === 'explicit' ? { url } : {}) }))
      .rejects.toMatchObject({ code: 'NAVIGATION_ERROR' });
    expect(goto.mock.calls.map(([target]) => target)).toEqual([url]);
    expect(await context.listPages()).toHaveLength(1);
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

  it('sandbox-only 拒绝桌面连接、共享写入和非本沙盒的显式 URL', async () => {
    const browser = makeFakeBrowserManagerForContext([]);
    const sandboxes = new SandboxManager();
    const context = new McpContext(
      ServerConfig.create({ env: { SIYUAN_DEVTOOLS_SANDBOX_ONLY: '1' } }), () => {}, browser.manager, sandboxes
    );
    await expect(context.launchClient()).rejects.toMatchObject({ code: 'SANDBOX_ONLY' });
    await expect(context.newPage({ target: 'electron' })).rejects.toMatchObject({ code: 'SANDBOX_ONLY' });
    await expect(context.newPage({ url: APP_URL })).rejects.toMatchObject({ code: 'SANDBOX_ONLY' });
    await expect(context.sandboxStart({ linkAssets: true })).rejects.toMatchObject({ code: 'SANDBOX_ONLY' });
    expect(browser.stub.ensureElectron).not.toHaveBeenCalled();
    expect(browser.stub.getContext).not.toHaveBeenCalled();
    const origin = 'http://127.0.0.1:18109';
    const active = vi.spyOn(sandboxes, 'list').mockReturnValue([makeSandboxInfo('s1', origin)]);
    const page = await context.newPage({});
    expect(page.url).toBe(origin + '/stage/build/desktop/');
    await expect(context.getPage(page.pageId).navigate({ type: 'url', url: APP_URL }))
      .rejects.toMatchObject({ code: 'SANDBOX_ONLY' });
    const popup = makeFakeBrowserPage(APP_URL);
    Object.assign(popup.page, { opener: async () => browser.createdPages[0]!.page });
    browser.browserContext.emit('page', popup.page);
    await vi.waitFor(() => expect(popup.close).toHaveBeenCalledTimes(1));
    expect(await context.listPages()).toHaveLength(1);
    // 内核已退出且同一端口被新沙盒复用，旧页不能再通过 reload 访问新内核。
    active.mockReturnValue([makeSandboxInfo('s2', origin)]);
    await expect(context.getPage(page.pageId).navigate({ type: 'reload' }))
      .rejects.toMatchObject({ code: 'SANDBOX_ONLY' });
    expect(browser.createdPages[0]!.page.reload).not.toHaveBeenCalled();
    await context.close();
  });

  it('工具取消传递到管理器，等待回滚后才释放队列，未发布默认路由', async () => {
    const root = makeTempDir('syd-context-cancel-');
    const child = Object.assign(new EventEmitter(), { pid: 101, exitCode: null as number | null, signalCode: null });
    const controller = new AbortController();
    const probe = vi.fn(async () => { controller.abort(); throw new Error('not ready'); });
    const sandboxes = new SandboxManager({ dependencies: {
      spawn: () => child as unknown as ChildProcess, fetchImpl: probe, findFreePort: async () => 18001, tmpRoot: root,
      resolveKernel: () => ({ kernelPath: 'fake', resourcesDir: root }),
      killTree: async () => { child.exitCode = 1; child.emit('exit', 1); },
    } });
    const browser = makeFakeBrowserManagerForContext([]);
    const context = new McpContext(ServerConfig.create({ env: {} }), () => {}, browser.manager, sandboxes);
    try {
      const handler = new ToolHandler(sandboxTools.find((tool) => tool.name === 'sandbox_start')!);
      const args = { sourceWorkspace: createSourceForContext(root), kind: 'theme', packageName: 'dev' };
      const rejected = await handler.handle({ ...args, kernelPath: 'forbidden' }, context);
      expect(rejected.isError).toBe(true);
      // 首次就绪探测即取消；ToolHandler 先返回 CANCELLED，底层回滚仍占独占队列，需排队确认回滚完成。
      const result = await handler.handle(args, context, { signal: controller.signal });
      const guard = await context.taskQueue.scheduleTask();
      guard.release();
      expect(probe).toHaveBeenCalledTimes(1);
      expect(result.isError).toBe(true);
      expect(JSON.parse((result.content[0] as { text: string }).text).code).toBe('CANCELLED');
      expect(child.exitCode).toBe(1);
      expect(fs.readdirSync(path.join(root, 'siyuan-devtools-sandboxes'))).toEqual([]);
      expect((await context.newPage({ target: 'browser' })).url).toBe('http://127.0.0.1:6806/stage/build/desktop/');
    } finally {
      await context.close();
    }
  });

  it('sandbox_stop 在沙盒页是唯一页面时也能关闭（不报 LAST_PAGE），McpContext.close 自动回收未停沙盒', async () => {
    const root = makeTempDir('syd-ctx-sandbox-');
    const source = createSourceForContext(root);
    const wt = path.join(root, 'wt');
    fs.mkdirSync(path.join(wt, 'public'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'public', 'theme.json'), JSON.stringify({ name: 'MyTheme' }), 'utf8');

    const wsByPort = new Map<number, string>();
    let nextPort = 18301;
    const children = new Map<number, { exitCode: number | null } & EventEmitter>();
    const fakeSpawn = vi.fn((_cmd: string, args: string[], _options?: SpawnOptions): ChildProcess => {
      const ws = args[args.indexOf('--workspace') + 1]!;
      const port = Number(args[args.indexOf('--port') + 1]);
      wsByPort.set(port, ws);
      const child = Object.assign(new EventEmitter(), {
        pid: 52000 + children.size,
        exitCode: null as number | null,
        signalCode: null as string | null,
      });
      children.set(port, child);
      return child as unknown as ChildProcess;
    });
    const fakeFetch = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.endsWith('/api/system/getWorkspaceInfo')) {
        const port = Number(new URL(url).port);
        return { ok: true, json: async () => ({ code: 0, data: { workspaceDir: wsByPort.get(port) } }) } as unknown as Response;
      }
      if (url.endsWith('/api/system/exit')) {
        const child = children.get(Number(new URL(url).port))!;
        child.exitCode = 0;
        child.emit('exit', 0);
        return { ok: true, json: async () => ({ code: 0 }) } as unknown as Response;
      }
      throw new Error(`unexpected url ${url}`);
    }) as unknown as typeof fetch;

    const sandboxManager = new SandboxManager({
      dependencies: {
        spawn: fakeSpawn,
        fetchImpl: fakeFetch,
        findFreePort: async () => nextPort++,
        resolveKernel: () => ({ kernelPath: '/fake/kernel', resourcesDir: '/fake/resources' }),
        tmpRoot: root,
      },
    });

    const browserFake = makeFakeBrowserManagerForContext([]);
    const context = new McpContext(
      ServerConfig.create({ env: {} }),
      () => undefined,
      browserFake.manager,
      sandboxManager
    );

    const s1 = await context.sandboxStart({ worktree: wt, sourceWorkspace: source });
    const p1 = await context.newPage({ target: 'browser', url: s1.frontendUrl });
    expect((await context.listPages()).map((p) => p.pageId)).toEqual([p1.pageId]);

    const another = await context.sandboxStart({ worktree: wt, sourceWorkspace: source });
    await expect(context.newPage({ target: 'browser' })).rejects.toMatchObject({ code: 'AMBIGUOUS_KERNEL' });
    await context.newPage({ target: 'browser', url: another.frontendUrl });
    // 两个页面交换地址，仍按创建时的归属关闭。
    await browserFake.createdPages[0]!.page.goto(another.frontendUrl);
    await browserFake.createdPages[1]!.page.goto(s1.frontendUrl);
    await context.sandboxStop(another.sandboxId);
    expect(browserFake.createdPages[0]!.close).not.toHaveBeenCalled();
    expect(browserFake.createdPages[1]!.close).toHaveBeenCalledTimes(1);
    expect((await context.newPage({})).url).toBe(s1.frontendUrl);
    const stopped = await context.sandboxStop(s1.sandboxId);
    expect(stopped).toMatchObject({ stopped: true, cleanupPending: false });
    expect(await context.listPages()).toEqual([]);
    expect(fs.existsSync(s1.workspaceDir)).toBe(false);
    await expect(context.newPage({})).rejects.toMatchObject({ code: 'SANDBOX_NOT_RUNNING' });

    // 再启动一个沙盒但不显式 stop，验证 MCP close 自动回收
    const s2 = await context.sandboxStart({ worktree: wt, sourceWorkspace: source });
    await context.newPage({ target: 'browser', url: s2.frontendUrl });
    await context.close();
    expect(fs.existsSync(s2.workspaceDir)).toBe(false);
    expect(await context.listPages().catch(() => [])).toEqual([]);
  });
});

function expectRouterError(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe('SandboxRouter 路由与归属身份', () => {
  it('默认 target/defaultBrowserUrl 处理 electronOrigin、多内核歧义与沙盒全停不回落', () => {
    let active = [{ sandboxId: 's1', kernelUrl: 'http://127.0.0.1:18001' }];
    const router = new SandboxRouter({
      config: { sandboxOnly: false, target: 'electron', url: null },
      listSandboxes: () => active,
    });
    active = [];
    expect(router.defaultTarget()).toBe('electron');
    expect(router.defaultBrowserUrl('desktop')).toBeNull();

    router.setElectronOrigin('http://127.0.0.1:6806');
    expect(router.defaultBrowserUrl('desktop')).toBe('http://127.0.0.1:6806/stage/build/desktop/');

    active = [{ sandboxId: 's1', kernelUrl: 'http://127.0.0.1:18001' }];
    expect(expectRouterError(() => router.defaultBrowserUrl('desktop'))).toBe('AMBIGUOUS_KERNEL');
    router.clearElectronOrigin();
    expect(router.defaultBrowserUrl('desktop')).toBe('http://127.0.0.1:18001/stage/build/desktop/');

    router.noteSandboxStarted();
    expect(router.defaultTarget()).toBe('browser');
    active = [];
    expect(expectRouterError(() => router.defaultBrowserUrl('desktop'))).toBe('SANDBOX_NOT_RUNNING');

    active = [{ sandboxId: 's2', kernelUrl: 'http://127.0.0.1:18002' }];
    router.setElectronOrigin('http://127.0.0.1:6806');
    // 仍有活动沙盒时 usedSandbox 保持 true，且不与已核实桌面 origin 叠加默认单路由。
    expect(expectRouterError(() => router.defaultBrowserUrl('desktop'))).toBe('AMBIGUOUS_KERNEL');
    // 沙盒全停后也不回落桌面/配置 URL。
    active = [];
    expect(expectRouterError(() => router.defaultBrowserUrl('desktop'))).toBe('SANDBOX_NOT_RUNNING');
    expect(router.defaultTarget()).toBe('browser');
    // 在无活动沙盒时重新核实桌面 origin 才清掉 usedSandbox 标记。
    router.setElectronOrigin('http://127.0.0.1:6806');
    expect(router.defaultTarget()).toBe('electron');
    expect(router.defaultBrowserUrl('desktop')).toBe('http://127.0.0.1:6806/stage/build/desktop/');
  });

  it('归属按创建时 sandboxId 记录并优先继承 opener：同端口被新沙盒复用后旧页不再通过 URL 校验', () => {
    let active = [{ sandboxId: 's1', kernelUrl: 'http://127.0.0.1:18001' }];
    const router = new SandboxRouter({
      config: { sandboxOnly: true, target: 'electron', url: null },
      listSandboxes: () => active,
    });
    const page1 = { url: () => 'http://127.0.0.1:18001/stage/build/desktop/' } as unknown as Page;
    const child = { url: () => 'http://127.0.0.1:18001/stage/build/app/' } as unknown as Page;
    const stranger = { url: () => 'http://127.0.0.1:6806/stage/build/app/' } as unknown as Page;

    router.rememberPageOwner(page1, page1.url());
    expect(router.belongsToSandbox(page1, 's1')).toBe(true);
    expect(router.isSandboxUrl(page1.url(), page1)).toBe(true);
    router.checkSandboxUrl(page1.url(), page1);

    router.inheritOrRememberOwner(child, page1);
    expect(router.belongsToSandbox(child, 's1')).toBe(true);
    router.inheritOrRememberOwner(stranger, null);
    expect(router.isDiscoveredPageAllowed(stranger)).toBe(false);

    active = [{ sandboxId: 's2', kernelUrl: 'http://127.0.0.1:18001' }];
    expect(router.isSandboxUrl(page1.url(), page1)).toBe(false);
    expect(expectRouterError(() => router.checkSandboxUrl(page1.url(), page1))).toBe('SANDBOX_ONLY');
    expect(router.belongsToSandbox(page1, 's1')).toBe(true);
    expect(router.belongsToSandbox(page1, 's2')).toBe(false);
  });
});
