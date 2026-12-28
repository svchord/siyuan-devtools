/**
 * Electron 桌面客户端连接生命周期管理：attach / launch、DevToolsActivePort 解析、工作空间核实、
 * app 窗口等待、断线清理与有界 best-effort 幂等关闭。不反向依赖 BrowserManager。
 */
import { _electron as electron, chromium, type Browser, type ElectronApplication, type Page } from 'playwright-core';
import { resolve } from 'node:path';
import type { ServerConfig } from '../config/ServerConfig.ts';
import { isSiyuanAppUrl } from '../config/url.ts';
import { getDesktopWorkspaceDir, sameWorkspace } from '../kernel.ts';
import { EnvironmentError, UserError, describeError } from '../utils/errors.ts';
import { sleepWithSignal, settleWithin } from '../utils/async.ts';
import { findFreePort as defaultFindFreePort } from '../utils/port.ts';
import {
  readDevToolsActivePort as defaultReadDevToolsActivePort,
  verifyDevToolsActivePort as defaultVerifyDevToolsActivePort,
} from './devtools.ts';
import { resolveElectronExecutable as defaultResolveElectronExecutable } from './executable.ts';
import { findRunningSiyuanProcess as defaultFindRunningSiyuanProcess } from './process.ts';
import { buildElectronLaunchArgs as defaultBuildElectronLaunchArgs } from './workspace.ts';

export type ElectronConnection =
  | {
      mode: 'launch';
      app: ElectronApplication;
      executablePath: string;
      endpoint: string;
      kernelOrigin?: string | null;
      workspaceDir?: string | null;
    }
  | {
      mode: 'attach';
      browser: Browser;
      endpoint: string;
      kernelOrigin?: string | null;
      workspaceDir?: string | null;
    };

export interface EnsureElectronOptions {
  /** 是否允许在无法 attach 时拉起新的桌面客户端（默认 true；new_page 传 false，只连接已运行客户端）。 */
  allowLaunch?: boolean;
}

export interface ElectronDependencies {
  connectOverCdp?: (url: string, options?: { timeout?: number }) => Promise<Browser>;
  launchElectron?: typeof electron.launch;
  findFreePort?: () => Promise<number>;
  findRunningSiyuanProcess?: typeof defaultFindRunningSiyuanProcess;
  resolveElectronExecutable?: typeof defaultResolveElectronExecutable;
  buildElectronLaunchArgs?: typeof defaultBuildElectronLaunchArgs;
  readDevToolsActivePort?: typeof defaultReadDevToolsActivePort;
  verifyDevToolsActivePort?: typeof defaultVerifyDevToolsActivePort;
  /** 从桌面主窗口同源查询工作空间，调用方统一处理查询失败。 */
  fetchWorkspaceInfo?: (kernelOrigin: string, timeoutMs: number, page: Page) => Promise<string | null>;
}

export interface ElectronManagerOptions {
  config: ServerConfig;
  log?: (message: string) => void;
  onElectronDisconnected?: (connection: ElectronConnection) => void;
  dependencies?: ElectronDependencies;
}

function closedError(): EnvironmentError {
  return new EnvironmentError('浏览器管理器已关闭', 'BROWSER_MANAGER_CLOSED');
}

function originOfPage(page: Page): string | null {
  try {
    return new URL(page.url()).origin;
  } catch {
    return null;
  }
}

export class ElectronManager {
  readonly #config: ServerConfig;
  readonly #log: (message: string) => void;
  readonly #onDisconnected: ((connection: ElectronConnection) => void) | undefined;
  readonly #deps: Required<ElectronDependencies>;
  readonly #closeController = new AbortController();
  #electron: ElectronConnection | null = null;
  #electronPromise: Promise<ElectronConnection> | null = null;
  /** 仅 active/closing 存活连接；关闭或断开后从 Map 删除，避免强引用累积。 */
  readonly #electronStates = new Map<ElectronConnection, 'active' | 'closing'>();
  #closed = false;
  #closePromise: Promise<void> | null = null;

  constructor(options: ElectronManagerOptions) {
    this.#config = options.config;
    this.#log = options.log ?? (() => undefined);
    this.#onDisconnected = options.onElectronDisconnected;
    const d = options.dependencies ?? {};
    this.#deps = {
      connectOverCdp: d.connectOverCdp ?? ((url, connectOptions) => chromium.connectOverCDP(url, connectOptions)),
      launchElectron: d.launchElectron ?? ((launchOptions) => electron.launch(launchOptions)),
      findFreePort: d.findFreePort ?? defaultFindFreePort,
      findRunningSiyuanProcess: d.findRunningSiyuanProcess ?? defaultFindRunningSiyuanProcess,
      resolveElectronExecutable: d.resolveElectronExecutable ?? defaultResolveElectronExecutable,
      buildElectronLaunchArgs: d.buildElectronLaunchArgs ?? defaultBuildElectronLaunchArgs,
      readDevToolsActivePort: d.readDevToolsActivePort ?? defaultReadDevToolsActivePort,
      verifyDevToolsActivePort: d.verifyDevToolsActivePort ?? defaultVerifyDevToolsActivePort,
      fetchWorkspaceInfo: d.fetchWorkspaceInfo ?? getDesktopWorkspaceDir,
    };
  }

  get connection(): ElectronConnection | null {
    return this.#electron;
  }

  #assertOpen(): void {
    if (this.#closed) throw closedError();
  }

  /** 校验连接仍是当前存活连接：仅清理仍为当前引用的失效连接（回调一次、不发 close），不动后继连接。 */
  #assertCurrentConnection(conn: ElectronConnection): void {
    this.#assertOpen();
    if (this.#electron === conn && this.#isElectronConnectionAlive(conn)) return;
    if (this.#electron === conn) this.#clearElectron(conn);
    throw new EnvironmentError(
      conn.mode === 'attach'
        ? '桌面客户端调试连接已断开或被新连接替换'
        : 'SiYuan 桌面客户端已退出或被新连接替换',
      conn.mode === 'attach' ? 'ELECTRON_ATTACH_FAILED' : 'ELECTRON_LAUNCH_FAILED'
    );
  }

  #electronPagesList(conn: ElectronConnection): Page[] {
    if (conn.mode === 'launch') return conn.app.windows();
    const pages: Page[] = [];
    for (const context of conn.browser.contexts()) {
      for (const page of context.pages()) pages.push(page);
    }
    return pages;
  }

  async waitForAppPages(conn: ElectronConnection, timeout: number): Promise<Page[]> {
    this.#assertOpen();
    const deadline = Date.now() + timeout;
    for (;;) {
      this.#assertOpen();
      if (this.#electronStates.get(conn) !== 'active') return [];
      let appPages: Page[] = [];
      try {
        appPages = this.#electronPagesList(conn).filter(
          (page) => !page.isClosed() && isSiyuanAppUrl(page.url())
        );
      } catch {
        return [];
      }
      if (appPages.length > 0 && this.#isElectronConnectionAlive(conn)) {
        return appPages;
      }
      if (appPages.length > 0) return [];
      if (Date.now() >= deadline) return [];
      await sleepWithSignal(200, this.#closeController.signal);
    }
  }

  #clearElectron(conn: ElectronConnection): void {
    if (!this.#electronStates.has(conn)) return;
    this.#electronStates.delete(conn);
    if (this.#electron !== conn) return;
    this.#electron = null;
    this.#onDisconnected?.(conn);
  }

  #registerElectronConnection(conn: ElectronConnection): void {
    this.#electronStates.set(conn, 'active');
    if (conn.mode === 'launch') {
      conn.app.once('close', () => this.#clearElectron(conn));
    } else {
      conn.browser.once('disconnected', () => this.#clearElectron(conn));
    }
  }

  #isElectronConnectionAlive(conn: ElectronConnection): boolean {
    if (this.#electronStates.get(conn) !== 'active') return false;
    if (conn.mode === 'attach') return conn.browser.isConnected();
    try {
      const child = conn.app.process();
      return child.exitCode === null && !child.killed;
    } catch {
      // 旧版或非标准运行时不暴露 process() 时由 close 监听兜底。
      return true;
    }
  }

  async #closeElectronConnection(conn: ElectronConnection): Promise<void> {
    if (this.#electronStates.get(conn) !== 'active') return;
    this.#electronStates.set(conn, 'closing');
    try {
      if (conn.mode === 'launch') {
        await settleWithin([Promise.resolve().then(() => conn.app.close())], 5_000);
      } else {
        await settleWithin([Promise.resolve().then(() => conn.browser.close())], 5_000);
      }
    } finally {
      this.#clearElectron(conn);
    }
  }

  async #attachElectron(
    endpoint: { url: string; explicit: boolean },
    timeout: number
  ): Promise<ElectronConnection | null> {
    this.#assertOpen();
    let browser: Browser;
    try {
      browser = await this.#deps.connectOverCdp(endpoint.url, {
        timeout: Math.min(Math.max(timeout, 2_000), 10_000),
      });
    } catch (cause) {
      if (this.#closed) throw closedError();
      if (endpoint.explicit) {
        throw new EnvironmentError(
          `无法连接桌面客户端调试端口 ${endpoint.url}：${describeError(cause)}`,
          'ELECTRON_ATTACH_FAILED'
        );
      }
      return null;
    }
    if (this.#closed) {
      await settleWithin([Promise.resolve().then(() => browser.close())], 5_000);
      throw closedError();
    }
    const conn: ElectronConnection = { mode: 'attach', browser, endpoint: endpoint.url };
    this.#registerElectronConnection(conn);
    try {
      const wait = endpoint.explicit ? Math.min(timeout, 5_000) : Math.min(timeout, 1_500);
      const pages = await this.waitForAppPages(conn, wait);
      if (pages.length > 0) {
        this.#assertOpen();
        conn.kernelOrigin = originOfPage(pages[0]!);
        return conn;
      }
      if (endpoint.explicit && !this.#closed) {
        throw new EnvironmentError(
          `调试地址 ${endpoint.url} 上没有找到 SiYuan 桌面窗口（/stage/build/app/）`,
          'ELECTRON_ATTACH_FAILED'
        );
      }
      await this.#closeElectronConnection(conn);
      this.#assertOpen();
      return null;
    } catch (cause) {
      await this.#closeElectronConnection(conn);
      throw cause;
    }
  }

  async #launchElectron(workspace: string | undefined, timeout: number): Promise<ElectronConnection> {
    this.#assertOpen();
    const executablePath = this.#deps.resolveElectronExecutable({
      ...(this.#config.electronExecutablePath ? { executablePath: this.#config.electronExecutablePath } : {}),
    });
    const port = await this.#deps.findFreePort().catch(() => 0);
    this.#assertOpen();
    const args = [
      ...this.#deps.buildElectronLaunchArgs({
        ...(workspace === undefined ? {} : { workspace }),
        ...(port ? { port } : {}),
      }),
      '--remote-debugging-port=0',
    ];
    this.#log(`Launching SiYuan desktop: ${executablePath} ${args.join(' ')}`);
    let app: ElectronApplication;
    try {
      // ELECTRON_RUN_AS_NODE=1 会让 Electron 退化成 Node 运行并报 bad option。
      const launchEnv: Record<string, string> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined) launchEnv[key] = value;
      }
      delete launchEnv.ELECTRON_RUN_AS_NODE;
      app = await this.#deps.launchElectron({
        executablePath,
        args,
        timeout: Math.max(timeout, 1_000),
        env: launchEnv,
      });
    } catch (cause) {
      if (this.#closed) throw closedError();
      const detail = `${describeError(cause)} ${String((cause as { log?: unknown } | null)?.log ?? '')}`;
      if (/single instance/i.test(detail)) {
        this.#log('Electron launch blocked by single-instance lock');
        throw new EnvironmentError(
          '已有 SiYuan 桌面客户端占用单实例锁，无法再启动第二个实例。请关闭现有客户端后重试（由 MCP 启动时会自动读取 DevToolsActivePort），或改用 target:"browser"。',
          'ELECTRON_ATTACH_REQUIRED'
        );
      }
      this.#log(`Electron launch failed: ${describeError(cause)}`);
      throw new EnvironmentError(`启动 SiYuan 桌面客户端失败：${describeError(cause)}`, 'ELECTRON_LAUNCH_FAILED');
    }
    if (this.#closed) {
      await settleWithin([Promise.resolve().then(() => app.close())], 5_000);
      throw closedError();
    }
    const conn: ElectronConnection = { mode: 'launch', app, executablePath, endpoint: '' };
    this.#registerElectronConnection(conn);
    try {
      const endpoint = await this.#waitForLaunchedDevToolsPort(timeout);
      this.#assertOpen();
      if (!this.#isElectronConnectionAlive(conn)) {
        throw new EnvironmentError('SiYuan 桌面客户端在读取 DevToolsActivePort 前已退出', 'ELECTRON_LAUNCH_FAILED');
      }
      conn.endpoint = endpoint;
      const pages = await this.waitForAppPages(conn, timeout);
      if (pages.length > 0) {
        this.#assertOpen();
        conn.kernelOrigin = originOfPage(pages[0]!);
        return conn;
      }
      this.#assertOpen();
      throw new EnvironmentError(
        'SiYuan 桌面客户端已启动，但未出现 /stage/build/app/ 主窗口；若是首次运行，请先打开思源选择工作空间，或通过 workspace 参数指定工作空间',
        'ELECTRON_LAUNCH_FAILED'
      );
    } catch (cause) {
      await this.#closeElectronConnection(conn);
      throw cause;
    }
  }

  /** 启动后必须从 DevToolsActivePort 解析并验证实际 CDP 端口；读不到或端点无效视为启动失败。 */
  async #waitForLaunchedDevToolsPort(timeout: number): Promise<string> {
    const deadline = Date.now() + Math.max(timeout, 500);
    for (;;) {
      this.#assertOpen();
      const info = this.#deps.readDevToolsActivePort();
      if (info && (await this.#deps.verifyDevToolsActivePort(info))) {
        this.#assertOpen();
        this.#log(`Electron DevToolsActivePort resolved: ${info.url}`);
        return info.url;
      }
      this.#assertOpen();
      if (Date.now() >= deadline) break;
      await sleepWithSignal(100, this.#closeController.signal);
    }
    throw new EnvironmentError(
      'SiYuan 桌面客户端已启动，但未从 DevToolsActivePort 读取到可用的远程调试端口；请确认 Electron 默认 userData 目录（SiYuan-Electron）可读写，且客户端以 --remote-debugging-port=0 启动',
      'ELECTRON_DEBUG_PORT_UNAVAILABLE'
    );
  }

  #firstAppPage(conn: ElectronConnection): Page | undefined {
    return this.#electronPagesList(conn).find((page) => !page.isClosed() && isSiyuanAppUrl(page.url()));
  }

  async ensureElectron(
    workspace: string | undefined,
    timeout: number,
    options: EnsureElectronOptions = {}
  ): Promise<ElectronConnection> {
    this.#assertOpen();
    const allowLaunch = options.allowLaunch !== false;
    const wanted = workspace?.trim() || this.#config.workspace;
    if (this.#electron && !this.#isElectronConnectionAlive(this.#electron)) this.#clearElectron(this.#electron);
    let conn = this.#electron;
    if (!conn) {
      const pending = this.#electronPromise ??= this.#connectOrLaunchElectron(wanted ?? undefined, timeout, allowLaunch);
      try {
        conn = await pending;
      } finally {
        if (this.#electronPromise === pending) this.#electronPromise = null;
      }
    }
    this.#assertCurrentConnection(conn);
    if (wanted || allowLaunch) {
      const page = this.#firstAppPage(conn);
      const origin = page ? originOfPage(page) : null;
      let observed: string | null = null;
      if (page && origin) {
        let failure: unknown;
        let failed = false;
        try {
          observed = await this.#deps.fetchWorkspaceInfo(origin, Math.min(timeout, 2_000), page);
        } catch (cause) {
          failed = true;
          failure = cause;
        }
        // 无论 workspace 查询成功或失败，写回属性前先确认连接仍存活且未被替换（manager.close 优先）。
        this.#assertCurrentConnection(conn);
        if (failed) this.#log('读取桌面工作空间失败 ' + describeError(failure));
      }
      this.#assertCurrentConnection(conn);
      conn.kernelOrigin = origin;
      conn.workspaceDir = observed;
      if (wanted && !observed) {
        throw new EnvironmentError('无法核实桌面客户端的工作空间，请检查内核连接和认证', 'WORKSPACE_UNVERIFIED');
      }
      if (wanted && observed && !sameWorkspace(observed, wanted)) {
        throw new UserError(
          `工作空间不匹配：期望 ${resolve(wanted)}，当前桌面客户端打开的是 ${observed}。`,
          'WORKSPACE_MISMATCH'
        );
      }
    }
    this.#assertCurrentConnection(conn);
    return conn;
  }

  async #connectOrLaunchElectron(
    workspace: string | undefined,
    timeout: number,
    allowLaunch: boolean
  ): Promise<ElectronConnection> {
    this.#assertOpen();
    const endpoint = this.#config.electronEndpoint;
    const tryAttach = async (
      candidate: { url: string; explicit: boolean }
    ): Promise<ElectronConnection | null> => {
      const attached = await this.#attachElectron(candidate, timeout);
      if (!attached) return null;
      if (this.#closed) {
        await this.#closeElectronConnection(attached);
        throw closedError();
      }
      if (!this.#isElectronConnectionAlive(attached)) {
        await this.#closeElectronConnection(attached);
        throw new EnvironmentError(
          '桌面客户端调试连接在窗口就绪后已断开',
          'ELECTRON_ATTACH_FAILED'
        );
      }
      return attached;
    };

    let attached: ElectronConnection | null = null;
    if (endpoint.url) {
      attached = await tryAttach({ url: endpoint.url, explicit: endpoint.explicit });
    } else {
      this.#assertOpen();
      const portInfo = this.#deps.readDevToolsActivePort();
      if (portInfo) {
        const verified = await this.#deps.verifyDevToolsActivePort(portInfo);
        this.#assertOpen();
        if (verified) {
          this.#log(`Attaching Electron via DevToolsActivePort: ${portInfo.url}`);
          attached = await tryAttach({ url: portInfo.url, explicit: false });
        } else {
          this.#log(`Ignoring stale DevToolsActivePort: ${portInfo.url}`);
        }
      }
    }
    this.#assertOpen();
    if (attached) {
      // await tryAttach 恢复后、写回 #electron 前再次确认连接仍存活，避免把已死连接写为当前连接。
      if (!this.#isElectronConnectionAlive(attached)) {
        this.#clearElectron(attached);
        throw new EnvironmentError('桌面客户端调试连接在窗口就绪后已断开', 'ELECTRON_ATTACH_FAILED');
      }
      this.#electron = attached;
      return attached;
    }
    this.#assertOpen();
    if (this.#deps.findRunningSiyuanProcess()) {
      throw new EnvironmentError(
        '检测到 SiYuan 正在运行，但未读取到可连接的调试端口。请关闭客户端后调用 launch_client，或指定 --electron-cdp-url / --electron-port。',
        'ELECTRON_ATTACH_REQUIRED'
      );
    }
    if (!allowLaunch) {
      throw new EnvironmentError('未检测到可连接的桌面客户端，请先调用 launch_client', 'CLIENT_NOT_RUNNING');
    }
    const launched = await this.#launchElectron(workspace, timeout);
    if (this.#closed) {
      await this.#closeElectronConnection(launched);
      throw closedError();
    }
    if (!this.#isElectronConnectionAlive(launched)) {
      await this.#closeElectronConnection(launched);
      throw new EnvironmentError(
        'SiYuan 桌面客户端在窗口就绪后已退出',
        'ELECTRON_LAUNCH_FAILED'
      );
    }
    this.#electron = launched;
    return launched;
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closePromise = (async () => {
      this.#closed = true;
      if (!this.#closeController.signal.aborted) this.#closeController.abort(closedError());
      // 同步先用 settleWithin 的 allSettled 接管 electronPromise 拒绝，再进入有界 best-effort 清理。
      const pendingSettle = settleWithin(this.#electronPromise ? [this.#electronPromise] : [], 5_000);
      const connections = [...this.#electronStates.keys()];
      try {
        await Promise.all([
          pendingSettle,
          settleWithin(
            connections.map((conn) => Promise.resolve().then(() => this.#closeElectronConnection(conn))),
            5_000
          ),
        ]);
      } finally {
        this.#electron = null;
        this.#electronPromise = null;
        this.#electronStates.clear();
      }
    })();
    return this.#closePromise;
  }
}
