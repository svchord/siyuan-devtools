/** daemon 运行时目录、本地 socket / named pipe 路径、权限与所有者检查（叶层，不依赖 lock/pid/processIdentity）。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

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

export function isEnoent(error: unknown): boolean {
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

export function readOwnedTextFile(filePath: string, label: string): string | null {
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
