#!/usr/bin/env node
/**
 * siyuan-devtools daemon：后台托管 McpServer，通过本地 socket / named pipe 接收
 * CLI 的 invoke_tool / status / stop 请求。stdio MCP 入口不经过这里。
 */
import { SHUTDOWN_TIMEOUT_MS } from '../utils/shutdown.ts';
import fs from 'node:fs';
import net from 'node:net';
import process from 'node:process';
import { ConfigParser } from '../config/ConfigParser.ts';
import { McpServer } from '../McpServer.ts';
import { createLogger, type Logger } from '../utils/logger.ts';
import { ALL_TOOLS } from '../tools/tools.ts';
import { toolSchemaHashes } from '../tools/toolSchemaHash.ts';
import { VERSION } from '../version.ts';
import type { DaemonMessage, DaemonResponse, DaemonStatusResult } from './types.ts';
import {
  DAEMON_SESSION_ID_ENV_VAR,
  IS_WINDOWS,
  assertSecureRuntimeDir,
  assertValidSessionId,
  getRuntimeHome,
  getSocketPath,
} from './runtime.ts';
import { acquireDaemonLock, type DaemonLockHandle } from './lock.ts';
import {
  isDaemonRunning,
  isDaemonStopAuthorized,
  removeDaemonPidFile,
  writeDaemonPidFile,
} from './pid.ts';

const sessionId = process.env[DAEMON_SESSION_ID_ENV_VAR] ?? '';
assertValidSessionId(sessionId);

const runtimeDir = getRuntimeHome(sessionId);
const socketPath = getSocketPath(sessionId);
const rawArgs = process.argv.slice(2);
const startDate = new Date();
const TOOL_SCHEMA_HASHES = toolSchemaHashes(ALL_TOOLS);

let log: Logger = () => undefined;
let running: McpServer | null = null;
let server: net.Server | null = null;
const sockets = new Set<net.Socket>();
const requestControllers = new Map<net.Socket, AbortController>();
let socketListening = false;
let cleaningUp = false;
/** 启动互斥锁；只有持锁的 daemon 才有资格写/删 pid、socket 等运行时文件。 */
let daemonLock: DaemonLockHandle | null = null;

async function cleanup(exitCode = 0): Promise<void> {
  if (cleaningUp) return;
  cleaningUp = true;
  log('Cleaning up daemon...');
  const forceExit = setTimeout(() => process.exit(exitCode), SHUTDOWN_TIMEOUT_MS);
  forceExit.unref();
  const activeServer = server;
  let serverClosed: Promise<void> | null = null;
  if (activeServer) {
    // 先停止接收新连接，再 drain 正在执行的请求。
    serverClosed = new Promise<void>((resolve) => {
      try {
        activeServer.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
  for (const controller of requestControllers.values()) {
    controller.abort(new Error('Daemon is shutting down'));
  }
  try {
    await running?.close();
  } catch (error) {
    log(`关闭 MCP server 失败：${error instanceof Error ? error.message : String(error)}`);
  }
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  requestControllers.clear();
  if (serverClosed) await serverClosed;
  // 只清理仍由本进程持锁的运行时文件，绝不删别的 daemon 的 pid / socket。
  const lock = daemonLock;
  let ownsLock = false;
  if (lock) {
    try {
      ownsLock = lock.isHeld();
    } catch {
      ownsLock = false;
    }
  }
  if (lock && ownsLock) {
    if (!IS_WINDOWS && socketListening) {
      try {
        fs.unlinkSync(socketPath);
      } catch {
        // ignore
      }
    }
    try {
      removeDaemonPidFile(sessionId, lock.token);
    } catch {
      // ignore
    }
  }
  try {
    lock?.release();
  } catch (error) {
    log(`释放 daemon 锁失败：${error instanceof Error ? error.message : String(error)}`);
  }
  daemonLock = null;
  clearTimeout(forceExit);
  process.exit(exitCode);
}

async function setupMcpServer(): Promise<void> {
  const config = new ConfigParser(VERSION, {
    argv: rawArgs,
    env: process.env,
    exitProcess: false,
  }).parseConfig();
  log = createLogger(config.logFile);
  log(`Starting SiYuan DevTools MCP daemon v${VERSION} (pid=${process.pid}, session=${sessionId || 'default'})`);
  running = McpServer.from(config, { log });
}

async function handleRequest(
  message: DaemonMessage,
  signal: AbortSignal
): Promise<{ response: DaemonResponse; stop?: true }> {
  try {
    if (cleaningUp) {
      return { response: { success: false, error: 'Daemon is shutting down' } };
    }
    if (message.method === 'invoke_tool') {
      const active = running;
      if (!active) throw new Error('MCP server not initialized');
      const result = await active.callTool(message.tool, message.args ?? {}, { signal });
      return { response: { success: true, result: JSON.stringify(result) } };
    }
    if (message.method === 'status') {
      const status: DaemonStatusResult = {
        pid: process.pid,
        socketPath,
        startDate: startDate.toISOString(),
        version: VERSION,
        toolSchemaHashes: TOOL_SCHEMA_HASHES,
        args: rawArgs,
      };
      return { response: { success: true, result: JSON.stringify(status) } };
    }
    if (message.method === 'stop') {
      if (!isDaemonStopAuthorized(message.ownerToken, daemonLock?.token ?? null)) {
        return {
          response: {
            success: false,
            error: 'Daemon owner mismatch',
          },
        };
      }
      return { response: { success: true, message: 'stopping' }, stop: true };
    }
    return {
      response: {
        success: false,
        error: `Unknown method: ${JSON.stringify((message as { method?: unknown }).method ?? null)}`,
      },
    };
  } catch (error) {
    return {
      response: {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

function sendResponse(socket: net.Socket, response: DaemonResponse, stop = false): void {
  const payload = `${JSON.stringify(response)}\n`;
  const finish = (): void => {
    if (stop) setImmediate(() => void cleanup(0));
  };
  if (!socket.writable) {
    finish();
    return;
  }
  socket.write(payload, () => {
    socket.end();
    finish();
  });
}

function startSocketServer(): Promise<void> {
  if (!IS_WINDOWS) {
    try {
      fs.unlinkSync(socketPath);
    } catch {
      // ignore
    }
  }
  return new Promise<void>((resolve, reject) => {
    const socketServer = net.createServer((socket) => {
      sockets.add(socket);
      const controller = new AbortController();
      requestControllers.set(socket, controller);
      let buffer = '';
      let handled = false;
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        if (handled) return;
        buffer += chunk;
        const newline = buffer.indexOf('\n');
        if (newline === -1) return;
        handled = true;
        const line = buffer.slice(0, newline);
        void (async () => {
          let message: DaemonMessage;
          try {
            message = JSON.parse(line) as DaemonMessage;
          } catch {
            sendResponse(socket, { success: false, error: 'Invalid JSON request' });
            return;
          }
          const { response, stop } = await handleRequest(message, controller.signal);
          sendResponse(socket, response, stop === true);
        })();
      });
      socket.on('error', () => {
        // 客户端断开时由 close 事件触发 abort。
      });
      socket.on('close', () => {
        sockets.delete(socket);
        requestControllers.delete(socket);
        // 客户端断开（包括 CLI 超时主动销毁连接）时，中止仍在执行的工具调用。
        controller.abort(new Error('Daemon client disconnected'));
      });
    });
    server = socketServer;
    socketServer.once('error', reject);
    socketServer.listen({ path: socketPath }, () => {
      try {
        if (!daemonLock) throw new Error('Daemon lock is missing');
        socketListening = true;
        // socket 已能接受连接，但先同步落盘 PID，保证客户端 status 成功时 PID 一定可见。
        writeDaemonPidFile(sessionId, {
          pid: process.pid,
          token: daemonLock.token,
          startedAt: startDate.toISOString(),
        });
        log(`Daemon listening on ${socketPath}`);
        resolve();
      } catch (error) {
        try {
          socketServer.close();
        } catch {
          // ignore
        }
        reject(error);
      }
    });
  });
}

process.once('SIGTERM', () => void cleanup(0));
process.once('SIGINT', () => void cleanup(0));
process.once('SIGHUP', () => void cleanup(0));
process.once('uncaughtException', (error) => {
  log(`Uncaught exception: ${error.stack ?? error.message}`);
  void cleanup(1);
});

async function main(): Promise<void> {
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  if (!IS_WINDOWS) assertSecureRuntimeDir(runtimeDir);
  // 原子抢锁：并发启动时只有一个进程能继续，落败者不碰任何共享文件。
  daemonLock = acquireDaemonLock(sessionId);
  if (!daemonLock) {
    console.error('Another daemon process is already running.');
    process.exit(0);
    return;
  }
  // 兼容没有锁文件的历史 daemon：已有存活 daemon 时让出锁并退出。
  if (isDaemonRunning(sessionId)) {
    daemonLock.release();
    daemonLock = null;
    console.error('Another daemon process is already running.');
    process.exit(0);
    return;
  }
  await setupMcpServer();
  await startSocketServer();
  log('MCP server ready');
}

void main().catch((error: unknown) => {
  log(`Failed to start daemon: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  void cleanup(1);
});
