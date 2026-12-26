/** 管理本服务创建的独立内核。工作空间复制策略和 HTTP 协议分别由 workspace、kernel 实现。 */
import { execFile, spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';
import { findFreePort, findLastSiyuanWorkspace, resolveSiyuanKernelPaths } from '../config/electron.ts';
import { EnvironmentError, UserError, describeError } from '../utils/errors.ts';
import { raceWithSignal } from '../utils/raceWithSignal.ts';
import { exitKernel, getWorkspaceDir, sameWorkspace } from '../kernel.ts';
import { resolvePackage, type SandboxKind } from './package.ts';
import { prepareSandboxWorkspace, type WorkspaceOptions } from './workspace.ts';

export interface SandboxStartArgs extends WorkspaceOptions {
  worktree?: string | undefined;
  sourceWorkspace?: string | undefined;
  kind?: SandboxKind | undefined;
  packageName?: string | undefined;
  timeout?: number | undefined;
}

export interface SandboxInfo {
  sandboxId: string;
  port: number;
  workspaceDir: string;
  homeDir: string;
  kernelUrl: string;
  frontendUrl: string;
  kind: SandboxKind;
  packageName: string;
  installDir: string;
  env: Record<string, string>;
  watchCommand: string;
  logs: { kernel: string };
}

export interface SandboxStopResult {
  sandboxId: string;
  stopped: boolean;
  alreadyStopped: boolean;
  cleanupPending: boolean;
  path?: string;
  warning?: string;
}

interface SandboxRecord {
  info: SandboxInfo;
  rootDir: string;
  child: ChildProcess | null;
  ready: boolean;
  exited: boolean;
  stopping: Promise<SandboxStopResult> | null;
}

export interface SandboxManagerDependencies {
  spawn?: typeof nodeSpawn;
  fetchImpl?: typeof fetch;
  findFreePort?: () => Promise<number>;
  resolveKernel?: () => { kernelPath: string; resourcesDir: string };
  findSourceWorkspace?: () => string | undefined;
  tmpRoot?: string;
  platform?: NodeJS.Platform;
  killTree?: (pid: number) => Promise<void>;
  rmDir?: (target: string) => Promise<void>;
  exitTimeoutMs?: number;
  killGraceMs?: number;
}

export interface SandboxManagerOptions {
  kernelPath?: string | null;
  electronPath?: string | null;
  log?: ((message: string) => void) | undefined;
  dependencies?: SandboxManagerDependencies | undefined;
}

function bashQuote(value: string): string {
  return `'${value.replace(/\\/g, '/').replace(/'/g, `'\\''`)}'`;
}

function kernelEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(path|pathext|systemroot|windir|comspec|temp|tmp|tmpdir|home|userprofile|appdata|localappdata|programdata|lang|lc_\w+|tz)$/i.test(key)) {
      env[key] = value;
    }
  }
  return env;
}

async function defaultKillTree(pid: number, platform: NodeJS.Platform): Promise<void> {
  if (platform === 'win32') {
    await new Promise<void>((resolve, reject) => {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 2_000 },
        (error) => error ? reject(error) : resolve());
    });
    return;
  }
  process.kill(-pid, 'SIGKILL');
}

function childHasExited(child: ChildProcess | null, recordExited: boolean): boolean {
  if (!child) return true;
  return recordExited || child.exitCode !== null || child.signalCode !== null;
}

function waitForChildExit(child: ChildProcess | null, timeoutMs: number): Promise<boolean> {
  if (!child || childHasExited(child, false)) return Promise.resolve(true);
  return new Promise((resolveExit) => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      resolveExit(ok);
    };
    const onExit = (): void => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once('exit', onExit);
  });
}

export class SandboxManager {
  private readonly log: (message: string) => void;
  private closePages: ((sandboxId: string) => Promise<void>) | undefined;
  private readonly deps: Required<SandboxManagerDependencies>;
  private readonly records = new Map<string, SandboxRecord>();

  constructor(options: SandboxManagerOptions = {}) {
    this.log = options.log ?? (() => undefined);
    const d = options.dependencies ?? {};
    const platform = d.platform ?? process.platform;
    this.deps = {
      spawn: d.spawn ?? nodeSpawn,
      fetchImpl: d.fetchImpl ?? fetch,
      findFreePort: d.findFreePort ?? findFreePort,
      resolveKernel: d.resolveKernel ?? (() => resolveSiyuanKernelPaths({
        kernelPath: options.kernelPath ?? undefined,
        electronPath: options.electronPath ?? undefined,
      })),
      findSourceWorkspace: d.findSourceWorkspace ?? findLastSiyuanWorkspace,
      platform,
      tmpRoot: d.tmpRoot ?? os.tmpdir(),
      killTree: d.killTree ?? ((pid: number) => defaultKillTree(pid, platform)),
      rmDir: d.rmDir ?? ((target: string) => fs.rm(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 })),
      exitTimeoutMs: d.exitTimeoutMs ?? 3_000,
      killGraceMs: d.killGraceMs ?? 1_500,
    };
  }

  /** 允许宿主上下文在构造后绑定页面关闭回调（支持外部注入已构造的实例）。 */
  setClosePages(callback: (sandboxId: string) => Promise<void>): void {
    this.closePages = callback;
  }

  list(): SandboxInfo[] {
    return [...this.records.values()]
      .filter((r) => r.ready && !r.stopping && !childHasExited(r.child, r.exited))
      .map((record) => ({ ...record.info }));
  }

  async start(args: SandboxStartArgs = {}, signal?: AbortSignal): Promise<SandboxInfo> {
    signal?.throwIfAborted();
    const { kind, packageName } = resolvePackage(args);
    const foundSource = args.sourceWorkspace?.trim() ?? this.deps.findSourceWorkspace();
    if (!foundSource) {
      throw new EnvironmentError(
        '请通过 sourceWorkspace 指定包含 conf/conf.json 的有效工作空间',
        'SOURCE_WORKSPACE_INVALID'
      );
    }
    const sourceWorkspace = path.resolve(foundSource);

    const kernelPaths = this.deps.resolveKernel();
    const port = await this.deps.findFreePort().catch((cause) => {
      throw new EnvironmentError('分配沙盒端口失败：' + describeError(cause), 'SANDBOX_START_FAILED');
    });
    signal?.throwIfAborted();
    const sandboxId = randomUUID().replace(/-/g, '').slice(0, 12);
    const rootDir = path.join(this.deps.tmpRoot, 'siyuan-devtools-sandboxes', sandboxId);
    const sandboxWs = path.join(rootDir, 'ws');
    const sandboxHome = path.join(rootDir, 'home');
    const themeDir = path.join(sandboxWs, 'data', 'themes');
    const pluginDir = path.join(sandboxWs, 'data', 'plugins');

    const logFile = path.join(rootDir, 'kernel.log');
    const kernelUrl = `http://127.0.0.1:${port}`;
    const info: SandboxInfo = {
      sandboxId,
      port,
      workspaceDir: sandboxWs,
      homeDir: sandboxHome,
      kernelUrl,
      frontendUrl: `${kernelUrl}/stage/build/desktop/`,
      kind,
      packageName,
      installDir: path.join(kind === 'theme' ? themeDir : pluginDir, packageName),
      env: {
        SIYUAN_PORT: String(port),
        SIYUAN_THEME_DIR: themeDir,
        SIYUAN_PLUGIN_DIR: pluginDir,
      },
      watchCommand:
        `SIYUAN_PORT=${port} ` +
        `SIYUAN_THEME_DIR=${bashQuote(themeDir)} ` +
        `SIYUAN_PLUGIN_DIR=${bashQuote(pluginDir)} ` +
        'pnpm vite build --watch',
      logs: { kernel: logFile },
    };
    const record: SandboxRecord = { info, rootDir, child: null, ready: false, exited: false, stopping: null };
    await fs.mkdir(path.dirname(rootDir), { recursive: true, mode: 0o700 });
    await fs.mkdir(rootDir, { mode: 0o700 });
    this.records.set(sandboxId, record);
    try {
      await prepareSandboxWorkspace({
        ...args, sourceWorkspace, rootDir, kind, packageName, signal, log: this.log, platform: this.deps.platform,
      });
      signal?.throwIfAborted();
      const logFd = openSync(logFile, 'wx', 0o600);
      try {
        const options: SpawnOptions = {
          stdio: ['ignore', logFd, logFd],
          windowsHide: true,
          env: kernelEnvironment(),
          detached: this.deps.platform !== 'win32',
        };
        const child = this.deps.spawn(kernelPaths.kernelPath, [
          'serve', '--workspace', sandboxWs, '--home-dir', sandboxHome, '--port', String(port),
          '--wd', kernelPaths.resourcesDir, '--fixed-port=false', '--accessAuthCode', '',
        ], options);
        record.child = child;
        child.once('exit', () => { record.exited = true; });
        child.on('error', (error) => {
          if (!child.pid) record.exited = true;
          this.log('沙盒内核进程错误 (' + sandboxId + ') ' + describeError(error));
        });
      } finally {
        closeSync(logFd);
      }
      await fs.writeFile(path.join(rootDir, 'owner.json'), JSON.stringify({
        sandboxId, mcpPid: process.pid, kernelPid: record.child.pid, workspaceDir: sandboxWs,
        createdAt: new Date().toISOString(),
      }), { mode: 0o600 });
      await this.waitForKernelReady(record, args.timeout ?? 60_000, signal);
      signal?.throwIfAborted();
      record.ready = true;
      this.log('沙盒内核已就绪 (' + sandboxId + ') ' + kernelUrl);
      return { ...info };
    } catch (cause) {
      const result = await this.stop(sandboxId);
      if (result.cleanupPending) {
        throw new EnvironmentError(describeError(cause) + '，请重试 sandbox_stop(' + sandboxId + ') ' +
          result.path + ' ' + result.warning, 'SANDBOX_START_FAILED');
      }
      signal?.throwIfAborted();
      if (cause instanceof EnvironmentError || cause instanceof UserError) throw cause;
      throw new EnvironmentError('沙盒内核启动失败：' + describeError(cause), 'SANDBOX_START_FAILED');
    }
  }

  private async waitForKernelReady(record: SandboxRecord, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastSeen = '尚未收到响应';
    const { workspaceDir, kernelUrl, logs } = record.info;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      if (childHasExited(record.child, record.exited)) {
        throw new EnvironmentError('沙盒内核进程提前退出：' + this.readLogTail(logs.kernel), 'SANDBOX_START_FAILED');
      }
      const timeout = AbortSignal.timeout(Math.max(1, Math.min(2_000, deadline - Date.now())));
      let dir: string | undefined;
      try {
        dir = await getWorkspaceDir(kernelUrl, signal ? AbortSignal.any([signal, timeout]) : timeout, this.deps.fetchImpl);
      } catch (cause) {
        lastSeen = describeError(cause);
      }
      if (dir && !childHasExited(record.child, record.exited)) {
        if (sameWorkspace(dir, workspaceDir, this.deps.platform)) return;
        throw new EnvironmentError('沙盒内核工作空间不匹配，期望 ' + workspaceDir + '，实际 ' + dir, 'SANDBOX_START_FAILED');
      }
      const remaining = deadline - Date.now();
      if (remaining > 0) await delay(Math.min(200, remaining), undefined, { signal });
    }
    throw new EnvironmentError('等待沙盒内核就绪超时：' + lastSeen + ' ' + this.readLogTail(logs.kernel), 'SANDBOX_START_FAILED');
  }

  private readLogTail(logFile: string): string {
    try {
      const size = statSync(logFile).size;
      const fd = openSync(logFile, 'r');
      try {
        const length = Math.min(size, 4_000);
        const buffer = Buffer.alloc(length);
        readSync(fd, buffer, 0, length, size - length);
        return buffer.toString('utf8').trim() || '（日志为空）';
      } finally {
        closeSync(fd);
      }
    } catch {
      return '（无法读取内核日志）';
    }
  }

  async stop(sandboxId: string): Promise<SandboxStopResult> {
    const id = sandboxId.trim();
    const record = this.records.get(id);
    if (!record) {
      return { sandboxId: id, stopped: false, alreadyStopped: true, cleanupPending: false };
    }
    if (record.stopping) return await record.stopping;
    record.stopping = this.#stopRecord(record).finally(() => { record.stopping = null; });
    return await record.stopping;
  }

  async #stopRecord(record: SandboxRecord): Promise<SandboxStopResult> {
    const { sandboxId } = record.info;
    if (record.ready && this.closePages) {
      try {
        await raceWithSignal(this.closePages(sandboxId), AbortSignal.timeout(1_500));
      } catch (cause) {
        this.log('关闭沙盒页面失败 (' + sandboxId + ') ' + describeError(cause));
      }
    }
    let stopped = false;
    try {
      await this.#terminateKernel(record);
      stopped = true;
      await this.deps.rmDir(record.rootDir);
      this.records.delete(sandboxId);
      return { sandboxId, stopped, alreadyStopped: false, cleanupPending: false };
    } catch (cause) {
      // 回收失败的记录仅供重试，不能重新参与默认路由。
      record.ready = false;
      const warning = describeError(cause);
      this.log('沙盒回收未完成 (' + sandboxId + ') ' + record.rootDir + ' ' + warning);
      return { sandboxId, stopped, alreadyStopped: false, cleanupPending: true, path: record.rootDir, warning };
    }
  }

  async #terminateKernel(record: SandboxRecord): Promise<void> {
    const { child, info } = record;
    if (!child || childHasExited(child, record.exited)) return;
    // 启动回滚时端口可能属于别的进程。正常关闭时端口也可能被复用，必须重新核实。
    if (record.ready) {
      const deadline = Date.now() + this.deps.exitTimeoutMs;
      const signal = AbortSignal.timeout(this.deps.exitTimeoutMs);
      try {
        const dir = await getWorkspaceDir(info.kernelUrl, signal, this.deps.fetchImpl);
        if (!sameWorkspace(dir, info.workspaceDir, this.deps.platform)) throw new Error('端口工作空间已改变');
        if (childHasExited(child, record.exited)) return;
        await exitKernel(info.kernelUrl, signal, this.deps.fetchImpl);
        if (await waitForChildExit(child, Math.max(0, deadline - Date.now()))) return;
      } catch (cause) {
        this.log('无法正常退出 (' + info.sandboxId + ') ' + describeError(cause));
      }
    }
    if (childHasExited(child, record.exited)) return;
    if (!child.pid) throw new Error('无法确认内核进程 PID');
    let failure = '';
    try {
      await this.deps.killTree(child.pid);
    } catch (cause) {
      failure = describeError(cause);
      if (!childHasExited(child, record.exited)) this.log('停止内核进程树失败 ' + failure);
    }
    if (!record.exited && !(await waitForChildExit(child, this.deps.killGraceMs))) {
      throw new Error('尚未确认内核退出，保留工作空间 ' + failure);
    }
  }

  async closeAll(): Promise<void> {
    const results = await Promise.all([...this.records.keys()].map((id) => this.stop(id)));
    const pending = results.filter((result) => result.cleanupPending);
    if (pending.length) this.log('沙盒待清理：' + pending.map((r) => r.sandboxId + ' ' + r.path).join(', '));
  }
}
