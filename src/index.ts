/** 创建 siyuan-devtools MCP Server / 库入口。 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ServerConfig } from './config/ServerConfig.ts';
import { McpContext } from './McpContext.ts';
import { TOOL_NAMES } from './tools/toolNames.ts';
import { registerTools } from './tools/tools.ts';
import { createLogger } from './utils/logger.ts';
import { VERSION } from './version.ts';

export { McpContext, McpContext as BrowserManager, ServerConfig, TOOL_NAMES };

/** 创建一个注册完全部工具的 MCP Server（测试可注入自定义 McpContext）。 */
export function createSiyuanMcpServer(context: McpContext = new McpContext()): McpServer {
  const server = new McpServer({ name: 'siyuan-devtools', version: VERSION });
  registerTools(server, context);
  return server;
}

/** 以 stdio transport 启动 MCP server；退出时清理浏览器与桌面客户端。 */
export async function startStdioServer(
  config: ServerConfig = ServerConfig.create({ env: process.env })
): Promise<void> {
  const log = createLogger(config.logFile);
  log(`Starting SiYuan DevTools MCP Server v${VERSION}`);
  const context = new McpContext(config, log);
  const server = createSiyuanMcpServer(context);
  const transport = new StdioServerTransport();
  let closing: Promise<void> | null = null;
  let shuttingDown = false;
  const cleanup = (): Promise<void> => {
    if (!closing) closing = context.close().catch(() => undefined);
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
    }, 5_000);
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