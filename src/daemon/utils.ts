/** daemon 运行时目录、本地 socket / named pipe、PID 文件与参数序列化。 */
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import type { Options } from 'yargs';

export const APP_NAME = 'siyuan-devtools-mcp';
export const DAEMON_CLIENT_NAME = 'siyuan-devtools-cli-daemon';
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

function isEnoent(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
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

function readPidFile(pidFile: string): string | null {
  if (IS_WINDOWS) {
    try {
      return fs.readFileSync(pidFile, 'utf-8');
    } catch (error) {
      if (isEnoent(error)) return null;
      throw error;
    }
  }
  try {
    assertSecureRuntimeDir(path.dirname(pidFile));
    const stats = fs.lstatSync(pidFile);
    assertOwnedPath('daemon PID 文件', pidFile, stats, 'file');
    if ((stats.mode & (fs.constants.S_IWGRP | fs.constants.S_IWOTH)) !== 0) {
      throw new Error(`daemon PID 文件 ${pidFile} 权限过宽`);
    }
    return fs.readFileSync(pidFile, 'utf8');
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error;
  }
}

export function getDaemonPid(sessionId: string): number | null {
  assertValidSessionId(sessionId);
  const content = readPidFile(getPidFilePath(sessionId));
  if (content === null) return null;
  const pid = Number.parseInt(content.trim(), 10);
  return Number.isFinite(pid) && pid > 0 ? pid : null;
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