/** MCP Server 创建与 stdio 启动入口（供 bin 入口脚本和测试内部使用，非 npm 库导入入口）。 */
import { SHUTDOWN_TIMEOUT_MS } from './utils/shutdown.ts';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ServerConfig } from './config/ServerConfig.ts';
import { McpContext } from './McpContext.ts';
import { McpServer } from './McpServer.ts';
import { createLogger } from './utils/logger.ts';
import { VERSION } from './version.ts';

export { McpContext, McpServer, ServerConfig };

/** 创建一个注册完全部工具的 MCP Server（供测试注入自定义 McpContext）。 */
export function createSiyuanMcpServer(context: McpContext = new McpContext()): McpServer {
  return McpServer.from(context.config, { context });
}

/** 以 stdio transport 启动 MCP server；退出时清理浏览器与桌面客户端。 */
export async function startStdioServer(
  config: ServerConfig = ServerConfig.create({ env: process.env })
): Promise<void> {
  const log = createLogger(config.logFile);
  log(`Starting SiYuan DevTools MCP Server v${VERSION}`);
  const server = McpServer.from(config, { log });
  const transport = new StdioServerTransport();
  let closing: Promise<void> | null = null;
  let shuttingDown = false;
  const cleanup = (): Promise<void> => {
    if (!closing) closing = server.close().catch(() => undefined);
    return closing;
  };
  const shutdown = (reason: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`Shutting down (${reason})`);
    // 与 chrome-devtools-mcp 一致：清理卡住时强制退出，避免遗留浏览器/桌面端进程。
    const timer = setTimeout(() => {
      log('Shutdown timeout exceeded, forcing exit');
      process.exit(0);
    }, SHUTDOWN_TIMEOUT_MS);
    timer.unref();
    void cleanup().finally(() => {
      clearTimeout(timer);
      process.exit(0);
    });
  };
  transport.onclose = () => shutdown('transport close');
  // SDK 的 stdio transport 不监听 stdin 关闭；父进程关闭管道时主动清理，避免遗留桌面客户端。
  process.stdin.once('end', () => shutdown('stdin end'));
  process.stdin.once('close', () => shutdown('stdin close'));
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGHUP', () => shutdown('SIGHUP'));
  try {
    await server.connect(transport);
    log('MCP server connected');
  } catch (cause) {
    log(`MCP server failed to start: ${cause instanceof Error ? cause.message : String(cause)}`);
    throw cause;
  }
}
