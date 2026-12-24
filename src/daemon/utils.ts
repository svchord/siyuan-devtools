/** daemon 运行时目录、本地 socket / named pipe、原子启动锁、PID 文件与参数序列化。 */
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import type { Options } from 'yargs';

export const APP_NAME = 'siyuan-devtools-mcp';
export const SESSION_ID_ENV_VAR = 'SIYUAN_DEVTOOLS_SESSION_ID';
export const DAEMON_SESSION_ID_ENV_VAR = 'SIYUAN_DEVTOOLS_DAEMON_SESSION_ID';
export const DAEMON_SCRIPT_PATH = path.join(import.meta.dirname, 'daemon.js');
export const IS_WINDOWS = os.platform() === 'win32';

/** 默认 sessionId：环境变量，未设置时为空字符串（共享默认 daemon）。 */
export function getDefaultSessionId(env: NodeJS.ProcessEnv = process.env): string {
  return env[SESSION_ID_ENV_VAR]?.trim() || '';
}

/** sessionId 只允许十六进制字符和连字符，空字符串表示默认会话。 */
export function assertValidSessionId(sessionId: string): void {
  if (sessionId === '') return;
  if (!/^[a-fA-F0-9-]+$/.test(sessionId)) {
    throw new Error(`Invalid sessionId: ${sessionId}（只能包含十六进制字符和连字符）`);
  }
}

export function getRuntimeHome(sessionId: string): string {
  assertValidSessionId(sessionId);
  const suffix = sessionId ? `-${sessionId}` : '';
  const appName = `${APP_NAME}${suffix}`;
  if (!IS_WINDOWS) {
    if (process.env.XDG_RUNTIME_DIR) {
      return path.join(process.env.XDG_RUNTIME_DIR, appName);
    }
    return path.join('/tmp', `${appName}-${os.userInfo().uid}`);
  }
  return path.join(os.tmpdir(), appName);
}

export function getSocketPath(sessionId: string): string {
  assertValidSessionId(sessionId);
  if (IS_WINDOWS) {
    const username = os.userInfo().username.replace(/[^a-zA-Z0-9._-]/g, '_');
    const suffix = sessionId ? `-${sessionId}` : '';
    return `\\\\.\\pipe\\${APP_NAME}-${username}${suffix}`;
  }
  return path.join(getRuntimeHome(sessionId), 'server.sock');
}

export function getPidFilePath(sessionId: string): string {
  assertValidSessionId(sessionId);
  return path.join(getRuntimeHome(sessionId), 'daemon.pid');
}

export function getLockFilePath(sessionId: string): string {
  assertValidSessionId(sessionId);
  return path.join(getRuntimeHome(sessionId), 'daemon.lock');
}

export interface DaemonLockHandle {
  readonly path: string;
  readonly token: string;
  /** 当前锁目录的 owner token 是否仍是本持有者。 */
  isHeld(): boolean;
  /** 通过原子 rename 隔离区释放自己的锁；不影响其它持有者的新目录。 */
  release(): void;
}

interface LockOwnerRecord {
  pid: number;
  token: string;
  startedAt: string;
  /** 进程启动时间标识：PID 被无关进程复用时据此识别旧记录已死。 */
  processStartedAt: string | null;
}

export interface DaemonProcessIdentity {
  commandLine: string | null;
  startedAt: string | null;
}

export interface AcquireDaemonLockOptions {
  pid?: number;
  token?: string;
  isProcessAlive?: (pid: number) => boolean;
  getProcessIdentity?: (pid: number) => DaemonProcessIdentity | null;
}

export interface DaemonProcessRecord {
  pid: number;
  /** 新格式带锁 token；历史纯数字 PID 文件兼容为 null。 */
  token: string | null;
  startedAt?: string;
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

function isEnoent(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function writeAll(fd: number, content: string): void {
  const buffer = Buffer.from(content, 'utf8');
  let offset = 0;
  while (offset < buffer.length) {
    offset += fs.writeSync(fd, buffer, offset, buffer.length - offset);
  }
}

function readProcessIdentityDirect(pid: number): DaemonProcessIdentity | null {
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const afterComm = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
      // 去掉 pid(1) 与 comm(2) 后，字段 22（starttime）在索引 19。
      const processStart = afterComm[19] ?? null;
      let commandLine: string | null = null;
      try {
        commandLine = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ').trim();
      } catch {
        commandLine = null;
      }
      return { commandLine, startedAt: processStart };
    } catch {
      return null;
    }
  }
  if (IS_WINDOWS) {
    try {
      const raw = childProcess.execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}") | Select-Object CommandLine,CreationDate | ConvertTo-Json -Compress`,
        ],
        { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 4_000 }
      ).trim();
      if (!raw) return { commandLine: '', startedAt: null };
      const parsed = JSON.parse(raw) as { CommandLine?: unknown; CreationDate?: unknown };
      return {
        commandLine: typeof parsed.CommandLine === 'string' ? parsed.CommandLine : '',
        startedAt: parsed.CreationDate !== undefined && parsed.CreationDate !== null ? String(parsed.CreationDate) : null,
      };
    } catch {
      return null;
    }
  }
  try {
    const startedAt = childProcess
      .execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf-8', timeout: 3_000 })
      .trim();
    const commandLine = childProcess
      .execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf-8', timeout: 3_000 })
      .trim();
    return { startedAt: startedAt || null, commandLine };
  } catch {
    return null;
  }
}

const identityCache = new Map<number, { at: number; value: DaemonProcessIdentity | null }>();

function readProcessIdentityCached(pid: number): DaemonProcessIdentity | null {
  const now = Date.now();
  const cached = identityCache.get(pid);
  if (cached && now - cached.at < 2_000) return cached.value;
  const value = readProcessIdentityDirect(pid);
  identityCache.set(pid, { at: now, value });
  return value;
}

function readOwnedTextFile(filePath: string, label: string): string | null {
  if (IS_WINDOWS) {
    try {
      return fs.readFileSync(filePath, 'utf8');
    } catch (error) {
      if (isEnoent(error)) return null;
      throw error;
    }
  }
  try {
    assertSecureRuntimeDir(path.dirname(filePath));
    const stats = fs.lstatSync(filePath);
    assertOwnedPath(label, filePath, stats, 'file');
    if ((stats.mode & (fs.constants.S_IWGRP | fs.constants.S_IWOTH)) !== 0) {
      throw new Error(`${label} ${filePath} 权限过宽`);
    }
    return fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error;
  }
}

function parseLockOwner(raw: string | null): LockOwnerRecord | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<LockOwnerRecord>;
    if (
      typeof value.pid !== 'number' ||
      !Number.isInteger(value.pid) ||
      value.pid <= 0 ||
      typeof value.token !== 'string' ||
      value.token === ''
    ) {
      return null;
    }
    return {
      pid: value.pid,
      token: value.token,
      startedAt: typeof value.startedAt === 'string' ? value.startedAt : '',
      processStartedAt:
        typeof value.processStartedAt === 'string' && value.processStartedAt !== '' ? value.processStartedAt : null,
    };
  } catch {
    return null;
  }
}

function isLockOwnerAlive(
  owner: LockOwnerRecord | null,
  options: AcquireDaemonLockOptions
): boolean {
  if (!owner) return false;
  const alive = (options.isProcessAlive ?? isProcessAlive)(owner.pid);
  if (!alive) return false;
  if (!owner.processStartedAt) return true;
  const identity = (options.getProcessIdentity ?? readProcessIdentityDirect)(owner.pid);
  // 当前进程启动时间与记录不一致：原 daemon 已退出，PID 被其它进程复用。
  if (identity?.startedAt) return identity.startedAt === owner.processStartedAt;
  return true;
}

interface LockSnapshot {
  raw: string | null;
  owner: LockOwnerRecord | null;
}

function readLegacyLockText(filePath: string): string {
  if (IS_WINDOWS) return fs.readFileSync(filePath, 'utf8');
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function readLockSnapshot(lockPath: string): LockSnapshot {
  try {
    const stats = fs.lstatSync(lockPath);
    if (stats.isDirectory()) {
      const raw = readOwnedTextFile(path.join(lockPath, 'owner.json'), 'daemon 锁文件');
      return { raw, owner: parseLockOwner(raw) };
    }
    // 兼容旧版追加式锁文件（视为历史遗留，交由存活 PID 校验或回收）。
    if (stats.isFile()) {
      const text = readLegacyLockText(lockPath);
      const lastJson = text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.startsWith('{') && !line.includes('"type":"release"'))
        .at(-1);
      return { raw: text, owner: parseLockOwner(lastJson ?? null) };
    }
    return { raw: null, owner: null };
  } catch (error) {
    if (isEnoent(error)) return { raw: null, owner: null };
    throw error;
  }
}

function isSameSnapshot(lockPath: string, beforeRaw: string | null): boolean {
  try {
    const stats = fs.lstatSync(lockPath);
    if (stats.isDirectory()) {
      return readOwnedTextFile(path.join(lockPath, 'owner.json'), 'daemon 锁文件') === beforeRaw;
    }
    if (stats.isFile()) return readLegacyLockText(lockPath) === beforeRaw;
    return false;
  } catch (error) {
    if (isEnoent(error)) return false;
    throw error;
  }
}

/**
 * 原子 mkdir 锁目录 + owner.json 选主：
 * - 存活 owner（PID + 进程启动时间一致）阻塞后续 daemon；
 * - 死锁通过 rename 到唯一隔离区后再核对 owner token/raw 快照回收，绝不误删新持有者（无 ABA）；
 * - release 同样先原子 rename 隔离区再删目录，不会递归删掉新 holder 的目录。
 */
export function acquireDaemonLock(
  sessionId: string,
  options: AcquireDaemonLockOptions = {}
): DaemonLockHandle | null {
  assertValidSessionId(sessionId);
  const lockPath = getLockFilePath(sessionId);
  const runtimeDir = path.dirname(lockPath);
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  if (!IS_WINDOWS) assertSecureRuntimeDir(runtimeDir);

  const pid = options.pid ?? process.pid;
  const token = options.token ?? randomUUID();
  const startedAt = new Date().toISOString();
  const processStartedAt = (options.getProcessIdentity ?? readProcessIdentityDirect)(pid)?.startedAt ?? null;

  const isQuarantineOwned = (dir: string, expectedToken: string | null): boolean => {
    try {
      const raw = fs.readFileSync(path.join(dir, 'owner.json'), 'utf8');
      const owner = parseLockOwner(raw);
      return expectedToken === null ? owner === null : owner?.token === expectedToken;
    } catch {
      return expectedToken === null;
    }
  };

  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.mkdirSync(lockPath, { mode: 0o700 });
      const record: LockOwnerRecord = { pid, token, startedAt, processStartedAt };
      fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify(record), {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });
      let released = false;
      return {
        path: lockPath,
        token,
        isHeld: () => {
          if (released) return false;
          const snapshot = readLockSnapshot(lockPath);
          return snapshot.owner?.token === token;
        },
        release: () => {
          if (released) return;
          released = true;
          const quarantine = `${lockPath}.release-${process.pid}-${randomUUID()}`;
          try {
            fs.renameSync(lockPath, quarantine);
          } catch (error) {
            if (isEnoent(error)) return;
            return;
          }
          if (isQuarantineOwned(quarantine, token)) {
            fs.rmSync(quarantine, { recursive: true, force: true });
          } else {
            try {
              fs.renameSync(quarantine, lockPath);
            } catch {
              // 原位置已被新 holder 占用时保留隔离目录内容供人工排查，不覆盖新锁。
            }
          }
        },
      };
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    }

    const snapshot = readLockSnapshot(lockPath);
    if (isLockOwnerAlive(snapshot.owner, options)) return null;

    const quarantine = `${lockPath}.stale-${process.pid}-${randomUUID()}`;
    try {
      fs.renameSync(lockPath, quarantine);
    } catch (error) {
      if (isEnoent(error)) continue;
      throw error;
    }
    // rename 后目录已不在原路径，若被别人抢先放入新锁也不会被我们删除（原位置已是新 inode 名）。
    // 只需核对隔离区里的快照仍是刚才判定为死锁的那份。
    if (isSameSnapshot(quarantine, snapshot.raw) && !isLockOwnerAlive(readLockSnapshot(quarantine).owner, options)) {
      fs.rmSync(quarantine, { recursive: true, force: true });
      continue;
    }
    try {
      fs.renameSync(quarantine, lockPath);
    } catch {
      // 新 holder 已重新占位时保留隔离目录，不覆盖对方。
    }
    return null;
  }
  return null;
}

function assertOwnedPath(label: string, filePath: string, stats: fs.Stats, expectedType: 'dir' | 'file' | 'socket'): void {
  if (stats.isSymbolicLink()) {
    throw new Error(`${label} ${filePath} 不能是符号链接`);
  }
  if (expectedType === 'dir' && !stats.isDirectory()) {
    throw new Error(`${label} ${filePath} 不是目录`);
  }
  if (expectedType === 'file' && !stats.isFile()) {
    throw new Error(`${label} ${filePath} 不是普通文件`);
  }
  if (expectedType === 'socket' && !stats.isSocket()) {
    throw new Error(`${label} ${filePath} 不是 Unix socket`);
  }
  const uid = os.userInfo().uid;
  if (stats.uid !== uid) {
    throw new Error(`${label} ${filePath} 不属于当前用户（期望 ${uid}，实际 ${stats.uid}）`);
  }
}

export function assertSecureRuntimeDir(dirPath: string): void {
  if (IS_WINDOWS) return;
  const stats = fs.lstatSync(dirPath);
  assertOwnedPath('运行时目录', dirPath, stats, 'dir');
  if ((stats.mode & 0o077) !== 0) {
    throw new Error(`运行时目录 ${dirPath} 权限过宽（${stats.mode.toString(8)}），不应允许组或其他用户访问`);
  }
}

export function assertSecureSocketPath(socketPath: string): void {
  if (IS_WINDOWS) return;
  assertSecureRuntimeDir(path.dirname(socketPath));
  const stats = fs.lstatSync(socketPath);
  assertOwnedPath('daemon socket', socketPath, stats, 'socket');
}

function parseDaemonProcessRecord(content: string): DaemonProcessRecord | null {
  const text = content.trim();
  if (/^\d+$/.test(text)) {
    const pid = Number.parseInt(text, 10);
    return Number.isSafeInteger(pid) && pid > 0 ? { pid, token: null } : null;
  }
  try {
    const value = JSON.parse(text) as Partial<DaemonProcessRecord>;
    if (
      typeof value.pid !== 'number' ||
      !Number.isSafeInteger(value.pid) ||
      value.pid <= 0 ||
      (value.token !== null && typeof value.token !== 'string')
    ) {
      return null;
    }
    return {
      pid: value.pid,
      token: typeof value.token === 'string' && value.token !== '' ? value.token : null,
      ...(typeof value.startedAt === 'string' ? { startedAt: value.startedAt } : {}),
    };
  } catch {
    return null;
  }
}

export function getDaemonProcessRecord(sessionId: string): DaemonProcessRecord | null {
  assertValidSessionId(sessionId);
  const content = readOwnedTextFile(getPidFilePath(sessionId), 'daemon PID 文件');
  if (content === null) return null;
  return parseDaemonProcessRecord(content);
}

export function getDaemonPid(sessionId: string): number | null {
  return getDaemonProcessRecord(sessionId)?.pid ?? null;
}

export function isSameDaemonProcess(
  current: DaemonProcessRecord | null,
  observed: DaemonProcessRecord
): boolean {
  return current !== null && current.pid === observed.pid && current.token === observed.token;
}

/** stop 请求必须显式携带当前持锁 daemon 的 owner token。 */
export function isDaemonStopAuthorized(
  requestedOwnerToken: string | undefined,
  currentOwnerToken: string | null
): boolean {
  return currentOwnerToken !== null && requestedOwnerToken === currentOwnerToken;
}

export function writeDaemonPidFile(
  sessionId: string,
  record: DaemonProcessRecord & { token: string }
): void {
  assertValidSessionId(sessionId);
  const runtimeDir = getRuntimeHome(sessionId);
  const pidFile = getPidFilePath(sessionId);
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  if (!IS_WINDOWS) assertSecureRuntimeDir(runtimeDir);
  const tempFile = `${pidFile}.${record.pid}.${record.token}.tmp`;
  const payload = JSON.stringify(record);
  try {
    if (IS_WINDOWS) {
      fs.writeFileSync(tempFile, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    } else {
      const fd = fs.openSync(
        tempFile,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
        0o600
      );
      try {
        writeAll(fd, payload);
      } finally {
        fs.closeSync(fd);
      }
    }
    fs.renameSync(tempFile, pidFile);
  } catch (error) {
    try {
      fs.unlinkSync(tempFile);
    } catch {
      // ignore
    }
    throw error;
  }
}

export function removeDaemonPidFile(sessionId: string, ownerToken: string): boolean {
  assertValidSessionId(sessionId);
  const current = getDaemonProcessRecord(sessionId);
  if (current?.token !== ownerToken) return false;
  try {
    fs.unlinkSync(getPidFilePath(sessionId));
    return true;
  } catch (error) {
    if (isEnoent(error)) return false;
    throw error;
  }
}

function isDaemonProcess(pid: number): boolean {
  const commandLine = readProcessIdentityCached(pid)?.commandLine?.trim();
  // 无法读取命令行时按 daemon 处理（与官方实现一致，防容器/权限限制误杀）。
  if (!commandLine) return true;
  return /[\\/]daemon[\\/]daemon\.(?:js|ts|mjs|cjs)/.test(commandLine);
}

export function isDaemonRunning(sessionId: string): boolean {
  assertValidSessionId(sessionId);
  const pid = getDaemonPid(sessionId);
  if (pid === null) return false;
  try {
    process.kill(pid, 0);
    return isDaemonProcess(pid);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EPERM') {
      return isDaemonProcess(pid);
    }
    identityCache.delete(pid);
    return false;
  }
}

/** 把解析后的 yargs argv 序列化为显式 CLI 参数数组，供 daemon 子进程使用。 */
export function serializeArgs(options: Record<string, Options>, argv: Record<string, unknown>): string[] {
  const args: string[] = [];
  for (const key of Object.keys(options)) {
    const value = argv[key];
    if (value === undefined || value === null) continue;
    const option = options[key];
    if (option !== undefined && value === option.default) continue;
    const kebabKey = key.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`);
    if (typeof value === 'boolean') {
      args.push(value ? `--${kebabKey}` : `--no-${kebabKey}`);
    } else if (Array.isArray(value)) {
      for (const item of value) args.push(`--${kebabKey}=${String(item)}`);
    } else if (typeof value === 'object') {
      args.push(`--${kebabKey}=${JSON.stringify(value)}`);
    } else {
      args.push(`--${kebabKey}=${String(value)}`);
    }
  }
  return args;
}

export function parseDurationMs(label: string, value: unknown): number {
  if (typeof value !== 'string' || !/^\d+[smh]$/.test(value.trim())) {
    throw new Error(`Invalid ${label}: ${String(value)}（应为正整数后跟 s、m 或 h，例如 90s、5m、1h）`);
  }
  const text = value.trim();
  const amount = Number.parseInt(text.slice(0, -1), 10);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(`Invalid ${label}: ${text}（必须大于 0）`);
  }
  const unit = text.slice(-1);
  return amount * (unit === 's' ? 1_000 : unit === 'm' ? 60_000 : 3_600_000);
}
