/** 创建 siyuan-devtools MCP Server / 库入口。 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { BrowserManager } from './BrowserManager.ts';
import { TOOL_NAMES } from './tools/toolNames.ts';
import { registerTools } from './tools/tools.ts';
import { VERSION } from './version.ts';

export { BrowserManager, TOOL_NAMES };

/** 创建一个注册完全部工具的 MCP Server（测试可注入自定义 BrowserManager）。 */
export function createSiyuanMcpServer(manager: BrowserManager = new BrowserManager()): McpServer {
  const server = new McpServer({ name: 'siyuan-devtools', version: VERSION });
  registerTools(server, manager);
  return server;
}

/** 以 stdio transport 启动 MCP server；退出时清理浏览器与桌面客户端。 */
export async function startStdioServer(): Promise<void> {
  const manager = new BrowserManager();
  const server = createSiyuanMcpServer(manager);
  const transport = new StdioServerTransport();
  let closing: Promise<void> | null = null;
  const cleanup = (): Promise<void> => {
    if (!closing) closing = manager.close().catch(() => undefined);
    return closing;
  };
  const shutdown = (): void => {
    void cleanup().finally(() => process.exit(0));
  };
  transport.onclose = shutdown;
  // SDK 的 stdio transport 不监听 stdin 关闭；父进程关闭管道时主动清理，避免遗留桌面客户端。
  process.stdin.once('end', shutdown);
  process.stdin.once('close', shutdown);
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  await server.connect(transport);
}