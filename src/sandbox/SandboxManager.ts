/**
 * 沙盒工作空间与独立内核生命周期管理：
 * - 从源工作空间派生配置一致但数据隔离的临时工作空间（复制 conf 配置与 conf/appearance 资源、JUNCTION data/ 下只读资源与背景包）；
 * - 直接拉起 SiYuan-Kernel serve（不经 Electron 桌面壳），用 getWorkspaceInfo 做内核归属校验；
 * - 回收顺序：关闭沙盒浏览器页面（回调）→ /api/system/exit 优雅停内核 + 超时强杀进程树 → 删除临时目录。
 * 不托管、不启动任何 vite build --watch 进程；watch 由调用方子代理在自己的 shell 中控制。
 */
import { execFile } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { findFreePort, findLastSiyuanWorkspace, resolveSiyuanKernelPaths } from '../config/electron.ts';
import { EnvironmentError, UserError, describeError } from '../utils/errors.ts';
import { isRecord } from '../utils/util.ts';

export type SandboxKind = 'theme' | 'plugin';

export interface SandboxStartArgs {
  worktree?: string | undefined;
  sourceWorkspace?: string | undefined;
  kind?: SandboxKind | undefined;
  packageName?: string | undefined;
  notebookIds?: string[] | undefined;
  linkAssets?: boolean | undefined;
  linkDirs?: string[] | undefined;
  kernelPath?: string | undefined;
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
  exited: boolean;
  stopping: Promise<SandboxStopResult> | null;
}

export interface SandboxManagerDependencies {
  spawn?: typeof nodeSpawn;
  fetchImpl?: typeof fetch;
  findFreePort?: () => Promise<number>;
  resolveKernel?: (kernelPath?: string | undefined) => { kernelPath: string; resourcesDir: string };
  findSourceWorkspace?: () => string | undefined;
  tmpRoot?: string;
  platform?: NodeJS.Platform;
  killTree?: (pid: number) => Promise<void>;
  rmDir?: (target: string) => Promise<void>;
  exitTimeoutMs?: number;
  killGraceMs?: number;
}

export interface SandboxManagerOptions {
  log?: ((message: string) => void) | undefined;
  closePagesForOrigin?: ((origin: string, port: number) => Promise<void>) | undefined;
  dependencies?: SandboxManagerDependencies | undefined;
}

export interface PrepareSandboxWorkspaceInput {
  sourceWorkspace: string;
  rootDir: string;
  kind: SandboxKind;
  packageName: string;
  notebookIds?: string[] | undefined;
  linkAssets?: boolean | undefined;
  linkDirs?: string[] | undefined;
  platform?: NodeJS.Platform | undefined;
}

const DEFAULT_READY_TIMEOUT_MS = 60_000;
const NOTEBOOK_ID_PATTERN = /^\d{14}-[a-z0-9]{7}$/;
const COPIED_APPEARANCE_DIRS = ['fonts', 'icons', 'emojis', 'covers', 'langs', 'themes', 'boot'];
const RESERVED_LINK_DATA_DIRS = new Set(['storage', 'themes', 'plugins']);

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function assertSafeSegment(value: string, label: string): string {
  const text = value.trim();
  if (!text || text === '.' || text === '..' || /[/\\:]/.test(text)) {
    throw new UserError(`${label} 必须是单段目录名（不含路径分隔符）：${value}`, 'INVALID_ARGUMENT');
  }
  return text;
}

function normalizePathForCompare(value: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(value);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function bashQuote(value: string): string {
  return `'${value.replace(/\\/g, '/').replace(/'/g, `'\\''`)}'`;
}

async function pathIsDirectory(target: string): Promise<boolean> {
  try {
    return (await fs.stat(target)).isDirectory();
  } catch {
    return false;
  }
}

async function linkDirectory(
  target: string,
  linkPath: string,
  platform: NodeJS.Platform
): Promise<void> {
  if (!existsSync(target) || existsSync(linkPath)) return;
  await fs.mkdir(path.dirname(linkPath), { recursive: true });
  try {
    await fs.symlink(path.resolve(target), linkPath, platform === 'win32' ? 'junction' : 'dir');
  } catch {
    await fs.cp(target, linkPath, { recursive: true });
  }
}

async function isEncryptedNotebook(boxDir: string): Promise<boolean> {
  try {
    const raw = JSON.parse(await fs.readFile(path.join(boxDir, '.siyuan', 'conf.json'), 'utf8'));
    return isRecord(raw) && raw['encrypted'] === true;
  } catch {
    return false;
  }
}

/** 计算目录大小；超过 capBytes 立即提前中止遍历，避免扫描超大笔记本。 */
async function dirSizeBounded(dir: string, capBytes: number): Promise<number> {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          total += (await fs.stat(full)).size;
        } catch {
          // 忽略统计期间消失的文件
        }
        if (total > capBytes) return total;
      }
    }
  }
  return total;
}

async function selectNotebookIds(sourceWorkspace: string, requested?: string[]): Promise<string[]> {
  const dataDir = path.join(sourceWorkspace, 'data');
  if (requested && requested.length > 0) {
    const ids = [...new Set(requested.map((id) => assertSafeSegment(id, 'notebookIds 元素')))];
    for (const id of ids) {
      if (!(await pathIsDirectory(path.join(dataDir, id)))) {
        throw new UserError(`指定的笔记本在源工作空间中不存在：${id}`, 'INVALID_ARGUMENT');
      }
    }
    return ids;
  }
  let entries;
  try {
    entries = await fs.readdir(dataDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const candidates: Array<{ id: string; size: number }> = [];
  let smallest = Number.POSITIVE_INFINITY;
  for (const entry of entries) {
    if (!entry.isDirectory() || !NOTEBOOK_ID_PATTERN.test(entry.name)) continue;
    const dir = path.join(dataDir, entry.name);
    if (await isEncryptedNotebook(dir)) continue;
    const size = await dirSizeBounded(dir, smallest);
    if (size < smallest) smallest = size;
    candidates.push({ id: entry.name, size });
  }
  candidates.sort((a, b) => a.size - b.size);
  return candidates.length > 0 ? [candidates[0]!.id] : [];
}

/** 派生沙盒文件目录（纯文件操作，不启动进程）；单独导出供单元测试覆盖。 */
export async function prepareSandboxWorkspace(input: PrepareSandboxWorkspaceInput): Promise<void> {
  const platform = input.platform ?? process.platform;
  const source = path.resolve(input.sourceWorkspace);
  const rootDir = path.resolve(input.rootDir);
  const sandboxWs = path.join(rootDir, 'ws');
  const sandboxHome = path.join(rootDir, 'home');
  const packageName = assertSafeSegment(input.packageName, 'packageName');

  await fs.mkdir(path.join(sandboxWs, 'conf', 'appearance'), { recursive: true });
  await fs.mkdir(path.join(sandboxWs, 'data', 'themes'), { recursive: true });
  await fs.mkdir(path.join(sandboxWs, 'data', 'plugins'), { recursive: true });
  await fs.mkdir(path.join(sandboxWs, 'data', 'storage'), { recursive: true });
  await fs.mkdir(sandboxHome, { recursive: true });

  const confPath = path.join(source, 'conf', 'conf.json');
  let conf: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(confPath, 'utf8'));
    if (!isRecord(parsed)) throw new Error('not an object');
    conf = { ...parsed };
  } catch (cause) {
    throw new EnvironmentError(
      `源工作空间配置不可读（需要 conf/conf.json）：${source}（${describeError(cause)}）`,
      'SOURCE_WORKSPACE_INVALID'
    );
  }
  const sync = isRecord(conf['sync']) ? { ...conf['sync'] } : {};
  sync['enabled'] = false;
  conf['sync'] = sync;
  conf['accessAuthCode'] = '';
  delete conf['uiLayout'];
  await fs.writeFile(path.join(sandboxWs, 'conf', 'conf.json'), `${JSON.stringify(conf, null, '\t')}\n`, 'utf8');

  const sourcePetal = path.join(source, 'data', 'storage', 'petal');
  if (await pathIsDirectory(sourcePetal)) {
    await fs.cp(sourcePetal, path.join(sandboxWs, 'data', 'storage', 'petal'), { recursive: true });
  }

  const notebookIds = await selectNotebookIds(source, input.notebookIds);
  for (const id of notebookIds) {
    await fs.cp(path.join(source, 'data', id), path.join(sandboxWs, 'data', id), { recursive: true });
  }

  // conf/appearance 必须复制而非链接：思源内核 IsSensitivePath 会解析指向工作空间外的符号链接，
  // 真实目标落在其他工作区的 conf/ 下会被判为敏感路径而返回 403（如语言包加载失败卡启动）。
  // 复制后文件实体位于本沙盒 workspace 内，不在拒绝范围内；复制后沙盒内的修改也不会写回源工作区。
  const sourceAppearance = path.join(source, 'conf', 'appearance');
  const appearanceSubdirs = new Set(COPIED_APPEARANCE_DIRS);
  if (await pathIsDirectory(sourceAppearance)) {
    for (const entry of await fs.readdir(sourceAppearance)) {
      if (await pathIsDirectory(path.join(sourceAppearance, entry))) {
        appearanceSubdirs.add(entry);
      }
    }
    for (const sub of appearanceSubdirs) {
      const from = path.join(sourceAppearance, sub);
      if (await pathIsDirectory(from)) {
        await fs.cp(from, path.join(sandboxWs, 'conf', 'appearance', sub), { recursive: true });
      }
    }
  }

  if (input.linkAssets !== false) {
    await linkDirectory(path.join(source, 'data', 'assets'), path.join(sandboxWs, 'data', 'assets'), platform);
  }
  await linkDirectory(path.join(source, 'data', 'emojis'), path.join(sandboxWs, 'data', 'emojis'), platform);

  for (const sub of ['themes', 'plugins'] as const) {
    const sourceSubDir = path.join(source, 'data', sub);
    if (!(await pathIsDirectory(sourceSubDir))) continue;
    for (const entry of await fs.readdir(sourceSubDir)) {
      if (sub === (input.kind === 'theme' ? 'themes' : 'plugins') && entry === packageName) continue;
      const full = path.join(sourceSubDir, entry);
      if (await pathIsDirectory(full)) {
        await linkDirectory(full, path.join(sandboxWs, 'data', sub, entry), platform);
      }
    }
  }

  for (const rawDir of input.linkDirs ?? []) {
    const sub = assertSafeSegment(rawDir, 'linkDirs 元素');
    if (RESERVED_LINK_DATA_DIRS.has(sub) || notebookIds.includes(sub)) {
      throw new UserError(`linkDirs 不支持链接目录 ${sub}（保留给沙盒独立管理）`, 'INVALID_ARGUMENT');
    }
    const target = path.join(source, 'data', sub);
    if (!(await pathIsDirectory(target))) {
      throw new UserError(`linkDirs 指定的源目录不存在：${target}`, 'INVALID_ARGUMENT');
    }
    await linkDirectory(target, path.join(sandboxWs, 'data', sub), platform);
  }
}

async function defaultKillTree(pid: number, platform: NodeJS.Platform): Promise<void> {
  if (platform === 'win32') {
    await new Promise<void>((resolveKill) => {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolveKill());
    });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // 进程已退出
    }
  }
}

function childHasExited(child: ChildProcess | null, recordExited: boolean): boolean {
  if (!child) return true;
  return recordExited || child.exitCode !== null || child.signalCode !== null;
}

function waitForChildExit(child: ChildProcess | null, timeoutMs: number): Promise<boolean> {
  if (childHasExited(child, false)) return Promise.resolve(true);
  if (!child) return Promise.resolve(true);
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
  private closePagesForOrigin: ((origin: string, port: number) => Promise<void>) | undefined;
  private readonly deps: Required<Omit<SandboxManagerDependencies, 'tmpRoot'>> & { tmpRoot: string };
  private readonly records = new Map<string, SandboxRecord>();

  constructor(options: SandboxManagerOptions = {}) {
    this.log = options.log ?? (() => undefined);
    this.closePagesForOrigin = options.closePagesForOrigin;
    const d = options.dependencies ?? {};
    const platform = d.platform ?? process.platform;
    this.deps = {
      spawn: d.spawn ?? nodeSpawn,
      fetchImpl: d.fetchImpl ?? fetch,
      findFreePort: d.findFreePort ?? findFreePort,
      resolveKernel: d.resolveKernel ?? ((kernelPath?: string) => resolveSiyuanKernelPaths({ kernelPath })),
      findSourceWorkspace: d.findSourceWorkspace ?? findLastSiyuanWorkspace,
      platform,
      tmpRoot: d.tmpRoot ?? os.tmpdir(),
      killTree: d.killTree ?? ((pid: number) => defaultKillTree(pid, platform)),
      rmDir: d.rmDir ?? ((target: string) => fs.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })),
      exitTimeoutMs: d.exitTimeoutMs ?? 8_000,
      killGraceMs: d.killGraceMs ?? 3_000,
    };
  }

  /** 允许宿主上下文在构造后绑定页面关闭回调（支持外部注入已构造的实例）。 */
  setClosePagesForOrigin(callback: (origin: string, port: number) => Promise<void>): void {
    this.closePagesForOrigin = callback;
  }

  list(): SandboxInfo[] {
    return [...this.records.values()].map((record) => ({ ...record.info }));
  }

  async start(args: SandboxStartArgs = {}): Promise<SandboxInfo> {
    const worktree = args.worktree?.trim() ? path.resolve(args.worktree.trim()) : null;
    if (worktree && !(await pathIsDirectory(worktree))) {
      throw new UserError(`worktree 目录不存在：${worktree}`, 'INVALID_ARGUMENT');
    }
    const foundSource = args.sourceWorkspace?.trim() || this.deps.findSourceWorkspace() || '';
    const sourceWorkspace = path.resolve(foundSource);
    if (!foundSource) {
      throw new EnvironmentError(
        '无法自动确定源工作空间：请通过 sourceWorkspace 参数显式指定包含 conf/conf.json 的工作空间',
        'SOURCE_WORKSPACE_INVALID'
      );
    }

    const kind = this.resolveKind(args.kind, worktree);
    const packageName = this.resolvePackageName(args.packageName, worktree, kind);

    let sandboxId = randomUUID().replace(/-/g, '').slice(0, 12);
    while (this.records.has(sandboxId)) {
      sandboxId = randomUUID().replace(/-/g, '').slice(0, 12);
    }
    const rootDir = path.join(this.deps.tmpRoot, 'siyuan-devtools-sandboxes', sandboxId);
    const sandboxWs = path.join(rootDir, 'ws');
    const sandboxHome = path.join(rootDir, 'home');
    const themeDir = path.join(sandboxWs, 'data', 'themes');
    const pluginDir = path.join(sandboxWs, 'data', 'plugins');

    try {
      await prepareSandboxWorkspace({
        sourceWorkspace,
        rootDir,
        kind,
        packageName,
        ...(args.notebookIds ? { notebookIds: args.notebookIds } : {}),
        ...(args.linkAssets !== undefined ? { linkAssets: args.linkAssets } : {}),
        ...(args.linkDirs ? { linkDirs: args.linkDirs } : {}),
        platform: this.deps.platform,
      });
    } catch (cause) {
      await fs.rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
      throw cause;
    }

    const port = await this.deps.findFreePort();
    let kernelPaths: { kernelPath: string; resourcesDir: string };
    try {
      kernelPaths = this.deps.resolveKernel(args.kernelPath);
    } catch (cause) {
      await fs.rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
      throw cause;
    }

    const logFile = path.join(rootDir, 'kernel.log');
    const spawnArgs = [
      'serve',
      '--workspace', sandboxWs,
      '--home-dir', sandboxHome,
      '--port', String(port),
      '--wd', kernelPaths.resourcesDir,
      '--fixed-port=false',
      '--accessAuthCode', '',
    ];
    const env = { ...process.env };
    delete env['ELECTRON_RUN_AS_NODE'];

    // 先打开日志文件句柄交给子进程 stdio，父进程 spawn 返回后即可关闭自己的 fd 副本。
    const logFd = openSync(logFile, 'a');
    let child: ChildProcess;
    try {
      const options: SpawnOptions = {
        stdio: ['ignore', logFd, logFd],
        windowsHide: true,
        env,
        ...(this.deps.platform !== 'win32' ? { detached: true } : {}),
      };
      child = this.deps.spawn(kernelPaths.kernelPath, spawnArgs, options);
    } catch (cause) {
      await fs.rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
      throw new EnvironmentError(`启动沙盒内核失败：${describeError(cause)}`, 'SANDBOX_START_FAILED');
    } finally {
      closeSync(logFd);
    }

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
    const record: SandboxRecord = {
      info,
      rootDir,
      child,
      exited: false,
      stopping: null,
    };
    child.once('exit', () => {
      record.exited = true;
    });
    child.on('error', (error) => {
      this.log(`沙盒内核进程错误 (${sandboxId}): ${describeError(error)}`);
    });
    this.records.set(sandboxId, record);

    try {
      await this.waitForKernelReady(record, args.timeout ?? DEFAULT_READY_TIMEOUT_MS);
    } catch (cause) {
      await this.#terminateKernel(record).catch(() => undefined);
      this.records.delete(sandboxId);
      await fs.rm(rootDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => undefined);
      if (cause instanceof EnvironmentError || cause instanceof UserError) throw cause;
      throw new EnvironmentError(`沙盒内核启动失败：${describeError(cause)}`, 'SANDBOX_START_FAILED');
    }

    await fs.writeFile(
      path.join(rootDir, 'owner.json'),
      `${JSON.stringify({ sandboxId, mcpPid: process.pid, kernelPid: child.pid ?? null, workspaceDir: sandboxWs, createdAt: new Date().toISOString() }, null, 2)}\n`,
      'utf8'
    ).catch(() => undefined);

    this.log(`沙盒内核已就绪 (${sandboxId}): ${kernelUrl} -> ${sandboxWs}`);
    return { ...info };
  }

  private resolveKind(kind: SandboxKind | undefined, worktree: string | null): SandboxKind {
    if (kind) return kind;
    if (!worktree) {
      throw new UserError('未提供 worktree 时 kind 必填（"theme" 或 "plugin"）', 'INVALID_ARGUMENT');
    }
    const hasTheme = existsSync(path.join(worktree, 'public', 'theme.json'));
    const hasPlugin = existsSync(path.join(worktree, 'public', 'plugin.json'));
    if (hasTheme && !hasPlugin) return 'theme';
    if (hasPlugin && !hasTheme) return 'plugin';
    if (hasTheme && hasPlugin) {
      throw new UserError('worktree 下同时存在 theme.json 和 plugin.json，请显式指定 kind', 'INVALID_ARGUMENT');
    }
    throw new UserError('无法从 worktree 的 public/ 推断 kind（缺少 theme.json / plugin.json），请显式指定 kind', 'INVALID_ARGUMENT');
  }

  private resolvePackageName(
    packageName: string | undefined,
    worktree: string | null,
    kind: SandboxKind
  ): string {
    if (packageName?.trim()) return assertSafeSegment(packageName, 'packageName');
    if (worktree) {
      const manifestPath = path.join(worktree, 'public', kind === 'theme' ? 'theme.json' : 'plugin.json');
      try {
        const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
        if (isRecord(manifest) && typeof manifest['name'] === 'string' && manifest['name'].trim()) {
          return assertSafeSegment(manifest['name'], 'packageName');
        }
      } catch (cause) {
        throw new UserError(`读取包清单失败 ${manifestPath}：${describeError(cause)}`, 'INVALID_ARGUMENT');
      }
      throw new UserError(`包清单缺少 name 字段：${manifestPath}`, 'INVALID_ARGUMENT');
    }
    throw new UserError('未提供 worktree 时 packageName 必填', 'INVALID_ARGUMENT');
  }

  private async waitForKernelReady(record: SandboxRecord, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + Math.max(1_000, timeoutMs);
    const targetWs = normalizePathForCompare(record.info.workspaceDir, this.deps.platform);
    let lastSeen = '尚未收到响应';
    while (Date.now() < deadline) {
      if (childHasExited(record.child, record.exited)) {
        throw new EnvironmentError(
          `沙盒内核进程提前退出（exitCode=${record.child?.exitCode ?? 'null'}）：${this.readLogTail(record.info.logs.kernel)}`,
          'SANDBOX_START_FAILED'
        );
      }
      try {
        const response = await this.deps.fetchImpl(`${record.info.kernelUrl}/api/system/getWorkspaceInfo`, {
          method: 'POST',
          signal: AbortSignal.timeout(2_000),
        });
        if (response.ok) {
          const body: unknown = await response.json();
          const dir = isRecord(body) && isRecord(body['data']) ? body['data']['workspaceDir'] : undefined;
          if (isRecord(body) && body['code'] === 0 && typeof dir === 'string' && dir.trim()) {
            lastSeen = dir;
            if (normalizePathForCompare(dir, this.deps.platform) === targetWs) return;
          } else {
            lastSeen = `接口返回非就绪状态：${JSON.stringify(body).slice(0, 200)}`;
          }
        } else {
          lastSeen = `HTTP ${response.status}`;
        }
      } catch (cause) {
        lastSeen = describeError(cause);
      }
      await delay(200);
    }
    throw new EnvironmentError(
      `等待沙盒内核就绪超时（期望 workspaceDir=${record.info.workspaceDir}，最后状态=${lastSeen}）：${this.readLogTail(record.info.logs.kernel)}`,
      'SANDBOX_START_FAILED'
    );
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
    record.stopping = this.#stopRecord(record).finally(() => {
      this.records.delete(id);
    });
    return await record.stopping;
  }

  async #stopRecord(record: SandboxRecord): Promise<SandboxStopResult> {
    const id = record.info.sandboxId;
    if (this.closePagesForOrigin) {
      try {
        await this.closePagesForOrigin(record.info.kernelUrl, record.info.port);
      } catch (cause) {
        this.log(`关闭沙盒页面失败 (${id}): ${describeError(cause)}`);
      }
    }
    await this.#terminateKernel(record);
    try {
      await this.deps.rmDir(record.rootDir);
      return { sandboxId: id, stopped: true, alreadyStopped: false, cleanupPending: false };
    } catch (cause) {
      return {
        sandboxId: id,
        stopped: true,
        alreadyStopped: false,
        cleanupPending: true,
        path: record.rootDir,
        warning: describeError(cause),
      };
    }
  }

  async #terminateKernel(record: SandboxRecord): Promise<void> {
    const child = record.child;
    if (childHasExited(child, record.exited)) return;
    const pid = child!.pid;
    try {
      await this.deps.fetchImpl(`${record.info.kernelUrl}/api/system/exit`, {
        method: 'POST',
        signal: AbortSignal.timeout(2_000),
      }).catch(() => undefined);
    } catch {
      // 内核可能已经关闭 HTTP 服务
    }
    if (await waitForChildExit(child, this.deps.exitTimeoutMs)) return;
    if (pid) await this.deps.killTree(pid).catch(() => undefined);
    await waitForChildExit(child, this.deps.killGraceMs);
  }

  async closeAll(): Promise<void> {
    const ids = [...this.records.keys()];
    await Promise.allSettled(ids.map((id) => this.stop(id)));
  }
}
