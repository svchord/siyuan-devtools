/** daemon 客户端：启动/停止/探测后台 MCP 进程，并通过本地 socket 发送命令。 */
import { SHUTDOWN_TIMEOUT_MS } from '../utils/shutdown.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import process from 'node:process';
import { errorMessage } from '../utils/errors.ts';
import type { DaemonMessage, DaemonResponse, DaemonStatusResult } from './types.ts';
import {
  DAEMON_SCRIPT_PATH,
  DAEMON_SESSION_ID_ENV_VAR,
  assertSecureRuntimeDir,
  assertSecureSocketPath,
  assertValidSessionId,
  getRuntimeHome,
  getSocketPath,
} from './runtime.ts';
import { getDaemonProcessRecord, isDaemonRunning, isSameDaemonProcess } from './pid.ts';
import { isProcessAlive } from './processIdentity.ts';

const FILE_TIMEOUT = 10_000;
const READY_CHECK_INTERVAL = 100;
const READY_CHECK_COMMAND_TIMEOUT = 1_000;
const SEND_COMMAND_TIMEOUT = 60_000;

async function waitFor(
  check: () => boolean,
  timeoutMessage: string,
  timeout = FILE_TIMEOUT
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    const remaining = deadline - Date.now();
    if (remaining > 0) await delay(Math.min(READY_CHECK_INTERVAL, remaining));
  }
  if (check()) return;
  throw new Error(timeoutMessage);
}

async function waitForDaemonReady(
  sessionId: string,
  getStartupError?: () => Error | undefined
): Promise<void> {
  const deadline = Date.now() + FILE_TIMEOUT;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const response = await sendCommand({ method: 'status' }, sessionId, READY_CHECK_COMMAND_TIMEOUT);
      if (response.success) return;
      lastError = new Error(String(response.error ?? 'unknown error'));
    } catch (error) {
      lastError = error;
    }
    const startupError = getStartupError?.();
    if (startupError && !isDaemonRunning(sessionId)) throw startupError;
    const remaining = deadline - Date.now();
    if (remaining > 0) await delay(Math.min(READY_CHECK_INTERVAL, remaining));
  }
  throw new Error(
    `Timeout: daemon 未在 ${FILE_TIMEOUT}ms 内就绪${lastError instanceof Error ? `（${lastError.message}）` : ''}`
  );
}

/** 确保 daemon 进程启动并处理完一次 status 请求。 */
export async function startDaemon(mcpArgs: string[] = [], sessionId = ''): Promise<void> {
  assertValidSessionId(sessionId);
  if (isDaemonRunning(sessionId)) {
    await waitForDaemonReady(sessionId);
    return;
  }

  const runtimeDir = getRuntimeHome(sessionId);
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  assertSecureRuntimeDir(runtimeDir);

  const child = spawn(process.execPath, [DAEMON_SCRIPT_PATH, ...mcpArgs], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, [DAEMON_SESSION_ID_ENV_VAR]: sessionId },
    cwd: process.cwd(),
    windowsHide: true,
  });
  child.unref();

  let startupError: Error | undefined;
  const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    // exit 0 表示 daemon 发现另一个 daemon 已持锁并主动让位（并发启动的落败者）：
    // 不当作启动失败，继续等赢家就绪即可。
    if (code === 0 && signal === null) return;
    startupError = new Error(
      `Daemon 在就绪前退出（${signal ? `signal ${signal}` : `exit code ${code}`}，脚本 ${DAEMON_SCRIPT_PATH}）`
    );
  };
  child.once('exit', onExit);
  const onError = (error: Error): void => {
    startupError = new Error(`无法启动 daemon 进程：${error.message}`);
  };
  child.once('error', onError);
  try {
    await waitForDaemonReady(sessionId, () => startupError);
  } finally {
    child.off('exit', onExit);
    child.off('error', onError);
  }
}

/** 重启 daemon：先停止现有进程，再用新的启动参数拉起。 */
export async function restartDaemon(mcpArgs: string[] = [], sessionId = ''): Promise<void> {
  assertValidSessionId(sessionId);
  if (isDaemonRunning(sessionId)) await stopDaemon(sessionId);
  await startDaemon(mcpArgs, sessionId);
}

/** 向 daemon 发送一条请求并等待单行 JSON 响应；连接断开时中止对应工具调用。 */
export async function sendCommand(
  command: DaemonMessage,
  sessionId: string,
  timeout: number = SEND_COMMAND_TIMEOUT
): Promise<DaemonResponse> {
  assertValidSessionId(sessionId);
  if (!isDaemonRunning(sessionId)) throw new Error('Daemon is not running.');
  const socketPath = getSocketPath(sessionId);
  assertSecureSocketPath(socketPath);

  const socket = net.createConnection({ path: socketPath });
  return await new Promise<DaemonResponse>((resolve, reject) => {
    let buffer = '';
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      socket.destroy();
      const hint = command.method === 'invoke_tool' ? '。可增大 --rpc-timeout 等待更久' : '';
      finish(() =>
        reject(new Error(`Timeout waiting for daemon response after ${timeout / 1_000}s${hint}`))
      );
    }, timeout);
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(`${JSON.stringify(command)}\n`);
    });
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      const line = buffer.slice(0, newline);
      try {
        const response = JSON.parse(line) as DaemonResponse;
        finish(() => resolve(response));
        socket.end();
      } catch (error) {
        finish(() =>
          reject(new Error(`无法解析 daemon 响应：${errorMessage(error)}`))
        );
        socket.destroy();
      }
    });
    socket.on('error', (error) => {
      finish(() => reject(error));
    });
    socket.on('close', () => {
      finish(() => reject(new Error('Daemon socket closed without response')));
    });
  });
}

export async function stopDaemon(sessionId: string): Promise<void> {
  assertValidSessionId(sessionId);
  if (!isDaemonRunning(sessionId)) return;
  const observed = getDaemonProcessRecord(sessionId);
  if (!observed) return;
  const stillSameProcess = (): boolean => {
    if (!isProcessAlive(observed.pid)) return false;
    try {
      return isSameDaemonProcess(getDaemonProcessRecord(sessionId), observed);
    } catch {
      return false;
    }
  };
  let requestedStop = false;
  if (observed.token !== null) {
    try {
      const response = await sendCommand(
        { method: 'stop', ownerToken: observed.token },
        sessionId,
        5_000
      );
      requestedStop = response.success;
    } catch {
      requestedStop = false;
    }
  }
  if (!requestedStop && stillSameProcess()) {
    try {
      process.kill(observed.pid, 'SIGTERM');
    } catch {
      // ignore
    }
  }
  const stopTimeout = SHUTDOWN_TIMEOUT_MS + 1_000;
  try {
    await waitFor(
      () => !stillSameProcess(),
      `Timeout: daemon (pid ${observed.pid}) 未在 ${stopTimeout}ms 内退出`,
      stopTimeout
    );
  } catch (error) {
    if (stillSameProcess()) {
      try {
        process.kill(observed.pid, 'SIGKILL');
      } catch (killError) {
        if (!(killError instanceof Error && 'code' in killError && killError.code === 'ESRCH')) {
          throw new Error(`停止 daemon 失败（pid ${observed.pid}）：${errorMessage(killError)}`);
        }
      }
    }
    try {
      await waitFor(
        () => !stillSameProcess(),
        `Timeout: daemon (pid ${observed.pid}) 在 SIGKILL 后仍未退出`
      );
    } catch {
      if (stillSameProcess()) throw error;
    }
    return;
  }
}

/**
 * 一次 status 同时检查 daemon 的版本与当前调用工具的 schema：
 * - schemaError：仅本次调用的工具 schema 不一致时阻断，其它工具改动不误伤；
 * - versionWarning：仅版本不一致，给出升级提示。
 */
export async function verifyDaemonStatus(
  sessionId: string,
  toolName: string,
  expectedSchemaHash: string,
  cliVersion: string
): Promise<{ schemaError?: string; versionWarning?: string }> {
  if (!isDaemonRunning(sessionId)) return {};
  try {
    const response = await sendCommand({ method: 'status' }, sessionId);
    if (!response.success || !response.result) return {};
    const data = JSON.parse(response.result) as Partial<DaemonStatusResult> & {
      toolSchemaHash?: string;
    };
    const result: { schemaError?: string; versionWarning?: string } = {};
    const actualHash = data.toolSchemaHashes?.[toolName] ?? data.toolSchemaHash;
    if (actualHash !== expectedSchemaHash) {
      result.schemaError = `Daemon tool '${toolName}' schema (${actualHash ?? 'unknown'}) does not match CLI tool schema (${expectedSchemaHash}). Run 'sdc start' to restart the daemon.`;
    }
    if (data.version && data.version !== cliVersion) {
      result.versionWarning = `Warning: Daemon server version (${data.version}) does not match CLI version (${cliVersion}). Run 'sdc start' to update and restart the daemon.`;
    }
    return result;
  } catch {
    // 检查失败不阻断调用。
    return {};
  }
}
