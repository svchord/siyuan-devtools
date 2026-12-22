/** daemon 运行时目录、本地 socket / named pipe、PID 文件与参数序列化。 */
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
  /** 当前日志中的首个存活 claim 是否仍属于自己。 */
  isHeld(): boolean;
  /** 追加自己的 release 记录；不会删除或改写其它进程的 claim。 */
  release(): void;
}

interface DaemonLockRecord {
  type?: 'claim' | 'release';
  pid: number;
  token: string;
  startedAt: string;
}

export interface AcquireDaemonLockOptions {
  pid?: number;
  token?: string;
  isProcessAlive?: (pid: number) => boolean;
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

function readRuntimeFile(filePath: string, label: string): string | null {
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

function appendRuntimeFile(filePath: string, content: string, label: string): void {
  if (IS_WINDOWS) {
    fs.appendFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
    return;
  }
  assertSecureRuntimeDir(path.dirname(filePath));
  const fd = fs.openSync(
    filePath,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW,
    0o600
  );
  try {
    const stats = fs.fstatSync(fd);
    assertOwnedPath(label, filePath, stats, 'file');
    if ((stats.mode & (fs.constants.S_IWGRP | fs.constants.S_IWOTH)) !== 0) {
      throw new Error(`${label} ${filePath} 权限过宽`);
    }
    writeAll(fd, content);
  } finally {
    fs.closeSync(fd);
  }
}

function parseLockRecord(line: string): DaemonLockRecord | null {
  if (line.trim() === '') return null;
  try {
    const value = JSON.parse(line) as Partial<DaemonLockRecord>;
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
      type: value.type === 'release' ? 'release' : 'claim',
      pid: value.pid,
      token: value.token,
      startedAt: typeof value.startedAt === 'string' ? value.startedAt : '',
    };
  } catch {
    return null;
  }
}

function activeLockClaims(
  lockPath: string,
  isAlive: (pid: number) => boolean
): DaemonLockRecord[] {
  const content = readRuntimeFile(lockPath, 'daemon 锁日志');
  if (content === null) return [];
  const active = new Map<string, DaemonLockRecord>();
  for (const line of content.split(/\r?\n/)) {
    const record = parseLockRecord(line);
    if (!record) continue;
    if (record.type === 'release') {
      active.delete(record.token);
      continue;
    }
    if (isAlive(record.pid)) active.set(record.token, record);
    else active.delete(record.token);
  }
  return [...active.values()];
}

/**
 * 用追加式 claim 日志选主，避免“发现陈旧锁 -> unlink -> 重建”的 ABA：
 * 竞争者只追加自己的唯一 token，再按日志顺序选首个仍存活的 claim。
 *
 * - 追加顺序保证后写者能看到先写者，因此同一时刻最多一个 claim 胜出；
 * - 死进程或已 release 的记录被忽略，不需要删除任何现有文件；
 * - 落败者追加自己的 release，后续重试不会被自己的旧 claim 阻塞。
 */
export function acquireDaemonLock(
  sessionId: string,
  options: AcquireDaemonLockOptions = {}
): DaemonLockHandle | null {
  assertValidSessionId(sessionId);
  const lockPath = getLockFilePath(sessionId);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  if (!IS_WINDOWS) assertSecureRuntimeDir(path.dirname(lockPath));
  const pid = options.pid ?? process.pid;
  const token = options.token ?? randomUUID();
  const isAlive = options.isProcessAlive ?? isProcessAlive;
  const startedAt = new Date().toISOString();
  const append = (record: DaemonLockRecord): void => {
    // 前导换行同时兼容旧版没有尾随换行的单 JSON 锁文件。
    appendRuntimeFile(lockPath, `\n${JSON.stringify(record)}\n`, 'daemon 锁日志');
  };
  append({ type: 'claim', pid, token, startedAt });
  const owner = activeLockClaims(lockPath, isAlive)[0];
  if (owner?.token !== token) {
    append({ type: 'release', pid, token, startedAt });
    return null;
  }
  let released = false;
  const isHeld = (): boolean =>
    !released && activeLockClaims(lockPath, isAlive)[0]?.token === token;
  return {
    path: lockPath,
    token,
    isHeld,
    release: () => {
      if (released) return;
      released = true;
      append({ type: 'release', pid, token, startedAt: new Date().toISOString() });
    },
  };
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
  const content = readRuntimeFile(getPidFilePath(sessionId), 'daemon PID 文件');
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

/** stop 请求带 owner token 时只允许停止当前持锁 daemon；无 token 仅兼容旧客户端。 */
export function isDaemonStopAuthorized(
  requestedOwnerToken: string | undefined,
  currentOwnerToken: string | null
): boolean {
  return (
    requestedOwnerToken === undefined ||
    (currentOwnerToken !== null && requestedOwnerToken === currentOwnerToken)
  );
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

const verifiedDaemonPids = new Map<number, boolean>();
const WINDOWS_PIPE_ROOT = '\\\\.\\pipe\\';

function hasWindowsDaemonPipe(sessionId: string): boolean {
  const socketPath = getSocketPath(sessionId);
  const pipeName = socketPath.startsWith(WINDOWS_PIPE_ROOT)
    ? socketPath.slice(WINDOWS_PIPE_ROOT.length)
    : socketPath;
  try {
    const dir = fs.opendirSync(WINDOWS_PIPE_ROOT);
    try {
      for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
        if (entry.name === pipeName) return true;
      }
    } finally {
      dir.closeSync();
    }
  } catch {
    // 无法枚举 named pipe 时退回命令行检查。
  }
  return false;
}

function getProcessCommandLine(pid: number): string {
  if (process.platform === 'linux' && fs.existsSync('/proc')) {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf-8').replaceAll('\0', ' ');
  }
  if (IS_WINDOWS) {
    return childProcess.execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}").CommandLine`,
      ],
      { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }
    );
  }
  return childProcess.execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function isDaemonProcess(pid: number, sessionId: string): boolean {
  const cached = verifiedDaemonPids.get(pid);
  if (cached !== undefined) return cached;
  if (IS_WINDOWS && hasWindowsDaemonPipe(sessionId)) {
    verifiedDaemonPids.set(pid, true);
    return true;
  }
  try {
    const commandLine = getProcessCommandLine(pid).trim();
    const isDaemon = commandLine === '' || /[\\/]daemon[\\/]daemon\.(?:js|ts)/.test(commandLine);
    verifiedDaemonPids.set(pid, isDaemon);
    return isDaemon;
  } catch {
    // 进程存在但无法读取命令行时，按 daemon 处理（与官方实现一致）。
    verifiedDaemonPids.set(pid, true);
    return true;
  }
}

export function isDaemonRunning(sessionId: string): boolean {
  assertValidSessionId(sessionId);
  const pid = getDaemonPid(sessionId);
  if (pid === null) return false;
  try {
    process.kill(pid, 0);
    return isDaemonProcess(pid, sessionId);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EPERM') {
      return isDaemonProcess(pid, sessionId);
    }
    verifiedDaemonPids.delete(pid);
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
