/** daemon 客户端：启动/停止/探测后台 MCP 进程，并通过本地 socket 发送命令。 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { randomUUID } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { errorMessage } from '../utils/errors.ts';
import type { DaemonMessage, DaemonResponse, DaemonStatusResult } from './types.ts';
import {
  DAEMON_SCRIPT_PATH,
  DAEMON_SESSION_ID_ENV_VAR,
  assertSecureRuntimeDir,
  assertSecureSocketPath,
  assertValidSessionId,
  getDaemonProcessRecord,
  getRuntimeHome,
  getSocketPath,
  isDaemonRunning,
  isProcessAlive,
  isSameDaemonProcess,
} from './utils.ts';

const FILE_TIMEOUT = 10_000;
const READY_CHECK_INTERVAL = 100;
const READY_CHECK_COMMAND_TIMEOUT = 1_000;
const SEND_COMMAND_TIMEOUT = 60_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  try {
    await waitFor(
      () => !stillSameProcess(),
      `Timeout: daemon (pid ${observed.pid}) 未在 ${FILE_TIMEOUT}ms 内退出`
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

function getTempFilePath(name: string): string {
  return path.join(os.tmpdir(), 'siyuan-devtools-cli', name);
}

/** 把 daemon 返回的 CallToolResult 格式化为 CLI 文本；图片写入临时文件并输出路径。 */
export async function handleResponse(
  response: CallToolResult,
  format: 'json' | 'md'
): Promise<string> {
  if (response.isError) {
    const text = response.content
      .flatMap((item) => (item.type === 'text' ? [item.text] : []))
      .join(' ');
    if (format === 'md') return text;
    // JSON 输出优先返回结构化错误对象（{code,message}），无法解析时退回纯文本包装。
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return JSON.stringify(parsed);
      }
    } catch {
      // ignore
    }
    return JSON.stringify({ message: text });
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
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      await fs.promises.writeFile(filePath, data);
      images.push({ filePath, mimeType: content.mimeType });
      chunks.push(`Saved to ${filePath}.`);
    } else {
      chunks.push(JSON.stringify(content));
    }
  }
  if (format === 'json') {
    if (response.structuredContent) {
      // 文本类结果（如 take_snapshot）不再在 structuredContent 里重复整段正文，这里从 content 补回 text。
      const textChunks = response.content.flatMap((item) => (item.type === 'text' ? [item.text] : []));
      const text = textChunks.join('\n');
      const hasTextContent = text !== '' && text !== JSON.stringify(response.structuredContent);
      return JSON.stringify({
        ...response.structuredContent,
        ...(!('text' in response.structuredContent) && !('snapshot' in response.structuredContent) && hasTextContent
          ? { text }
          : {}),
        ...(images.length ? { images } : {}),
      });
    }
    return JSON.stringify(chunks);
  }
  return chunks.join(' ');
}
