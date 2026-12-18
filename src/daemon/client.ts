/** daemon 客户端：启动/停止/探测后台 MCP 进程，并通过本地 socket 发送命令。 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { randomUUID } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { DaemonMessage, DaemonResponse, DaemonStatusResult } from './types.ts';
import {
  DAEMON_SCRIPT_PATH,
  DAEMON_SESSION_ID_ENV_VAR,
  IS_WINDOWS,
  assertSecureRuntimeDir,
  assertSecureSocketPath,
  assertValidSessionId,
  getDaemonPid,
  getPidFilePath,
  getRuntimeHome,
  getSocketPath,
  isDaemonRunning,
} from './utils.ts';

const FILE_TIMEOUT = 10_000;
const READY_CHECK_INTERVAL = 100;
const READY_CHECK_COMMAND_TIMEOUT = 1_000;
const SEND_COMMAND_TIMEOUT = 60_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

async function waitFor(
  check: () => boolean,
  timeoutMessage: string,
  getStartupError?: () => Error | undefined,
  timeout = FILE_TIMEOUT
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    const startupError = getStartupError?.();
    if (startupError) throw startupError;
    const remaining = deadline - Date.now();
    if (remaining > 0) await delay(Math.min(READY_CHECK_INTERVAL, remaining));
  }
  if (check()) return;
  throw new Error(timeoutMessage);
}

async function waitForFile(
  filePath: string,
  getStartupError?: () => Error | undefined
): Promise<void> {
  await waitFor(
    () => {
      try {
        return fs.statSync(filePath).size > 0;
      } catch {
        return false;
      }
    },
    `Timeout: daemon PID file ${filePath} 未在 ${FILE_TIMEOUT}ms 内出现`,
    getStartupError
  );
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

  const pidFilePath = getPidFilePath(sessionId);
  const runtimeDir = getRuntimeHome(sessionId);
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  try {
    assertSecureRuntimeDir(runtimeDir);
  } catch (error) {
    if (IS_WINDOWS) throw error;
  }
  if (fs.existsSync(pidFilePath)) {
    if (!IS_WINDOWS && fs.lstatSync(pidFilePath).isSymbolicLink()) {
      throw new Error(`拒绝删除符号链接 PID 文件：${pidFilePath}`);
    }
    fs.unlinkSync(pidFilePath);
  }

  const scriptPath = process.env.SIYUAN_DEVTOOLS_DAEMON_SCRIPT || DAEMON_SCRIPT_PATH;
  const child = spawn(process.execPath, [scriptPath, ...mcpArgs], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, [DAEMON_SESSION_ID_ENV_VAR]: sessionId },
    cwd: process.cwd(),
    windowsHide: true,
  });
  child.unref();

  let startupError: Error | undefined;
  const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    startupError = new Error(
      `Daemon 在就绪前退出（${signal ? `signal ${signal}` : `exit code ${code}`}，脚本 ${scriptPath}）`
    );
  };
  child.once('exit', onExit);
  const onError = (error: Error): void => {
    startupError = new Error(`无法启动 daemon 进程：${error.message}`);
  };
  child.once('error', onError);
  try {
    await waitForFile(pidFilePath, () => startupError);
    await waitForDaemonReady(sessionId, () => startupError);
  } catch (error) {
    if (startupError) {
      try {
        fs.unlinkSync(pidFilePath);
      } catch {
        // ignore
      }
    }
    throw error;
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

function removePidFileSafely(pidFilePath: string): void {
  try {
    if (!IS_WINDOWS) assertSecureRuntimeDir(path.dirname(pidFilePath));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
  try {
    fs.unlinkSync(pidFilePath);
  } catch {
    // ignore
  }
}

export async function stopDaemon(sessionId: string): Promise<void> {
  assertValidSessionId(sessionId);
  if (!isDaemonRunning(sessionId)) return;
  const pid = getDaemonPid(sessionId);
  const pidFilePath = getPidFilePath(sessionId);
  try {
    await sendCommand({ method: 'stop' }, sessionId, 5_000);
  } catch {
    if (pid !== null) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // ignore
      }
    }
  }
  try {
    await waitFor(
      () => !isDaemonRunning(sessionId),
      `Timeout: daemon (pid ${pid ?? 'unknown'}) 未在 ${FILE_TIMEOUT}ms 内退出`
    );
  } catch (error) {
    if (pid !== null) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (killError) {
        if (!(killError instanceof Error && 'code' in killError && killError.code === 'ESRCH')) {
          throw new Error(`停止 daemon 失败（pid ${pid}）：${errorMessage(killError)}`);
        }
      }
    }
    removePidFileSafely(pidFilePath);
    if (isDaemonRunning(sessionId)) throw error;
    return;
  }
  removePidFileSafely(pidFilePath);
}

export async function verifyDaemonVersion(
  sessionId: string,
  cliVersion: string
): Promise<string | undefined> {
  if (!isDaemonRunning(sessionId)) return undefined;
  try {
    const response = await sendCommand({ method: 'status' }, sessionId);
    if (!response.success || !response.result) return undefined;
    const data = JSON.parse(response.result) as DaemonStatusResult;
    if (data.version && data.version !== cliVersion) {
      return `Warning: Daemon server version (${data.version}) does not match CLI version (${cliVersion}). Run 'sdc start' to update and restart the daemon.`;
    }
  } catch {
    // 版本检查失败不阻断工具调用。
  }
  return undefined;
}

export function stripTerminalEscapes(text: string): string {
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function getTempFilePath(name: string): string {
  return path.join(os.tmpdir(), 'siyuan-devtools-cli', name);
}

/** 把 daemon 返回的 CallToolResult 格式化为 CLI 文本；图片写入临时文件并输出路径。 */
export async function handleResponse(
  response: CallToolResult,
  format: 'json' | 'md'
): Promise<string> {
  if (response.isError) {
    if (format === 'md') {
      return response.content
        .flatMap((item) => (item.type === 'text' ? [item.text] : []))
        .join(' ');
    }
    return JSON.stringify(response.content);
  }
  const chunks: string[] = [];
  const images: Array<{ filePath: string; mimeType: string }> = [];
  for (const content of response.content) {
    if (content.type === 'text') {
      chunks.push(content.text);
    } else if (content.type === 'image') {
      let extension = '.png';
      if (content.mimeType === 'image/jpeg' || content.mimeType === 'image/jpg') extension = '.jpeg';
      else if (content.mimeType === 'image/webp') extension = '.webp';
      const data = Buffer.from(content.data, 'base64');
      const filePath = getTempFilePath(`${randomUUID()}${extension}`);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, data);
      images.push({ filePath, mimeType: content.mimeType });
      chunks.push(`Saved to ${filePath}.`);
    } else {
      chunks.push(JSON.stringify(content));
    }
  }
  if (format === 'json') {
    if (response.structuredContent) {
      return JSON.stringify({
        ...response.structuredContent,
        ...(images.length ? { images } : {}),
      });
    }
    return JSON.stringify(chunks);
  }
  return chunks.join(' ');
}