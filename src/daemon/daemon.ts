#!/usr/bin/env node
/**
 * siyuan-devtools daemon：后台托管 McpServer，通过本地 socket / named pipe 接收
 * CLI 的 invoke_tool / status / stop 请求。stdio MCP 入口不经过这里。
 */
import fs from 'node:fs';
import net from 'node:net';
import process from 'node:process';
import { ConfigParser } from '../config/ConfigParser.ts';
import { McpServer } from '../McpServer.ts';
import { createLogger, type Logger } from '../utils/logger.ts';
import { VERSION } from '../version.ts';
import type { DaemonMessage, DaemonResponse, DaemonStatusResult } from './types.ts';
import {
  DAEMON_SESSION_ID_ENV_VAR,
  IS_WINDOWS,
  assertSecureRuntimeDir,
  assertValidSessionId,
  getPidFilePath,
  getRuntimeHome,
  getSocketPath,
  isDaemonRunning,
} from './utils.ts';

const sessionId = process.env[DAEMON_SESSION_ID_ENV_VAR] ?? '';
assertValidSessionId(sessionId);

const pidFilePath = getPidFilePath(sessionId);
const runtimeDir = getRuntimeHome(sessionId);
const socketPath = getSocketPath(sessionId);
const rawArgs = process.argv.slice(2);
const startDate = new Date();

let log: Logger = () => undefined;
let running: McpServer | null = null;
let server: net.Server | null = null;
const sockets = new Set<net.Socket>();
let cleaningUp = false;

function writePidFile(): void {
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  if (!IS_WINDOWS) assertSecureRuntimeDir(runtimeDir);
  if (IS_WINDOWS) {
    fs.writeFileSync(pidFilePath, String(process.pid), { encoding: 'utf8', mode: 0o600 });
    return;
  }
  const fd = fs.openSync(
    pidFilePath,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW,
    0o600
  );
  try {
    fs.writeSync(fd, String(process.pid));
  } finally {
    fs.closeSync(fd);
  }
}

async function cleanup(exitCode = 0): Promise<void> {
  if (cleaningUp) return;
  cleaningUp = true;
  log('Cleaning up daemon...');
  const forceExit = setTimeout(() => process.exit(exitCode), 5_000);
  forceExit.unref();
  try {
    await running?.close();
  } catch (error) {
    log(`关闭 MCP server 失败：${error instanceof Error ? error.message : String(error)}`);
  }
  const activeServer = server;
  if (activeServer) {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await new Promise<void>((resolve) => activeServer.close(() => resolve()));
  }
  if (!IS_WINDOWS) {
    try {
      fs.unlinkSync(socketPath);
    } catch {
      // ignore
    }
  }
  try {
    fs.unlinkSync(pidFilePath);
  } catch {
    // ignore
  }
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
        args: rawArgs,
      };
      return { response: { success: true, result: JSON.stringify(status) } };
    }
    if (message.method === 'stop') {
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
        if (!handled) controller.abort(new Error('Daemon client disconnected'));
      });
    });
    server = socketServer;
    socketServer.once('error', reject);
    socketServer.listen({ path: socketPath }, () => {
      log(`Daemon listening on ${socketPath}`);
      resolve();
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
  if (isDaemonRunning(sessionId)) {
    console.error('Another daemon process is already running.');
    process.exit(1);
  }
  writePidFile();
  await setupMcpServer();
  await startSocketServer();
  log('MCP server ready');
  // 启动期间注册的 SIGINT/SIGTERM 在 PID 文件写入前也可能触发，cleanup 会清理已存在文件。
}

void main().catch((error: unknown) => {
  log(`Failed to start daemon: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  void cleanup(1);
});